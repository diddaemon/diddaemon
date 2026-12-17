import { systemClock } from "../src/core/ports/clock.ts";
import { testEdge } from "./helpers/edge.ts";
import { validateEdgeEvidence } from "../src/client/edge-evidence.ts";
import { initializeTestSchema } from "./fixtures/schema.ts";
import { afterEach, beforeEach, describe, it } from "@std/testing/bdd";
import { openFixture } from "./fixtures/lifecycle.ts";
import { useTestSchema } from "./fixtures/database.ts";
import { joined } from "../src/core/effects.ts";
import { strict as assert } from "node:assert";

import { call, run, suspend } from "effection";
import { EmailOutbox } from "../src/email/outbox.ts";
import { PostgresDatabase } from "../src/adapters/postgres/gateway/database.ts";
import type { PublicEdge } from "../src/core/ports/accounts.ts";
import { Recoveries } from "../src/recovery/recoveries.ts";
import { Registrations } from "../src/registration/registrations.ts";
import { write } from "./helpers/unit-of-work.ts";
import type { EmailMessage, Mailer } from "../src/core/ports/mailer.ts";
/** Explicit test endpoint or database URL; validation below constrains its permitted use. */
const url = Deno.env.get("DIDDAEMON_TEST_DATABASE_URL");
if (!url || !new URL(url).pathname.endsWith("_test")) {
  throw new Error("isolated test database required");
}
describe("With an isolated SQL environment", () => {
  /** Acquire the environment for one case. The matching afterEach closes its owner, including failed setup. */
  function setUp() {
    return openFixture(function* () {
      const { sql, connect } = yield* useTestSchema("email_outbox", 4);
      yield* joined(async () => {
        await initializeTestSchema(sql);
      });
      return { sql, connect };
    });
  }
  let environment: Awaited<ReturnType<typeof setUp>> | undefined;
  beforeEach(async () => {
    environment = await setUp();
  });
  afterEach(async () => {
    await environment?.close();
    environment = undefined;
  });

  // Exercise the account boundary with explicit inputs, then distinguish accepted work from rejected or stale authority.
  it("email proofs and sealed requests commit atomically, retry unchanged after restart and expire", async () => {
    let { sql, connect } = environment!.value;

    let now = Date.now();
    const options = {
      key: crypto.getRandomValues(new Uint8Array(32)),
      origin: "http://localhost:8000",
      /** The scenario's clock, at `now`. */
      clock: { now: () => new Date(now) },
    };
    const messages: EmailMessage[] = [];
    const provider: Mailer = {
      /** Capture one emitted email or transport message for the scenario; no external recipient is contacted by this callback. */
      *send(message) {
        yield* call(() => messages.push(message));
      },
    };

    const id = crypto.randomUUID(), email = "email@example.test";
    await sql`INSERT INTO accounts(account_id,lead,capabilities,tenant) VALUES(${id},'edge','{hold}','default')`;
    await sql`UPDATE accounts SET status='ready' WHERE account_id=${id}`;
    await sql`INSERT INTO profiles(account_id,tenant,email) VALUES(${id},'default',${email})`;
    const edge = validateEdgeEvidence(testEdge().wire);
    /** The scenario's clock, at `now`, for the proofs the requests issue. */
    const clock = { now: () => new Date(now) };
    let outbox = new EmailOutbox(new PostgresDatabase(sql), options);
    /** Ask for a recovery email in a Unit of Work of its own, as the recovery route does. */
    const enqueueRecovery = (tenant: string, to: string, edge: PublicEdge, operationId: string) =>
      write(
        sql,
        (s) => new Recoveries(outbox, clock).request(s, tenant, to, edge, operationId),
      );
    /** Ask for a sign-up email in a Unit of Work of its own, as the sign-up route does. */
    const enqueueRegistration = (
      tenant: string,
      to: string,
      edge: PublicEdge,
      operationId: string,
    ) =>
      write(
        sql,
        (s) => new Registrations(outbox, clock).request(s, tenant, to, edge, operationId),
      );
    await sql.unsafe("ALTER TABLE email_outbox ADD CONSTRAINT reject_enqueue CHECK(false)");
    await assert.rejects(() => enqueueRecovery("default", email, edge, crypto.randomUUID()));
    assert.equal((await sql`SELECT count(*)::integer AS n FROM recovery_proofs`)[0].n, 0);
    await sql.unsafe("ALTER TABLE email_outbox DROP CONSTRAINT reject_enqueue");
    await enqueueRecovery("default", email, edge, crypto.randomUUID());
    assert.equal(messages.length, 0);
    // The process dies after the provider accepted the email and before it records that.
    await sql.unsafe(
      "ALTER TABLE email_outbox ADD CONSTRAINT reject_accept CHECK(state!='accepted')",
    );
    await assert.rejects(() => run(() => outbox.processOne(provider)));
    await sql.unsafe("ALTER TABLE email_outbox DROP CONSTRAINT reject_accept");
    assert.equal(messages.length, 1);
    const token = new URL(messages[0].url).searchParams.get("token")!;
    // The default tenant's link keeps the plain path and names no tenant.
    assert.equal(new URL(messages[0].url).pathname, "/recover");
    assert.equal(new URL(messages[0].url).searchParams.has("tenant"), false);
    const serialized = JSON.stringify(await sql`SELECT * FROM email_outbox`);
    assert.ok(!serialized.includes(token));
    assert.ok(!serialized.includes(messages[0].url));
    outbox.close();
    await sql.end();
    sql = connect({
      max: 4,
      /** Suppress expected PostgreSQL notices; SQL failures still reject. */
      onnotice() {},
    });
    const restarted = outbox = new EmailOutbox(new PostgresDatabase(sql), options);
    assert.equal(await run(() => restarted.processOne(provider)), false);
    now += 31000;
    assert.equal(await run(() => restarted.processOne(provider)), true);
    assert.deepEqual(messages[1], messages[0]);
    assert.equal((await sql`SELECT state FROM email_outbox`)[0].state, "accepted");
    await enqueueRecovery("default", email, edge, crypto.randomUUID());
    now += 900001;
    assert.equal(await run(() => restarted.processOne(provider)), false);
    assert.equal(messages.length, 2);
    assert.equal(
      (await sql`SELECT count(*)::integer AS n FROM email_outbox WHERE state='expired'`)[0].n,
      1,
    );
    await enqueueRecovery("default", email, edge, crypto.randomUUID());
    let attempts = 0;
    const unavailable: Mailer = {
      /** Inject the send failure when this callback is reached; the scenario specifies the expected rejection. */
      *send() {
        yield* call(() => {
          attempts++;
          throw new Error("provider unavailable");
        });
      },
    };
    for (let i = 0; i < 8; i++) {
      assert.equal(await run(() => restarted.processOne(unavailable)), true);
      if (i < 7) assert.equal(await run(() => restarted.processOne(unavailable)), false);
      now += 60001;
    }
    assert.equal(attempts, 8);
    assert.equal(await run(() => restarted.processOne(unavailable)), false);
    await enqueueRecovery("default", email, edge, crypto.randomUUID());
    // A proof already confirmed is not sent.
    await sql`UPDATE recovery_proofs SET rotation=${crypto.randomUUID()} WHERE rotation IS NULL`;
    assert.equal(await run(() => restarted.processOne(provider)), true);
    assert.equal(messages.length, 2);
    await enqueueRecovery("default", email, edge, crypto.randomUUID());
    await sql`UPDATE email_outbox SET envelope=jsonb_set(envelope,'{ciphertext}','"AAAA"') WHERE state='queued'`;
    assert.equal(await run(() => restarted.processOne(provider)), true);
    assert.equal(messages.length, 2);
    assert.equal(
      (await sql`SELECT count(*)::integer AS n FROM email_outbox WHERE last_error='invalid-envelope'`)[
        0
      ].n,
      1,
    );
    const signupEmail = "new-account@example.test";
    await sql.unsafe(
      "ALTER TABLE email_outbox ADD CONSTRAINT reject_enqueue CHECK(state!='queued')",
    );
    await assert.rejects(() =>
      enqueueRegistration("default", signupEmail, edge, crypto.randomUUID())
    );
    assert.equal((await sql`SELECT count(*)::integer AS n FROM signup_requests`)[0].n, 0);
    await sql.unsafe("ALTER TABLE email_outbox DROP CONSTRAINT reject_enqueue");
    await enqueueRegistration("default", signupEmail, edge, crypto.randomUUID());
    assert.equal(await run(() => restarted.processOne(provider)), true);
    assert.equal(messages.at(-1)!.kind, "verification");
    assert.equal(new URL(messages.at(-1)!.url).pathname, "/verify-email");
    // Another tenant's link carries its tenant in the path, never in the query.
    await sql`INSERT INTO tenants(name,title) VALUES('acme','Acme')`;
    await enqueueRegistration("acme", signupEmail, edge, crypto.randomUUID());
    assert.equal(await run(() => restarted.processOne(provider)), true);
    const tenantLink = new URL(messages.at(-1)!.url);
    assert.equal(tenantLink.pathname, "/t/acme/verify-email");
    assert.equal(tenantLink.searchParams.has("tenant"), false);
    await sql`UPDATE accounts SET status='ready' WHERE account_id=${id}`;
    await enqueueRecovery("default", email, edge, crypto.randomUUID());
    const winners = await Promise.all([
      run(() => outbox.processOne(provider)),
      run(() => restarted.processOne(provider)),
    ]);
    assert.deepEqual(winners.sort(), [false, true]);
    await enqueueRecovery("default", email, edge, crypto.randomUUID());
    let cancelled = false;
    assert.equal(
      await run(() =>
        outbox.processOne({
          /** Capture one emitted email or transport message for the scenario; no external recipient is contacted by this callback. */
          *send() {
            try {
              yield* suspend();
            } finally {
              cancelled = true;
            }
          },
        })
      ),
      true,
    );
    assert.equal(cancelled, true);
    assert.equal(
      (await sql`SELECT count(*)::integer AS n FROM email_outbox WHERE state='queued'`)[0].n,
      1,
    );
    outbox.close();
  });
  it("a manager's rotation notice names the tenant, is queued once per operation and is sent", async () => {
    const { sql } = environment!.value;
    const messages: EmailMessage[] = [];
    const provider: Mailer = {
      /** Capture one emitted email; no external recipient is contacted by this callback. */
      *send(message) {
        yield* call(() => messages.push(message));
      },
    };
    const id = crypto.randomUUID(), email = "holder@example.test";
    await sql`INSERT INTO accounts(account_id,lead,capabilities,tenant,status)
      VALUES(${id},'edge','{hold}','default','ready')`;
    await sql`INSERT INTO profiles(account_id,tenant,email) VALUES(${id},'default',${email})`;
    const outbox = new EmailOutbox(new PostgresDatabase(sql), {
      key: crypto.getRandomValues(new Uint8Array(32)),
      origin: "http://localhost:8000",
      clock: systemClock,
    });
    const operation = crypto.randomUUID();
    for (let i = 0; i < 2; i++) {
      await write(
        sql,
        async (s) =>
          outbox.recordManagerRotationNotice(s, (await s.accounts.byId(id))!, operation, "Acme"),
      );
    }
    assert.equal((await sql`SELECT count(*)::integer AS n FROM email_outbox`)[0].n, 1);
    assert.equal(await run(() => outbox.processOne(provider)), true);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].kind, "manager-rotation");
    assert.equal(messages[0].url, "http://localhost:8000/recover");
    assert.ok(
      JSON.parse(messages[0].requestBody!).text.startsWith("Acme is replacing the sign-in key"),
    );
    outbox.close();
  });
});
