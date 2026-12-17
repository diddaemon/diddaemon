import { strict as assert } from "node:assert";
import Stripe from "stripe";
import { run } from "effection";
import { StripeBilling } from "../src/billing/stripe.ts";

/** Provider or checkout progress must not silently grant unrelated account authority. The scenario checks the recorded billing state and its permitted effects. */
Deno.test("billing webhook admission verifies exact raw bytes, age and configured mode", async () => {
  const secret = "whsec_disposable_unit_test_only";
  const provider = new StripeBilling({
    key: "sk_test_disposable_fixture",
    webhookSecret: secret,
    live: false,
    origin: "http://127.0.0.1",
  });
  const payload = JSON.stringify({
    id: "evt_test",
    object: "event",
    livemode: false,
    type: "customer.subscription.updated",
    data: { object: { id: "sub_test", customer: "cus_test" } },
  });
  const signature = await Stripe.webhooks.generateTestHeaderStringAsync({ payload, secret });
  assert.deepEqual(await provider.verifyWebhook(payload, signature), {
    eventId: "evt_test",
    customerId: "cus_test",
    subscriptionId: "sub_test",
  });
  await assert.rejects(() => provider.verifyWebhook(payload + " ", signature));
  await assert.rejects(async () =>
    provider.verifyWebhook(
      payload,
      await Stripe.webhooks.generateTestHeaderStringAsync({ payload, secret: "wrong" }),
    )
  );
  await assert.rejects(async () =>
    provider.verifyWebhook(
      payload,
      await Stripe.webhooks.generateTestHeaderStringAsync({
        payload,
        secret,
        timestamp: Math.floor(Date.now() / 1000) - 600,
      }),
    )
  );
  const live = payload.replace('"livemode":false', '"livemode":true');
  await assert.rejects(
    async () =>
      provider.verifyWebhook(
        live,
        await Stripe.webhooks.generateTestHeaderStringAsync({ payload: live, secret }),
      ),
    /mode/,
  );
});

/** Provider or checkout progress must not silently grant unrelated account authority. The scenario checks the recorded billing state and its permitted effects. */
Deno.test("billing mutations require durable references before contacting Stripe", async () => {
  const provider = new StripeBilling({
    key: "sk_test_disposable_fixture",
    webhookSecret: "whsec_fixture",
    live: false,
    origin: "http://127.0.0.1",
  });
  const accountId = crypto.randomUUID();
  await assert.rejects(() => run(() => provider.createCustomer(accountId, "")), /durable/);
  await assert.rejects(
    () =>
      run(() =>
        provider.checkout({
          accountId,
          customerId: "cus_fixture",
          priceId: "price_fixture",
          operationId: "",
        })
      ),
    /durable/,
  );
  await assert.rejects(() => run(() => provider.portal("cus_fixture", "")), /durable/);
  await assert.rejects(() => run(() => provider.subscription("")), /reference/);
});
