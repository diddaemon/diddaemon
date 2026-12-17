import { describe } from "@std/testing/bdd";
import { call } from "effection";
import { strict as assert } from "node:assert";
import type { NewOperation } from "../../src/core/ports/operations.ts";
import { contractCases, type MakeDatabase, newAccount, publicEdge, writeIn } from "./harness.ts";

const said = (c: string) => "E" + c.repeat(43);
const DEADLINE = new Date("2030-01-01T00:00:00.000Z");

/** A new operation of `account`; its id is random. */
function newOperation(
  account: string,
  kind: NewOperation["kind"],
  payload: unknown,
): NewOperation {
  return { id: crypto.randomUUID(), kind, account, payload, deadline: DEADLINE };
}

/** The kernel's operations and the verifier's results, whatever the engine. */
export function operationStoreContract(adapter: string, make: MakeDatabase) {
  describe(`${adapter}: OperationStore`, () => {
    const test = contractCases(make);

    test("open opens an operation that get reads with its account's facts", function* (db) {
      const account = yield* newAccount(db, "default");
      const edge = publicEdge();
      const deadline = new Date(Date.now() + 60_000);
      const opened = {
        ...newOperation(account, "enroll", { edge_aid: edge.aid, edge: "x" }),
        deadline,
      };
      const read = yield* writeIn(db, (s) =>
        call(async () => ({
          inserted: await s.operations.open(opened),
          got: await s.operations.get(opened.id),
          unknown: await s.operations.get(crypto.randomUUID()),
        })));
      assert.deepEqual(read.inserted, { id: opened.id });
      assert.equal(read.unknown, undefined);
      const got = read.got!;
      assert.deepEqual(
        [
          got.id,
          got.kind,
          got.account_id,
          got.account_lead,
          got.tenant,
          got.account_aid,
          got.status,
        ],
        [opened.id, "enroll", account, "edge", "default", null, "open"],
      );
      assert.deepEqual(got.payload, { edge_aid: edge.aid, edge: "x" });
      assert.equal(got.deadline.getTime(), deadline.getTime());
      assert.deepEqual([got.last_error, got.reason], [null, null]);
    });

    test("a unique index holds a repeated operation: undefined, not an error", function* (db) {
      const [first, second] = [yield* newAccount(db, "default"), yield* newAccount(db, "default")];
      const issue = crypto.randomUUID();
      const repeated = newOperation(first, "enroll", {});
      const results = yield* writeIn(db, (s) =>
        call(async () => {
          const outcomes: unknown[] = [];
          const insert = async (i: NewOperation) => outcomes.push(await s.operations.open(i));
          await insert(repeated);
          await insert({ ...repeated });
          await insert(newOperation(first, "enroll", {}));
          await insert(newOperation(first, "revoke", { issue }));
          await insert(newOperation(second, "revoke", { issue }));
          await insert(newOperation(first, "request", { request_id: "r1" }));
          await insert(newOperation(first, "request", { request_id: "r1" }));
          await insert(newOperation(first, "request", { request_id: "r2" }));
          await insert(newOperation(second, "request", { request_id: "r1" }));
          return outcomes.map((o) => o !== undefined);
        }));
      assert.deepEqual(results, [true, false, false, true, false, true, false, true, true]);
    });

    test("one rotation is open per account", function* (db) {
      const account = yield* newAccount(db, "default");
      const outcomes = yield* writeIn(db, (s) =>
        call(async () => {
          const first = newOperation(account, "rotate", { edge_aid: "a", edge: "x" });
          return [
            await s.operations.open(first),
            await s.operations.open(newOperation(account, "rotate", {})),
          ].map((o) => o !== undefined);
        }));
      assert.deepEqual(outcomes, [true, false]);
    });

    test("openOf names the kind of one open operation among those asked", function* (db) {
      const [busy, idle] = [yield* newAccount(db, "default"), yield* newAccount(db, "default")];
      const read = yield* writeIn(db, (s) =>
        call(async () => {
          await s.operations.open(newOperation(busy, "issue", {}));
          await s.operations.open(newOperation(busy, "request", { request_id: "r" }));
          const done = newOperation(idle, "issue", {});
          await s.operations.open(done);
          await s.operations.applyReport(done.id, "agent", 1, { end: { status: "done" } });
          return {
            issue: await s.operations.openOf(busy, ["rotate", "issue", "revoke"]),
            none: await s.operations.openOf(busy, ["rotate", "revoke"]),
            finished: await s.operations.openOf(idle, ["rotate", "issue", "revoke"]),
          };
        }));
      assert.deepEqual(read, { issue: "issue", none: undefined, finished: undefined });
    });

    test(
      "each role has its own report mark, and a report that leaves its outcome out keeps it",
      function* (db) {
        const account = yield* newAccount(db, "default");
        const enroll = newOperation(account, "enroll", {});
        const state = (step: string, outcome?: object | null) => ({
          step,
          lastError: null,
          settled: false,
          ...(outcome === undefined ? {} : { outcome }),
        });
        const read = yield* writeIn(db, (s) =>
          call(async () => {
            await s.operations.open(enroll);
            const answers = [
              await s.operations.applyReport(enroll.id, "agent", 2, { state: state("service") }),
              // Custody's first report is not older than the agent's second: the marks are apart.
              await s.operations.applyReport(enroll.id, "custody", 1, {
                state: state("custodian", { group: said("g") }),
              }),
              await s.operations.applyReport(enroll.id, "custody", 1, { state: state("again") }),
              await s.operations.applyReport(enroll.id, "agent", 2, { state: state("again") }),
              // A report that names no outcome leaves the one custody reported.
              await s.operations.applyReport(enroll.id, "agent", 3, { state: state("author") }),
              await s.operations.applyReport(enroll.id, "custody", 2, { state: state("settle") }),
            ];
            const kept = await s.operations.get(enroll.id);
            await s.operations.applyReport(enroll.id, "custody", 3, { state: state("done", null) });
            return { answers, kept, cleared: await s.operations.get(enroll.id) };
          }));
        assert.deepEqual(read.answers, [
          "applied",
          "applied",
          "stale",
          "stale",
          "applied",
          "applied",
        ]);
        assert.deepEqual(
          [read.kept?.agent_seq, read.kept?.custody_seq, read.kept?.step, read.kept?.outcome],
          [3, 2, "settle", { group: said("g") }],
        );
        assert.equal(read.cleared?.outcome, null, "a null outcome clears it");
      },
    );

    test(
      "an agent report applies once per seq, and the first terminal one ends the operation",
      function* (
        db,
      ) {
        const account = yield* newAccount(db, "default");
        const issue = newOperation(account, "issue", {});
        const deadline = new Date(DEADLINE.getTime() + 60_000);
        const read = yield* writeIn(db, (s) =>
          call(async () => {
            await s.operations.open(issue);
            const fresh = await s.operations.get(issue.id);
            const first = await s.operations.applyReport(issue.id, "agent", 2, {
              state: {
                step: "registry",
                lastError: "waiting",
                settled: false,
                outcome: { registry: said("r") },
              },
            });
            const afterFirst = await s.operations.get(issue.id);
            const later = await s.operations.applyReport(issue.id, "agent", 3, {
              state: {
                step: "registry",
                lastError: null,
                settled: true,
                outcome: { registry: said("r"), credential: said("c") },
              },
              deadline,
            });
            const afterLater = await s.operations.get(issue.id);
            const repeated = await s.operations.applyReport(issue.id, "agent", 3, {
              state: { step: "other", lastError: null, settled: false, outcome: null },
            });
            const older = await s.operations.applyReport(issue.id, "agent", 1, {
              state: { step: "older", lastError: null, settled: false, outcome: null },
            });
            const afterStale = await s.operations.get(issue.id);
            const unknown = await s.operations.applyReport(crypto.randomUUID(), "agent", 1, {});
            const ended = await s.operations.applyReport(issue.id, "agent", 4, {
              state: {
                step: null,
                lastError: null,
                settled: true,
                outcome: { credential: said("c") },
              },
              end: { status: "done" },
            });
            const afterEnd = await s.operations.get(issue.id);
            const late = await s.operations.applyReport(issue.id, "agent", 9, {
              end: { status: "failed", reason: "late" },
            });
            return {
              fresh,
              first,
              afterFirst,
              later,
              afterLater,
              repeated,
              older,
              afterStale,
              unknown,
              ended,
              afterEnd,
              late,
              final: await s.operations.get(issue.id),
            };
          }));
        const state = (op?: { step: string | null; last_error: string | null; settled: boolean }) =>
          op && [op.step, op.last_error, op.settled];
        assert.deepEqual(
          [read.fresh?.step, read.fresh?.outcome, read.fresh?.settled, read.fresh?.agent_seq],
          [null, null, false, 0],
        );
        assert.equal(read.first, "applied");
        assert.deepEqual(state(read.afterFirst), ["registry", "waiting", false]);
        assert.deepEqual(read.afterFirst?.outcome, { registry: said("r") });
        assert.deepEqual(read.afterLater?.outcome, { registry: said("r"), credential: said("c") });
        assert.equal(read.later, "applied");
        assert.deepEqual(state(read.afterLater), ["registry", null, true]);
        assert.equal(read.afterLater?.deadline.getTime(), deadline.getTime());
        assert.deepEqual([read.repeated, read.older, read.unknown], ["stale", "stale", "unknown"]);
        assert.deepEqual(state(read.afterStale), ["registry", null, true]);
        assert.equal(read.afterStale?.agent_seq, 3);
        assert.equal(read.ended, "applied");
        assert.deepEqual(
          [read.afterEnd?.status, read.afterEnd?.last_error, read.afterEnd?.agent_seq],
          ["done", null, 4],
        );
        assert.deepEqual(read.afterEnd?.outcome, { credential: said("c") });
        assert.equal(read.late, "ended");
        assert.deepEqual([read.final?.status, read.final?.reason], ["done", null]);
      },
    );

    test("a failed report ends the operation with its reason", function* (db) {
      const account = yield* newAccount(db, "default");
      const revoke = newOperation(account, "revoke", { issue: crypto.randomUUID() });
      const row = yield* writeIn(db, (s) =>
        call(async () => {
          await s.operations.open(revoke);
          await s.operations.applyReport(revoke.id, "agent", 1, {
            end: { status: "failed", reason: "No such issuance" },
          });
          return await s.operations.get(revoke.id);
        }));
      assert.deepEqual([row?.status, row?.reason], ["failed", "No such issuance"]);
    });

    test("expired lists the open, unsettled operations past a cutoff", function* (db) {
      const account = yield* newAccount(db, "default");
      const other = yield* newAccount(db, "default");
      const early = new Date(DEADLINE.getTime() - 120_000);
      const issue = { ...newOperation(account, "issue", {}), deadline: early };
      const settled = {
        ...newOperation(account, "revoke", { issue: crypto.randomUUID() }),
        deadline: early,
      };
      const late = { ...newOperation(other, "issue", {}), deadline: DEADLINE };
      const rotation = { ...newOperation(other, "rotate", {}), deadline: early };
      const ended = {
        ...newOperation(other, "revoke", { issue: crypto.randomUUID() }),
        deadline: early,
      };
      const listed = yield* writeIn(db, (s) =>
        call(async () => {
          for (const open of [issue, settled, late, rotation, ended]) await s.operations.open(open);
          const state = { step: null, lastError: null, settled: true, outcome: null };
          await s.operations.applyReport(settled.id, "agent", 1, { state });
          await s.operations.applyReport(ended.id, "agent", 1, { end: { status: "done" } });
          return {
            before: await s.operations.expired(early),
            after: await s.operations.expired(DEADLINE),
            tenant: (await s.operations.expired(DEADLINE))[0]?.tenant,
          };
        }));
      assert.deepEqual(listed.before, []);
      assert.deepEqual(listed.after.map((op) => op.id).sort(), [issue.id, rotation.id].sort());
      assert.equal(listed.tenant, "default");
    });

    test(
      "expire fails only an operation still open, unsettled and past the cutoff",
      function* (db) {
        const account = yield* newAccount(db, "default");
        const early = new Date(DEADLINE.getTime() - 120_000);
        const [plain, settled, moved, rotation] = [
          { ...newOperation(account, "issue", {}), deadline: early },
          { ...newOperation(account, "revoke", { issue: crypto.randomUUID() }), deadline: early },
          { ...newOperation(account, "issue", {}), deadline: early },
          { ...newOperation(account, "rotate", {}), deadline: early },
        ];
        const read = yield* writeIn(db, (s) =>
          call(async () => {
            for (const open of [plain, settled, moved, rotation]) await s.operations.open(open);
            // Reports that arrive after the deadline stage read its list.
            const state = { step: null, lastError: null, settled: true, outcome: null };
            await s.operations.applyReport(settled.id, "agent", 1, { state });
            await s.operations.applyReport(moved.id, "agent", 1, {
              state: { ...state, settled: false },
              deadline: DEADLINE,
            });
            const answers = [];
            for (const op of [settled, moved, rotation, plain, plain]) {
              answers.push(await s.operations.expire(op.id, DEADLINE, "gave up"));
            }
            return { answers, plain: await s.operations.get(plain.id) };
          }));
        assert.deepEqual(read.answers, [false, false, true, true, false]);
        assert.deepEqual([read.plain?.status, read.plain?.reason], ["failed", "gave up"]);
      },
    );

    test("a verifier's result is recorded once per request", function* (db) {
      const account = yield* newAccount(db, "default");
      const result = {
        account,
        requestId: "r1",
        status: "verified" as const,
        reason: null,
        credentialState: "issued",
        credential: said("c"),
        issuer: said("i"),
        schema: said("s"),
        attributes: { i: said("h") },
        grant: said("g"),
        presented: "AA",
      };
      const read = yield* writeIn(db, (s) =>
        call(async () => {
          const before = await s.verifierResults.get(account, "r1");
          await s.verifierResults.record(result);
          await s.verifierResults.record({ ...result, credentialState: "revoked" });
          return {
            before,
            recorded: await s.verifierResults.get(account, "r1"),
            otherRequest: await s.verifierResults.get(account, "r2"),
          };
        }));
      assert.deepEqual(read, {
        before: undefined,
        recorded: { credentialState: "issued" },
        otherRequest: undefined,
      });
    });
  });
}
