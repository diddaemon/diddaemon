import { describe } from "@std/testing/bdd";
import { call, scoped, spawn, suspend } from "effection";
import { strict as assert } from "node:assert";
import type { NewInboxItem } from "../../src/core/ports/inbox.ts";
import type { RoleDatabase } from "../../src/core/ports/role-stores.ts";
import { commit, unitOfWork } from "../../src/core/ports/unit-of-work.ts";
import { contractCases, type MakeDatabase, viewIn, writeIn } from "./harness.ts";

const DEADLINE = new Date("2030-01-01T00:00:00.000Z");
const ENDED = new Date("2030-01-02T00:00:00.000Z");
const accountA = "aaaaaaaa-0000-4000-8000-000000000001";
const accountB = "bbbbbbbb-0000-4000-8000-000000000002";

/** A request for `account`; its operation id is random. */
function request(account = accountA, kind: NewInboxItem["kind"] = "issue"): NewInboxItem {
  return {
    operation: crypto.randomUUID(),
    kind,
    account,
    tenant: "default",
    payload: { schema: "E" + "s".repeat(43) },
    deadline: DEADLINE,
  };
}

/** A role's inbox, and the Unit of Work it shares with its reports, whatever the engine. */
export function inboxStoreContract(adapter: string, make: MakeDatabase<RoleDatabase>) {
  describe(`${adapter}: InboxStore`, () => {
    const test = contractCases(make);

    test("accept stores a request and get reads it back", function* (db) {
      const item = request();
      const accepted = yield* writeIn(db, (s) => call(() => s.inbox.accept(item)));
      assert.equal(accepted, true);
      const got = yield* viewIn(db, (q) => call(() => q.inbox.get(item.operation)));
      assert.deepEqual(got, { ...item, seq: got!.seq, endedAt: null });
      const unknown = yield* viewIn(db, (q) => call(() => q.inbox.get(crypto.randomUUID())));
      assert.equal(unknown, undefined);
    });

    test(
      "accept is idempotent by operation id: a duplicate answers false and writes nothing",
      function* (db) {
        const item = request();
        const answers = yield* writeIn(db, (s) =>
          call(async () => [
            await s.inbox.accept(item),
            await s.inbox.accept({ ...item, payload: { other: true } }),
          ]));
        assert.deepEqual(answers, [true, false]);
        const open = yield* viewIn(db, (q) => call(() => q.inbox.open()));
        assert.equal(open.length, 1);
        assert.deepEqual(open[0].payload, item.payload);
      },
    );

    test(
      "accept survives the item's tombstone: an ended request is not accepted again",
      function* (db) {
        const item = request();
        yield* writeIn(db, (s) => call(() => s.inbox.accept(item)));
        yield* writeIn(db, (s) => call(() => s.inbox.end(item.operation, ENDED)));
        const again = yield* writeIn(db, (s) => call(() => s.inbox.accept(item)));
        assert.equal(again, false);
        const got = yield* viewIn(db, (q) => call(() => q.inbox.get(item.operation)));
        assert.equal(got?.endedAt?.getTime(), ENDED.getTime());
        assert.deepEqual(yield* viewIn(db, (q) => call(() => q.inbox.open())), []);
      },
    );

    test("open is FIFO by seq, and seq rises with every accept", function* (db) {
      const items = [request(), request(accountB), request(), request(accountB, "revoke")];
      for (const item of items) yield* writeIn(db, (s) => call(() => s.inbox.accept(item)));
      const open = yield* viewIn(db, (q) => call(() => q.inbox.open()));
      assert.deepEqual(open.map((i) => i.operation), items.map((i) => i.operation));
      const seqs = open.map((i) => i.seq);
      assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b));
      assert.equal(new Set(seqs).size, seqs.length);
    });

    test("one Unit of Work accepts in order too", function* (db) {
      const items = [request(), request(), request()];
      yield* writeIn(db, (s) =>
        call(async () => {
          for (const item of items) await s.inbox.accept(item);
        }));
      const open = yield* viewIn(db, (q) => call(() => q.inbox.open()));
      assert.deepEqual(open.map((i) => i.operation), items.map((i) => i.operation));
    });

    test("end leaves a tombstone once; a second end writes nothing", function* (db) {
      const item = request();
      yield* writeIn(db, (s) => call(() => s.inbox.accept(item)));
      const ends = yield* writeIn(db, (s) =>
        call(async () => [
          await s.inbox.end(item.operation, ENDED),
          await s.inbox.end(item.operation, new Date(ENDED.getTime() + 1000)),
          await s.inbox.end(crypto.randomUUID(), ENDED),
        ]));
      assert.deepEqual(ends, [true, false, false]);
      const got = yield* viewIn(db, (q) => call(() => q.inbox.get(item.operation)));
      assert.equal(got?.endedAt?.getTime(), ENDED.getTime());
    });

    test("prune deletes only the tombstones that ended before the cutoff", function* (db) {
      const [old, recent, open] = [request(), request(), request()];
      yield* writeIn(db, (s) =>
        call(async () => {
          for (const item of [old, recent, open]) await s.inbox.accept(item);
          await s.inbox.end(old.operation, ENDED);
          await s.inbox.end(recent.operation, new Date(ENDED.getTime() + 60_000));
        }));
      const pruned = yield* writeIn(
        db,
        (s) => call(() => s.inbox.prune(new Date(ENDED.getTime() + 1000))),
      );
      assert.equal(pruned, 1);
      const read = yield* viewIn(db, (q) =>
        call(async () => ({
          old: await q.inbox.get(old.operation),
          recent: await q.inbox.get(recent.operation),
          open: await q.inbox.get(open.operation),
        })));
      assert.equal(read.old, undefined);
      assert.notEqual(read.recent, undefined);
      assert.notEqual(read.open, undefined);
      // A pruned request is new again.
      assert.equal(yield* writeIn(db, (s) => call(() => s.inbox.accept(old))), true);
    });

    test("openFor lists one account's open items, oldest first", function* (db) {
      const [first, second, third, ended] = [
        request(accountB),
        request(accountA),
        request(accountB),
        request(accountA),
      ];
      yield* writeIn(db, (s) =>
        call(async () => {
          for (const item of [first, second, third, ended]) await s.inbox.accept(item);
          await s.inbox.end(second.operation, ENDED);
          await s.inbox.end(ended.operation, ENDED);
        }));
      const forB = yield* viewIn(db, (q) => call(() => q.inbox.openFor(accountB)));
      assert.deepEqual(forB.map((item) => item.operation), [first.operation, third.operation]);
      assert.deepEqual(yield* viewIn(db, (q) => call(() => q.inbox.openFor(accountA))), []);
    });

    test("a scope that ends without its commit accepts nothing", function* (db) {
      const item = request();
      yield* scoped(function* () {
        const s = yield* unitOfWork(db);
        yield* call(() => s.inbox.accept(item));
      });
      assert.equal(yield* viewIn(db, (q) => call(() => q.inbox.get(item.operation))), undefined);
    });

    test(
      "ending an item and writing its report are atomic: a halt leaves both undone",
      function* (db) {
        const item = request();
        yield* writeIn(db, (s) => call(() => s.inbox.accept(item)));
        const written = Promise.withResolvers<void>();
        const stage = yield* spawn(function* () {
          const s = yield* unitOfWork(db);
          yield* call(async () => {
            await s.inbox.end(item.operation, ENDED);
            await s.reports.put({
              subject: item.operation,
              account: item.account,
              body: { type: "outcome" },
              terminal: true,
            }, ENDED);
          });
          written.resolve();
          yield* suspend();
        });
        yield* call(() => written.promise);
        yield* stage.halt();
        const read = yield* viewIn(db, (q) =>
          call(async () => ({
            item: await q.inbox.get(item.operation),
            report: await q.reports.get(item.operation),
          })));
        assert.equal(read.item?.endedAt, null);
        assert.equal(read.report, undefined);
      },
    );

    test("ending an item and writing its report commit together", function* (db) {
      const item = request();
      yield* writeIn(db, (s) => call(() => s.inbox.accept(item)));
      yield* scoped(function* () {
        const s = yield* unitOfWork(db);
        yield* call(async () => {
          await s.inbox.end(item.operation, ENDED);
          await s.reports.put({
            subject: item.operation,
            account: item.account,
            body: { type: "outcome" },
            terminal: true,
          }, ENDED);
        });
        yield* commit(s);
      });
      const read = yield* viewIn(db, (q) =>
        call(async () => ({
          item: await q.inbox.get(item.operation),
          report: await q.reports.get(item.operation),
        })));
      assert.equal(read.item?.endedAt?.getTime(), ENDED.getTime());
      assert.deepEqual(read.report?.body, { type: "outcome" });
    });
  });
}
