import { initializeTestSchema } from "./fixtures/schema.ts";
import { afterEach, beforeEach, describe, it } from "@std/testing/bdd";
import { openFixture } from "./fixtures/lifecycle.ts";
import { useTestSchema } from "./fixtures/database.ts";
import { billingEngine } from "./fixtures/billing.ts";
import { joined } from "../src/core/effects.ts";
import { strict as assert } from "node:assert";

import { call, run } from "effection";
import { BillingLedger } from "../src/billing/ledger.ts";
import type { SubscriptionState } from "../src/billing/entitlements.ts";
describe("With an isolated SQL environment", () => {
  /** Acquire the environment for one case. The matching afterEach closes its owner, including failed setup. */
  function setUp() {
    return openFixture(function* () {
      const { sql, connect } = yield* useTestSchema("billing_ledger", 4);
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

  // Provider or checkout progress must not silently grant unrelated account authority. The scenario checks the recorded billing state and its permitted effects.
  it("billing reconciles current provider state, immutable bindings and durable grace", async () => {
    let { sql, connect } = environment!.value;

    const url = Deno.env.get("DIDDAEMON_TEST_DATABASE_URL");
    assert.ok(url);

    const accountId = crypto.randomUUID();
    let current: SubscriptionState = {
      accountId,
      customerId: "cus_one",
      subscriptionId: "sub_one",
      priceId: "price_one",
      status: "active",
      periodEnd: Date.now() + 86400000,
      cancelAtPeriodEnd: false,
      pauseCollection: false,
    };
    let fetches = 0;
    const provider = {
      /** Subscription test double: define this dependency's response or failure for the enclosing scenario. */
      *subscription() {
        fetches++;
        return yield* call(() => ({ ...current }));
      },
    };
    await initializeTestSchema(sql);
    await sql`INSERT INTO accounts(account_id,lead,capabilities,tenant) VALUES(${accountId},'edge','{hold}','default')`;
    let ledger = new BillingLedger(billingEngine(sql), provider);
    assert.equal((await run(() => ledger.access(accountId))).ordinary, false);
    await run(() => ledger.bind(accountId, "cus_one", "price_one"));
    await assert.rejects(
      () => run(() => ledger.bind(accountId, "cus_other", "price_one")),
      /immutable/,
    );
    const notice = { eventId: "evt_one", customerId: "cus_one", subscriptionId: "sub_one" };
    await run(() => ledger.receive(notice));
    await run(() => ledger.receive(notice));
    await assert.rejects(
      () => run(() => ledger.receive({ ...notice, subscriptionId: "sub_other" })),
      /immutable/,
    );
    assert.equal(await run(() => ledger.processOne()), true);
    assert.equal((await run(() => ledger.access(accountId))).expansion, true);
    assert.ok((await run(() => ledger.access(accountId))).validUntil! <= Date.now() + 300000);
    assert.equal(await run(() => ledger.processOne()), false);
    assert.equal(fetches, 1);
    // An old event contains no trusted status. Fetch the provider's current canceled state.
    current = { ...current, status: "canceled" };
    await run(() => ledger.receive({ ...notice, eventId: "evt_late_old_notification" }));
    await run(() => ledger.processOne());
    assert.equal((await run(() => ledger.access(accountId))).ordinary, false);
    current = { ...current, status: "past_due", pastDueSince: 0 };
    await run(() => ledger.receive({ ...notice, eventId: "evt_payment_failure" }));
    await run(() => ledger.processOne());
    const [first] =
      await sql`SELECT state FROM billing_subscriptions WHERE subscription_id='sub_one'`;
    assert.ok(first.state.pastDueSince > 0, "local observation ignores adapter grace timestamp");
    assert.equal((await run(() => ledger.access(accountId))).reason, "payment_grace");
    await sql.end();
    sql = connect({
      max: 4,
      /** Suppress expected PostgreSQL notices; SQL failures still reject. */
      onnotice() {},
    });
    ledger = new BillingLedger(billingEngine(sql), provider);
    await run(() => ledger.receive({ ...notice, eventId: "evt_duplicate_failure" }));
    await run(() => ledger.processOne());
    const [second] =
      await sql`SELECT state FROM billing_subscriptions WHERE subscription_id='sub_one'`;
    assert.equal(second.state.pastDueSince, first.state.pastDueSince);
    assert.equal((await run(() => ledger.access(crypto.randomUUID()))).ordinary, false);
    // Missed webhooks cannot leave authorization valid indefinitely.
    await sql`UPDATE billing_subscriptions SET checked_at=${Date.now() - 300001}`;
    assert.equal((await run(() => ledger.access(accountId))).ordinary, false);
    current = { ...current, status: "active" };
    assert.equal(
      await run(() => ledger.processOne()),
      true,
      "periodic refresh works without an event",
    );
    assert.equal((await run(() => ledger.access(accountId))).ordinary, true);
    current = { ...current, accountId: crypto.randomUUID() };
    await run(() => ledger.receive({ ...notice, eventId: "evt_mismatch" }));
    await assert.rejects(() => run(() => ledger.processOne()), /mismatch/);
    const [pending] = await sql`SELECT complete FROM billing_events WHERE event_id='evt_mismatch'`;
    assert.equal(pending.complete, false);
    assert.equal((await run(() => ledger.access(accountId))).ordinary, false);
    assert.equal(await run(() => ledger.processOne()), false, "failed event backs off");
    assert.equal((await run(() => ledger.access(accountId))).protective, true);
  });
});
describe("With an isolated SQL environment", () => {
  /** Acquire the environment for one case. The matching afterEach closes its owner, including failed setup. */
  function setUp() {
    return openFixture(function* () {
      const { sql } = yield* useTestSchema("billing_ledger", 4);
      yield* joined(async () => {
        await initializeTestSchema(sql);
      });
      return { sql };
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

  // A stopped caller must not leave owned work running. The scenario exposes the lifetime boundary and checks the resulting state before dependencies are released.
  it("billing cancellation retains the customer lease until an outstanding provider fetch settles", async () => {
    const { sql } = environment!.value;

    const url = Deno.env.get("DIDDAEMON_TEST_DATABASE_URL");
    assert.ok(url);

    let settle!: (state: SubscriptionState) => void;
    let entered!: () => void;
    const pending = new Promise<SubscriptionState>((resolve) => {
      settle = resolve;
    });
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const { joined } = await import("../src/core/effects.ts");
    let calls = 0;
    const provider = {
      /** Subscription test double: define this dependency's response or failure for the enclosing scenario. */
      *subscription() {
        calls++;
        entered();
        return yield* joined(() => pending);
      },
    };
    const accountId = crypto.randomUUID();
    const state: SubscriptionState = {
      accountId,
      customerId: "cus_cancel",
      subscriptionId: "sub_cancel",
      priceId: "price_one",
      status: "active",
      periodEnd: Date.now() + 86400000,
      cancelAtPeriodEnd: false,
      pauseCollection: false,
    };
    let task: ReturnType<typeof run> | undefined;
    try {
      await sql`INSERT INTO accounts(account_id,lead,capabilities,tenant) VALUES(${accountId},'edge','{hold}','default')`;
      const ledger = new BillingLedger(billingEngine(sql), provider);
      await run(() => ledger.bind(accountId, state.customerId, state.priceId));
      await run(() =>
        ledger.receive({
          eventId: "evt_cancel",
          customerId: state.customerId,
          subscriptionId: state.subscriptionId,
        })
      );
      task = run(() => ledger.processOne());
      await Promise.race([
        started,
        task.then(() => {
          throw new Error("worker exited before fetch");
        }),
      ]);
      assert.equal(
        await run(() => ledger.processOne()),
        false,
        "concurrent worker cannot fetch the same customer",
      );
      const halted = task.halt().then(() => {});
      assert.equal(
        await run(() => ledger.processOne()),
        false,
        "cancellation cannot release the pending fetch lease",
      );
      assert.equal(calls, 1);
      settle(state);
      await halted;
      const [row] = await sql`SELECT complete FROM billing_events WHERE event_id='evt_cancel'`;
      assert.equal(row.complete, false, "interrupted work stays durable");
      assert.equal(await run(() => ledger.processOne()), true);
      assert.equal((await run(() => ledger.access(accountId))).ordinary, true);
    } finally {
      settle(state);
      await task?.halt();
    }
  });
});

describe("With an isolated SQL environment", () => {
  /** Acquire the environment for one case. The matching afterEach closes its owner, including failed setup. */
  function setUp() {
    return openFixture(function* () {
      const { sql, connect } = yield* useTestSchema("billing_ledger", 4);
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

  // Provider or checkout progress must not silently grant unrelated account authority. The scenario checks the recorded billing state and its permitted effects.
  it("oldest due subscription refresh survives continuous notifications and ledger restart", async () => {
    let { sql, connect } = environment!.value;

    const url = Deno.env.get("DIDDAEMON_TEST_DATABASE_URL");
    assert.ok(url);
    assert.ok(new URL(url).pathname.endsWith("_test"));

    const states = new Map<string, SubscriptionState>();
    const calls: string[] = [];
    const provider = {
      /** Subscription test double: define this dependency's response or failure for the enclosing scenario. */
      *subscription(id: string) {
        calls.push(id);
        return yield* call(() => states.get(id)!);
      },
    };

    let ledger = new BillingLedger(billingEngine(sql), provider);
    for (const name of ["busy", "quiet"]) {
      const state: SubscriptionState = {
        accountId: crypto.randomUUID(),
        customerId: "cus_" + name,
        subscriptionId: "sub_" + name,
        priceId: "price_fixture",
        status: "active",
        periodEnd: Date.now() + 86400000,
        cancelAtPeriodEnd: false,
        pauseCollection: false,
      };
      states.set(state.subscriptionId, state);
      await sql`INSERT INTO accounts(account_id,lead,capabilities,tenant) VALUES(${state.accountId},'edge','{hold}','default')`;
      await run(() => ledger.bind(state.accountId, state.customerId, state.priceId));
      await run(() =>
        ledger.receive({
          eventId: "evt_initial_" + name,
          customerId: state.customerId,
          subscriptionId: state.subscriptionId,
        })
      );
      await run(() => ledger.processOne());
    }
    calls.length = 0;
    await sql`UPDATE billing_subscriptions SET checked_at=${
      Date.now() - 120000
    } WHERE subscription_id='sub_quiet'`;
    for (let index = 0; index < 3; index++) {
      await run(() =>
        ledger.receive({
          eventId: "evt_continuous_" + index,
          customerId: "cus_busy",
          subscriptionId: "sub_busy",
        })
      );
      // Persisted due times, not an in-memory alternation cursor, survive each restart.
      await sql.end();
      sql = connect({
        max: 4,
        /** Suppress expected PostgreSQL notices; SQL failures still reject. */
        onnotice() {},
      });
      ledger = new BillingLedger(billingEngine(sql), provider);
      await run(() => ledger.processOne());
      assert.equal(
        calls[0],
        "sub_quiet",
        "overdue quiet account must refresh ahead of newer notifications",
      );
    }
    assert.deepEqual(
      calls,
      ["sub_quiet", "sub_busy", "sub_busy"],
      "refresh cannot starve events either",
    );
    assert.equal(
      (await run(() => ledger.access(states.get("sub_quiet")!.accountId))).ordinary,
      true,
    );
  });
});
