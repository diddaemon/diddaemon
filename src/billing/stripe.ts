import Stripe from "stripe";
import { type Operation } from "effection";
import { joined } from "../core/effects.ts";
import type { BillingProvider } from "./provider.ts";
import type { SubscriptionState } from "./entitlements.ts";
import type { BillingNotice } from "../core/ports/billing.ts";
import { isUuid } from "../core/ids.ts";
import { HOSTED_CHECKOUT_HOST, HOSTED_PORTAL_HOST, isHostedUrl } from "./hosted-url.ts";
import { BillingService } from "./service.ts";
import type { BillingEngine } from "./engine.ts";

interface Options {
  key: string;
  webhookSecret: string;
  live: boolean;
  origin: string;
}

export interface StripeConfiguration extends Options {
  priceId: string;
}

/** Explicit opt-in. Absent config leaves billing unavailable rather than fabricating a paid plan. */
export function stripeConfiguration(
  env: (key: string) => string | undefined,
  origin: string,
): StripeConfiguration | undefined {
  const key = env("STRIPE_SECRET_KEY"),
    webhookSecret = env("STRIPE_WEBHOOK_SECRET"),
    priceId = env("STRIPE_PRICE_ID");
  if (!key && !webhookSecret && !priceId) return undefined;
  if (!key || !webhookSecret || !priceId || !["test", "live"].includes(env("STRIPE_MODE") ?? "")) {
    throw new Error("complete Stripe configuration required");
  }
  return { key, webhookSecret, priceId, live: env("STRIPE_MODE") === "live", origin };
}

/**
 * The one place a payment provider is chosen and built. The supervisor and the billing worker
 * both call it. Billing is off (undefined) unless every Stripe setting is present; a partial set
 * throws.
 */
export function createBilling(
  env: (key: string) => string | undefined,
  origin: string,
  engine: BillingEngine,
  vaultKey: Uint8Array,
): BillingService | undefined {
  const configuration = stripeConfiguration(env, origin);
  return configuration
    ? new BillingService(engine, new StripeBilling(configuration), configuration, vaultKey)
    : undefined;
}
/** Official SDK boundary. Durable callers own request keys and reconciliation; no automatic logical retries. */
export class StripeBilling implements BillingProvider {
  private client: Stripe;
  private origin: string;
  constructor(private options: Options) {
    if (!new RegExp(`^(sk|rk)_${options.live ? "live" : "test"}_`).test(options.key)) {
      throw new Error("Stripe key mode mismatch");
    }
    const origin = new URL(options.origin);
    if (
      origin.protocol !== "https:" &&
      !(origin.protocol === "http:" && !options.live &&
        ["localhost", "127.0.0.1"].includes(origin.hostname))
    ) {
      throw new Error("unsupported billing origin");
    }
    this.origin = origin.origin;
    this.client = new Stripe(options.key, {
      httpClient: Stripe.createFetchHttpClient(),
      timeout: 10000,
      maxNetworkRetries: 0,
    });
  }
  async verifyWebhook(raw: string, signature: string): Promise<BillingNotice | undefined> {
    if (new TextEncoder().encode(raw).length > 262144 || signature.length > 4096) {
      throw new Error("billing webhook too large");
    }
    const event = await this.client.webhooks.constructEventAsync(
      raw,
      signature,
      this.options.webhookSecret,
      300,
      Stripe.createSubtleCryptoProvider(),
    );
    if (event.livemode !== this.options.live) throw new Error("Stripe event mode mismatch");
    const object: Record<string, unknown> = { ...event.data.object };
    let subscription: unknown;
    if (
      [
        "customer.subscription.created",
        "customer.subscription.updated",
        "customer.subscription.deleted",
      ].includes(event.type)
    ) {
      subscription = object.id;
    } else if (event.type === "checkout.session.completed" && object.mode === "subscription") {
      subscription = object.subscription;
    } else return undefined;
    if (typeof object.customer !== "string" || typeof subscription !== "string") {
      throw new Error("billing event references missing");
    }
    return { eventId: event.id, customerId: object.customer, subscriptionId: subscription };
  }
  *createCustomer(accountId: string, operationId: string): Operation<string> {
    requireOperation(accountId, operationId);
    const result = yield* joined(() =>
      this.client.customers.create(
        { metadata: { diddaemon_account_id: accountId } },
        { idempotencyKey: operationId },
      )
    );
    return result.id;
  }
  *checkout(
    input: { accountId: string; customerId: string; priceId: string; operationId: string },
  ): Operation<{ sessionId: string; url: string; expiresAt: number }> {
    requireOperation(input.accountId, input.operationId);
    if (!input.customerId.startsWith("cus_") || !input.priceId.startsWith("price_")) {
      throw new Error("billing catalog references required");
    }
    const session = yield* joined(() =>
      this.client.checkout.sessions.create({
        mode: "subscription",
        customer: input.customerId,
        client_reference_id: input.accountId,
        line_items: [{ price: input.priceId, quantity: 1 }],
        subscription_data: { metadata: { diddaemon_account_id: input.accountId } },
        success_url: this.origin + "/account?billing=confirming",
        cancel_url: this.origin + "/account?billing=cancelled",
      }, { idempotencyKey: input.operationId })
    );
    if (!session.url || !isHostedUrl(session.url, HOSTED_CHECKOUT_HOST)) {
      throw new Error("hosted checkout URL unavailable");
    }
    return { sessionId: session.id, url: session.url, expiresAt: session.expires_at * 1000 };
  }
  *checkoutStatus(
    sessionId: string,
  ): Operation<
    {
      sessionId: string;
      accountId: string;
      customerId: string;
      subscriptionId?: string;
      status: "open" | "complete" | "expired";
    }
  > {
    if (!/^cs_[A-Za-z0-9_]+$/.test(sessionId)) throw new Error("checkout reference required");
    const session = yield* joined(() => this.client.checkout.sessions.retrieve(sessionId));
    const expectedSession = session.id === sessionId && session.mode === "subscription" &&
      session.livemode === this.options.live;
    if (!expectedSession) throw new Error("checkout identity or mode mismatch");
    if (!session.client_reference_id || !session.customer || !session.status) {
      throw new Error("checkout identity or mode mismatch");
    }
    if (!["open", "complete", "expired"].includes(session.status)) {
      throw new Error("unsupported checkout status");
    }
    return {
      sessionId: session.id,
      accountId: session.client_reference_id,
      customerId: typeof session.customer === "string" ? session.customer : session.customer.id,
      ...(session.subscription
        ? {
          subscriptionId: typeof session.subscription === "string"
            ? session.subscription
            : session.subscription.id,
        }
        : {}),
      status: session.status as "open" | "complete" | "expired",
    };
  }
  *portal(customerId: string, operationId: string): Operation<string> {
    if (!customerId.startsWith("cus_")) throw new Error("billing customer reference required");
    requireOperation(operationId);
    const session = yield* joined(() =>
      this.client.billingPortal.sessions.create(
        { customer: customerId, return_url: this.origin + "/account" },
        { idempotencyKey: operationId },
      )
    );
    if (!isHostedUrl(session.url, HOSTED_PORTAL_HOST)) {
      throw new Error("hosted portal unavailable");
    }
    return session.url;
  }
  *subscription(subscriptionId: string): Operation<SubscriptionState> {
    if (!/^sub_[A-Za-z0-9]+$/.test(subscriptionId)) {
      throw new Error("subscription reference required");
    }
    const subscription = yield* joined(() => this.client.subscriptions.retrieve(subscriptionId));
    if (subscription.items.data.length !== 1 || subscription.items.has_more) {
      throw new Error("initial billing profile requires one subscription item");
    }
    const item = subscription.items.data[0];
    if (item.quantity !== 1 || subscription.livemode !== this.options.live) {
      throw new Error("unsupported subscription quantity or mode");
    }
    return {
      accountId: subscription.metadata.diddaemon_account_id ?? "",
      customerId: typeof subscription.customer === "string"
        ? subscription.customer
        : subscription.customer.id,
      subscriptionId: subscription.id,
      priceId: item.price.id,
      status: subscription.status,
      periodEnd: item.current_period_end * 1000,
      cancelAtPeriodEnd: subscription.cancel_at_period_end,
      pauseCollection: subscription.pause_collection !== null,
    };
  }
}

function requireOperation(...references: string[]) {
  if (!references.every(isUuid)) {
    throw new Error("durable billing references required");
  }
}
