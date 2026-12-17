import { describe } from "@std/testing/bdd";
import { call, scoped } from "effection";
import { strict as assert } from "node:assert";
import type { NewDelivery } from "../../src/core/ports/deliveries.ts";
import type { NewOperation } from "../../src/core/ports/operations.ts";
import { unitOfWork } from "../../src/core/ports/unit-of-work.ts";
import { contractCases, type MakeDatabase, newAccount, viewIn, writeIn } from "./harness.ts";

const T0 = new Date("2030-01-01T00:00:00.000Z");
const T1 = new Date("2030-01-01T00:01:00.000Z");
const T2 = new Date("2030-01-01T00:02:00.000Z");

/** A new `issue` operation of `account`, so a delivery has an operation to belong to. */
function operation(account: string): NewOperation {
  return {
    id: crypto.randomUUID(),
    kind: "issue",
    account,
    payload: {},
    deadline: new Date("2031-01-01T00:00:00.000Z"),
  };
}

const delivery = (
  op: string,
  role: NewDelivery["role"] = "agent",
  notBefore = T0,
): NewDelivery => ({
  operation: op,
  role,
  body: { operation: op, kind: "issue" },
  notBefore,
});

/** The gateway's outbox of requests to roles, whatever the engine. */
export function deliveryStoreContract(adapter: string, make: MakeDatabase) {
  describe(`${adapter}: DeliveryStore`, () => {
    const test = contractCases(make);

    test("enqueue writes one delivery per operation and role, and due reads it", function* (db) {
      const account = yield* newAccount(db, "default");
      const op = operation(account);
      const answers = yield* writeIn(db, (s) =>
        call(async () => {
          await s.operations.open(op);
          return [
            await s.deliveries.enqueue(delivery(op.id, "agent")),
            await s.deliveries.enqueue({ ...delivery(op.id, "agent"), body: { again: true } }),
            await s.deliveries.enqueue(delivery(op.id, "custody")),
          ];
        }));
      assert.deepEqual(answers, [true, false, true]);
      const due = yield* viewIn(db, (q) => call(() => q.deliveries.due(T0, 10)));
      assert.deepEqual(
        due.map((d) => [d.operation, d.role, d.attempts, d.lastError]),
        [[op.id, "agent", 0, null], [op.id, "custody", 0, null]],
      );
      assert.deepEqual(due[0].body, { operation: op.id, kind: "issue" });
      assert.ok(due[0].seq < due[1].seq);
      assert.equal(due[0].notBefore.getTime(), T0.getTime());
    });

    test("due lists only what has come due, earliest first, up to the limit", function* (db) {
      const account = yield* newAccount(db, "default");
      const [a, b, c] = [operation(account), operation(account), operation(account)];
      yield* writeIn(db, (s) =>
        call(async () => {
          for (const op of [a, b, c]) await s.operations.open(op);
          await s.deliveries.enqueue(delivery(a.id, "agent", T1));
          await s.deliveries.enqueue(delivery(b.id, "agent", T0));
          await s.deliveries.enqueue(delivery(c.id, "agent", T2));
        }));
      const read = yield* viewIn(db, (q) =>
        call(async () => ({
          t0: await q.deliveries.due(T0, 10),
          t1: await q.deliveries.due(T1, 10),
          limited: await q.deliveries.due(T2, 2),
        })));
      assert.deepEqual(read.t0.map((d) => d.operation), [b.id]);
      assert.deepEqual(read.t1.map((d) => d.operation), [b.id, a.id]);
      assert.deepEqual(read.limited.map((d) => d.operation), [b.id, a.id]);
    });

    test(
      "a failed send keeps the row, counts the attempt and moves it behind the due ones",
      function* (db) {
        const account = yield* newAccount(db, "default");
        const [a, b] = [operation(account), operation(account)];
        yield* writeIn(db, (s) =>
          call(async () => {
            await s.operations.open(a);
            await s.operations.open(b);
            await s.deliveries.enqueue(delivery(a.id));
            await s.deliveries.enqueue(delivery(b.id));
          }));
        const answers = yield* writeIn(db, (s) =>
          call(async () => [
            await s.deliveries.failed(a.id, "agent", "connection refused", T1),
            await s.deliveries.failed(a.id, "custody", "no such row", T1),
          ]));
        assert.deepEqual(answers, [true, false]);
        const read = yield* viewIn(db, (q) =>
          call(async () => ({
            now: await q.deliveries.due(T0, 10),
            later: await q.deliveries.due(T1, 10),
            kept: await q.deliveries.of(a.id),
          })));
        assert.deepEqual(read.now.map((d) => d.operation), [b.id]);
        assert.deepEqual(read.later.map((d) => d.operation), [b.id, a.id]);
        assert.deepEqual(read.kept.map((d) => [d.attempts, d.lastError]), [[
          1,
          "connection refused",
        ]]);
      },
    );

    test("delivered deletes the row once", function* (db) {
      const account = yield* newAccount(db, "default");
      const op = operation(account);
      yield* writeIn(db, (s) =>
        call(async () => {
          await s.operations.open(op);
          await s.deliveries.enqueue(delivery(op.id));
        }));
      const answers = yield* writeIn(db, (s) =>
        call(async () => [
          await s.deliveries.delivered(op.id, "agent"),
          await s.deliveries.delivered(op.id, "agent"),
        ]));
      assert.deepEqual(answers, [true, false]);
      assert.deepEqual(yield* viewIn(db, (q) => call(() => q.deliveries.of(op.id))), []);
    });

    test("dropFor deletes every delivery of the operation and no other", function* (db) {
      const account = yield* newAccount(db, "default");
      const [ended, kept] = [operation(account), operation(account)];
      yield* writeIn(db, (s) =>
        call(async () => {
          await s.operations.open(ended);
          await s.operations.open(kept);
          await s.deliveries.enqueue(delivery(ended.id, "agent"));
          await s.deliveries.enqueue(delivery(ended.id, "custody"));
          await s.deliveries.enqueue(delivery(kept.id, "agent"));
        }));
      const dropped = yield* writeIn(db, (s) => call(() => s.deliveries.dropFor(ended.id)));
      assert.equal(dropped, 2);
      const left = yield* viewIn(db, (q) => call(() => q.deliveries.due(T2, 10)));
      assert.deepEqual(left.map((d) => d.operation), [kept.id]);
    });

    test("a delivery is written and rolled back with its operation's Unit of Work", function* (db) {
      const account = yield* newAccount(db, "default");
      const op = operation(account);
      yield* scoped(function* () {
        const s = yield* unitOfWork(db);
        yield* call(async () => {
          await s.operations.open(op);
          await s.deliveries.enqueue(delivery(op.id));
        });
      });
      assert.deepEqual(yield* viewIn(db, (q) => call(() => q.deliveries.of(op.id))), []);
    });
  });
}
