import { describe } from "@std/testing/bdd";
import { call } from "effection";
import { strict as assert } from "node:assert";
import type { NewReport, ReportStore } from "../../src/core/ports/reports.ts";
import type { RoleDatabase } from "../../src/core/ports/role-stores.ts";
import { contractCases, type MakeDatabase, viewIn, writeIn } from "./harness.ts";

const NOW = new Date("2030-01-01T00:00:00.000Z");
const LATER = new Date("2030-01-01T00:01:00.000Z");
const account = "aaaaaaaa-0000-4000-8000-000000000001";

const report = (subject: string, body: unknown, owner = account, terminal = false) => ({
  subject,
  account: owner,
  body,
  terminal,
});

/** The `seq` a report was written at. */
const putSeq = async (reports: ReportStore, r: NewReport) => (await reports.put(r, NOW)).seq;

/** A role's outgoing reports, whatever the engine. */
export function reportStoreContract(adapter: string, make: MakeDatabase<RoleDatabase>) {
  describe(`${adapter}: ReportStore`, () => {
    const test = contractCases(make);

    test("put stores a report with seq above zero, unsent", function* (db) {
      const seq = yield* writeIn(
        db,
        (s) => call(() => putSeq(s.reports, report("op-1", { n: 1 }))),
      );
      const got = yield* viewIn(db, (q) => call(() => q.reports.get("op-1")));
      assert.deepEqual(got, {
        subject: "op-1",
        account,
        body: { n: 1 },
        terminal: false,
        seq,
        sentSeq: 0,
        attempts: 0,
        notBefore: null,
        writtenAt: NOW,
      });
      assert.ok(seq > 0);
      assert.equal(yield* viewIn(db, (q) => call(() => q.reports.get("unknown"))), undefined);
    });

    test("a newer report replaces the older of its subject and its seq rises", function* (db) {
      const seqs = yield* writeIn(db, (s) =>
        call(async () => [
          await putSeq(s.reports, report("op-1", { n: 1 })),
          await putSeq(s.reports, report("op-2", { n: 2 })),
          await putSeq(s.reports, report("op-1", { n: 3 })),
        ]));
      assert.ok(seqs[0] < seqs[1] && seqs[1] < seqs[2]);
      const read = yield* viewIn(db, (q) =>
        call(async () => ({
          first: await q.reports.get("op-1"),
          pending: await q.reports.pending(NOW),
        })));
      assert.deepEqual(read.first?.body, { n: 3 });
      assert.equal(read.first?.seq, seqs[2]);
      assert.deepEqual(read.pending.map((r) => r.subject), ["op-2", "op-1"]);
    });

    test(
      "seq keeps rising for a subject whose row was acknowledged and written again",
      function* (db) {
        const first = yield* writeIn(db, (s) => call(() => putSeq(s.reports, report("op-1", 1))));
        yield* writeIn(db, (s) => call(() => s.reports.acknowledge("op-1", first)));
        yield* writeIn(db, (s) => call(() => putSeq(s.reports, report("op-2", 2))));
        const again = yield* writeIn(db, (s) => call(() => putSeq(s.reports, report("op-1", 3))));
        assert.ok(again > first);
      },
    );

    test("sent takes a report out of pending; a replacement is pending again", function* (db) {
      const first = yield* writeIn(db, (s) => call(() => putSeq(s.reports, report("op-1", 1))));
      yield* writeIn(db, (s) => call(() => s.reports.sent("op-1", first)));
      assert.deepEqual(yield* viewIn(db, (q) => call(() => q.reports.pending(NOW))), []);
      const second = yield* writeIn(db, (s) => call(() => putSeq(s.reports, report("op-1", 2))));
      const pending = yield* viewIn(db, (q) => call(() => q.reports.pending(NOW)));
      assert.deepEqual(pending.map((r) => [r.seq, r.sentSeq]), [[second, first]]);
    });

    test("sent never lowers sentSeq and never passes the report's seq", function* (db) {
      const first = yield* writeIn(db, (s) => call(() => putSeq(s.reports, report("op-1", 1))));
      const second = yield* writeIn(db, (s) => call(() => putSeq(s.reports, report("op-1", 2))));
      yield* writeIn(db, (s) =>
        call(async () => {
          await s.reports.sent("op-1", second);
          await s.reports.sent("op-1", first);
          await s.reports.sent("op-1", second + 1000);
        }));
      const got = yield* viewIn(db, (q) => call(() => q.reports.get("op-1")));
      assert.equal(got?.sentSeq, second);
      assert.deepEqual(yield* viewIn(db, (q) => call(() => q.reports.pending(NOW))), []);
    });

    test(
      "a failed send backs the report off until its notBefore, and a replacement clears it",
      function* (db) {
        const seq = yield* writeIn(db, (s) => call(() => putSeq(s.reports, report("op-1", 1))));
        const answers = yield* writeIn(db, (s) =>
          call(async () => [
            await s.reports.failed("op-1", seq, LATER),
            await s.reports.failed("op-1", seq + 99, LATER),
          ]));
        assert.deepEqual(answers, [true, false]);
        const read = yield* viewIn(db, (q) =>
          call(async () => ({
            now: await q.reports.pending(NOW),
            later: await q.reports.pending(LATER),
            got: await q.reports.get("op-1"),
          })));
        assert.deepEqual(read.now, []);
        assert.equal(read.later.length, 1);
        assert.equal(read.got?.attempts, 1);
        assert.equal(read.got?.notBefore?.getTime(), LATER.getTime());
        yield* writeIn(db, (s) => call(() => putSeq(s.reports, report("op-1", 2))));
        const fresh = yield* viewIn(db, (q) => call(() => q.reports.get("op-1")));
        assert.deepEqual([fresh?.attempts, fresh?.notBefore], [0, null]);
      },
    );

    test(
      "an account's reports go in order: none is due behind an earlier one in backoff",
      function* (db) {
        const other = "bbbbbbbb-0000-4000-8000-000000000002";
        const seqs = yield* writeIn(db, (s) =>
          call(async () => ({
            first: await putSeq(s.reports, report("fact-1", 1)),
            second: await putSeq(s.reports, report("op-1", 2)),
            third: await putSeq(s.reports, report("op-2", 3, other)),
          })));
        yield* writeIn(db, (s) => call(() => s.reports.failed("fact-1", seqs.first, LATER)));
        const read = yield* viewIn(db, (q) =>
          call(async () => ({
            now: await q.reports.pending(NOW),
            later: await q.reports.pending(LATER),
          })));
        // The other account's report goes; the same account's later one waits for the earlier.
        assert.deepEqual(read.now.map((r) => r.subject), ["op-2"]);
        assert.deepEqual(read.later.map((r) => r.subject), ["fact-1", "op-1", "op-2"]);
      },
    );

    test("acknowledge deletes the final report only; a replaced one stays", function* (db) {
      const first = yield* writeIn(db, (s) => call(() => putSeq(s.reports, report("op-1", 1))));
      const second = yield* writeIn(db, (s) => call(() => putSeq(s.reports, report("op-1", 2))));
      const answers = yield* writeIn(db, (s) =>
        call(async () => [
          await s.reports.acknowledge("op-1", first),
          await s.reports.acknowledge("op-1", second),
          await s.reports.acknowledge("op-1", second),
        ]));
      assert.deepEqual(answers, [false, true, false]);
      assert.equal(yield* viewIn(db, (q) => call(() => q.reports.get("op-1"))), undefined);
    });

    test(
      "a report written and not sent is still pending after the Unit of Work ends",
      function* (db) {
        yield* writeIn(db, (s) => call(() => putSeq(s.reports, report("op-1", 1))));
        const pending = yield* viewIn(db, (q) => call(() => q.reports.pending(NOW)));
        assert.deepEqual(pending.map((r) => r.subject), ["op-1"]);
      },
    );

    test("a terminal report is not replaced by a later progress report", function* (db) {
      const outcome = yield* writeIn(
        db,
        (s) => call(() => s.reports.put(report("op-1", { type: "outcome" }, account, true), NOW)),
      );
      assert.equal(outcome.written, true);
      const late = yield* writeIn(
        db,
        (s) => call(() => s.reports.put(report("op-1", { type: "progress" }), NOW)),
      );
      assert.deepEqual(late, { seq: outcome.seq, written: false });
      const got = yield* viewIn(db, (q) => call(() => q.reports.get("op-1")));
      assert.deepEqual([got?.body, got?.terminal, got?.seq], [
        { type: "outcome" },
        true,
        outcome.seq,
      ]);
      assert.equal((yield* viewIn(db, (q) => call(() => q.reports.pending(NOW)))).length, 1);
    });

    test("the first terminal report wins over a second", function* (db) {
      const first = yield* writeIn(
        db,
        (s) => call(() => s.reports.put(report("op-1", { type: "outcome" }, account, true), NOW)),
      );
      const second = yield* writeIn(
        db,
        (s) => call(() => s.reports.put(report("op-1", { type: "failure" }, account, true), NOW)),
      );
      assert.deepEqual(second, { seq: first.seq, written: false });
      const got = yield* viewIn(db, (q) => call(() => q.reports.get("op-1")));
      assert.deepEqual(got?.body, { type: "outcome" });
    });

    test(
      "a progress report replaces a progress report, and a terminal replaces progress",
      function* (db) {
        yield* writeIn(db, (s) => call(() => s.reports.put(report("op-1", 1), NOW)));
        const second = yield* writeIn(db, (s) => call(() => s.reports.put(report("op-1", 2), NOW)));
        const last = yield* writeIn(
          db,
          (s) => call(() => s.reports.put(report("op-1", 3, account, true), NOW)),
        );
        assert.deepEqual([second.written, last.written], [true, true]);
        const got = yield* viewIn(db, (q) => call(() => q.reports.get("op-1")));
        assert.deepEqual([got?.body, got?.terminal], [3, true]);
      },
    );

    test("a subject whose terminal report was acknowledged may be written again", function* (db) {
      const first = yield* writeIn(
        db,
        (s) => call(() => s.reports.put(report("op-1", 1, account, true), NOW)),
      );
      yield* writeIn(db, (s) => call(() => s.reports.acknowledge("op-1", first.seq)));
      const again = yield* writeIn(db, (s) => call(() => s.reports.put(report("op-1", 2), NOW)));
      assert.equal(again.written, true);
      assert.ok(again.seq > first.seq);
    });

    test(
      "unsent counts the reports still owed and names the one written longest ago",
      function* (db) {
        const unsent = () => viewIn(db, (q) => call(() => q.reports.unsent()));
        assert.equal(yield* unsent(), undefined);
        const seqs = yield* writeIn(db, (s) =>
          call(async () => ({
            later: (await s.reports.put(report("op-1", 1), LATER)).seq,
            earlier: (await s.reports.put(report("op-2", 2), NOW)).seq,
          })));
        assert.deepEqual(yield* unsent(), {
          count: 2,
          oldest: { subject: "op-2", writtenAt: NOW },
        });
        // A report in backoff is still owed.
        yield* writeIn(db, (s) => call(() => s.reports.failed("op-2", seqs.earlier, LATER)));
        assert.equal((yield* unsent())?.count, 2);
        yield* writeIn(db, (s) => call(() => s.reports.sent("op-2", seqs.earlier)));
        assert.deepEqual(yield* unsent(), {
          count: 1,
          oldest: { subject: "op-1", writtenAt: LATER },
        });
        yield* writeIn(db, (s) => call(() => s.reports.sent("op-1", seqs.later)));
        assert.equal(yield* unsent(), undefined);
      },
    );

    test("a report replaced while unsent keeps its date", function* (db) {
      const written = () =>
        viewIn(db, (q) => call(async () => (await q.reports.get("op-1"))?.writtenAt));
      yield* writeIn(db, (s) => call(() => s.reports.put(report("op-1", 1), NOW)));
      yield* writeIn(db, (s) => call(() => s.reports.put(report("op-1", 2), LATER)));
      assert.deepEqual(yield* written(), NOW);
      yield* writeIn(db, (s) => call(() => s.reports.put(report("op-1", 3, account, true), LATER)));
      assert.deepEqual(yield* written(), NOW);
    });

    test("a report replaced after it was sent is dated again", function* (db) {
      const written = () =>
        viewIn(db, (q) => call(async () => (await q.reports.get("op-1"))?.writtenAt));
      const first = yield* writeIn(db, (s) => call(() => s.reports.put(report("op-1", 1), NOW)));
      yield* writeIn(db, (s) => call(() => s.reports.sent("op-1", first.seq)));
      yield* writeIn(db, (s) => call(() => s.reports.put(report("op-1", 2), LATER)));
      assert.deepEqual(yield* written(), LATER);
    });

    test("a kept terminal report keeps its date", function* (db) {
      const written = () =>
        viewIn(db, (q) => call(async () => (await q.reports.get("op-1"))?.writtenAt));
      yield* writeIn(db, (s) => call(() => s.reports.put(report("op-1", 1, account, true), NOW)));
      yield* writeIn(db, (s) => call(() => s.reports.put(report("op-1", 2), LATER)));
      assert.deepEqual(yield* written(), NOW);
    });
  });
}
