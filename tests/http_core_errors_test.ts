/**
 * The HTTP answers to the core's typed errors at sign-up: a reused operation reference, and the
 * uniqueness races two verifications of one email, or of one edge key, can run into; and the
 * retry of a sign-up whose enrollment failed (14r). Each race is
 * ordered by a row the test holds uncommitted: both verifications pass their checks, then wait on
 * that row's unique key; the test sees both waiting (in `pg_stat_activity`) and rolls back, so one
 * inserts first and the other meets the database's unique constraint.
 */
import { publicUrls } from "../src/core/public-urls.ts";
import { strict as assert } from "node:assert";
import { type Clock, systemClock } from "../src/core/ports/clock.ts";
import { call, run } from "effection";
import type { Sql } from "postgres";
import { validateEdgeEvidence } from "../src/client/edge-evidence.ts";
import { EmailOutbox } from "../src/email/outbox.ts";
import type { EmailMessage } from "../src/core/ports/mailer.ts";
import { createApp } from "../src/adapters/http/app.ts";
import { signHttpRequest } from "../src/signing/http.ts";
import { PostgresDatabase } from "../src/adapters/postgres/gateway/database.ts";
import { useTestSchema } from "./fixtures/database.ts";
import { openFixture } from "./fixtures/lifecycle.ts";
import { initializeTestSchema } from "./fixtures/schema.ts";
import { testEdge } from "./helpers/edge.ts";

const ORIGIN = "http://127.0.0.1:8000";

type Edge = ReturnType<typeof testEdge>;
interface Reply {
  status: number;
  body: { message?: string; code?: string };
}

/** The app on a test schema whose connections carry `application` as their name. */
async function openApp(prefix: string, application: string, clock: Clock = systemClock) {
  const fixture = await openFixture(function* () {
    const { sql, connect } = yield* useTestSchema(prefix, 4);
    yield* call(() => initializeTestSchema(sql));
    const app = connect({ max: 4, connection: { application_name: application } });
    return { sql, app };
  });
  const { sql } = fixture.value;
  const db = new PostgresDatabase(fixture.value.app);
  const emails = new EmailOutbox(db, {
    key: new Uint8Array(32),
    origin: ORIGIN,
    clock,
  });
  const app = createApp({
    clock,
    urls: publicUrls(ORIGIN),
    db,
    emails,
  });

  /** One request signed as `edge` in the default tenant. */
  const send = async (edge: Edge, path: string, body: unknown): Promise<Reply> => {
    const evidence = validateEdgeEvidence(edge.wire);
    const request = await signHttpRequest(
      new Request(ORIGIN + path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      { signer: edge.signer, resource: evidence.aid, tenant: "default", maxBodyBytes: 16384 },
    );
    const response = await run(() => app(request));
    return { status: response.status, body: await response.json() };
  };

  /** Ask for a sign-up of `email` as `edge`; the emailed token. */
  const signUp = async (edge: Edge, email: string, operation_id = crypto.randomUUID()) => {
    const inception = validateEdgeEvidence(edge.wire).inceptionBase64;
    const asked = await send(edge, "/v1/auth/signup", { email, edge: inception, operation_id });
    assert.equal(asked.status, 202, JSON.stringify(asked.body));
    let delivered: EmailMessage | undefined;
    await run(() =>
      emails.processOne({
        *send(message) {
          delivered = message;
          yield* [];
        },
      })
    );
    const token = new URL(delivered!.url).searchParams.get("token")!;
    return { token, edge: inception, operation_id };
  };

  const close = async () => {
    emails.close();
    await fixture.close();
  };
  return { sql, send, signUp, close };
}

/** Resolve once `count` connections named `application` wait on a lock. */
async function waiting(sql: Sql, application: string, count: number) {
  // A request that fails before it reaches the lock must fail the test, not hang it.
  const giveUp = Date.now() + 30_000;
  while (true) {
    if (Date.now() > giveUp) {
      throw new Error(`Fewer than ${count} ${application} requests reached the lock`);
    }
    const [{ n }] = await sql`SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE application_name=${application} AND wait_event_type='Lock'`;
    if (n >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

/**
 * Run `requests` while the test holds `hold`'s rows uncommitted: each request waits on their
 * unique key once it has passed its checks. When all wait, the rows roll back and the requests
 * race for the key.
 */
async function race(
  sql: Sql,
  application: string,
  hold: (tx: Sql) => Promise<unknown>,
  requests: (() => Promise<Reply>)[],
): Promise<Reply[]> {
  let replies: Promise<Reply[]> | undefined;
  await sql.begin(async (tx) => {
    await hold(tx as unknown as Sql);
    replies = Promise.all(requests.map((request) => request()));
    await waiting(sql, application, requests.length);
    throw new Rollback();
  }).catch((error) => {
    if (!(error instanceof Rollback)) throw error;
  });
  return await replies!;
}

class Rollback extends Error {}

/** A pending account of `email` in the default tenant, with `edge` as its pending edge. */
async function holdAccount(tx: Sql, email: string, edge: Edge) {
  const evidence = validateEdgeEvidence(edge.wire), id = crypto.randomUUID();
  await tx`INSERT INTO accounts(account_id,lead,capabilities,tenant)
    VALUES(${id},'edge','{hold}','default')`;
  await tx`INSERT INTO profiles(account_id,tenant,email) VALUES(${id},'default',${email})`;
  await tx`INSERT INTO edge_associations(edge_aid,account_id,public_key,key_fingerprint,
    inception,status) VALUES(${evidence.aid},${id},${evidence.key},${evidence.keyFingerprint},
    ${evidence.inceptionBase64},'pending')`;
}

/** The statuses and codes of `replies`, sorted so the winner comes first. */
const outcomes = (replies: Reply[]) =>
  replies.map((r) => [r.status, r.body.code]).sort(([a], [b]) => Number(a) - Number(b));

Deno.test({
  sanitizeOps: false,
  sanitizeResources: false,
  name: "a sign-up operation reference reused with other values is refused 409 operation_conflict",
  fn: async () => {
    const { send, signUp, close } = await openApp("http_core_reuse", "core_reuse");
    try {
      const edge = testEdge(), inception = validateEdgeEvidence(edge.wire).inceptionBase64;
      const first = await signUp(edge, "first@example.test");
      const again = await send(edge, "/v1/auth/signup", {
        email: "first@example.test",
        edge: inception,
        operation_id: first.operation_id,
      });
      assert.equal(again.status, 202, "the same request again is accepted");
      const other = await send(edge, "/v1/auth/signup", {
        email: "other@example.test",
        edge: inception,
        operation_id: first.operation_id,
      });
      assert.deepEqual([other.status, other.body.code], [409, "operation_conflict"]);
    } finally {
      await close();
    }
  },
});

Deno.test({
  sanitizeOps: false,
  sanitizeResources: false,
  name: "two verifications of one email at once: the loser is refused 409 account_exists",
  fn: async () => {
    const application = "core_email_" + crypto.randomUUID().slice(0, 8);
    const { sql, send, signUp, close } = await openApp("http_core_email", application);
    try {
      const email = "race@example.test", one = testEdge(), two = testEdge();
      const proofs = [
        { edge: one, proof: await signUp(one, email) },
        { edge: two, proof: await signUp(two, email) },
      ];
      const replies = await race(
        sql,
        application,
        (tx) => holdAccount(tx, email, testEdge()),
        proofs.map(({ edge, proof }) => () => send(edge, "/v1/auth/verify-email", proof)),
      );
      assert.deepEqual(outcomes(replies), [[202, undefined], [409, "account_exists"]]);
    } finally {
      await close();
    }
  },
});

Deno.test({
  sanitizeOps: false,
  sanitizeResources: false,
  name: "two verifications of one edge key at once: the loser is refused 409 edge_taken",
  fn: async () => {
    const application = "core_edge_" + crypto.randomUUID().slice(0, 8);
    const { sql, send, signUp, close } = await openApp("http_core_edge", application);
    try {
      const edge = testEdge();
      const proofs = [
        await signUp(edge, "one@example.test"),
        await signUp(edge, "two@example.test"),
      ];
      const replies = await race(
        sql,
        application,
        (tx) => holdAccount(tx, "holder@example.test", edge),
        proofs.map((proof) => () => send(edge, "/v1/auth/verify-email", proof)),
      );
      assert.deepEqual(outcomes(replies), [[202, undefined], [409, "edge_taken"]]);
    } finally {
      await close();
    }
  },
});

/** The default tenant's one profile of `email`, if any: its account. */
const accountOf = async (sql: Sql, email: string) => {
  const rows = await sql<{ account_id: string }[]>`SELECT account_id FROM profiles
    WHERE tenant='default' AND email=${email}`;
  return rows.map((row) => row.account_id);
};

/** End the enrollment of `email`'s account as its deadline does. */
const failEnrollment = (sql: Sql, account: string) =>
  sql`UPDATE operations SET status='failed', step='settle', reason='Gave up: the deadline passed'
    WHERE account_id=${account} AND kind='enroll'`;

/** The enroll operations of the default tenant's accounts, by status. */
const enrollments = async (sql: Sql) => {
  const rows = await sql<{ status: string; n: number }[]>`SELECT i.status, count(*)::int AS n
    FROM operations i JOIN accounts a USING(account_id)
    WHERE i.kind='enroll' AND a.tenant='default' GROUP BY i.status ORDER BY i.status`;
  return rows.map((row) => [row.status, row.n]);
};

Deno.test({
  sanitizeOps: false,
  sanitizeResources: false,
  name:
    "a sign-up whose enrollment failed signs up again with a new edge key and a fresh proof; the old proof and operation are refused",
  fn: async () => {
    const { sql, send, signUp, close } = await openApp("http_retry", "retry");
    try {
      const email = "retry@example.test", first = testEdge(), second = testEdge();
      const old = await signUp(first, email);
      assert.equal((await send(first, "/v1/auth/verify-email", old)).status, 202);
      const [failed] = await accountOf(sql, email);
      await failEnrollment(sql, failed);

      // Before the retry, the failed enrollment's own verification answers as it always did.
      assert.equal((await send(first, "/v1/auth/verify-email", old)).status, 202);

      const fresh = await signUp(second, email);
      const verified = await send(second, "/v1/auth/verify-email", fresh);
      assert.equal(verified.status, 202, JSON.stringify(verified.body));

      // One live account holds the email; the failed one is released and kept, unchanged.
      const [live, ...others] = await accountOf(sql, email);
      assert.deepEqual(others, []);
      assert.notEqual(live, failed);
      assert.deepEqual(await enrollments(sql), [["failed", 1], ["open", 1]]);
      const [kept] = await sql`SELECT a.status, i.status AS enrollment, i.id
        FROM accounts a JOIN operations i USING(account_id) WHERE a.account_id=${failed}`;
      assert.deepEqual([kept.status, kept.enrollment], ["pending", "failed"]);
      const edges = await sql`SELECT account_id FROM edge_associations ORDER BY edge_aid`;
      assert.deepEqual(edges.map((row) => row.account_id), [live]);

      // The consumed proof and its operation prove nothing now, whichever half is replayed.
      const refused = async (as: typeof first, body: unknown, code: string) => {
        const answer = await send(as, "/v1/auth/verify-email", body);
        assert.deepEqual([answer.status, answer.body.code], [409, code], JSON.stringify(answer));
      };
      await refused(first, old, "proof_mismatch");
      await refused(second, { ...fresh, operation_id: old.operation_id }, "proof_mismatch");
      await refused(first, { ...old, operation_id: fresh.operation_id }, "proof_mismatch");
      // The old operation reference cannot ask for another edge's sign-up.
      const reused = await send(second, "/v1/auth/signup", {
        email,
        edge: fresh.edge,
        operation_id: old.operation_id,
      });
      assert.deepEqual([reused.status, reused.body.code], [409, "operation_conflict"]);
      // The new verification repeats to the same account, which stays the only one.
      assert.equal((await send(second, "/v1/auth/verify-email", fresh)).status, 202);
      assert.deepEqual(await accountOf(sql, email), [live]);
      assert.deepEqual(await enrollments(sql), [["failed", 1], ["open", 1]]);
    } finally {
      await close();
    }
  },
});

Deno.test({
  sanitizeOps: false,
  sanitizeResources: false,
  name: "an open or done enrollment is never released: sign-up answers enrolling or account_exists",
  fn: async () => {
    const { sql, send, signUp, close } = await openApp("http_no_release", "no_release");
    try {
      const email = "held@example.test", one = testEdge(), two = testEdge(), three = testEdge();
      // Three proofs issued while the email had no account.
      const proofs = [
        await signUp(one, email),
        await signUp(two, email),
        await signUp(three, email),
      ];
      assert.equal((await send(one, "/v1/auth/verify-email", proofs[0])).status, 202);
      const [account] = await accountOf(sql, email);

      const refused = async (as: typeof one, body: unknown, code: string) => {
        const answer = await send(as, "/v1/auth/verify-email", body);
        assert.deepEqual([answer.status, answer.body.code], [409, code], JSON.stringify(answer));
      };
      await refused(two, proofs[1], "enrolling");
      // A new sign-up of the email sends no proof while the enrollment runs.
      const before = await sql`SELECT count(*)::int AS n FROM signup_requests`;
      const asked = await send(two, "/v1/auth/signup", {
        email,
        edge: proofs[1].edge,
        operation_id: crypto.randomUUID(),
      });
      assert.equal(asked.status, 202);
      assert.deepEqual(await sql`SELECT count(*)::int AS n FROM signup_requests`, before);

      await sql`UPDATE operations SET status='done' WHERE account_id=${account}`;
      await sql`UPDATE accounts SET status='ready' WHERE account_id=${account}`;
      await refused(three, proofs[2], "account_exists");
      assert.equal(
        (await send(three, "/v1/auth/signup", {
          email,
          edge: proofs[2].edge,
          operation_id: crypto.randomUUID(),
        })).status,
        202,
      );
      assert.deepEqual(await sql`SELECT count(*)::int AS n FROM signup_requests`, before);
      assert.deepEqual(await accountOf(sql, email), [account]);
      assert.deepEqual(await enrollments(sql), [["done", 1]]);
    } finally {
      await close();
    }
  },
});

Deno.test({
  sanitizeOps: false,
  sanitizeResources: false,
  name:
    "two retries of a failed sign-up at once leave one live account; the loser is refused 409 account_exists",
  fn: async () => {
    const application = "retry_race_" + crypto.randomUUID().slice(0, 8);
    const { sql, send, signUp, close } = await openApp("http_retry_race", application);
    try {
      const email = "race-retry@example.test", first = testEdge();
      assert.equal(
        (await send(first, "/v1/auth/verify-email", await signUp(first, email))).status,
        202,
      );
      const [failed] = await accountOf(sql, email);
      await failEnrollment(sql, failed);
      const one = testEdge(), two = testEdge();
      const proofs = [{ edge: one, proof: await signUp(one, email) }, {
        edge: two,
        proof: await signUp(two, email),
      }];
      // Both verifications claim their proofs, then wait on the failed account's profile, which
      // the test holds; when both wait they race to release it.
      const replies = await race(
        sql,
        application,
        (tx) => tx`SELECT 1 FROM profiles WHERE tenant='default' AND email=${email} FOR UPDATE`,
        proofs.map(({ edge, proof }) => () => send(edge, "/v1/auth/verify-email", proof)),
      );
      assert.deepEqual(outcomes(replies), [[202, undefined], [409, "account_exists"]]);
      const [live, ...others] = await accountOf(sql, email);
      assert.deepEqual(others, []);
      assert.notEqual(live, failed);
      assert.deepEqual(await enrollments(sql), [["failed", 1], ["open", 1]]);
    } finally {
      await close();
    }
  },
});

Deno.test({
  sanitizeOps: false,
  sanitizeResources: false,
  name: "one retry's proof verified twice at once makes one account and answers both",
  fn: async () => {
    const application = "retry_same_" + crypto.randomUUID().slice(0, 8);
    const { sql, send, signUp, close } = await openApp("http_retry_same", application);
    try {
      const email = "same-retry@example.test", first = testEdge(), second = testEdge();
      assert.equal(
        (await send(first, "/v1/auth/verify-email", await signUp(first, email))).status,
        202,
      );
      const [failed] = await accountOf(sql, email);
      await failEnrollment(sql, failed);
      const proof = await signUp(second, email);
      const replies = await race(
        sql,
        application,
        (tx) =>
          tx`SELECT 1 FROM signup_requests WHERE operation_id=${proof.operation_id} FOR UPDATE`,
        [
          () => send(second, "/v1/auth/verify-email", proof),
          () => send(second, "/v1/auth/verify-email", proof),
        ],
      );
      assert.deepEqual(outcomes(replies), [[202, undefined], [202, undefined]]);
      const [live, ...others] = await accountOf(sql, email);
      assert.deepEqual(others, []);
      assert.notEqual(live, failed);
      assert.deepEqual(await enrollments(sql), [["failed", 1], ["open", 1]]);
    } finally {
      await close();
    }
  },
});

Deno.test({
  sanitizeOps: false,
  sanitizeResources: false,
  name: "the tenant's request limit still counts a retried sign-up",
  fn: async () => {
    // One fixed minute at a time: the test moves the clock to the next one itself.
    let at = 0;
    const clock = { now: () => new Date(at) };
    const { sql, send, signUp, close } = await openApp("http_retry_limit", "retry_limit", clock);
    try {
      await sql`UPDATE tenants SET requests_per_minute=2 WHERE name='default'`;
      const email = "limit@example.test", first = testEdge(), second = testEdge();
      // The minute's two requests: the sign-up and its verification.
      assert.equal(
        (await send(first, "/v1/auth/verify-email", await signUp(first, email))).status,
        202,
      );
      const [failed] = await accountOf(sql, email);
      await failEnrollment(sql, failed);
      // The next minute: the retry's sign-up is the first request and a repeat of it the second;
      // its verification is the third, past the tenant's limit.
      at = 60_000;
      const proof = await signUp(second, email);
      const spent = await send(second, "/v1/auth/signup", {
        email,
        edge: proof.edge,
        operation_id: proof.operation_id,
      });
      assert.equal(spent.status, 202);
      const limited = await send(second, "/v1/auth/verify-email", proof);
      assert.deepEqual([limited.status, limited.body.code], [429, "rate_limited"]);
      assert.deepEqual(await accountOf(sql, email), [failed], "the refused retry changed nothing");
      assert.deepEqual(await enrollments(sql), [["failed", 1]]);
      // The proof was not consumed by the refusal: the next minute it enrolls.
      at = 120_000;
      assert.equal((await send(second, "/v1/auth/verify-email", proof)).status, 202);
      assert.deepEqual(await enrollments(sql), [["failed", 1], ["open", 1]]);
    } finally {
      await close();
    }
  },
});
