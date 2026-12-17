import { initializeTestSchema } from "./fixtures/schema.ts";
import { afterEach, beforeEach, describe, it } from "@std/testing/bdd";
import { openFixture } from "./fixtures/lifecycle.ts";
import { useTestSchema } from "./fixtures/database.ts";
import { billingEngine } from "./fixtures/billing.ts";
import { joined } from "../src/core/effects.ts";
import { strict as assert } from "node:assert";

import { call, run } from "effection";
import { CheckoutFlow } from "../src/billing/checkout.ts";

describe("With an isolated SQL environment", () => {
  /** Acquire the environment for one case. The matching afterEach closes its owner, including failed setup. */
  function setUp() {
    return openFixture(function* () {
      const { sql, connect } = yield* useTestSchema("billing_checkout", 4);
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
  it("checkout persists provider request identities before ambiguous retries and bounds old work", async () => {
    let { sql, connect } = environment!.value;

    const url = Deno.env.get("DIDDAEMON_TEST_DATABASE_URL");
    assert.ok(url);

    const accountId = crypto.randomUUID(), operationId = crypto.randomUUID();
    let customerCalls = 0, ambiguous = true;
    const requests: string[] = [];
    const key = crypto.getRandomValues(new Uint8Array(32));
    const flows: CheckoutFlow[] = [];
    const provider = {
      /** Create customer test double: define this dependency's response or failure for the enclosing scenario. */
      *createCustomer(_account: string, _operation: string) {
        customerCalls++;
        return yield* call(() => "cus_fixture");
      },
      /** Check checkout against the observations supplied by the scenario. */
      *checkout(input: { operationId: string }) {
        requests.push(input.operationId);
        return yield* call(() => {
          if (ambiguous) throw new Error("provider accepted; response was lost");
          return {
            sessionId: "cs_fixture",
            url: "https://checkout.stripe.com/c/pay/test_fixture",
            expiresAt: Date.now() + 3600000,
          };
        });
      },
    };
    try {
      await sql`INSERT INTO accounts(account_id,lead,capabilities,tenant) VALUES(${accountId},'edge','{hold}','default')`;
      assert.throws(
        () => new CheckoutFlow(billingEngine(sql), provider, "invalid", new Uint8Array()),
        /configured price/,
        "invalid configuration is rejected before touching encryption key material",
      );
      let flow = new CheckoutFlow(billingEngine(sql), provider, "price_fixture", key);
      flows.push(flow);
      const results = await Promise.all(
        [operationId, crypto.randomUUID()].map((id) => run(() => flow.admit(accountId, id))),
      );
      assert.equal(
        results[0]!.operation_id,
        results[1]!.operation_id,
        "concurrent tabs share one checkout",
      );
      assert.equal(results[0]!.state, "queued");
      assert.equal(customerCalls, 0, "admission must persist before provider mutation");
      await assert.rejects(() => run(() => flow.processOne()), /response was lost/);
      assert.equal(await run(() => flow.processOne()), false, "ambiguous failures back off");
      flow.close();
      await sql.end();
      sql = connect({
        max: 4,
        /** Suppress expected PostgreSQL notices; SQL failures still reject. */
        onnotice() {},
      });
      flow = new CheckoutFlow(billingEngine(sql), provider, "price_fixture", key);
      flows.push(flow);
      ambiguous = false;
      await sql`UPDATE billing_checkouts SET retry_after=0`;
      assert.equal(await run(() => flow.processOne()), true);
      assert.equal(customerCalls, 1, "accepted durable customer is reused after reopen");
      assert.equal(requests.length, 2);
      assert.equal(
        requests[0],
        requests[1],
        "ambiguous checkout repeats exactly the persisted Stripe key",
      );
      const ready = await run(() => flow.get(accountId));
      assert.equal(ready!.state, "ready");
      assert.equal(ready!.url, "https://checkout.stripe.com/c/pay/test_fixture");
      const [stored] =
        await sql`SELECT to_jsonb(c)::text AS text FROM billing_checkouts c WHERE operation_id=${
          ready!.operation_id
        }`;
      assert.ok(!stored.text.includes("checkout.stripe.com"));
      assert.equal(await run(() => flow.processOne()), false);
      // A ready Checkout URL is not proof of payment and writes no subscription entitlement.
      const [count] = await sql`SELECT count(*)::int AS n FROM billing_subscriptions`;
      assert.equal(count.n, 0);
      const other = crypto.randomUUID();
      await sql`INSERT INTO accounts(account_id,lead,capabilities,tenant) VALUES(${other},'edge','{hold}','default')`;
      await assert.rejects(() => run(() => flow.admit(other, ready!.operation_id)), /conflict/);
      assert.equal(await run(() => flow.get(other)), undefined);
      await assert.rejects(
        () => run(() => flow.admit(crypto.randomUUID(), crypto.randomUUID())),
        /authorization lost/,
        "an account that does not exist admits no checkout",
      );
      assert.equal((await run(() => flow.get(accountId)))!.operation_id, ready!.operation_id);
      await sql`UPDATE billing_checkouts SET state='expired' WHERE account_id=${accountId}`;
      await assert.rejects(
        () => run(() => flow.admit(accountId, crypto.randomUUID())),
        /reconcil/,
        "local expiration cannot authorize replacement before provider status is known",
      );
      await sql`UPDATE billing_checkouts SET reconciled_at=${Date.now()} WHERE account_id=${accountId}`;
      await run(() => flow.admit(accountId, crypto.randomUUID()));
      await sql`UPDATE billing_checkouts SET created_at=${
        Date.now() - 23 * 3600000
      } WHERE state='queued'`;
      assert.equal(await run(() => flow.processOne()), true);
      const [review] = await sql`SELECT state FROM billing_checkouts WHERE state='needs_review'`;
      assert.equal(review.state, "needs_review");
      assert.equal(
        requests.length,
        2,
        "old ambiguous intent cannot issue a fresh chargeable session",
      );
      await sql`INSERT INTO billing_subscriptions(subscription_id,customer_id,state,checked_at)
      VALUES('sub_existing','cus_fixture','{"status":"active"}'::jsonb,${Date.now()})`;
      await assert.rejects(
        () => run(() => flow.admit(accountId, crypto.randomUUID())),
        /existing subscription/,
      );
    } finally {
      for (const flow of flows) flow.close();
      key.fill(0);
    }
  });
});
