import { initializeTestSchema } from "./fixtures/schema.ts";
import { afterEach, beforeEach, describe, it } from "@std/testing/bdd";
import { openFixture } from "./fixtures/lifecycle.ts";
import { useTestSchema } from "./fixtures/database.ts";
import { billingEngine } from "./fixtures/billing.ts";
import { StripeBilling } from "../src/billing/stripe.ts";
import { joined } from "../src/core/effects.ts";
import { strict as assert } from "node:assert";

import Stripe from "stripe";
import { call, run, suspend } from "effection";
import { billingPass, BillingService } from "../src/billing/service.ts";

describe("With an isolated SQL environment", () => {
  /** Acquire the environment for one case. The matching afterEach closes its owner, including failed setup. */
  function setUp() {
    return openFixture(function* () {
      const { sql } = yield* useTestSchema("billing_service", 4);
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

  // Provider or checkout progress must not silently grant unrelated account authority. The scenario checks the recorded billing state and its permitted effects.
  it("configured billing composes signed durable admission without granting checkout authority", async () => {
    const { sql } = environment!.value;

    const url = Deno.env.get("DIDDAEMON_TEST_DATABASE_URL");
    assert.ok(url);
    assert.ok(new URL(url).pathname.endsWith("_test"));

    const key = crypto.getRandomValues(new Uint8Array(32));
    const secret = "whsec_service_fixture";
    const configuration = {
      key: "sk_test_fixture",
      webhookSecret: secret,
      priceId: "price_fixture",
      live: false,
      origin: "http://127.0.0.1",
    };
    const service = new BillingService(
      billingEngine(sql),
      new StripeBilling(configuration),
      configuration,
      key,
    );
    const accountId = crypto.randomUUID();
    try {
      await sql`INSERT INTO accounts(account_id,lead,capabilities,tenant) VALUES(${accountId},'edge','{hold}','default')`;
      await sql`UPDATE accounts SET status='ready' WHERE account_id=${accountId}`;
      await sql`INSERT INTO profiles(account_id,tenant,email) VALUES(${accountId},'default','fixture@example.test')`;
      const view = await run(() => service.view(accountId));
      assert.equal(view.enabled, true);
      assert.equal(view.mode, "test");
      assert.equal(view.can_manage, false);
      assert.equal(view.access.ordinary, false);
      const checkout = await run(() => service.start(accountId, crypto.randomUUID()));
      assert.equal(checkout!.state, "queued");
      assert.equal(await run(() => service.ordinary(accountId)), false);
      const payload = JSON.stringify({
        id: "evt_service",
        object: "event",
        livemode: false,
        type: "customer.subscription.updated",
        data: { object: { id: "sub_fixture", customer: "cus_fixture" } },
      });
      const signature = await Stripe.webhooks.generateTestHeaderStringAsync({ payload, secret });
      await assert.rejects(
        () => run(() => service.webhook(payload + " ", signature)),
        /invalid billing/,
      );
      const [none] = await sql`SELECT count(*)::int AS n FROM billing_events`;
      assert.equal(none.n, 0);
      await run(() => service.webhook(payload, signature));
      await run(() => service.webhook(payload, signature));
      const [one] = await sql`SELECT count(*)::int AS n FROM billing_events`;
      assert.equal(one.n, 1);
      assert.equal(
        await run(() => service.ordinary(accountId)),
        false,
        "signed notification alone never grants paid authority",
      );
      await sql`INSERT INTO billing_customers(account_id,customer_id,price_id) VALUES(${accountId},'cus_fixture','price_fixture')`;
      assert.equal((await run(() => service.view(accountId))).can_manage, true);
      assert.equal(
        (await run(() => service.portal(accountId, crypto.randomUUID()))).state,
        "queued",
      );
      await sql`UPDATE accounts SET status='pending' WHERE account_id=${accountId}`;
      await assert.rejects(() => run(() => service.view(accountId)), /authorization/);
      await assert.rejects(
        () => run(() => service.portal(accountId, crypto.randomUUID())),
        /authorization/,
      );
    } finally {
      service.close();
      key.fill(0);
    }
  });
});

/** A stopped caller must not leave owned work running. The scenario exposes the lifetime boundary and checks the resulting state before dependencies are released. */
Deno.test("billing flow failure does not starve later queues and cancellation ends the pass", async () => {
  const visited: string[] = [];
  const result = await run(() =>
    billingPass([
      function* () {
        visited.push("checkout");
        yield* call(() => Promise.resolve());
        throw new Error("provider checkout unavailable");
      },
      function* () {
        visited.push("portal");
        yield* call(() => Promise.resolve());
        throw new Error("provider portal unavailable");
      },
      function* () {
        visited.push("ledger");
        yield* call(() => Promise.resolve());
        return true;
      },
    ])
  );
  assert.equal(result, true);
  assert.deepEqual(visited, ["checkout", "portal", "ledger"]);
  let entered!: () => void, cleaned = false, later = false;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const pending = run(() =>
    billingPass([
      function* () {
        try {
          entered();
          yield* suspend();
          return false;
        } finally {
          cleaned = true;
        }
      },
      function* () {
        later = true;
        yield* call(() => Promise.resolve());
        return true;
      },
    ])
  );
  await started;
  await pending.halt();
  assert.equal(cleaned, true);
  assert.equal(later, false, "cancellation is never treated as an ordinary provider failure");
});
