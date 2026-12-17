import { strict as assert } from "node:assert";
import { entitlement, type SubscriptionState } from "../src/billing/entitlements.ts";

/** Recovery must preserve identity while changing the authority allowed to act. Follow the admission, interruption or replay conditions below and the resulting authority checks. */
Deno.test("billing expiry and payment failure preserve recovery while restricting paid expansion", () => {
  const now = 1_800_000_000_000, day = 86400000;
  const active: SubscriptionState = {
    accountId: "account-one",
    customerId: "cus_one",
    subscriptionId: "sub_one",
    priceId: "price_configured",
    status: "active",
    periodEnd: now + day,
    cancelAtPeriodEnd: false,
    pauseCollection: false,
  };
  const expected = { accountId: "account-one", customerId: "cus_one", priceId: "price_configured" };
  assert.deepEqual(entitlement(active, expected, now), {
    ordinary: true,
    expansion: true,
    protective: true,
    reason: "active",
    validUntil: now + day,
  });
  assert.equal(entitlement({ ...active, cancelAtPeriodEnd: true }, expected, now).ordinary, true);
  assert.equal(entitlement(active, expected, now + day).ordinary, false);
  const overdue = { ...active, status: "past_due", pastDueSince: now - 6 * day };
  assert.deepEqual(entitlement(overdue, expected, now), {
    ordinary: true,
    expansion: false,
    protective: true,
    reason: "payment_grace",
    validUntil: now + day,
  });
  for (
    const state of [
      { ...overdue, pastDueSince: now - 7 * day },
      { ...overdue, pastDueSince: undefined },
      { ...active, status: "unpaid" },
      { ...active, status: "canceled" },
      { ...active, pauseCollection: true },
    ]
  ) {
    const result = entitlement(state, expected, now);
    assert.equal(result.ordinary, false);
    assert.equal(result.expansion, false);
    assert.equal(result.protective, true, "billing cannot revoke recovery/export/exit authority");
  }
});
/** Provider or checkout progress must not silently grant unrelated account authority. The scenario checks the recorded billing state and its permitted effects. */
Deno.test("billing identity and catalog mismatches never grant paid access", () => {
  const now = 1_800_000_000_000;
  const state: SubscriptionState = {
    accountId: "account-one",
    customerId: "cus_one",
    subscriptionId: "sub_one",
    priceId: "price_configured",
    status: "active",
    periodEnd: now + 1000,
    cancelAtPeriodEnd: false,
    pauseCollection: false,
  };
  const expected = { accountId: "account-one", customerId: "cus_one", priceId: "price_configured" };
  for (
    const changed of [
      undefined,
      { ...state, accountId: "account-two" },
      { ...state, customerId: "cus_other" },
      { ...state, priceId: "price_other" },
      { ...state, periodEnd: NaN },
      { ...state, status: "trialing" },
    ]
  ) {
    assert.equal(entitlement(changed, expected, now).ordinary, false);
    assert.equal(entitlement(changed, expected, now).expansion, false);
  }
});
