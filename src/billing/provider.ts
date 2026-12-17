import type { Operation } from "effection";
import type { BillingNotice } from "../core/ports/billing.ts";
import type { SubscriptionState } from "./entitlements.ts";

/**
 * What billing's flows take from the payment provider, as one value the composition root builds
 * (`StripeBilling`, src/billing/stripe.ts): the webhook's verification, the customer and the
 * hosted pages it creates, and the current state it reports.
 */
export interface BillingProvider {
  verifyWebhook(raw: string, signature: string): Promise<BillingNotice | undefined>;
  createCustomer(accountId: string, operationId: string): Operation<string>;
  checkout(
    input: { accountId: string; customerId: string; priceId: string; operationId: string },
  ): Operation<{ sessionId: string; url: string; expiresAt: number }>;
  checkoutStatus(sessionId: string): Operation<{
    sessionId: string;
    accountId: string;
    customerId: string;
    subscriptionId?: string;
    status: "open" | "complete" | "expired";
  }>;
  portal(customerId: string, operationId: string): Operation<string>;
  subscription(subscriptionId: string): Operation<SubscriptionState>;
}
