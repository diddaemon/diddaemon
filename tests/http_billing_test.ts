import { strict as assert } from "node:assert";
import { call, run } from "effection";
import { billingRoute, billingWebhook } from "../src/adapters/http/billing.ts";
import type { BillingPort } from "../src/core/ports/billing.ts";
import { BillingWebhookRejected } from "../src/billing/service.ts";
import { stripeConfiguration } from "../src/billing/stripe.ts";
import type { Account } from "../src/core/ports/accounts.ts";
import { systemClock } from "../src/core/ports/clock.ts";
import { MemoryDatabase } from "./support/memory/database.ts";

/** Provider or checkout progress must not silently grant unrelated account authority. The scenario checks the recorded billing state and its permitted effects. */
Deno.test("billing is explicitly configured", async () => {
  assert.equal(stripeConfiguration(() => undefined, "https://app.example.test"), undefined);
  assert.throws(
    () =>
      stripeConfiguration(
        (key) => key === "STRIPE_SECRET_KEY" ? "sk_test_fixture" : undefined,
        "https://app.example.test",
      ),
    /complete/,
  );
  const account: Account = {
    account_id: crypto.randomUUID(),
    tenant: "default",
    email: "fixture@example.test",
    status: "ready",
    lead: "edge",
    capabilities: ["hold"],
    schemas: null,
    display_name: null,
    aid: "E".repeat(44),
    head: "E".repeat(44),
  };
  let invoked = 0;
  const port: BillingPort = {
    /** Portal test double: define this dependency's response or failure for the enclosing scenario. */
    *portal() {
      return yield* call(() => ({ state: "queued" }));
    },
    /** Ordinary test double: define this dependency's response or failure for the enclosing scenario. */
    *ordinary() {
      return yield* call(() => false);
    },
    /** Return the view observation from the supplied fixture state; the caller owns assertions and next actions. */
    *view() {
      return yield* call(() => ({ enabled: true }));
    },
    /** Stream start callback: expose the selected bytes or cancellation observation to the surrounding transport scenario. */
    *start() {
      invoked++;
      return yield* call(() => ({ state: "queued" }));
    },
    /** Webhook test double: define this dependency's response or failure for the enclosing scenario. */
    *webhook() {
      yield* call(() => {});
    },
  };
  const input = {
    method: "POST",
    path: "/v1/billing/checkout",
    account,
    port,
    operationId: crypto.randomUUID(),
    body: {},
    /** Where a billing read is admitted; this scenario reads no billing state through a port. */
    admission: { db: new MemoryDatabase(), clock: systemClock },
  };
  assert.equal((await run(() => billingRoute({ ...input, account: undefined })))?.status, 401);
  assert.equal(
    (await run(() => billingRoute({ ...input, body: { priceId: "price_other" } })))?.status,
    400,
  );
  assert.equal(invoked, 0);
  assert.equal((await run(() => billingRoute({ ...input })))?.status, 202);
  assert.equal(invoked, 1);
  assert.equal(
    (await run(() => billingRoute({ ...input, port: undefined })))?.status,
    503,
  );
  const disabled = await run(() =>
    billingRoute({ ...input, method: "GET", path: "/v1/billing", port: undefined })
  );
  assert.deepEqual(await disabled!.json(), { enabled: false });
});

/** Keep the inputs and observable outcomes together: the actions below establish the behavior named by this test, including its negative cases. */
Deno.test("webhook admission preserves raw bytes and acknowledges only durable acceptance", async () => {
  let received = "", fail: "signature" | "storage" | undefined;
  const port: BillingPort = {
    /** Portal test double: define this dependency's response or failure for the enclosing scenario. */
    *portal() {
      return yield* call(() => ({ state: "queued" }));
    },
    /** Ordinary test double: define this dependency's response or failure for the enclosing scenario. */
    *ordinary() {
      return yield* call(() => false);
    },
    /** Return the view observation from the supplied fixture state; the caller owns assertions and next actions. */
    *view() {
      return yield* call(() => ({}));
    },
    /** Stream start callback: expose the selected bytes or cancellation observation to the surrounding transport scenario. */
    *start() {
      return yield* call(() => ({}));
    },
    /** Webhook test double: define this dependency's response or failure for the enclosing scenario. */
    *webhook(raw, signature) {
      yield* call(() => {
        assert.equal(signature, "signed-fixture");
        received = raw;
        if (fail === "signature") throw new BillingWebhookRejected();
        if (fail === "storage") throw new Error("database unavailable");
      });
    },
  };
  /** Admission let every delivery of this scenario in. */
  const budget = true;
  /** Perform one request with the scenario inputs and return the response for assertions. */
  const request = (body: string, signature = "signed-fixture") =>
    new Request("https://app.example.test/v1/billing/webhook", {
      method: "POST",
      headers: { "stripe-signature": signature },
      body,
    });
  const raw = '{ "fixture":true }\n';
  assert.equal((await run(() => billingWebhook(request(raw), port, budget))).status, 200);
  assert.equal(received, raw);
  fail = "signature";
  assert.equal((await run(() => billingWebhook(request(raw), port, budget))).status, 400);
  fail = "storage";
  assert.equal((await run(() => billingWebhook(request(raw), port, budget))).status, 503);
  assert.equal(
    (await run(() => billingWebhook(request("x".repeat(262145)), port, budget))).status,
    400,
  );
  assert.equal((await run(() => billingWebhook(request(raw, ""), port, budget))).status, 400);
});
