/**
 * The BillingStore contract. Only PostgreSQL implements billing (the memory engine does not), so
 * accounts are seeded with SQL here and the account lock is observed from a second connection.
 */
import { describe } from "@std/testing/bdd";
import { call, type Operation, run, scoped, spawn } from "effection";
import { strict as assert } from "node:assert";
import type { Sql } from "postgres";
import { PostgresDatabase } from "../../src/adapters/postgres/gateway/database.ts";
import { PostgresBillingLeases } from "../../src/adapters/postgres/gateway/billing.ts";
import { commit, unitOfWork } from "../../src/core/ports/unit-of-work.ts";
import { useTestSchema } from "../fixtures/database.ts";
import { initializeTestSchema } from "../fixtures/schema.ts";
import { contractCases, publicEdge, viewIn, writeIn } from "./harness.ts";
import { DEFAULT_SIGNUP_PROFILE } from "../../src/account-profile.ts";
import { billingEngine } from "../fixtures/billing.ts";
import { BillingPortalFlow } from "../../src/billing/portal.ts";
import type { GatewayDatabase } from "../../src/core/ports/gateway-stores.ts";

let sql: Sql;
const failed = new Error("the work failed");

/** A new account; its id. */
async function account(): Promise<string> {
  const id = crypto.randomUUID();
  await sql`INSERT INTO accounts(account_id,lead,capabilities,tenant)
    VALUES(${id},'edge','{hold}','default')`;
  return id;
}

/** Whether another connection finds the account row locked. */
async function rowLocked(id: string): Promise<boolean> {
  try {
    await sql.begin((tx) => tx`SELECT 1 FROM accounts WHERE account_id=${id} FOR UPDATE NOWAIT`);
    return false;
  } catch (error) {
    if ((error as { code?: string }).code === "55P03") return true;
    throw error;
  }
}

/** A queued checkout of `account`, as admission records it at `createdAt`. */
function queued(account: string, createdAt: number) {
  return {
    operationId: crypto.randomUUID(),
    accountId: account,
    priceId: "price_fixture",
    customerRequestId: crypto.randomUUID(),
    checkoutRequestId: crypto.randomUUID(),
    createdAt,
  };
}

/** A ready account with a customer, an active first edge, and a second edge pending; its id. */
function* recoverable(db: GatewayDatabase): Operation<{ id: string; next: string }> {
  const first = publicEdge(), next = publicEdge();
  const id = crypto.randomUUID();
  yield* writeIn(db, (s) =>
    call(async () => {
      await s.accounts.create({
        id,
        tenant: "default",
        email: `${id}@example.test`,
        profile: DEFAULT_SIGNUP_PROFILE,
        edge: first,
      });
      await s.accounts.activate(id, "1".repeat(44), first.aid);
      await s.accounts.pendEdge(id, next);
    }));
  yield* call(() =>
    sql`INSERT INTO billing_customers(account_id,customer_id,price_id)
      VALUES(${id},${`cus_${id}`},'price_fixture')`
  );
  return { id, next: next.aid };
}

/** Recovery or rotation as the gateway applies it: the account's root moves to `edge`. */
function recover(db: GatewayDatabase, id: string, edge: string) {
  return writeIn(db, (s) => call(() => s.accounts.rotateEdge(id, "2".repeat(44), edge)));
}

/** A portal flow whose provider answers with a fixed URL and records each request. */
function portalFlow(requests: string[]) {
  const key = crypto.getRandomValues(new Uint8Array(32));
  return new BillingPortalFlow(billingEngine(sql), {
    portal(_customer: string, operation: string) {
      return call(() => {
        requests.push(operation);
        return Promise.resolve("https://billing.stripe.com/p/session/fixture");
      });
    },
  }, key);
}

describe("postgres: BillingStore", () => {
  const test = contractCases(function* () {
    const fixture = yield* useTestSchema("billing_store", 4);
    yield* call(() => initializeTestSchema(fixture.sql));
    sql = fixture.sql;
    return { db: new PostgresDatabase(fixture.sql) };
  });

  test(
    "lockAccount says whether the account exists and holds the row until the Unit of Work ends",
    function* (
      db,
    ) {
      const id = yield* call(() => account());
      const held = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
      const order: string[] = [];
      const first = yield* spawn(function* () {
        const s = yield* unitOfWork(db);
        const known = yield* call(() => s.billing.lockAccount(id));
        const unknown = yield* call(() => s.billing.lockAccount(crypto.randomUUID()));
        held.resolve();
        yield* call(() => finish.promise);
        order.push("first committed");
        yield* commit(s);
        return [known, unknown];
      });
      yield* call(() => held.promise);
      assert.equal(yield* call(() => rowLocked(id)), true, "the row is exclusive while it is open");
      const second = yield* spawn(() =>
        writeIn(db, (s) =>
          call(async () => {
            const known = await s.billing.lockAccount(id);
            order.push("second locked");
            return known;
          }))
      );
      finish.resolve();
      assert.deepEqual(yield* first, [true, false]);
      assert.equal(yield* second, true);
      assert.deepEqual(order, ["first committed", "second locked"]);
      assert.equal(yield* call(() => rowLocked(id)), false, "the lock ends with its Unit of Work");
    },
  );

  test("a Unit of Work that throws records no billing write", function* (db) {
    const id = yield* call(() => account());
    try {
      yield* scoped(function* () {
        const s = yield* unitOfWork(db);
        yield* call(async () => {
          await s.billing.queueCheckout(queued(id, Date.now()));
          await s.billing.recordEvent(
            { eventId: "evt_rolled_back", customerId: "cus_x", subscriptionId: "sub_x" },
            Date.now(),
          );
        });
        throw failed;
      });
    } catch (error) {
      assert.equal(error, failed);
    }
    const seen = yield* viewIn(
      db,
      (q) =>
        call(
          async () => [
            await q.billing.latestCheckout(id),
            await q.billing.event("evt_rolled_back"),
          ],
        ),
    );
    assert.deepEqual(seen, [undefined, undefined]);
  });

  test("a customer binding and a notice keep what was recorded first", function* (db) {
    const id = yield* call(() => account());
    const notice = { eventId: "evt_one", customerId: "cus_one", subscriptionId: "sub_one" };
    yield* writeIn(db, (s) =>
      call(async () => {
        await s.billing.bindCustomer(id, "cus_one", "price_one");
        await s.billing.bindCustomer(id, "cus_other", "price_other");
        await s.billing.recordEvent(notice, 1);
        await s.billing.recordEvent({ ...notice, subscriptionId: "sub_other" }, 2);
      }));
    const seen = yield* viewIn(db, (q) =>
      call(async () => ({
        customer: await q.billing.customer(id),
        byId: await q.billing.customerById("cus_one"),
        event: await q.billing.event("evt_one"),
      })));
    assert.deepEqual(seen.customer, {
      account_id: id,
      customer_id: "cus_one",
      price_id: "price_one",
    });
    assert.deepEqual(seen.byId, seen.customer);
    assert.equal(seen.event?.subscription_id, "sub_one");
    assert.equal(seen.event?.complete, false);
  });

  test("queues are due at the time the caller passes", function* (db) {
    const id = yield* call(() => account());
    const checkout = queued(id, 1000);
    yield* writeIn(db, (s) =>
      call(async () => {
        await s.billing.queueCheckout(checkout);
        await s.billing.deferCheckout(checkout.operationId, 5000);
      }));
    const due = yield* viewIn(db, (q) =>
      call(async () => [
        (await q.billing.nextCheckout(4999))?.operation_id,
        (await q.billing.nextCheckout(5000))?.operation_id,
      ]));
    assert.deepEqual(due, [undefined, checkout.operationId]);
  });

  test("a lease excludes another session on its key; its writes need no commit", function* (db) {
    const leases = new PostgresBillingLeases(sql);
    const [one, two] = yield* call(() => Promise.all([leases.reserve(), leases.reserve()]));
    try {
      const taken = yield* call(async () => [
        await one.tryLock("ledger", "cus_one"),
        await two.tryLock("ledger", "cus_one"),
        await two.tryLock("checkout", "cus_one"),
        await two.tryLock("ledger", "cus_two"),
      ]);
      assert.deepEqual(taken, [true, false, true, true], "a lease is per queue and key");
      yield* call(() =>
        one.recordEvent({ eventId: "evt_leased", customerId: "c", subscriptionId: "s" }, 1)
      );
      assert.equal(
        (yield* viewIn(db, (q) => call(() => q.billing.event("evt_leased"))))?.event_id,
        "evt_leased",
      );
      yield* call(() => one.unlock("ledger", "cus_one"));
      assert.equal(yield* call(() => two.tryLock("ledger", "cus_one")), true);
    } finally {
      yield* call(async () => {
        await two.unlock("ledger", "cus_one");
        await two.unlock("checkout", "cus_one");
        await two.unlock("ledger", "cus_two");
      });
      one.release();
      two.release();
    }
  });
  test(
    "a recovery expires a portal queued before it, and it never reaches the provider",
    function* (db) {
      const { id, next } = yield* recoverable(db);
      const requests: string[] = [];
      const flow = portalFlow(requests);
      try {
        const queued = yield* call(() => run(() => flow.admit(id, crypto.randomUUID())));
        assert.equal(queued.state, "queued");
        yield* recover(db, id, next);
        assert.equal(yield* call(() => run(() => flow.processOne())), false, "nothing is due");
        assert.deepEqual(requests, []);
        const [row] = yield* call(() =>
          sql`SELECT state FROM billing_portals WHERE operation_id=${queued.operation_id}`
        );
        assert.equal(row.state, "expired");
      } finally {
        flow.close();
      }
    },
  );

  test("a recovery expires a ready portal and its read answers as expired", function* (db) {
    const { id, next } = yield* recoverable(db);
    const requests: string[] = [];
    const flow = portalFlow(requests);
    try {
      yield* call(() => run(() => flow.admit(id, crypto.randomUUID())));
      assert.equal(yield* call(() => run(() => flow.processOne())), true);
      assert.equal((yield* call(() => run(() => flow.get(id))))!.state, "ready");
      yield* recover(db, id, next);
      const read = yield* call(() => run(() => flow.get(id)));
      assert.equal(read!.state, "expired");
      assert.equal(read!.url, undefined);
      const [row] = yield* call(() =>
        sql`SELECT envelope FROM billing_portals WHERE account_id=${id}`
      );
      assert.equal(row.envelope, null);
    } finally {
      flow.close();
    }
  });

  test("a portal started after a recovery works", function* (db) {
    const { id, next } = yield* recoverable(db);
    const requests: string[] = [];
    const flow = portalFlow(requests);
    try {
      yield* call(() => run(() => flow.admit(id, crypto.randomUUID())));
      yield* recover(db, id, next);
      const fresh = yield* call(() => run(() => flow.admit(id, crypto.randomUUID())));
      assert.equal(fresh.state, "queued");
      assert.equal(yield* call(() => run(() => flow.processOne())), true);
      assert.equal(requests.length, 1);
      const read = yield* call(() => run(() => flow.get(id)));
      assert.equal(read!.state, "ready");
      assert.equal(read!.url, "https://billing.stripe.com/p/session/fixture");
    } finally {
      flow.close();
    }
  });

  test("a revocation that rolls back expires no portal", function* (db) {
    const { id, next } = yield* recoverable(db);
    const flow = portalFlow([]);
    try {
      const queued = yield* call(() => run(() => flow.admit(id, crypto.randomUUID())));
      try {
        yield* scoped(function* () {
          const s = yield* unitOfWork(db);
          yield* call(() => s.accounts.rotateEdge(id, "2".repeat(44), next));
          throw failed;
        });
      } catch (error) {
        assert.equal(error, failed);
      }
      const [row] = yield* call(() =>
        sql`SELECT state FROM billing_portals WHERE operation_id=${queued.operation_id}`
      );
      assert.equal(row.state, "queued");
    } finally {
      flow.close();
    }
  });
});
