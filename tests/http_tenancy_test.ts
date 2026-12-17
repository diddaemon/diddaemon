/**
 * The Tenancy API against a test database: the operator (the manager of `default`, bound from
 * its inception at start) registers, lists, updates, suspends and re-binds tenants; a tenant's
 * manager reads its own tenant and usage, and nothing else.
 */
import { publicUrls } from "../src/core/public-urls.ts";
import { strict as assert } from "node:assert";
import { systemClock } from "../src/core/ports/clock.ts";
import { call, run } from "effection";
import { validateEdgeEvidence } from "../src/client/edge-evidence.ts";
import { EmailOutbox } from "../src/email/outbox.ts";
import { createApp } from "../src/adapters/http/app.ts";
import { signHttpRequest } from "../src/signing/http.ts";
import { validateControllerEvidence } from "../src/tenancy/evidence.ts";
import { read, tenantStore } from "./helpers/unit-of-work.ts";
import { useTestSchema } from "./fixtures/database.ts";
import { openFixture } from "./fixtures/lifecycle.ts";
import { initializeTestSchema } from "./fixtures/schema.ts";
import { seedAccount } from "./helpers/accounts.ts";
import { testEdge } from "./helpers/edge.ts";
import { ADDRESS, address, membership } from "./helpers/schemas.ts";
import { PostgresDatabase } from "../src/adapters/postgres/gateway/database.ts";

const ORIGIN = "http://127.0.0.1:8000";
const TEST = { sanitizeOps: false, sanitizeResources: false };

/** A controller AID made from a random key: its signer and its evidence. */
function controller() {
  const { signer, wire } = testEdge();
  const evidence = validateControllerEvidence(validateEdgeEvidence(wire).inceptionBase64);
  return { signer, evidence };
}
type Controller = ReturnType<typeof controller>;

async function world() {
  return await openFixture(function* () {
    const { sql } = yield* useTestSchema("http_tenancy", 4);
    yield* call(() => initializeTestSchema(sql));
    const operator = controller();
    yield* call(() => tenantStore(sql).ensureDefault(operator.evidence));
    const emails = new EmailOutbox(new PostgresDatabase(sql), {
      key: new Uint8Array(32),
      origin: ORIGIN,
      clock: systemClock,
    });
    const app = createApp({
      clock: systemClock,
      urls: publicUrls(ORIGIN),
      db: new PostgresDatabase(sql),
      emails,
    });
    /** One request signed as `as` in `tenant`; a body makes it a POST unless `method` says. */
    const send = async (
      as: Controller,
      tenant: string,
      path: string,
      body?: unknown,
      method?: "PUT" | "DELETE",
    ) => {
      const request = await signHttpRequest(
        new Request(
          ORIGIN + path,
          body === undefined ? { method: method ?? "GET" } : {
            method: method ?? "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          },
        ),
        { signer: as.signer, resource: as.evidence.aid, tenant, maxBodyBytes: 16384 },
      );
      const response = await run(() => app(request));
      return { status: response.status, body: await response.json() };
    };
    return { sql, emails, operator, send };
  });
}

Deno.test({
  ...TEST,
  name: "the operator registers a tenant once per name and AID; nobody else can register or list",
  fn: async () => {
    const fixture = await world();
    try {
      const { operator, send } = fixture.value;
      const acme = controller();
      const registration = {
        name: "acme",
        title: "Acme",
        inception: acme.evidence.inceptionBase64,
      };
      const created = await send(operator, "default", "/v1/tenants", registration);
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const { created_at, ...view } = created.body;
      assert.ok(created_at);
      assert.deepEqual(view, {
        name: "acme",
        title: "Acme",
        aid: acme.evidence.aid,
        status: "active",
        requests_per_minute: 1000000,
        agency: { custody: `${ORIGIN}/keri/custody/acme`, agent: `${ORIGIN}/keri/agent/acme` },
      });

      // Again with the same name and AID: the same tenant. Another AID: the name is taken.
      const again = await send(operator, "default", "/v1/tenants", { ...registration, title: "X" });
      assert.equal(again.status, 200);
      assert.deepEqual(again.body, created.body);
      const taken = await send(operator, "default", "/v1/tenants", {
        ...registration,
        inception: controller().evidence.inceptionBase64,
      });
      assert.deepEqual([taken.status, taken.body.code], [409, "tenant_exists"]);

      for (const name of ["Acme", "default", "ac"]) {
        const refused = await send(operator, "default", "/v1/tenants", { ...registration, name });
        assert.deepEqual([refused.status, refused.body.code], [400, "invalid_name"], name);
      }
      const forged = await send(operator, "default", "/v1/tenants", {
        ...registration,
        name: "rival",
        inception: "not an inception",
      });
      assert.deepEqual([forged.status, forged.body.code], [400, "invalid_inception"]);
      // An unknown field, and the tenant-wide account list, which no longer exists.
      for (const field of ["x", "accounts"]) {
        const extra = await send(operator, "default", "/v1/tenants", {
          ...registration,
          [field]: [],
        });
        assert.equal(extra.status, 400, field);
      }

      const listed = await send(operator, "default", "/v1/tenants");
      assert.equal(listed.status, 200);
      assert.deepEqual(listed.body.tenants.map((t: { name: string }) => t.name), [
        "acme",
        "default",
      ]);

      // A tenant's manager is no operator, and names no other tenant.
      for (
        const [path, body] of [
          ["/v1/tenants", { ...registration, name: "rival" }],
          ["/v1/tenants", undefined],
          ["/v1/tenants/default", undefined],
          ["/v1/tenants/acme", { title: "Mine now" }],
        ] as const
      ) {
        const refused = await send(acme, "acme", path, body);
        assert.deepEqual([refused.status, refused.body.code], [403, "not_operator"], path);
      }
      const own = await send(acme, "acme", "/v1/tenants/acme");
      assert.equal(own.status, 200);
      assert.deepEqual(own.body, created.body);
      const unknown = await send(operator, "default", "/v1/tenants/nobody");
      assert.deepEqual([unknown.status, unknown.body.code], [404, "unknown_tenant"]);
    } finally {
      fixture.value.emails.close();
      await fixture.close();
    }
  },
});

Deno.test({
  ...TEST,
  name: "the operator updates, suspends and re-binds a tenant, but not the default's binding",
  fn: async () => {
    const fixture = await world();
    try {
      const { operator, send } = fixture.value;
      const acme = controller();
      const registered = await send(operator, "default", "/v1/tenants", {
        name: "acme",
        title: "Acme",
        inception: acme.evidence.inceptionBase64,
      });
      assert.equal(registered.status, 201);

      const updated = await send(operator, "default", "/v1/tenants/acme", {
        title: "Acme",
        requests_per_minute: 600,
      });
      assert.equal(updated.status, 200, JSON.stringify(updated.body));
      assert.equal(updated.body.title, "Acme");
      assert.equal(updated.body.requests_per_minute, 600);
      assert.equal("accounts" in updated.body, false);

      const suspended = await send(operator, "default", "/v1/tenants/acme", {
        status: "suspended",
      });
      assert.equal(suspended.body.status, "suspended");
      const refused = await send(acme, "acme", "/v1/tenants/acme");
      assert.deepEqual([refused.status, refused.body.code], [403, "tenant_suspended"]);
      // The operator still reads it, and lifts the suspension.
      assert.equal((await send(operator, "default", "/v1/tenants/acme")).body.status, "suspended");
      await send(operator, "default", "/v1/tenants/acme", { status: "active" });
      assert.equal((await send(acme, "acme", "/v1/tenants/acme")).status, 200);

      // Re-binding: the old key is no longer the manager; the new one is.
      const next = controller();
      const rebound = await send(operator, "default", "/v1/tenants/acme", {
        inception: next.evidence.inceptionBase64,
      });
      assert.equal(rebound.body.aid, next.evidence.aid);
      assert.equal((await send(acme, "acme", "/v1/tenants/acme")).status, 401);
      assert.equal((await send(next, "acme", "/v1/tenants/acme")).status, 200);

      for (const patch of [{ status: "suspended" }, { inception: next.evidence.inceptionBase64 }]) {
        const bound = await send(operator, "default", "/v1/tenants/default", patch);
        assert.equal(bound.status, 400, JSON.stringify(patch));
      }
      for (
        const patch of [
          {},
          { name: "other" },
          { status: "gone" },
          { requests_per_minute: 0 },
          { accounts: [] },
        ]
      ) {
        const bad = await send(operator, "default", "/v1/tenants/acme", patch);
        assert.equal(bad.status, 400, JSON.stringify(patch));
      }
      const unknown = await send(operator, "default", "/v1/tenants/nobody", { title: "X" });
      assert.deepEqual([unknown.status, unknown.body.code], [404, "unknown_tenant"]);
    } finally {
      fixture.value.emails.close();
      await fixture.close();
    }
  },
});

Deno.test({
  ...TEST,
  name: "a tenant's usage read sums its month of counters and counts its accounts and agents",
  fn: async () => {
    const fixture = await world();
    try {
      const { sql, operator, send } = fixture.value;
      const acme = controller();
      await send(operator, "default", "/v1/tenants", {
        name: "acme",
        title: "Acme",
        inception: acme.evidence.inceptionBase64,
      });
      for (const lead of ["edge", "edge", "service"]) {
        const id = await seedAccount(sql, {
          email: `${crypto.randomUUID()}@example.test`,
          edge: validateEdgeEvidence(testEdge().wire),
        });
        await sql`UPDATE accounts SET tenant='acme', lead=${lead},
          capabilities=${lead === "edge" ? ["hold"] : ["issue"]} WHERE account_id=${id}`;
        await sql`INSERT INTO role_agents(role,account_id,agent_aid)
          VALUES('custody',${id},${"E" + crypto.randomUUID().replaceAll("-", "").padEnd(43, "A")})`;
      }
      const period = new Date().toISOString().slice(0, 7);
      assert.equal((await send(acme, "acme", "/v1/tenants/acme")).status, 200);
      const read = await send(acme, "acme", `/v1/tenants/acme/usage?period=${period}`);
      assert.equal(read.status, 200, JSON.stringify(read.body));
      assert.deepEqual(read.body, {
        tenant: "acme",
        period,
        // The tenant read and this one; each admitted request counts before it is routed.
        usage: { requests: 2, enroll: 0, rotate: 0, issue: 0, revoke: 0, request: 0, verify: 0 },
        accounts: { edge: 2, service: 1 },
        agents: { custody: 3, agent: 0 },
      });
      const operatorRead = await send(
        operator,
        "default",
        `/v1/tenants/acme/usage?period=${period}`,
      );
      assert.equal(operatorRead.status, 200);
      for (const query of ["", "?period=2026-13", "?period=2026-1"]) {
        const bad = await send(acme, "acme", `/v1/tenants/acme/usage${query}`);
        assert.equal(bad.status, 400, query);
      }
    } finally {
      fixture.value.emails.close();
      await fixture.close();
    }
  },
});

Deno.test({
  ...TEST,
  name: "a manager rotates its tenant's account by email, once per operation, and reads it",
  fn: async () => {
    const fixture = await world();
    try {
      const { sql, operator, send } = fixture.value;
      const acme = controller(), rival = controller();
      for (
        const [name, title, who] of [["acme", "Acme", acme], ["rival", "Rival", rival]] as const
      ) {
        await send(operator, "default", "/v1/tenants", {
          name,
          title,
          inception: who.evidence.inceptionBase64,
        });
      }
      const email = "holder@example.test";
      const account = await seedAccount(sql, {
        email,
        tenant: "acme",
        edge: validateEdgeEvidence(testEdge().wire),
      });
      const edge = validateEdgeEvidence(testEdge().wire).inceptionBase64;
      const operation_id = crypto.randomUUID(), path = "/v1/tenants/acme/rotations";
      const started = await send(acme, "acme", path, { email, edge, operation_id });
      assert.equal(started.status, 202, JSON.stringify(started.body));
      assert.deepEqual(started.body, {
        operation_id,
        state: "rotating",
        status_url: `${path}/${operation_id}`,
      });
      // Asked again: the same answer, and no second notice.
      const again = await send(acme, "acme", path, { email, edge, operation_id });
      assert.deepEqual([again.status, again.body], [202, started.body]);
      const notices = await sql`SELECT account_id FROM email_outbox WHERE kind='manager-rotation'`;
      assert.deepEqual(notices.map((n) => n.account_id), [account]);

      const read = await send(acme, "acme", `${path}/${operation_id}`);
      assert.equal(read.status, 200, JSON.stringify(read.body));
      assert.deepEqual(read.body, {
        operation_id,
        state: "rotating",
        step: "custodian",
        account: { id: account, email, aid: null },
        edge: { aid: validateEdgeEvidence(edge).aid, status: "pending" },
      });

      // Another rotation while this one is open; the operation id reused for another edge.
      const other = validateEdgeEvidence(testEdge().wire).inceptionBase64;
      for (const id of [crypto.randomUUID(), operation_id]) {
        const open = await send(acme, "acme", path, { email, edge: other, operation_id: id });
        assert.equal(open.status, 409, JSON.stringify(open.body));
      }
      const unknown = await send(acme, "acme", path, {
        email: "nobody@example.test",
        edge: other,
        operation_id: crypto.randomUUID(),
      });
      assert.deepEqual([unknown.status, unknown.body.code], [404, "no_account"]);
      // Another tenant's manager can neither name the account nor read the rotation.
      const named = await send(rival, "rival", "/v1/tenants/rival/rotations", {
        email,
        edge: other,
        operation_id: crypto.randomUUID(),
      });
      assert.deepEqual([named.status, named.body.code], [404, "no_account"]);
      assert.equal((await send(rival, "rival", `${path}/${operation_id}`)).status, 403);
      assert.equal(
        (await send(rival, "rival", `/v1/tenants/rival/rotations/${operation_id}`)).status,
        404,
      );

      await sql`UPDATE operations SET status='failed', step='settle', reason='timed out'
        WHERE id=${operation_id}`;
      const failed = await send(acme, "acme", `${path}/${operation_id}`);
      assert.deepEqual(
        [failed.body.state, failed.body.step, failed.body.reason],
        ["failed", "settle", "timed out"],
      );
    } finally {
      fixture.value.emails.close();
      await fixture.close();
    }
  },
});

Deno.test({
  ...TEST,
  name:
    "a manager enrolls an account by email and profile with no proof, once per operation, and retries a failed one",
  fn: async () => {
    const fixture = await world();
    try {
      const { sql, operator, send } = fixture.value;
      const acme = controller(), rival = controller();
      const issuer = "issuer@example.test";
      for (
        const [name, title, who] of [["acme", "Acme", acme], ["rival", "Rival", rival]] as const
      ) {
        await send(operator, "default", "/v1/tenants", {
          name,
          title,
          inception: who.evidence.inceptionBase64,
        });
      }
      // A signup grant for the holder's email, which a manager's enrollment does not read.
      const granted = await send(
        acme,
        "acme",
        `/v1/tenants/acme/signup-grants/holder@example.test`,
        { lead: "service", capabilities: ["issue"], display_name: "Issuer" },
        "PUT",
      );
      assert.equal(granted.status, 200, JSON.stringify(granted.body));
      const path = "/v1/tenants/acme/accounts", email = "holder@example.test";
      const edge = validateEdgeEvidence(testEdge().wire);
      const operation_id = crypto.randomUUID();
      const hold = { lead: "edge", capabilities: ["hold"] };
      const request = {
        email: "Holder@Example.test",
        edge: edge.inceptionBase64,
        operation_id,
        ...hold,
      };
      const started = await send(acme, "acme", path, request);
      assert.equal(started.status, 202, JSON.stringify(started.body));
      assert.deepEqual(started.body, {
        operation_id,
        state: "enrolling",
        status_url: `${path}/${operation_id}`,
      });
      // Asked again: the same answer, one account, and no email at all.
      const again = await send(acme, "acme", path, request);
      assert.deepEqual([again.status, again.body], [202, started.body]);
      const [account] = await sql`SELECT a.account_id, a.lead, a.capabilities, a.schemas,
          p.display_name, a.status, a.tenant, p.email
        FROM accounts a JOIN profiles p USING(account_id) WHERE p.email=${email}`;
      assert.deepEqual(
        [
          account.lead,
          account.capabilities,
          account.schemas,
          account.display_name,
          account.status,
          account.tenant,
        ],
        ["edge", ["hold"], null, null, "pending", "acme"],
      );
      assert.equal((await sql`SELECT 1 FROM email_outbox`).length, 0);
      assert.equal((await sql`SELECT 1 FROM signup_requests`).length, 0);

      const read = await send(acme, "acme", `${path}/${operation_id}`);
      assert.equal(read.status, 200, JSON.stringify(read.body));
      assert.deepEqual(read.body, {
        operation_id,
        state: "enrolling",
        step: "custodian",
        account: { id: account.account_id, email, aid: null },
        edge: { aid: edge.aid, status: "pending" },
      });

      // The profile the body states is the account's.
      const serviceAccount = await send(acme, "acme", path, {
        email: issuer,
        edge: validateEdgeEvidence(testEdge().wire).inceptionBase64,
        operation_id: crypto.randomUUID(),
        lead: "service",
        capabilities: ["issue"],
        display_name: "Issuer",
      });
      assert.equal(serviceAccount.status, 202, JSON.stringify(serviceAccount.body));
      const [profile] = await sql`SELECT a.lead, a.capabilities, a.schemas, p.display_name
        FROM accounts a JOIN profiles p USING(account_id) WHERE p.email=${issuer}`;
      assert.deepEqual({ ...profile }, {
        lead: "service",
        capabilities: ["issue"],
        schemas: null,
        display_name: "Issuer",
      });
      // A body without a profile, or with one the tenant may not store, enrolls nothing.
      for (
        const [why, extra, status, code] of [
          ["no profile", {}, 400, undefined],
          [
            "edge-led issuer",
            { lead: "edge", capabilities: ["issue"], display_name: "X" },
            400,
            "invalid_profile",
          ],
          ["unpinned schema", { ...hold, schemas: [membership.said] }, 400, "invalid_profile"],
          [
            "a participant's name",
            {
              lead: "service",
              capabilities: ["verify"],
              display_name: " issuer ",
            },
            409,
            "display_name_taken",
          ],
        ] as const
      ) {
        const answer = await send(acme, "acme", path, {
          email: "refused@example.test",
          edge: validateEdgeEvidence(testEdge().wire).inceptionBase64,
          operation_id: crypto.randomUUID(),
          ...extra,
        });
        assert.deepEqual([answer.status, answer.body.code], [status, code], why);
      }
      assert.equal(
        (await sql`SELECT 1 FROM profiles WHERE email='refused@example.test'`).length,
        0,
      );

      const refused = async (body: Record<string, unknown>, code?: string) => {
        const answer = await send(acme, "acme", path, body);
        assert.deepEqual(
          [answer.status, answer.body.code],
          [409, code],
          JSON.stringify(answer.body),
        );
      };
      const other = validateEdgeEvidence(testEdge().wire).inceptionBase64;
      // While it enrolls; the operation id reused for another edge; the edge key taken.
      await refused(
        { email, edge: other, operation_id: crypto.randomUUID(), ...hold },
        "enrolling",
      );
      await refused({ email, edge: other, operation_id, ...hold }, "operation_conflict");
      await refused({
        email: "else@example.test",
        edge: edge.inceptionBase64,
        operation_id: crypto.randomUUID(),
        ...hold,
      }, "edge_taken");
      // Another tenant's manager can neither name this tenant nor read the enrollment; its own
      // tenant may enroll the same email.
      assert.equal(
        (await send(rival, "rival", path, { ...request, operation_id: crypto.randomUUID() }))
          .status,
        403,
      );
      assert.equal((await send(rival, "rival", `${path}/${operation_id}`)).status, 403);
      assert.equal(
        (await send(rival, "rival", `/v1/tenants/rival/accounts/${operation_id}`)).status,
        404,
      );
      const elsewhere = await send(rival, "rival", "/v1/tenants/rival/accounts", {
        email,
        edge: other,
        operation_id: crypto.randomUUID(),
        ...hold,
      });
      assert.equal(elsewhere.status, 202, JSON.stringify(elsewhere.body));

      // It fails: the same operation is refused, a new one releases the failed account and
      // enrolls the email and the same edge key again as a new account.
      await sql`UPDATE operations SET status='failed', step='settle', reason='timed out'
        WHERE id=${operation_id}`;
      await refused(request, "enrollment_failed");
      const retry = crypto.randomUUID();
      const retried = await send(acme, "acme", path, { ...request, operation_id: retry });
      assert.equal(retried.status, 202, JSON.stringify(retried.body));
      const [renewed] =
        await sql`SELECT account_id FROM profiles WHERE tenant='acme' AND email=${email}`;
      assert.notEqual(renewed.account_id, account.account_id);
      const failed = await send(acme, "acme", `${path}/${operation_id}`);
      assert.deepEqual(failed.body, {
        operation_id,
        state: "failed",
        step: "settle",
        reason: "timed out",
        account: { id: account.account_id, email: null, aid: null },
        edge: { aid: edge.aid },
      });
      assert.equal((await send(acme, "acme", `${path}/${retry}`)).body.edge.status, "pending");
      // The released operation stays failed.
      await refused(request, "enrollment_failed");

      // Done: the email has an account, which a manager rotates instead.
      await sql`UPDATE operations SET status='done', step=NULL WHERE id=${retry}`;
      await sql`UPDATE accounts SET status='ready' WHERE account_id=${renewed.account_id}`;
      await refused(
        { email, edge: other, operation_id: crypto.randomUUID(), ...hold },
        "account_exists",
      );
    } finally {
      fixture.value.emails.close();
      await fixture.close();
    }
  },
});

Deno.test({
  ...TEST,
  name: "a manager pins schemas by OOBI or inline, once per SAID and name, and lists them",
  fn: async () => {
    const fixture = await world();
    // A schema issuer serving data OOBIs `/oobi/{said}`; under `/wrong/` the address schema
    // whatever the SAID, and one large body.
    const served = new Map([[ADDRESS, address.raw], [membership.said!, membership.raw]]);
    const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, (request) => {
      const { pathname } = new URL(request.url), said = pathname.split("/").at(-1)!;
      if (pathname.includes("/wrong/")) return new Response(address.raw as BodyInit);
      if (said === "large") return new Response(new Uint8Array(65 * 1024));
      const raw = served.get(said);
      return raw ? new Response(raw as BodyInit) : new Response("", { status: 404 });
    });
    const issuer = `http://127.0.0.1:${server.addr.port}/oobi`;
    try {
      const { operator, send } = fixture.value;
      const acme = controller();
      const registered = await send(operator, "default", "/v1/tenants", {
        name: "acme",
        title: "Acme",
        inception: acme.evidence.inceptionBase64,
      });
      assert.equal(registered.status, 201);
      const path = "/v1/tenants/acme/schemas";

      // By OOBI: fetched once, its SAID the OOBI's.
      const view = {
        said: ADDRESS,
        name: "address",
        title: "Address Credential (test)",
        fields: [
          "name",
          "mailingAddress.streetAddress",
          "mailingAddress.addressLocality",
          "mailingAddress.addressRegion",
          "mailingAddress.postalCode",
          "memberSince",
        ],
        oobi: `${ORIGIN}/v1/tenants/acme/oobi/${ADDRESS}`,
      };
      const byOobi = await send(acme, "acme", path, {
        name: "address",
        oobi: `${issuer}/${ADDRESS}`,
      });
      assert.deepEqual([byOobi.status, byOobi.body], [201, view]);
      const again = await send(acme, "acme", path, { name: "address", schema: address.sed });
      assert.deepEqual([again.status, again.body], [200, view]);

      // Inline, by the operator for another tenant.
      const inline = await send(operator, "default", path, {
        name: "membership",
        schema: membership.sed,
      });
      assert.equal(inline.status, 201, JSON.stringify(inline.body));
      assert.equal(inline.body.said, membership.said);

      // A name taken by another SAID, or a SAID pinned under another name: 409.
      for (
        const body of [
          { name: "address", schema: membership.sed },
          { name: "other", oobi: `${issuer}/${ADDRESS}` },
        ]
      ) {
        const taken = await send(acme, "acme", path, body);
        assert.deepEqual([taken.status, taken.body.code], [409, "schema_name_taken"], body.name);
      }

      // Bytes that are not the OOBI's SAID, an OOBI that fails, too big, not a schema: 400.
      for (
        const body of [
          { name: "mismatch", oobi: `${issuer}/wrong/${membership.said}` },
          { name: "missing", oobi: `${issuer}/${"E".padEnd(44, "Z")}` },
          { name: "large", oobi: `${issuer}/large` },
          { name: "edited", schema: { ...address.sed, title: "Edited" } },
          { name: "plain", schema: { type: "object" } },
        ]
      ) {
        const refused = await send(acme, "acme", path, body);
        assert.deepEqual([refused.status, refused.body.code], [400, "invalid_schema"], body.name);
      }
      const both = await send(acme, "acme", path, {
        name: "x",
        oobi: `${issuer}/${ADDRESS}`,
        schema: address.sed,
      });
      assert.equal(both.status, 400);

      const listed = await send(acme, "acme", path);
      assert.equal(listed.status, 200);
      assert.deepEqual(listed.body.schemas.map((s: { name: string }) => s.name), [
        "address",
        "membership",
      ]);
      // A manager pins and lists only its own tenant's schemas.
      const other = await send(acme, "acme", "/v1/tenants/default/schemas");
      assert.deepEqual([other.status, other.body.code], [403, "not_operator"]);
    } finally {
      await server.shutdown();
      fixture.value.emails.close();
      await fixture.close();
    }
  },
});

Deno.test({
  ...TEST,
  name:
    "a manager lists, puts and deletes its tenant's signup grants by email; the service refuses a profile it cannot run",
  fn: async () => {
    const fixture = await world();
    try {
      const { sql, operator, send } = fixture.value;
      const acme = controller(), rival = controller();
      for (
        const [name, title, who] of [["acme", "Acme", acme], ["rival", "Rival", rival]] as const
      ) {
        await send(operator, "default", "/v1/tenants", {
          name,
          title,
          inception: who.evidence.inceptionBase64,
        });
      }
      await send(acme, "acme", "/v1/tenants/acme/schemas", {
        name: "address",
        schema: address.sed,
      });
      const path = "/v1/tenants/acme/signup-grants";
      const put = (as: Controller, tenant: string, email: string, body: unknown) =>
        send(as, tenant, `/v1/tenants/${tenant}/signup-grants/${email}`, body, "PUT");

      assert.deepEqual((await send(acme, "acme", path)).body, { grants: [] });
      // The email is percent-decoded and canonical; a put replaces the email's grant.
      const issuer = {
        email: "issuer@example.test",
        lead: "service",
        capabilities: ["issue", "verify"],
        schemas: [ADDRESS],
        display_name: "Acme Issuer",
      };
      const first = await put(acme, "acme", "Issuer%40Example.test", {
        lead: "service",
        capabilities: ["verify"],
        display_name: "Acme Verifier",
      });
      assert.equal(first.status, 200, JSON.stringify(first.body));
      assert.deepEqual(first.body, {
        email: "issuer@example.test",
        lead: "service",
        capabilities: ["verify"],
        schemas: null,
        display_name: "Acme Verifier",
      });
      const { email: _, ...body } = issuer;
      const replaced = await put(acme, "acme", "issuer@example.test", body);
      assert.deepEqual([replaced.status, replaced.body], [200, issuer]);
      const holder = await put(acme, "acme", "holder@example.test", {
        lead: "edge",
        capabilities: ["hold"],
      });
      assert.equal(holder.status, 200, JSON.stringify(holder.body));
      assert.deepEqual((await send(acme, "acme", path)).body, {
        grants: [
          {
            email: "holder@example.test",
            lead: "edge",
            capabilities: ["hold"],
            schemas: null,
            display_name: null,
          },
          issuer,
        ],
      });

      // What the service cannot run: a capability the lead does not support, a repeated one, a
      // blank or missing display name for an issuer or verifier, a schema the tenant has not
      // pinned. And what is no profile at all.
      for (
        const [why, refused] of [
          ["edge-led issuer", { lead: "edge", capabilities: ["issue"], display_name: "X" }],
          ["service-led holder", { lead: "service", capabilities: ["hold"], display_name: "X" }],
          ["repeated", { lead: "service", capabilities: ["issue", "issue"], display_name: "X" }],
          ["blank name", { lead: "service", capabilities: ["issue"], display_name: "  " }],
          ["blank holder name", { lead: "edge", capabilities: ["hold"], display_name: "" }],
          ["no name", { lead: "service", capabilities: ["verify"] }],
          ["null name", { lead: "service", capabilities: ["verify"], display_name: null }],
          ["unpinned", {
            lead: "service",
            capabilities: ["issue"],
            display_name: "X",
            schemas: [membership.said],
          }],
          ["not a SAID", {
            lead: "service",
            capabilities: ["issue"],
            display_name: "X",
            schemas: ["all"],
          }],
          ["unknown lead", { lead: "custodian", capabilities: ["hold"] }],
          ["unknown capability", { lead: "edge", capabilities: ["issuer"] }],
          ["no lead", { capabilities: ["hold"] }],
          ["extra field", { lead: "edge", capabilities: ["hold"], name: "X" }],
        ] as const
      ) {
        const answer = await put(acme, "acme", "refused@example.test", refused);
        assert.equal(answer.status, 400, `${why}: ${JSON.stringify(answer.body)}`);
      }
      const bad = await put(acme, "acme", "not-an-email", { lead: "edge", capabilities: ["hold"] });
      assert.equal(bad.status, 400);
      assert.equal(
        await read(sql, (q) => q.tenants.signupGrant("acme", "refused@example.test")),
        undefined,
      );

      // A manager grants only within its own tenant; the operator within any.
      const hold = { lead: "edge", capabilities: ["hold"] };
      for (
        const answer of [
          await send(rival, "rival", path),
          await send(rival, "rival", `${path}/y@example.test`, hold, "PUT"),
          await send(rival, "rival", `${path}/issuer@example.test`, undefined, "DELETE"),
        ]
      ) assert.deepEqual([answer.status, answer.body.code], [403, "not_operator"]);
      const own = await put(rival, "rival", "y@example.test", hold);
      assert.equal(own.status, 200, JSON.stringify(own.body));
      assert.deepEqual(
        (await read(sql, (q) => q.tenants.signupGrants("rival"))).map((g) => g.email),
        [
          "y@example.test",
        ],
      );
      const operatorPut = await send(operator, "default", `${path}/ops@example.test`, hold, "PUT");
      assert.equal(operatorPut.status, 200, JSON.stringify(operatorPut.body));
      const unknown = await send(operator, "default", "/v1/tenants/nobody/signup-grants");
      assert.deepEqual([unknown.status, unknown.body.code], [404, "unknown_tenant"]);
      // The collection takes no put; a grant takes no post.
      assert.equal((await send(acme, "acme", path, {}, "PUT")).status, 404);
      assert.equal(
        (await send(acme, "acme", `${path}/issuer@example.test`, body)).status,
        404,
      );

      // A delete answers whether there was a grant, so a retry is safe.
      const deleted = await send(
        acme,
        "acme",
        `${path}/issuer%40example.test`,
        undefined,
        "DELETE",
      );
      assert.deepEqual([deleted.status, deleted.body], [200, {
        email: "issuer@example.test",
        deleted: true,
      }]);
      const twice = await send(acme, "acme", `${path}/issuer@example.test`, undefined, "DELETE");
      assert.deepEqual(twice.body, { email: "issuer@example.test", deleted: false });
      assert.deepEqual(
        (await send(acme, "acme", path)).body.grants.map((g: { email: string }) => g.email),
        ["holder@example.test", "ops@example.test"],
      );
    } finally {
      fixture.value.emails.close();
      await fixture.close();
    }
  },
});
