/**
 * The two requests that open a rotation of an account's root: recovery after a forgotten password
 * (`/v1/auth/recovery`, then its emailed proof confirmed at `/v1/auth/recovery/confirm`, both
 * signed by the new edge) and password change (`/v1/auth/password`, signed by the current edge).
 * The app runs against a test database; no KERI role runs, so a rotation is opened and never
 * advanced (tests/kernel_recovery_test.ts drives both flows to the end).
 */
import { publicUrls } from "../src/core/public-urls.ts";
import { strict as assert } from "node:assert";
import { systemClock } from "../src/core/ports/clock.ts";
import { call, run } from "effection";
import type { Signer } from "cesr";
import { validateEdgeEvidence } from "../src/client/edge-evidence.ts";
import { EmailOutbox } from "../src/email/outbox.ts";
import type { EmailMessage } from "../src/core/ports/mailer.ts";
import { createApp } from "../src/adapters/http/app.ts";
import { PROOF_LIFETIME_MS } from "../src/recovery/proof.ts";
import { signHttpRequest } from "../src/signing/http.ts";
import { useTestSchema } from "./fixtures/database.ts";
import { openFixture } from "./fixtures/lifecycle.ts";
import { initializeTestSchema } from "./fixtures/schema.ts";
import { seedAccount } from "./helpers/accounts.ts";
import { testEdge } from "./helpers/edge.ts";
import { PostgresDatabase } from "../src/adapters/postgres/gateway/database.ts";

const ORIGIN = "http://127.0.0.1:8000";
const TEST = { sanitizeOps: false, sanitizeResources: false };

/** A random edge: its signer and its public evidence. */
function newEdge() {
  const { signer, wire } = testEdge();
  return { signer, evidence: validateEdgeEvidence(wire) };
}
type Edge = ReturnType<typeof newEdge>;

async function world() {
  return await openFixture(function* () {
    const { sql } = yield* useTestSchema("recovery_routes", 4);
    yield* call(() => initializeTestSchema(sql));
    const emails = new EmailOutbox(new PostgresDatabase(sql), {
      key: crypto.getRandomValues(new Uint8Array(32)),
      origin: ORIGIN,
      clock: systemClock,
    });
    const handle = createApp({
      clock: systemClock,
      urls: publicUrls(ORIGIN),
      db: new PostgresDatabase(sql),
      emails,
    });
    /** One POST signed as `as` (its key, unless `signer` forges the signature) in `tenant`. */
    const post = async (
      path: string,
      as: Edge,
      body: unknown,
      signer: Signer = as.signer,
      tenant = "default",
    ) => {
      const request = await signHttpRequest(
        new Request(`${ORIGIN}${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
        { signer, resource: as.evidence.aid, tenant, maxBodyBytes: 16384 },
      );
      const response = await run(() => handle(request, crypto.randomUUID()));
      return { status: response.status, body: await response.json() };
    };
    /** Deliver every queued email; return them. */
    const deliver = async () => {
      const sent: EmailMessage[] = [];
      const mailer = {
        *send(message: EmailMessage) {
          sent.push(message);
          yield* call(() => Promise.resolve());
        },
      };
      while (await run(() => emails.processOne(mailer)));
      return sent;
    };
    /** A ready holder of the tenant with an active edge. */
    const account = async (email: string, tenant = "default") => {
      const edge = newEdge();
      const id = await seedAccount(sql, { email, tenant, edge: edge.evidence });
      return { id, email, edge };
    };
    return { sql, emails, post, deliver, account };
  });
}

/** An open operation of `kind` for the account, as a route or a loop left it. */
const openOperation = (
  sql: Awaited<ReturnType<typeof world>>["value"]["sql"],
  account: string,
  kind: "rotate" | "issue",
) =>
  sql`INSERT INTO operations(id,kind,account_id,payload,deadline)
    VALUES(gen_random_uuid(), ${kind},${account},${
    sql.json({ edge_aid: "x", edge: "x" })
  }, ${new Date(Date.now() + 3_600_000)})`;

Deno.test({
  ...TEST,
  name: "a recovery request is signed by the new edge and says nothing of whether the email " +
    "has an account",
  fn: async () => {
    const fixture = await world();
    try {
      const { sql, post, deliver, account } = fixture.value;
      const known = await account("known@example.test");
      const next = newEdge();
      const request = (email: string, edge = next, signer?: Signer) =>
        post("/v1/auth/recovery", edge, {
          email,
          edge: edge.evidence.inceptionBase64,
          operation_id: crypto.randomUUID(),
        }, signer);

      // Signed by another key than the edge it proposes: refused before anything is read.
      const forged = await request(known.email, next, newEdge().signer);
      assert.equal(forged.status, 401);

      const asked = await request(known.email);
      assert.equal(asked.status, 202, JSON.stringify(asked.body));
      assert.deepEqual(Object.keys(asked.body).sort(), ["operation_id", "state"]);
      assert.equal(asked.body.state, "email_requested");
      const [proof] = await sql`SELECT * FROM recovery_proofs`;
      assert.equal(proof.account_id, known.id);
      assert.equal(proof.edge_aid, next.evidence.aid);
      const [mail] = await deliver();
      assert.equal(mail.kind, "recovery");
      const link = new URL(mail.url);
      assert.equal(link.pathname, "/recover");
      assert.equal(link.searchParams.get("operation_id"), asked.body.operation_id);
      assert.equal(link.searchParams.get("email"), known.email);

      // An email with no account: the same answer, and nothing stored or sent.
      const unknown = await request("nobody@example.test");
      assert.equal(unknown.status, 202);
      assert.deepEqual(Object.keys(unknown.body).sort(), ["operation_id", "state"]);
      assert.equal(unknown.body.state, "email_requested");
      assert.equal((await sql`SELECT count(*)::int AS n FROM recovery_proofs`)[0].n, 1);
      assert.deepEqual(await deliver(), []);

      // Three a minute for one email, known or not.
      for (const email of [known.email, "nobody@example.test"]) {
        const answers = [];
        for (let i = 0; i < 3; i++) answers.push((await request(email)).status);
        assert.deepEqual(answers, email === known.email ? [202, 202, 429] : [202, 202, 429]);
      }
    } finally {
      fixture.value.emails.close();
      await fixture.close();
    }
  },
});

Deno.test({
  ...TEST,
  name: "a recovery proof confirmed as its edge opens one rotation; another edge or operation, " +
    "a reuse, an open rotation or issuance refuses it",
  fn: async () => {
    const fixture = await world();
    try {
      const { sql, post, deliver, account } = fixture.value;
      /** Ask for a recovery as `edge` and return the emailed proof. */
      const ask = async (email: string, edge: Edge) => {
        const operation = crypto.randomUUID();
        const asked = await post("/v1/auth/recovery", edge, {
          email,
          edge: edge.evidence.inceptionBase64,
          operation_id: operation,
        });
        assert.equal(asked.status, 202);
        const [mail] = await deliver();
        return { operation, token: new URL(mail.url).searchParams.get("token")! };
      };
      const confirm = (edge: Edge, proof: { operation: string; token: string }) =>
        post("/v1/auth/recovery/confirm", edge, {
          token: proof.token,
          edge: edge.evidence.inceptionBase64,
          operation_id: proof.operation,
        });

      const holder = await account("holder@example.test");
      const next = newEdge();
      const proof = await ask(holder.email, next);

      // Another edge, or another operation, cannot use the proof.
      const stranger = await confirm(newEdge(), proof);
      assert.equal(stranger.status, 409);
      const other = await confirm(next, { ...proof, operation: crypto.randomUUID() });
      assert.equal(other.status, 409);

      // While a rotation is open, or an issuance is, the proof stays unused.
      for (const kind of ["rotate", "issue"] as const) {
        await openOperation(sql, holder.id, kind);
        const refused = await confirm(next, proof);
        assert.equal(refused.status, 409, JSON.stringify(refused.body));
        assert.match(
          refused.body.message,
          kind === "rotate" ? /already open/ : /issuance or revocation/,
        );
        await sql`UPDATE operations SET status='done' WHERE account_id=${holder.id}`;
      }

      const confirmed = await confirm(next, proof);
      assert.equal(confirmed.status, 202, JSON.stringify(confirmed.body));
      assert.deepEqual(confirmed.body, { operation_id: proof.operation, state: "rotating" });
      const [rotation] = await sql`SELECT id, step, payload, deadline FROM operations
        WHERE kind='rotate' AND status<>'done'`;
      assert.equal(rotation.id, proof.operation);
      assert.equal(rotation.step, null, "no role has reported yet");
      assert.equal(rotation.payload.edge_aid, next.evidence.aid);
      // The rotation lasts as long as the proof that opened it.
      const [{ expires_at }] = await sql`SELECT expires_at FROM recovery_proofs`;
      assert.equal(+rotation.deadline, Number(expires_at));
      const [pending] = await sql`SELECT status FROM edge_associations
        WHERE edge_aid=${next.evidence.aid}`;
      assert.equal(pending.status, "pending");

      // Confirmed again: the same rotation, nothing more opened.
      assert.equal((await confirm(next, proof)).status, 202);
      assert.equal(
        (await sql`SELECT count(*)::int AS n FROM operations WHERE kind='rotate'
          AND status<>'done'`)[0].n,
        1,
      );
      // Used, the proof is not sent again, and another edge still cannot use it.
      assert.equal((await confirm(newEdge(), proof)).status, 409);
    } finally {
      fixture.value.emails.close();
      await fixture.close();
    }
  },
});

Deno.test({
  ...TEST,
  name: "an expired recovery proof opens nothing",
  fn: async () => {
    const fixture = await world();
    try {
      const { sql, post, deliver, account } = fixture.value;
      const holder = await account("expired@example.test");
      const next = newEdge(), operation = crypto.randomUUID();
      const body = { edge: next.evidence.inceptionBase64, operation_id: operation };
      assert.equal(
        (await post("/v1/auth/recovery", next, { ...body, email: holder.email })).status,
        202,
      );
      const token = new URL((await deliver())[0].url).searchParams.get("token")!;
      await sql`UPDATE recovery_proofs SET expires_at=${Date.now() - 1}`;
      const expired = await post("/v1/auth/recovery/confirm", next, { ...body, token });
      assert.equal(expired.status, 409);
      assert.match(expired.body.message, /expired/);
      assert.equal(
        (await sql`SELECT count(*)::int AS n FROM operations`)[0].n,
        0,
      );
    } finally {
      fixture.value.emails.close();
      await fixture.close();
    }
  },
});

Deno.test({
  ...TEST,
  name: "a password change is signed by the current edge, sends a notice and opens one rotation",
  fn: async () => {
    const fixture = await world();
    try {
      const { sql, post, deliver, account } = fixture.value;
      const holder = await account("change@example.test");
      const next = newEdge();
      const change = (as: Edge, edge = next, operation = crypto.randomUUID()) =>
        post("/v1/auth/password", as, {
          edge: edge.evidence.inceptionBase64,
          operation_id: operation,
        });

      // Not signed by the account's active edge: the new edge, a forged signature.
      assert.equal((await change(next)).status, 401);
      assert.equal(
        (await post("/v1/auth/password", holder.edge, {
          edge: next.evidence.inceptionBase64,
          operation_id: crypto.randomUUID(),
        }, newEdge().signer)).status,
        401,
      );
      // To the edge it already has.
      const same = await change(holder.edge, holder.edge);
      assert.equal(same.status, 409);
      // While a rotation or an issuance is open.
      for (const kind of ["rotate", "issue"] as const) {
        await openOperation(sql, holder.id, kind);
        const refused = await change(holder.edge);
        assert.equal(refused.status, 409);
        assert.match(
          refused.body.message,
          kind === "rotate" ? /already open/ : /issuance or revocation/,
        );
        await sql`UPDATE operations SET status='done' WHERE account_id=${holder.id}`;
      }
      assert.deepEqual(await deliver(), [], "a refused change sends no notice");
      // Those were three attempts this minute: the limit's.
      assert.equal((await change(holder.edge)).status, 429);
      await sql`DELETE FROM rate_limits`;

      const operation = crypto.randomUUID();
      const before = Date.now();
      const opened = await change(holder.edge, next, operation);
      assert.equal(opened.status, 202, JSON.stringify(opened.body));
      assert.deepEqual(opened.body, { operation_id: operation, state: "rotating" });
      // Asked again with the same operation: the same rotation and one notice.
      assert.equal((await change(holder.edge, next, operation)).status, 202);
      const [rotation, ...more] = await sql`SELECT id, payload, deadline FROM operations
        WHERE kind='rotate' AND status<>'done'`;
      assert.equal(more.length, 0);
      assert.equal(rotation.id, operation);
      assert.equal(rotation.payload.edge_aid, next.evidence.aid);
      const expires = +rotation.deadline;
      assert.ok(expires >= before + PROOF_LIFETIME_MS && expires <= Date.now() + PROOF_LIFETIME_MS);
      const notices = await deliver();
      assert.equal(notices.length, 1);
      assert.equal(notices[0].kind, "password-change");
      assert.equal(notices[0].email, holder.email);
      assert.deepEqual(
        [...new URL(notices[0].url).searchParams.keys()],
        [],
        "the notice carries no proof",
      );

      // The old edge still signs until the rotation commits.
      const read = await post("/v1/auth/password", holder.edge, {
        edge: newEdge().evidence.inceptionBase64,
        operation_id: crypto.randomUUID(),
      });
      assert.equal(read.status, 409, "the old edge is still the account's, with a rotation open");

      // Three a minute for one account.
      await sql`UPDATE operations SET status='done' WHERE account_id=${holder.id}`;
      await sql`DELETE FROM rate_limits`;
      const answers = [];
      for (let i = 0; i < 4; i++) answers.push((await change(holder.edge, newEdge())).status);
      assert.deepEqual(answers.slice(-1), [429]);

      // A revoked edge signs nothing.
      await sql`UPDATE edge_associations SET status='revoked', removal_head=${"E".repeat(44)}
        WHERE edge_aid=${holder.edge.evidence.aid}`;
      assert.equal((await change(holder.edge, newEdge())).status, 401);
    } finally {
      fixture.value.emails.close();
      await fixture.close();
    }
  },
});

Deno.test({
  ...TEST,
  name: "a recovery in one tenant never touches the same email's account in another",
  fn: async () => {
    const fixture = await world();
    try {
      const { sql, post, deliver, account } = fixture.value;
      await sql`INSERT INTO tenants(name,title) VALUES('acme','Acme')`;
      const email = "both@example.test";
      const home = await account(email);
      const next = newEdge();
      const ask = (tenant: string) =>
        post(
          "/v1/auth/recovery",
          next,
          {
            email,
            edge: next.evidence.inceptionBase64,
            operation_id: crypto.randomUUID(),
          },
          next.signer,
          tenant,
        );

      // No account with this email in acme: the same answer, and nothing stored or sent.
      assert.equal((await ask("acme")).status, 202);
      assert.equal((await sql`SELECT count(*)::int AS n FROM recovery_proofs`)[0].n, 0);
      assert.deepEqual(await deliver(), []);

      // The default account's proof, confirmed under acme, opens nothing.
      const asked = await ask("default");
      const [mail] = await deliver();
      const proof = {
        token: new URL(mail.url).searchParams.get("token")!,
        edge: next.evidence.inceptionBase64,
        operation_id: asked.body.operation_id,
      };
      const crossed = await post("/v1/auth/recovery/confirm", next, proof, next.signer, "acme");
      assert.equal(crossed.status, 409);
      assert.equal((await sql`SELECT count(*)::int AS n FROM operations`)[0].n, 0);

      // With an account in acme too, each tenant's recovery finds its own.
      const away = await account(email, "acme");
      assert.equal((await ask("acme")).status, 202);
      const proofs = await sql`SELECT account_id FROM recovery_proofs ORDER BY account_id`;
      assert.deepEqual(proofs.map((p) => p.account_id).sort(), [home.id, away.id].sort());
      assert.equal(new URL((await deliver())[0].url).pathname, "/t/acme/recover");
      assert.equal(
        (await post("/v1/auth/recovery/confirm", next, proof, next.signer, "default")).status,
        202,
      );
      const [rotation] = await sql`SELECT account_id FROM operations WHERE kind='rotate'`;
      assert.equal(rotation.account_id, home.id);
    } finally {
      fixture.value.emails.close();
      await fixture.close();
    }
  },
});
