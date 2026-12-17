import { initializeTestSchema } from "./fixtures/schema.ts";
import { afterEach, beforeEach, describe, it } from "@std/testing/bdd";
import { openFixture } from "./fixtures/lifecycle.ts";
import { useTestSchema } from "./fixtures/database.ts";
import { billingEngine } from "./fixtures/billing.ts";
import { joined } from "../src/core/effects.ts";
import { strict as assert } from "node:assert";

import { call, run } from "effection";
import { BillingPortalFlow } from "../src/billing/portal.ts";

describe("With an isolated SQL environment", () => {
  /** Acquire the environment for one case. The matching afterEach closes its owner, including failed setup. */
  function setUp() {
    return openFixture(function* () {
      const { sql, connect } = yield* useTestSchema("billing_portal", 5);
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

  // Recovery must preserve identity while changing the authority allowed to act. Follow the admission, interruption or replay conditions below and the resulting authority checks.
  it("billing portal persists customer-bound requests, limits replay", async () => {
    let { sql, connect } = environment!.value;

    const url = Deno.env.get("DIDDAEMON_TEST_DATABASE_URL");
    assert.ok(url);
    assert.ok(new URL(url).pathname.endsWith("_test"));

    const account = crypto.randomUUID(), other = crypto.randomUUID();
    const key = crypto.getRandomValues(new Uint8Array(32));
    const flows: BillingPortalFlow[] = [];
    const requests: { customer: string; operation: string }[] = [];
    let ambiguous = true;
    let enter: (() => void) | undefined, release: Promise<void> | undefined;
    const provider = {
      /** Portal test double: define this dependency's response or failure for the enclosing scenario. */
      *portal(customer: string, operation: string) {
        requests.push({ customer, operation });
        if (enter) enter();
        if (release) yield* call(() => release!);
        if (ambiguous) throw new Error("accepted response lost");
        return "https://billing.stripe.com/p/session/fixture";
      },
    };
    try {
      for (const id of [account, other]) {
        await sql`INSERT INTO accounts(account_id,lead,capabilities,tenant) VALUES(${id},'edge','{hold}','default')`;
      }
      await sql`INSERT INTO billing_customers(account_id,customer_id,price_id) VALUES(${account},'cus_portal','price_fixture')`;
      let flow = new BillingPortalFlow(billingEngine(sql), provider, key);
      flows.push(flow);
      await assert.rejects(
        () => run(() => flow.admit(other, crypto.randomUUID())),
        /not established/,
      );
      const operation = crypto.randomUUID();
      const admitted = await Promise.all(
        [operation, crypto.randomUUID()].map((id) => run(() => flow.admit(account, id))),
      );
      assert.equal(admitted[0].operation_id, admitted[1].operation_id);
      assert.equal(requests.length, 0, "durable admission precedes provider work");
      await assert.rejects(() => run(() => flow.processOne()), /response lost/);
      assert.equal(await run(() => flow.processOne()), false, "retry is bounded by backoff");
      await sql.end();
      sql = connect({
        max: 5,
        /** Suppress expected PostgreSQL notices; SQL failures still reject. */
        onnotice() {},
      });
      flow = new BillingPortalFlow(billingEngine(sql), provider, key);
      flows.push(flow);
      ambiguous = false;
      await sql`UPDATE billing_portals SET retry_after=0`;
      let unblock!: () => void;
      release = new Promise<void>((resolve) => {
        unblock = resolve;
      });
      const entered = new Promise<void>((resolve) => {
        enter = resolve;
      });
      const worker = run(() => flow.processOne());
      await entered;
      assert.equal(
        await run(() => flow.processOne()),
        false,
        "one provider request under concurrent workers",
      );
      unblock();
      await worker;
      release = undefined;
      enter = undefined;
      assert.equal(requests.length, 2);
      assert.deepEqual(
        requests[0],
        requests[1],
        "reopen repeats the stored customer and exact request identity",
      );
      const ready = await run(() => flow.get(account));
      assert.equal(ready!.state, "ready");
      assert.equal(ready!.url, "https://billing.stripe.com/p/session/fixture");
      assert.ok(ready!.expires_at! <= Date.now() + 4 * 60000);
      const [sealed] = await sql`SELECT * FROM billing_portals WHERE state='ready'`;
      assert.equal(
        JSON.stringify(sealed).includes("https://billing.stripe.com"),
        false,
        "SQL stores only a sealed bearer URL",
      );
      const wrong = new BillingPortalFlow(billingEngine(sql), provider, new Uint8Array(32));
      flows.push(wrong);
      await assert.rejects(() => run(() => wrong.get(account)));
      await sql`UPDATE billing_portals SET expires_at=expires_at+1 WHERE state='ready'`;
      await assert.rejects(() => run(() => flow.get(account)), "AAD rejects context mutation");
      await sql`UPDATE billing_portals SET expires_at=expires_at-1 WHERE state='ready'`;
      assert.equal((await run(() => flow.get(account)))!.url, ready!.url);

      assert.equal(await run(() => flow.get(other)), undefined);
      await sql`INSERT INTO billing_customers(account_id,customer_id,price_id) VALUES(${other},'cus_other','price_fixture')`;
      await assert.rejects(() => run(() => flow.admit(other, ready!.operation_id)), /conflict/);
      await sql`UPDATE billing_portals SET created_at=${Date.now() - 300000},expires_at=${
        Date.now() - 1000
      }`;
      assert.equal((await run(() => flow.get(account)))!.url, undefined);
      assert.equal(
        (await run(() => flow.admit(account, ready!.operation_id))).state,
        "expired",
        "same operation never extends replay window",
      );
      await run(() => flow.admit(account, crypto.randomUUID()));
      await run(() => flow.admit(account, crypto.randomUUID()));
      await sql`UPDATE billing_portals SET created_at=${Date.now() - 300000},expires_at=${
        Date.now() - 1000
      } WHERE state='queued'`;
      const calls = requests.length;
      await run(() => flow.processOne());
      assert.equal(
        requests.length,
        calls,
        "expired queued intents cannot create a provider session",
      );
      await assert.rejects(
        () => run(() => flow.admit(crypto.randomUUID(), crypto.randomUUID())),
        /authorization lost/,
        "an account that does not exist admits no portal",
      );
      const queued = await run(() => flow.admit(account, crypto.randomUUID()));
      await sql`DELETE FROM billing_customers WHERE customer_id='cus_other'`;
      await sql`UPDATE billing_customers SET account_id=${other} WHERE customer_id='cus_portal'`;
      assert.equal(await run(() => flow.processOne()), true);
      assert.equal(requests.length, calls, "an unbound customer gets no provider session");
      const [unbound] =
        await sql`SELECT state FROM billing_portals WHERE operation_id=${queued.operation_id}`;
      assert.equal(unbound.state, "expired");
      await sql`UPDATE billing_customers SET account_id=${account} WHERE customer_id='cus_portal'`;
      await run(() => flow.admit(account, crypto.randomUUID()));
      release = new Promise<void>(() => {});
      const enteredCancellation = new Promise<void>((resolve) => {
        enter = resolve;
      });
      const cancelled = run(() => flow.processOne());
      await enteredCancellation;
      await cancelled.halt();
      release = undefined;
      enter = undefined;
      // A halted provider scope must release its reserved connection and advisory lock.
      await sql`UPDATE billing_portals SET retry_after=0 WHERE state='queued'`;
      assert.equal(await run(() => flow.processOne()), true);
      assert.deepEqual(
        requests.at(-1),
        requests.at(-2),
        "cancellation retains the provider identity and releases ownership",
      );
      const [count] = await sql`SELECT count(*)::int AS n FROM billing_subscriptions`;
      assert.equal(count.n, 0, "portal creation grants no entitlement");
    } finally {
      for (const flow of flows) flow.close();
      key.fill(0);
    }
  });
});
