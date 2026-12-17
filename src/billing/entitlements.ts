/** Provider-reconciled state only. Browser redirects and webhook event order cannot create this authority. */
export interface SubscriptionState {
  accountId: string;
  customerId: string;
  subscriptionId: string;
  priceId: string;
  status: string;
  periodEnd: number;
  cancelAtPeriodEnd: boolean;
  pauseCollection: boolean;
  /** Persist first observed payment failure; duplicate reconciliation must not restart grace. */
  pastDueSince?: number;
}
interface BillingContext {
  accountId: string;
  customerId: string;
  priceId: string;
}
interface Entitlement {
  ordinary: boolean;
  expansion: boolean;
  protective: true;
  reason: "active" | "payment_grace" | "restricted";
  validUntil?: number;
}
const grace = 7 * 86400000;
/**
 * Whether `state` is a record of the subscription `expected` names that billing can rely on: it
 * names a subscription, it is the account's, customer's and price's, its period end is a safe
 * integer, and collection is not paused.
 */
function matchesContext(
  state: SubscriptionState | undefined,
  expected: BillingContext,
): state is SubscriptionState {
  if (!state?.subscriptionId) return false;
  const sameSubscription = state.accountId === expected.accountId &&
    state.customerId === expected.customerId && state.priceId === expected.priceId;
  const usable = Number.isSafeInteger(state.periodEnd) && !state.pauseCollection;
  return sameSubscription && usable;
}
/** Billing is one admission gate. Protective operations still require identity authorization and quotas. */
export function entitlement(
  state: SubscriptionState | undefined,
  expected: BillingContext,
  now: number,
): Entitlement {
  const restricted: Entitlement = {
    ordinary: false,
    expansion: false,
    protective: true,
    reason: "restricted",
  };
  const validNow = Number.isSafeInteger(now) && now >= 0;
  if (!validNow || !matchesContext(state, expected)) return restricted;
  if (state.status === "active" && state.periodEnd > now) {
    return {
      ordinary: true,
      expansion: true,
      protective: true,
      reason: "active",
      validUntil: state.periodEnd,
    };
  }
  if (
    state.status === "past_due" && Number.isSafeInteger(state.pastDueSince) &&
    state.pastDueSince! >= 0 && state.pastDueSince! <= now && now < state.pastDueSince! + grace
  ) {
    return {
      ordinary: true,
      expansion: false,
      protective: true,
      reason: "payment_grace",
      validUntil: state.pastDueSince! + grace,
    };
  }
  return restricted;
}
