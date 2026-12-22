/**
 * Reports: the gateway applies a role's report once and only above the `seq` it applied for
 * the operation, its deadline stage ends what no role ends, and a role's report stage sends with
 * no Unit of Work open. Memory engines; a `WatchedDatabase` stands where a network call would be.
 */
import { strict as assert } from "node:assert";
import { call, type Operation, run, scoped } from "effection";
import { InProcessGatewayReports } from "../src/adapters/in-process/gateway-reports.ts";
import {
  applyReport,
  failExpired,
  parseReport,
  readRoot,
  ReportRefused,
} from "../src/core/app/reports.ts";
import {
  type FactBody,
  GatewayRefused,
  type GatewayReports,
  type ReportAnswer,
  type ReportBody,
  type SentFact,
  type SentReport,
} from "../src/core/ports/gateway-reports.ts";
import type { RoleDatabase } from "../src/core/ports/role-stores.ts";
import { commit, unitOfWork } from "../src/core/ports/unit-of-work.ts";
import type { GatewayDatabase } from "../src/core/ports/gateway-stores.ts";
import { DEFAULT_SIGNUP_PROFILE } from "../src/account-profile.ts";
import type { EnrollOutcome, EnrollRequest, OperationKind } from "../src/kernel/operations.ts";
import { reportedResult } from "../src/kernel/stages/request.ts";
import { newAccount, publicEdge, viewIn, writeIn } from "./ports/harness.ts";
import { MemoryDatabase, MemoryRoleDatabase } from "./support/memory/database.ts";
import { steppedClock, WatchedDatabase } from "./support/watched.ts";
import { openOperation } from "../src/core/app/open-operation.ts";
import {
  putIfChanged,
  ReportsHealth,
  sendPending,
  UNSENT_REPORT_MS,
} from "../src/core/app/role-reports.ts";
import { healthResponse } from "../src/core/app/internal.ts";

const TENANT = "default";
const GRACE = 60_000;

/** An open operation of `kind` for a new account, due at `deadline`; its id and account. */
function* open(db: GatewayDatabase, kind: OperationKind, deadline: Date) {
  const account = yield* newAccount(db, TENANT);
  const id = crypto.randomUUID();
  yield* writeIn(db, (s) =>
    call(async () => {
      // A revocation names its issuance, which the unique index of the baseline holds to one.
      const payload = kind === "revoke"
        ? { issue: crypto.randomUUID() }
        : kind === "request"
        ? { request_id: "r1", schema: "Eschema" }
        : {};
      await s.operations.open({ id, kind, account, payload, deadline });
      await s.deliveries.enqueue({
        operation: id,
        role: "agent",
        body: {},
        notBefore: deadline,
      });
    }));
  return { id, account };
}

const ACCOUNT = "aaaaaaaa-0000-4000-8000-000000000001";
const caller = { slot: "agent", tenant: TENANT };
const progress = (extra: Partial<Extract<ReportBody, { type: "progress" }>> = {}): ReportBody => ({
  type: "progress",
  tenant: TENANT,
  ...extra,
});
const done: ReportBody = {
  type: "outcome",
  tenant: TENANT,
  status: "done",
  outcome: { registry: "Eregistry", credential: "Ecredential" },
};

function* read(db: GatewayDatabase, id: string) {
  return (yield* viewIn(db, (q) => call(() => q.operations.get(id))))!;
}

Deno.test("a progress report writes only what changed, and applies once per seq", async () => {
  await run(function* () {
    const db = new MemoryDatabase();
    const { id } = yield* open(db, "issue", new Date("2030-01-01T00:10:00.000Z"));
    const deadline = "2030-01-01T00:20:00.000Z";

    assert.equal(
      yield* applyReport({ db }, caller, id, {
        seq: 3,
        body: progress({ step: "registry", lastError: "waiting", outcome: { registry: "Er" } }),
      }),
      "applied",
    );
    let op = yield* read(db, id);
    assert.deepEqual(
      [op.step, op.last_error, op.outcome, op.agent_seq, op.status],
      ["registry", "waiting", { registry: "Er" }, 3, "open"],
    );

    // A later report holds the whole state: it replaces the error (here, none) and the settled
    // flag, and names a new deadline.
    yield* applyReport({ db }, caller, id, {
      seq: 4,
      body: progress({ step: "registry", outcome: { registry: "Er" }, deadline, settled: true }),
    });
    op = yield* read(db, id);
    assert.deepEqual(
      [op.step, op.last_error, op.deadline.toISOString(), op.settled, op.agent_seq],
      ["registry", null, deadline, true, 4],
    );

    // The same seq again, and an older one after a newer one, change nothing.
    for (const seq of [4, 3, 1]) {
      assert.equal(
        yield* applyReport({ db }, caller, id, {
          seq,
          body: progress({ step: "ignored", outcome: { registry: "other" } }),
        }),
        "stale",
      );
    }
    op = yield* read(db, id);
    assert.deepEqual([op.step, op.outcome, op.agent_seq], ["registry", { registry: "Er" }, 4]);

    // What a report leaves out is empty, not kept: the gateway holds the latest body.
    yield* applyReport({ db }, caller, id, { seq: 5, body: progress({ step: "publication" }) });
    op = yield* read(db, id);
    assert.deepEqual(
      [op.step, op.outcome, op.settled, op.deadline.toISOString()],
      ["publication", null, false, deadline],
    );
  });
});

Deno.test("the first terminal report wins, and every report after an end answers ended", async () => {
  await run(function* () {
    const db = new MemoryDatabase();
    const { id } = yield* open(db, "issue", new Date("2030-01-01T00:10:00.000Z"));
    yield* applyReport({ db }, caller, id, { seq: 1, body: progress({ lastError: "retrying" }) });

    assert.equal(yield* applyReport({ db }, caller, id, { seq: 2, body: done }), "applied");
    const ended = yield* read(db, id);
    assert.deepEqual(
      [ended.status, ended.outcome, ended.last_error, ended.agent_seq],
      ["done", done.outcome, null, 2],
    );
    assert.deepEqual(
      yield* viewIn(db, (q) => call(() => q.deliveries.of(id))),
      [],
      "the operation's deliveries went with it",
    );

    // A duplicate of the outcome, a later failure and a late progress report: all `ended`.
    const failure: ReportBody = { type: "outcome", tenant: TENANT, status: "failed", reason: "x" };
    for (const body of [done, failure, progress({ step: "late" })]) {
      assert.equal(yield* applyReport({ db }, caller, id, { seq: 9, body }), "ended");
    }
    const after = yield* read(db, id);
    assert.deepEqual([after.status, after.reason, after.step], ["done", null, null]);
  });
});

Deno.test("a failed outcome ends the operation with its reason", async () => {
  await run(function* () {
    const db = new MemoryDatabase();
    const { id } = yield* open(db, "revoke", new Date("2030-01-01T00:10:00.000Z"));
    const body: ReportBody = {
      type: "outcome",
      tenant: TENANT,
      status: "failed",
      reason: "No such issuance",
    };
    assert.equal(yield* applyReport({ db }, caller, id, { seq: 1, body }), "applied");
    const op = yield* read(db, id);
    assert.deepEqual([op.status, op.reason], ["failed", "No such issuance"]);
  });
});

/** The refusal `operation` throws; fails when it throws none. */
function* refusal(operation: Operation<unknown>): Operation<ReportRefused> {
  try {
    yield* operation;
  } catch (error) {
    assert.ok(error instanceof ReportRefused, String(error));
    return error;
  }
  throw new Error("expected a refusal");
}

Deno.test("a report is refused from a slot that may not make it, for another tenant's operation, or for none", async () => {
  await run(function* () {
    const db = new MemoryDatabase();
    const soon = new Date("2030-01-01T00:10:00.000Z");
    const issue = yield* open(db, "issue", soon);
    const report = { seq: 1, body: progress({ step: "x" }) };

    const refusals = [
      [
        yield* refusal(applyReport({ db }, { ...caller, slot: "custody" }, issue.id, report)),
        "forbidden",
      ],
      [
        yield* refusal(applyReport({ db }, { ...caller, slot: "registry" }, issue.id, report)),
        "forbidden",
      ],
      [
        yield* refusal(applyReport({ db }, { ...caller, tenant: "other" }, issue.id, {
          seq: 1,
          body: { ...report.body, tenant: "other" },
        })),
        "unknown",
      ],
      // The body names another tenant than the signature covers.
      [
        yield* refusal(applyReport({ db }, caller, issue.id, {
          seq: 1,
          body: { ...report.body, tenant: "other" },
        })),
        "forbidden",
      ],
      // An operation that does not exist, and a bad id.
      [yield* refusal(applyReport({ db }, caller, crypto.randomUUID(), report)), "unknown"],
      [yield* refusal(applyReport({ db }, caller, "not-a-uuid", report)), "unknown"],
    ] as const;
    for (const [error, expected] of refusals) assert.equal(error.refusal, expected, error.message);
    const op = yield* read(db, issue.id);
    assert.deepEqual([op.step, op.agent_seq], [null, 0], "nothing was written");
  });
});

Deno.test("a report that is not one of the two shapes is refused", () => {
  const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
  const good = { seq: 1, type: "progress", tenant: TENANT, step: "registry" };
  assert.deepEqual(parseReport(bytes(good)), { seq: 1, body: progress({ step: "registry" }) });
  assert.deepEqual(
    parseReport(bytes({ seq: 2, type: "outcome", tenant: TENANT, status: "failed", reason: "r" })),
    {
      seq: 2,
      body: { type: "outcome", tenant: TENANT, status: "failed", reason: "r" },
    },
  );
  const bad: unknown[] = [
    [],
    { ...good, seq: 0 },
    { ...good, seq: 1.5 },
    { ...good, seq: "1" },
    { ...good, tenant: "" },
    { ...good, type: "proposal" },
    { ...good, type: "proposal", outcome: { group: "Eg" } },
    { ...good, outcome: { service: { aid: "Es" } } },
    { ...good, step: 4 },
    { ...good, lastError: 4 },
    { ...good, deadline: "tomorrow" },
    { ...good, settled: "yes" },
    { ...good, outcome: "text" },
    { ...good, other: 1 },
    { seq: 1, type: "outcome", tenant: TENANT, status: "done" },
    { seq: 1, type: "outcome", tenant: TENANT, status: "done", outcome: {}, reason: "r" },
    { seq: 1, type: "outcome", tenant: TENANT, status: "failed", reason: "" },
    { seq: 1, type: "outcome", tenant: TENANT, status: "paused" },
  ];
  for (const value of bad) {
    assert.throws(() => parseReport(bytes(value)), ReportRefused, JSON.stringify(value));
  }
  assert.throws(() => parseReport(new TextEncoder().encode("{")), ReportRefused);
});

/** A verifier's decision as its role reports it. */
const decision = {
  status: "verified",
  reason: null,
  credentialState: "issued",
  credential: "Ecredential",
  issuer: "Eissuer",
  schema: "Eschema",
  attributes: { name: "A" },
  grant: "Egrant",
  presented: "AAAA",
} as const;

Deno.test("a request's ending report writes its verifier result once, in the Unit of Work that ends it", async () => {
  await run(function* () {
    const db = new MemoryDatabase();
    const { id, account } = yield* open(db, "request", new Date("2030-01-01T00:10:00.000Z"));
    const recorded = () => viewIn(db, (q) => call(() => q.verifierResults.get(account, "r1")));

    // The decision rides every report of the request, and waits there until the request ends.
    const decided = progress({ step: "presented", outcome: { apply: "Eapply", result: decision } });
    assert.equal(yield* applyReport({ db }, caller, id, { seq: 1, body: decided }), "applied");
    assert.equal(yield* recorded(), undefined, "not recorded before the request ends");

    const outcome: ReportBody = {
      type: "outcome",
      tenant: TENANT,
      status: "done",
      step: "presented",
      outcome: { apply: "Eapply", admit: "Eadmit", result: decision },
    };
    assert.equal(yield* applyReport({ db }, caller, id, { seq: 2, body: outcome }), "applied");
    assert.deepEqual(yield* recorded(), { credentialState: "issued" });
    const op = yield* read(db, id);
    assert.deepEqual(
      [op.status, op.outcome],
      ["done", { apply: "Eapply", admit: "Eadmit" }],
      "the decision is kept as its own record, not twice",
    );

    // A duplicate of the outcome records nothing more.
    assert.equal(yield* applyReport({ db }, caller, id, { seq: 2, body: outcome }), "ended");
    assert.deepEqual(yield* recorded(), { credentialState: "issued" });
    const other = yield* viewIn(db, (q) => call(() => q.verifierResults.get(account, "other")));
    assert.equal(other, undefined, "the request id is the operation's, not the report's");
  });
});

Deno.test("a request that fails with a rejected registry records its failed result", async () => {
  await run(function* () {
    const db = new MemoryDatabase();
    const { id, account } = yield* open(db, "request", new Date("2030-01-01T00:10:00.000Z"));
    const failed = {
      ...decision,
      status: "failed",
      reason: "The credential's registry is rejected: duplicity",
      credentialState: "unavailable",
    } as const;
    const body: ReportBody = {
      type: "outcome",
      tenant: TENANT,
      status: "failed",
      reason: failed.reason,
      outcome: { result: failed, rejection: failed.reason },
    };
    assert.equal(yield* applyReport({ db }, caller, id, { seq: 1, body }), "applied");
    assert.deepEqual(
      yield* viewIn(db, (q) => call(() => q.verifierResults.get(account, "r1"))),
      { credentialState: "unavailable" },
    );
    assert.equal((yield* read(db, id)).status, "failed");
    // A request the deadline stage ended carries no result: none is made up.
    const lapsed = yield* open(db, "request", new Date("2030-01-01T00:10:00.000Z"));
    const none: ReportBody = { type: "outcome", tenant: TENANT, status: "failed", reason: "late" };
    yield* applyReport({ db }, caller, lapsed.id, { seq: 1, body: none });
    assert.equal(
      yield* viewIn(db, (q) => call(() => q.verifierResults.get(lapsed.account, "r1"))),
      undefined,
    );
  });
});

Deno.test("a result that is not a verifier's decision is refused", () => {
  const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
  const report = (result: unknown) => ({
    seq: 1,
    type: "progress",
    tenant: TENANT,
    outcome: { result },
  });
  assert.deepEqual(
    parseReport(bytes(report(decision))).body,
    progress({ outcome: { result: decision } }),
  );
  for (
    const bad of [
      "text",
      { ...decision, status: "done" },
      { ...decision, attributes: "x" },
      { ...decision, presented: 4 },
      { ...decision, reason: 4 },
    ]
  ) {
    assert.throws(() => parseReport(bytes(report(bad))), ReportRefused, JSON.stringify(bad));
  }
});

Deno.test("a request's report whose decision breaks the verifier's rules is refused, and a done one needs a result", async () => {
  await run(function* () {
    const db = new MemoryDatabase();
    const { id, account } = yield* open(db, "request", new Date("2030-01-01T00:10:00.000Z"));
    const done = (outcome: object): ReportBody => ({
      type: "outcome",
      tenant: TENANT,
      status: "done",
      outcome,
    });
    const refused = [
      done({}),
      done({ result: { ...decision, credentialState: "revoked" } }),
      done({ result: { ...decision, schema: "Eother" } }),
      done({ result: { ...decision, reason: "why" } }),
      done({ result: { ...decision, status: "failed", reason: null } }),
    ];
    for (const body of refused) {
      const error = yield* refusal(applyReport({ db }, caller, id, { seq: 1, body }));
      assert.equal(error.refusal, "malformed", JSON.stringify(body));
    }
    const op = yield* read(db, id);
    assert.deepEqual([op.status, op.agent_seq], ["open", 0], "nothing was written");
    // A credential of another schema may read issued and still fail, with the schema it has.
    const wrong = { ...decision, status: "failed", reason: "wrong", schema: "Eother" } as const;
    assert.equal(
      yield* applyReport({ db }, caller, id, { seq: 1, body: done({ result: wrong }) }),
      "applied",
    );
    assert.deepEqual(
      yield* viewIn(db, (q) => call(() => q.verifierResults.get(account, "r1"))),
      { credentialState: "issued" },
    );
  });
});

Deno.test("the deadline stage gives a request it fails a failed result", async () => {
  await run(function* () {
    const clock = steppedClock();
    const db = new MemoryDatabase();
    const due = new Date(clock.now().getTime() + 1000);
    const bare = yield* open(db, "request", due);
    clock.advance(GRACE + 5000);
    assert.equal(yield* failExpired({ db, clock }, GRACE), 1);
    assert.equal((yield* read(db, bare.id)).status, "failed");
    assert.deepEqual(
      yield* viewIn(db, (q) => call(() => q.verifierResults.get(bare.account, "r1"))),
      { credentialState: "unavailable" },
    );
  });
});

Deno.test("a result too large to report is summarized, and the whole stays out of the report", () => {
  const big = {
    ...decision,
    attributes: { text: "x".repeat(20_000) },
    presented: "A".repeat(100_000),
  };
  const summary = reportedResult(big);
  assert.deepEqual(summary.attributes, {});
  assert.equal(summary.presented, "");
  assert.equal(summary.credential, big.credential);
  assert.ok(JSON.stringify(summary).length < 1024);
  const small = reportedResult(decision);
  assert.deepEqual(small, decision);
});

Deno.test("a report the gateway refuses is dropped and the next row is sent; a transport failure stops the pass", async () => {
  await run(function* () {
    const clock = steppedClock();
    const db = new MemoryRoleDatabase();
    const first = crypto.randomUUID(), second = crypto.randomUUID(), third = crypto.randomUUID();
    yield* put(db, first, progress({ step: "one" }));
    yield* put(db, second, progress({ step: "two" }));
    yield* put(db, third, progress({ step: "three" }));
    const logged: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => void logged.push(args.join(" "));
    let answered: number;
    const stub = gateway(() => 0, [new GatewayRefused("HTTP 413"), "applied", new Error("down")]);
    try {
      answered = yield* sendPending({ db, clock, reports: stub.reports });
    } finally {
      console.error = original;
    }
    assert.equal(answered, 1, "the row after the refused one was sent");
    assert.deepEqual(stub.sent.map((s) => s.operation), [first, second, third]);
    const rows = yield* viewIn(db, (q) =>
      call(async () => [
        await q.reports.get(first),
        await q.reports.get(second),
        await q.reports.get(third),
      ]));
    assert.equal(rows[0], undefined, "the refused row is dropped");
    assert.equal(rows[1]?.sentSeq, rows[1]?.seq);
    assert.equal(rows[2]?.attempts, 1, "a transport failure backs off");
    assert.equal(logged.filter((line) => line.includes("refused")).length, 1);
  });
});

Deno.test("the deadline stage fails an unsettled staged operation a grace past its deadline", async () => {
  await run(function* () {
    const clock = steppedClock();
    const db = new MemoryDatabase();
    const deadline = new Date(clock.now().getTime() + 10 * 60_000);
    const issue = yield* open(db, "issue", deadline);
    const revoke = yield* open(db, "revoke", deadline);
    const settled = yield* open(db, "revoke", deadline);
    const enroll = yield* open(db, "enroll", deadline);
    const rotate = yield* open(db, "rotate", deadline);
    yield* applyReport({ db }, caller, settled.id, { seq: 1, body: progress({ settled: true }) });

    // Past the deadline but inside the grace: nothing fails.
    clock.advance(10 * 60_000 + GRACE - 1);
    assert.equal(yield* failExpired({ db, clock }, GRACE), 0);
    assert.equal((yield* read(db, issue.id)).status, "open");

    clock.advance(2);
    assert.equal(yield* failExpired({ db, clock }, GRACE), 4);
    for (const { id } of [issue, revoke, enroll, rotate]) {
      const op = yield* read(db, id);
      assert.equal(op.status, "failed");
      assert.match(op.reason!, /deadline .* passed/);
      assert.deepEqual(yield* viewIn(db, (q) => call(() => q.deliveries.of(id))), []);
    }
    // A settled revocation is never failed.
    assert.equal((yield* read(db, settled.id)).status, "open");
    clock.advance(24 * 3_600_000);
    assert.equal(yield* failExpired({ db, clock }, GRACE), 0, "failed once, and settled stays");

    // A report arriving after the stage failed the operation is answered `ended`, and changes
    // nothing.
    assert.equal(yield* applyReport({ db }, caller, issue.id, { seq: 5, body: done }), "ended");
    const late = yield* read(db, issue.id);
    assert.deepEqual([late.status, late.outcome], ["failed", null]);
  });
});

/** A gateway whose answers a test scripts, recording the Units of Work open at each send. */
function gateway(open: () => number, answers: (ReportAnswer | Error)[]) {
  const sent: { seq: number; operation: string; open: number }[] = [];
  const facts: { account: string; body: FactBody; open: number }[] = [];
  const reports: GatewayReports = {
    // deno-lint-ignore require-yield
    *send(report: SentReport) {
      sent.push({ seq: report.seq, operation: report.operation, open: open() });
      const answer = answers.shift() ?? "applied";
      if (answer instanceof Error) throw answer;
      return answer;
    },
    // deno-lint-ignore require-yield
    *sendFact(fact: SentFact) {
      facts.push({ account: fact.account, body: fact.body, open: open() });
      const answer = answers.shift() ?? "applied";
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
  return { reports, sent, facts };
}

/** Write `body` as the report of `subject` in the role's store; the `seq` it took. */
function put(db: RoleDatabase, subject: string, body: ReportBody) {
  return writeIn(db, (s) =>
    call(async () =>
      (await s.reports.put({
        subject,
        account: "aaaaaaaa-0000-4000-8000-000000000001",
        body,
        terminal: body.type === "outcome",
      }, steppedClock().now())).seq
    ));
}

Deno.test("a report of an operation the gateway does not know is dropped, not sent again", async () => {
  await run(function* () {
    const clock = steppedClock();
    const roleDb = new MemoryRoleDatabase();
    const reports = new InProcessGatewayReports(new MemoryDatabase(), "agent");
    const unknown = crypto.randomUUID();
    yield* put(roleDb, unknown, progress({ step: "registry" }));

    assert.equal(yield* sendPending({ db: roleDb, clock, reports }), 0);
    assert.equal(yield* viewIn(roleDb, (q) => call(() => q.reports.get(unknown))), undefined);
  });
});

Deno.test("the role sends a report with no Unit of Work open, marks it sent and drops an outcome once the gateway has it", async () => {
  await run(function* () {
    const clock = steppedClock();
    const db = new WatchedDatabase(new MemoryRoleDatabase());
    const { reports, sent } = gateway(() => db.open, []);
    const [waiting, finished] = [crypto.randomUUID(), crypto.randomUUID()];
    const p = yield* put(db, waiting, progress({ step: "registry" }));
    const o = yield* put(db, finished, done);

    assert.equal(yield* sendPending({ db, clock, reports }), 2);

    assert.deepEqual(sent.map((s) => [s.seq, s.open]), [[p, 0], [o, 0]]);
    const kept = yield* viewIn(db, (q) => call(() => q.reports.get(waiting)));
    assert.equal(kept!.sentSeq, p, "a progress report stays, marked sent");
    assert.equal(yield* viewIn(db, (q) => call(() => q.reports.get(finished))), undefined);
    // Nothing pending: nothing is sent again.
    assert.equal(yield* sendPending({ db, clock, reports }), 0);
    assert.equal(sent.length, 2);
  });
});

Deno.test("a failed send keeps the report and backs off; a restart sends a report written and not sent", async () => {
  await run(function* () {
    const clock = steppedClock();
    const db = new MemoryRoleDatabase();
    const subject = crypto.randomUUID();
    const seq = yield* put(db, subject, progress({ step: "registry" }));

    const down = gateway(() => 0, [new Error("The gateway answered HTTP 503")]);
    assert.equal(yield* sendPending({ db, clock, reports: down.reports }), 0);
    const failed = yield* viewIn(db, (q) => call(() => q.reports.get(subject)));
    assert.deepEqual([failed!.attempts, failed!.sentSeq], [1, 0]);
    assert.ok(failed!.notBefore! > clock.now());
    assert.equal(yield* sendPending({ db, clock, reports: down.reports }), 0, "not due yet");
    assert.equal(down.sent.length, 1);

    // The role restarts: a new stage over the same store sends it once it is due.
    clock.advance(1_000);
    const up = gateway(() => 0, []);
    assert.equal(yield* sendPending({ db, clock, reports: up.reports }), 1);
    assert.deepEqual(up.sent.map((s) => s.seq), [seq]);
  });
});

Deno.test("a report applied but not marked sent is sent again and the gateway drops it by seq", async () => {
  await run(function* () {
    const clock = steppedClock();
    const gatewayDb = new MemoryDatabase();
    const roleDb = new MemoryRoleDatabase();
    const { id } = yield* open(gatewayDb, "issue", new Date("2030-01-01T00:10:00.000Z"));
    const seq = yield* put(roleDb, id, progress({ step: "registry" }));
    const reports = new InProcessGatewayReports(gatewayDb, "agent");

    // The gateway applied it, and the role crashed before it wrote `sent`: the same report goes
    // again, and the gateway answers `stale` and writes nothing.
    yield* applyReport({ db: gatewayDb }, caller, id, {
      seq,
      body: progress({ step: "registry" }),
    });
    const applied = yield* read(gatewayDb, id);
    assert.equal(yield* sendPending({ db: roleDb, clock, reports }), 1);
    assert.deepEqual(yield* read(gatewayDb, id), applied);
    const row = yield* viewIn(roleDb, (q) => call(() => q.reports.get(id)));
    assert.equal(row!.sentSeq, seq);

    // The outcome travels the same way, through the in-process adapters, and the row is gone.
    yield* put(roleDb, id, done);
    assert.equal(yield* sendPending({ db: roleDb, clock, reports }), 1);
    assert.equal((yield* read(gatewayDb, id)).status, "done");
    assert.equal(yield* viewIn(roleDb, (q) => call(() => q.reports.get(id))), undefined);
  });
});

Deno.test("a report for an ended operation is dropped by the role, progress included", async () => {
  await run(function* () {
    const clock = steppedClock();
    const roleDb = new MemoryRoleDatabase();
    const subject = crypto.randomUUID();
    yield* put(roleDb, subject, progress({ step: "publication" }));
    const { reports } = gateway(() => 0, ["ended"]);
    assert.equal(yield* sendPending({ db: roleDb, clock, reports }), 1);
    assert.equal(yield* viewIn(roleDb, (q) => call(() => q.reports.get(subject))), undefined);
  });
});

/**
 * A role's map holding `ACCOUNT`'s agent and the open enrollment `subject` of it, with `body`
 * reported for it.
 */
function* enrollmentReported(db: RoleDatabase, subject: string, body: ReportBody) {
  yield* writeIn(db, (s) =>
    call(async () => {
      await s.agents.register(ACCOUNT, TENANT, "B" + "a".repeat(43));
      await s.inbox.accept({
        operation: subject,
        kind: "enroll",
        account: ACCOUNT,
        tenant: TENANT,
        payload: {},
        deadline: new Date("2030-01-01T00:10:00.000Z"),
      });
    }));
  yield* put(db, subject, body);
}

const awaiting = (db: RoleDatabase) =>
  viewIn(db, (q) => call(() => q.agents.awaitingAuthorization()));

Deno.test("an enrollment the agent finished keeps its agent when the gateway already ended it", async () => {
  await run(function* () {
    // Custody's report ended the enrollment first: the agent's own `done` is answered `ended`.
    const clock = steppedClock();
    const db = new MemoryRoleDatabase();
    const subject = crypto.randomUUID();
    yield* enrollmentReported(db, subject, done);
    const { reports } = gateway(() => 0, ["ended"]);
    assert.equal(yield* sendPending({ db, clock, reports }), 1);
    assert.deepEqual(
      (yield* awaiting(db)).map((agent) => agent.account),
      [ACCOUNT],
      "its agent still waits for the edge's authorization",
    );
  });
});

Deno.test("an enrollment the gateway ended while the agent still worked abandons its agent", async () => {
  await run(function* () {
    const clock = steppedClock();
    const db = new MemoryRoleDatabase();
    const subject = crypto.randomUUID();
    yield* enrollmentReported(db, subject, progress({ step: "author" }));
    const { reports } = gateway(() => 0, ["ended"]);
    assert.equal(yield* sendPending({ db, clock, reports }), 1);
    assert.deepEqual(yield* awaiting(db), []);
    const item = yield* viewIn(db, (q) => call(() => q.inbox.get(subject)));
    assert.ok(item?.endedAt, "the role dropped the enrollment's work");
  });
});

Deno.test("two reports applied in either order end in the newer one", async () => {
  await run(function* () {
    const db = new MemoryDatabase();
    const { id } = yield* open(db, "issue", new Date("2030-01-01T00:10:00.000Z"));
    const reports = [
      { seq: 2, body: progress({ step: "publication" }) },
      { seq: 1, body: progress({ step: "registry" }) },
    ];
    const answers: ReportAnswer[] = [];
    for (const report of reports) answers.push(yield* applyReport({ db }, caller, id, report));
    assert.deepEqual(answers, ["applied", "stale"]);
    assert.equal((yield* read(db, id)).step, "publication");
    // No leftover Unit of Work from the rollbacks of the stale answers.
    yield* scoped(function* () {
      const s = yield* unitOfWork(db);
      yield* commit(s);
    });
  });
});

Deno.test("an unsent settled report replaced by a later one still delivers settled and the outcome", async () => {
  await run(function* () {
    const clock = steppedClock();
    const gatewayDb = new MemoryDatabase();
    const roleDb = new MemoryRoleDatabase();
    const { id } = yield* open(gatewayDb, "revoke", new Date("2030-01-01T00:10:00.000Z"));
    const outcome = { registry: "Er", credential: "Ec" };
    const settled = progress({ step: "publication", settled: true, outcome });
    const later = progress({ step: "awaitingRegistrar", settled: true, outcome, lastError: "503" });
    const write = (body: ReportBody) =>
      writeIn(
        roleDb,
        (s) =>
          putIfChanged(s, { subject: id, account: ACCOUNT, body, terminal: false }, clock.now()),
      );

    assert.equal(yield* write(settled), true);
    assert.equal(yield* write(settled), false, "the same state is not a new report");
    // The role writes the later state before the first was sent: the first is gone.
    assert.equal(yield* write(later), true);
    const reports = new InProcessGatewayReports(gatewayDb, "agent");
    assert.equal(yield* sendPending({ db: roleDb, clock, reports }), 1);

    const op = yield* read(gatewayDb, id);
    assert.deepEqual(
      [op.settled, op.step, op.outcome, op.last_error],
      [true, "awaitingRegistrar", outcome, "503"],
    );
    // So the deadline stage, a grace past, fails nothing.
    clock.advance(24 * 3_600_000);
    assert.equal(yield* failExpired({ db: gatewayDb, clock }, GRACE), 0);
  });
});

Deno.test("a report that settles the operation after the deadline stage read it keeps it open", async () => {
  await run(function* () {
    const clock = steppedClock();
    const db = new MemoryDatabase();
    const deadline = new Date(clock.now().getTime() + 60_000);
    const issue = yield* open(db, "issue", deadline);
    const moved = yield* open(db, "issue", deadline);
    clock.advance(60_000 + GRACE + 1);

    // The stage's list is read; then reports settle one operation and move the other's deadline.
    const racing: GatewayDatabase = {
      write: () => db.write(),
      *view() {
        const q = yield* db.view();
        const operations = {
          expired: async (cutoff: Date) => {
            const list = await q.operations.expired(cutoff);
            await run(function* () {
              yield* applyReport({ db }, caller, issue.id, {
                seq: 1,
                body: progress({ settled: true }),
              });
              yield* applyReport({ db }, caller, moved.id, {
                seq: 1,
                body: progress({
                  deadline: new Date(clock.now().getTime() + 600_000).toISOString(),
                }),
              });
            });
            return list;
          },
        };
        return { ...q, operations } as unknown as typeof q;
      },
    };
    assert.equal(yield* failExpired({ db: racing, clock }, GRACE), 0);
    assert.equal((yield* read(db, issue.id)).status, "open");
    assert.equal((yield* read(db, moved.id)).status, "open");
  });
});

Deno.test("a terminal report answered stale is dropped with an error naming its operation", async () => {
  await run(function* () {
    const clock = steppedClock();
    const roleDb = new MemoryRoleDatabase();
    const subject = crypto.randomUUID();
    yield* put(roleDb, subject, done);
    const { reports } = gateway(() => 0, ["stale"]);
    const logged: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => void logged.push(args.join(" "));
    try {
      yield* sendPending({ db: roleDb, clock, reports });
    } finally {
      console.error = original;
    }
    assert.equal(logged.filter((line) => line.includes(subject)).length, 1);
    assert.equal(yield* viewIn(roleDb, (q) => call(() => q.reports.get(subject))), undefined);
  });
});

Deno.test("after one failed send the rest of the reports back off without a send", async () => {
  await run(function* () {
    const clock = steppedClock();
    const roleDb = new MemoryRoleDatabase();
    const subjects = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
    for (const subject of subjects) yield* put(roleDb, subject, progress({ step: "x" }));
    const down = gateway(() => 0, [new Error("The gateway answered HTTP 503")]);
    assert.equal(yield* sendPending({ db: roleDb, clock, reports: down.reports }), 0);
    assert.equal(down.sent.length, 1, "one attempt, not three");
    for (const subject of subjects) {
      const row = yield* viewIn(roleDb, (q) => call(() => q.reports.get(subject)));
      assert.equal(row!.attempts, 1);
    }
  });
});

/** An enrollment of a new account led by `lead`, opened as the sign-up writes it; its ids. */
function* enrolling(db: GatewayDatabase, lead: "edge" | "service") {
  const edge = publicEdge();
  const account = crypto.randomUUID();
  const id = crypto.randomUUID();
  const profile = lead === "edge" ? DEFAULT_SIGNUP_PROFILE : {
    ...DEFAULT_SIGNUP_PROFILE,
    lead,
    capabilities: ["issue" as const],
    displayName: "Issuer",
  };
  yield* writeIn(db, (s) =>
    call(async () => {
      await s.accounts.create({
        id: account,
        tenant: TENANT,
        email: `${id}@example.test`,
        profile,
        edge,
      });
      await openOperation(s, {
        id,
        kind: "enroll",
        account,
        payload: { edge_aid: edge.aid, edge: edge.inceptionBase64 },
        deadline: new Date("2030-01-01T00:10:00.000Z"),
      });
    }));
  return { id, account, edge };
}

const GROUP = "E" + "G".repeat(43);
const INCEPTION = "E" + "I".repeat(43);

/** The root custody proposes for `edge`'s account: its members in key order with introductions. */
function proposed(lead: "edge" | "service", edgeAid: string): EnrollOutcome {
  const members: EnrollOutcome["members"] = [
    ...(lead === "service"
      ? [{ role: "service" as const, aid: "E" + "S".repeat(43), introduction: "c2VydmljZQ" }]
      : []),
    { role: "edge", aid: edgeAid, introduction: null },
    { role: "custodian", aid: "E" + "C".repeat(43), introduction: "Y3VzdG9keQ" },
  ];
  return { group: GROUP, inception: INCEPTION, members };
}

const custody = { slot: "custody", tenant: TENANT };
const introduced = progress({
  step: "service",
  outcome: { service: { aid: "E" + "S".repeat(43), introduction: "c2VydmljZQ" } },
});

Deno.test("an edge-led enrollment goes to custody, which proposes the root and joins it", async () => {
  await run(function* () {
    const db = new MemoryDatabase();
    const { id, account, edge } = yield* enrolling(db, "edge");
    const request = (yield* viewIn(db, (q) => call(() => q.deliveries.of(id)))).map((d) => d.role);
    assert.deepEqual(
      request,
      ["custody"],
      "no agent delivery: the edge makes the root's inception",
    );

    // The proposal records the root and its members for the pairing read; the account is pending.
    const outcome = proposed("edge", edge.aid);
    const proposal: ReportBody = {
      type: "proposal",
      tenant: TENANT,
      step: "custodian",
      outcome,
    };
    assert.equal(yield* applyReport({ db }, custody, id, { seq: 1, body: proposal }), "applied");
    let op = yield* read(db, id);
    assert.deepEqual([op.status, op.step, op.custody_seq, op.agent_seq], [
      "open",
      "custodian",
      1,
      0,
    ]);
    assert.deepEqual(op.outcome, { group: GROUP, inception: INCEPTION }, "no members on the row");
    let held = yield* viewIn(db, (q) => call(() => q.accounts.byId(account)));
    assert.deepEqual([held?.aid, held?.status], [GROUP, "pending"]);
    assert.deepEqual(
      yield* viewIn(db, (q) => call(() => q.accounts.members(account))),
      outcome.members,
    );

    // A report repeated, or an older one: nothing is written again.
    assert.equal(yield* applyReport({ db }, custody, id, { seq: 1, body: proposal }), "stale");
    assert.equal(
      yield* applyReport({ db }, custody, id, {
        seq: 1,
        body: { ...proposal, outcome: { ...outcome, group: "E" + "X".repeat(43) } },
      }),
      "stale",
    );
    held = yield* viewIn(db, (q) => call(() => q.accounts.byId(account)));
    assert.equal(held?.aid, GROUP);

    // Custody's join ends it: the account is ready at the inception and the edge active.
    const joined: ReportBody = {
      type: "outcome",
      tenant: TENANT,
      status: "done",
      step: "done",
      outcome: { ...outcome, group_kel: "S0VM" },
    };
    assert.equal(yield* applyReport({ db }, custody, id, { seq: 2, body: joined }), "applied");
    op = yield* read(db, id);
    assert.deepEqual([op.status, op.step, op.outcome], [
      "done",
      "done",
      { group: GROUP, inception: INCEPTION, group_kel: "S0VM" },
    ]);
    held = yield* viewIn(db, (q) => call(() => q.accounts.byId(account)));
    assert.deepEqual([held?.status, held?.head], ["ready", INCEPTION]);
    assert.equal(
      (yield* viewIn(db, (q) => call(() => q.accounts.edge(edge.aid))))?.association.status,
      "active",
    );
    // Whatever arrives after the end answers `ended` and writes nothing.
    for (const body of [proposal, joined]) {
      assert.equal(yield* applyReport({ db }, custody, id, { seq: 9, body }), "ended");
    }
  });
});

Deno.test("a service-led enrollment goes to the agent first, which hands custody its request", async () => {
  await run(function* () {
    const db = new MemoryDatabase();
    const { id, edge } = yield* enrolling(db, "service");
    const owed = () => viewIn(db, (q) => call(() => q.deliveries.of(id)));
    assert.deepEqual((yield* owed()).map((d) => d.role), ["agent"]);
    const first = (yield* owed())[0].body as { payload: EnrollRequest };
    assert.deepEqual([first.payload.lead, first.payload.service], ["service", undefined]);

    // The agent's introduction of its service signer becomes custody's request.
    const agent = { slot: "agent", tenant: TENANT };
    assert.equal(yield* applyReport({ db }, agent, id, { seq: 1, body: introduced }), "applied");
    const roles = (yield* owed()).map((d) => d.role).sort();
    assert.deepEqual(roles, ["agent", "custody"]);
    const request = (yield* owed()).find((d) => d.role === "custody")!.body as {
      operation: string;
      kind: string;
      payload: EnrollRequest;
    };
    assert.deepEqual([request.operation, request.kind], [id, "enroll"]);
    assert.deepEqual(request.payload.service, {
      aid: "E" + "S".repeat(43),
      introduction: "c2VydmljZQ",
    });
    assert.equal(request.payload.edge_aid, edge.aid);
    assert.deepEqual(
      (yield* read(db, id)).outcome,
      { service: { aid: "E" + "S".repeat(43) } },
      "only the signer's AID is kept, to hold custody's root to it",
    );

    // A repeat of the introduction (the same seq) writes nothing, and once custody has reported
    // none is passed on again.
    assert.equal(yield* applyReport({ db }, agent, id, { seq: 1, body: introduced }), "stale");
    yield* applyReport({ db }, custody, id, {
      seq: 1,
      body: {
        type: "proposal",
        tenant: TENANT,
        step: "custodian",
        outcome: proposed("service", edge.aid),
      },
    });
    yield* writeIn(db, (s) => call(() => s.deliveries.delivered(id, "custody")));
    yield* applyReport({ db }, agent, id, { seq: 2, body: introduced });
    assert.deepEqual((yield* owed()).map((d) => d.role), ["agent"]);

    // The agent's own `done` says it authored; only custody's join ends the enrollment.
    const authored: ReportBody = {
      type: "outcome",
      tenant: TENANT,
      status: "done",
      step: "author",
      outcome: { service: { aid: "E" + "S".repeat(43), introduction: "c2VydmljZQ" } },
    };
    assert.equal(yield* applyReport({ db }, agent, id, { seq: 3, body: authored }), "applied");
    const op = yield* read(db, id);
    assert.deepEqual([op.status, op.step, op.agent_seq, op.custody_seq], ["open", "author", 3, 1]);
    assert.deepEqual(
      op.outcome,
      { group: GROUP, inception: INCEPTION, service: { aid: "E" + "S".repeat(43) } },
      "custody's root stays, with the signer it names",
    );
  });
});

Deno.test("an enrollment report that is not its role's to make is refused", async () => {
  await run(function* () {
    const db = new MemoryDatabase();
    const edgeLed = yield* enrolling(db, "edge");
    const serviceLed = yield* enrolling(db, "service");
    const agent = { slot: "agent", tenant: TENANT };
    const at = (id: string, caller_ = custody) => (body: ReportBody) =>
      refusal(applyReport({ db }, caller_, id, { seq: 1, body }));
    const proposal = (outcome: EnrollOutcome): ReportBody => ({
      type: "proposal",
      tenant: TENANT,
      outcome,
    });

    // The agent proposes no root.
    const outcome = proposed("service", serviceLed.edge.aid);
    assert.equal((yield* at(serviceLed.id, agent)(proposal(outcome))).refusal, "forbidden");
    // Members that are not the account's lead's, or whose edge is not the one enrolling.
    const members = outcome.members;
    for (
      const wrong of [
        outcome,
        { ...outcome, members: members.slice(1) },
        { ...outcome, members: [members[1], members[0], members[2]] },
      ]
    ) {
      assert.equal((yield* at(edgeLed.id)(proposal(wrong))).refusal, "malformed");
    }
    const stranger = proposed("service", "B" + "Z".repeat(43));
    assert.equal((yield* at(serviceLed.id)(proposal(stranger))).refusal, "malformed");
    // Custody's join carries the root's KEL.
    const noKel: ReportBody = {
      type: "outcome",
      tenant: TENANT,
      status: "done",
      outcome: proposed("edge", edgeLed.edge.aid),
    };
    assert.equal((yield* at(edgeLed.id)(noKel)).refusal, "malformed");
    for (const { id, account } of [edgeLed, serviceLed]) {
      const op = yield* read(db, id);
      assert.deepEqual([op.status, op.custody_seq, op.outcome], ["open", 0, null]);
      const held = yield* viewIn(db, (q) => call(() => q.accounts.byId(account)));
      assert.deepEqual([held?.aid, held?.status], [null, "pending"], "nothing was recorded");
    }
  });
});

Deno.test("the agent reads the root custody reported for its enrollment, and only that", async () => {
  await run(function* () {
    const db = new MemoryDatabase();
    const serviceLed = yield* enrolling(db, "service");
    const edgeLed = yield* enrolling(db, "edge");
    const agent = { slot: "agent", tenant: TENANT };
    const read = (id: string, who = agent) => readRoot({ db }, who, id);

    // Nothing until custody has reported its root.
    assert.equal(yield* read(serviceLed.id), undefined);
    yield* applyReport({ db }, agent, serviceLed.id, { seq: 1, body: introduced });
    assert.equal(yield* read(serviceLed.id), undefined, "the agent's own report is not a root");
    yield* applyReport({ db }, custody, serviceLed.id, {
      seq: 1,
      body: {
        type: "proposal",
        tenant: TENANT,
        step: "custodian",
        outcome: proposed("service", serviceLed.edge.aid),
      },
    });
    assert.deepEqual(yield* read(serviceLed.id), { group: GROUP, inception: INCEPTION });

    // Not custody's to read, not another tenant's, not an operation that is not an enrollment of
    // a service-led account, not one that does not exist.
    assert.equal(
      (yield* refusal(read(serviceLed.id, { ...agent, slot: "custody" }))).refusal,
      "forbidden",
    );
    assert.equal(
      (yield* refusal(read(serviceLed.id, { ...agent, tenant: "other" }))).refusal,
      "unknown",
    );
    assert.equal((yield* refusal(read(edgeLed.id))).refusal, "forbidden");
    const issue = yield* open(db, "issue", new Date("2030-01-01T00:10:00.000Z"));
    assert.equal((yield* refusal(read(issue.id))).refusal, "unknown");
    assert.equal((yield* refusal(read(crypto.randomUUID()))).refusal, "unknown");
    assert.equal((yield* refusal(read("not-a-uuid"))).refusal, "unknown");

    // An enrollment that failed has no root to author.
    yield* applyReport({ db }, custody, serviceLed.id, {
      seq: 2,
      body: { type: "outcome", tenant: TENANT, status: "failed", reason: "no" },
    });
    assert.equal(yield* read(serviceLed.id), undefined);
  });
});

Deno.test("the agent reports only a service-led account's enrollment, and custody names the signer it reported", async () => {
  await run(function* () {
    const db = new MemoryDatabase();
    const edgeLed = yield* enrolling(db, "edge");
    const serviceLed = yield* enrolling(db, "service");
    const agent = { slot: "agent", tenant: TENANT };
    const proposal = (members: EnrollOutcome["members"]): ReportBody => ({
      type: "proposal",
      tenant: TENANT,
      outcome: { group: GROUP, inception: INCEPTION, members },
    });

    // An edge-led account has no agent to report on its enrollment.
    const refused = yield* refusal(
      applyReport({ db }, agent, edgeLed.id, { seq: 1, body: introduced }),
    );
    assert.equal(refused.refusal, "malformed");
    assert.equal((yield* read(db, edgeLed.id)).agent_seq, 0);

    // Custody's root before the agent reported its signer, and one that names another signer.
    const real = proposed("service", serviceLed.edge.aid);
    const asks = (body: ReportBody) =>
      refusal(applyReport({ db }, custody, serviceLed.id, { seq: 1, body }));
    assert.equal((yield* asks(proposal(real.members))).refusal, "malformed");
    yield* applyReport({ db }, agent, serviceLed.id, { seq: 1, body: introduced });
    const other = real.members.map((m) =>
      m.role === "service" ? { ...m, aid: "E" + "Z".repeat(43) } : m
    );
    assert.equal((yield* asks(proposal(other))).refusal, "malformed");
    assert.equal((yield* read(db, serviceLed.id)).custody_seq, 0, "nothing of custody's applied");
    assert.equal(
      yield* applyReport({ db }, custody, serviceLed.id, { seq: 1, body: proposal(real.members) }),
      "applied",
    );
  });
});

Deno.test("a proposal that records what the account already holds writes no account row", async () => {
  await run(function* () {
    const inner = new MemoryDatabase();
    const assigned: string[] = [];
    // The memory engine, with every `assignRoot` it is asked for noted.
    const db: GatewayDatabase = {
      view: () => inner.view(),
      *write() {
        const transaction = yield* inner.write();
        const accounts = new Proxy(transaction.stores.accounts, {
          get(target, property) {
            const member = Reflect.get(target, property, target);
            if (property !== "assignRoot") {
              return typeof member === "function" ? member.bind(target) : member;
            }
            return (...args: Parameters<typeof target.assignRoot>) => {
              assigned.push(args[1]);
              return target.assignRoot(...args);
            };
          },
        });
        return { ...transaction, stores: { ...transaction.stores, accounts } };
      },
    };
    const { id, edge } = yield* enrolling(db, "edge");
    const body: ReportBody = {
      type: "proposal",
      tenant: TENANT,
      outcome: proposed("edge", edge.aid),
    };
    yield* applyReport({ db }, custody, id, { seq: 1, body });
    yield* applyReport({ db }, custody, id, { seq: 2, body });
    yield* applyReport({ db }, custody, id, { seq: 3, body: { ...body, step: "settle" } });
    assert.deepEqual(assigned, [GROUP], "the root was written once");
  });
});

/** A role store holding one report written at `clock`'s now, and its health on that clock. */
function* owing(clock: ReturnType<typeof steppedClock>) {
  const db = new MemoryRoleDatabase();
  const body = progress();
  const report = { subject: "op-1", account: ACCOUNT, body, terminal: false };
  const { seq } = yield* writeIn(db, (s) => call(() => s.reports.put(report, clock.now())));
  return { db, seq, health: new ReportsHealth(db, clock) };
}

Deno.test("a report unsent past the threshold turns the role's health to 503 until it is sent", async () => {
  await run(function* () {
    const clock = steppedClock();
    const { db, seq, health } = yield* owing(clock);
    function* answer() {
      const response = healthResponse({ role: "custody" }, undefined, yield* health.check());
      return { status: response.status, body: yield* call(() => response.json()) };
    }
    const healthy = { status: 200, body: { role: "custody" } };
    const logged: string[] = [];
    const error = console.error;
    console.error = (...args: unknown[]) => void logged.push(args.join(" "));
    try {
      assert.deepEqual(yield* answer(), healthy);
      clock.advance(UNSENT_REPORT_MS);
      assert.deepEqual(yield* answer(), healthy, "a report may be unsent this long");
      clock.advance(1_000);
      const unsent = { role: "custody", reports: "unsent", unsentSeconds: 121 };
      assert.deepEqual(yield* answer(), { status: 503, body: unsent });
      assert.equal((yield* answer()).status, 503);
      yield* writeIn(db, (s) => call(() => s.reports.sent("op-1", seq)));
      assert.deepEqual(yield* answer(), healthy);
      assert.deepEqual(yield* answer(), healthy);
    } finally {
      console.error = error;
    }
    assert.deepEqual(logged, [
      "reports are not reaching the gateway: 1 unsent, the oldest of op-1",
      "reports are reaching the gateway again: 1 had been unsent, the oldest of op-1",
    ]);
  });
});

Deno.test("a role that owes no report is healthy, and one that cannot read its store is not", async () => {
  await run(function* () {
    const clock = steppedClock();
    assert.equal(
      yield* new ReportsHealth(new MemoryRoleDatabase(), clock).check(),
      undefined,
    );
    const broken = <T>(): Operation<T> => call(() => Promise.reject<T>(new Error("no store")));
    const stuck: RoleDatabase = { view: broken, write: broken };
    assert.deepEqual(yield* new ReportsHealth(stuck, clock).check(), { reports: "unreadable" });
  });
});
