import { initializeTestSchema } from "./fixtures/schema.ts";
import { afterEach, beforeEach, describe, it } from "@std/testing/bdd";
import { openFixture } from "./fixtures/lifecycle.ts";
import { useTestSchema } from "./fixtures/database.ts";
import { billingEngine } from "./fixtures/billing.ts";
import { joined } from "../src/core/effects.ts";
import { strict as assert } from "node:assert";

import { call, run } from "effection";
import { CheckoutReconciler } from "../src/billing/checkout-reconciler.ts";
import { CheckoutFlow } from "../src/billing/checkout.ts";
import { BillingLedger } from "../src/billing/ledger.ts";

describe("With an isolated SQL environment", () => {
  /** Acquire the environment for one case. The matching afterEach closes its owner, including failed setup. */
  function setUp() {
    return openFixture(function* () {
      const { sql, connect } = yield* useTestSchema("billing_checkout_reconciliation", 5);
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
  it("checkout discovery survives missing webhooks and replay without granting checkout authority", async () => {
    let { sql, connect } = environment!.value;

    const url = Deno.env.get("DIDDAEMON_TEST_DATABASE_URL");
    assert.ok(url);
    assert.ok(new URL(url).pathname.endsWith("_test"));

    const account = crypto.randomUUID();
    const checkoutKey = crypto.getRandomValues(new Uint8Array(32));
    const checkoutFlows: CheckoutFlow[] = [];
    const checkoutProvider = {
      /** Inject the create customer failure when this callback is reached; the scenario specifies the expected rejection. */
      *createCustomer() {
        return yield* call<string>(() => {
          throw new Error("must not create customer");
        });
      },
      /** Inject the checkout failure when this callback is reached; the scenario specifies the expected rejection. */
      *checkout() {
        return yield* call<{ sessionId: string; url: string; expiresAt: number }>(() => {
          throw new Error("must not create checkout");
        });
      },
    };
    let status: "open" | "complete" | "expired" = "open", mismatched = false;
    let ambiguousInbox = true, providerCalls = 0;
    const provider = {
      /** Check checkout status against the observations supplied by the scenario. */
      *checkoutStatus(sessionId: string) {
        providerCalls++;
        return yield* call(() => ({
          sessionId,
          accountId: mismatched ? crypto.randomUUID() : account,
          customerId: "cus_reconcile",
          status,
          ...(status === "complete" ? { subscriptionId: "sub_reconcile" } : {}),
        }));
      },
      /** Subscription test double: define this dependency's response or failure for the enclosing scenario. */
      *subscription(subscriptionId: string) {
        return yield* call(() => ({
          accountId: account,
          customerId: "cus_reconcile",
          subscriptionId,
          priceId: "price_fixture",
          status: "active",
          periodEnd: Date.now() + 3600000,
          cancelAtPeriodEnd: false,
          pauseCollection: false,
        }));
      },
    };
    try {
      await sql`INSERT INTO accounts(account_id,lead,capabilities,tenant) VALUES(${account},'edge','{hold}','default')`;
      await sql`INSERT INTO billing_customers(account_id,customer_id,price_id) VALUES(${account},'cus_reconcile','price_fixture')`;
      /** Perform the local insert action through Date.now; callers keep the resulting scenario assertions. */
      const insert = async (sessionId: string) => {
        await sql`INSERT INTO billing_checkouts(operation_id,account_id,price_id,customer_request_id,checkout_request_id,state,created_at,session_id)
        VALUES(${crypto.randomUUID()},${account},'price_fixture',${crypto.randomUUID()},${crypto.randomUUID()},'expired',${Date.now()},${sessionId})`;
      };
      await insert("cs_reconcile");
      let checkout = new CheckoutFlow(
        billingEngine(sql),
        checkoutProvider,
        "price_fixture",
        checkoutKey,
      );
      checkoutFlows.push(checkout);
      await assert.rejects(
        () => run(() => checkout.admit(account, crypto.randomUUID())),
        /reconcil/,
      );
      let ledger = new BillingLedger(billingEngine(sql), provider);
      let reconciler = new CheckoutReconciler(billingEngine(sql), provider, {
        /** Inject the receive failure when this callback is reached; the scenario specifies the expected rejection. */
        *receive(notice) {
          yield* ledger.receive(notice);
          if (ambiguousInbox) throw new Error("inbox committed before process died");
        },
      });
      assert.equal(await run(() => reconciler.processOne()), true);
      assert.equal(
        await run(() => reconciler.processOne()),
        false,
        "open sessions have bounded polling",
      );
      assert.equal(providerCalls, 1);
      status = "complete";
      mismatched = true;
      await sql`UPDATE billing_checkouts SET reconciliation_after=0`;
      await assert.rejects(() => run(() => reconciler.processOne()), /identity mismatch/);
      const [none] = await sql`SELECT count(*)::int AS n FROM billing_events`;
      assert.equal(none.n, 0);
      mismatched = false;
      await sql`UPDATE billing_checkouts SET reconciliation_after=0`;
      await assert.rejects(() => run(() => reconciler.processOne()), /process died/);
      assert.equal(
        (await run(() => ledger.access(account))).ordinary,
        false,
        "completed checkout alone never grants authority",
      );
      await sql.end();
      sql = connect({
        max: 5,
        /** Suppress expected PostgreSQL notices; SQL failures still reject. */
        onnotice() {},
      });
      ledger = new BillingLedger(billingEngine(sql), provider);
      reconciler = new CheckoutReconciler(billingEngine(sql), provider, ledger);
      checkout = new CheckoutFlow(
        billingEngine(sql),
        checkoutProvider,
        "price_fixture",
        checkoutKey,
      );
      checkoutFlows.push(checkout);
      ambiguousInbox = false;
      await sql`UPDATE billing_checkouts SET reconciliation_after=0`;
      assert.equal(await run(() => reconciler.processOne()), true);
      assert.equal(
        await run(() => reconciler.processOne()),
        false,
        "resolved sessions stop polling",
      );
      const [event] = await sql`SELECT * FROM billing_events`;
      assert.equal(event.event_id, "checkout-reconcile:cs_reconcile");
      const [count] = await sql`SELECT count(*)::int AS n FROM billing_events`;
      assert.equal(count.n, 1, "lost completion marker replays one immutable notice");
      assert.equal((await run(() => ledger.access(account))).ordinary, false);
      await assert.rejects(
        () => run(() => checkout.admit(account, crypto.randomUUID())),
        /reconcil/,
        "discovery marker cannot bypass a pending subscription fetch",
      );
      await run(() => ledger.processOne());
      await assert.rejects(
        () => run(() => checkout.admit(account, crypto.randomUUID())),
        /existing subscription/,
      );
      assert.equal(
        (await run(() => ledger.access(account))).ordinary,
        true,
        "only authoritative subscription fetch grants access",
      );
      await insert("cs_expired");
      status = "expired";
      assert.equal(await run(() => reconciler.processOne()), true);
      assert.equal(await run(() => reconciler.processOne()), false);
      const [terminal] =
        await sql`SELECT reconciled_at FROM billing_checkouts WHERE session_id='cs_expired'`;
      assert.ok(terminal.reconciled_at);
      const [final] = await sql`SELECT count(*)::int AS n FROM billing_events`;
      assert.equal(final.n, 1, "expiration creates no subscription notice");
    } finally {
      for (const flow of checkoutFlows) flow.close();
      checkoutKey.fill(0);
    }
  });
});
