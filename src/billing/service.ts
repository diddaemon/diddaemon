import { type Operation, scoped } from "effection";
import { joined } from "../core/effects.ts";
import { readView } from "../core/ports/unit-of-work.ts";
import type { BillingProvider } from "./provider.ts";
import { BillingLedger } from "./ledger.ts";
import { CheckoutFlow } from "./checkout.ts";
import { BillingPortalFlow } from "./portal.ts";
import { CheckoutReconciler } from "./checkout-reconciler.ts";
import type { BillingEngine } from "./engine.ts";

export interface BillingConfiguration {
  priceId: string;
  live: boolean;
}
export class BillingWebhookRejected extends Error {}
export class BillingService {
  private provider: BillingProvider;
  private ledger: BillingLedger;
  private checkouts: CheckoutFlow;
  private portals: BillingPortalFlow;
  private checkoutReconciler: CheckoutReconciler;
  private mode: "live" | "test";
  constructor(
    private engine: BillingEngine,
    provider: BillingProvider,
    options: Pick<BillingConfiguration, "priceId" | "live">,
    key: Uint8Array,
  ) {
    this.mode = options.live ? "live" : "test";
    this.provider = provider;
    this.ledger = new BillingLedger(engine, this.provider);
    this.checkouts = new CheckoutFlow(engine, this.provider, options.priceId, key);
    this.portals = new BillingPortalFlow(engine, this.provider, key);
    this.checkoutReconciler = new CheckoutReconciler(engine, this.provider, this.ledger);
  }
  close() {
    this.checkouts.close();
    this.portals.close();
  }
  *ordinary(accountId: string): Operation<boolean> {
    yield* this.authorize(accountId);
    return (yield* this.ledger.access(accountId)).ordinary;
  }
  *view(accountId: string) {
    yield* this.authorize(accountId);
    const { db } = this.engine;
    const binding = yield* scoped(function* () {
      const q = yield* readView(db);
      return yield* joined(() => q.billing.customer(accountId));
    });
    return {
      can_manage: !!binding,
      enabled: true,
      mode: this.mode,
      access: yield* this.ledger.access(accountId),
      checkout: yield* this.checkouts.get(accountId),
      portal: yield* this.portals.get(accountId),
    };
  }
  *start(accountId: string, operationId: string) {
    yield* this.authorize(accountId);
    return yield* this.checkouts.admit(accountId, operationId);
  }
  *portal(accountId: string, operationId: string) {
    yield* this.authorize(accountId);
    return yield* this.portals.admit(accountId, operationId);
  }
  *webhook(raw: string, signature: string): Operation<void> {
    let notice;
    try {
      notice = yield* joined(() => this.provider.verifyWebhook(raw, signature));
    } catch {
      throw new BillingWebhookRejected("invalid billing webhook");
    }
    if (notice) yield* this.ledger.receive(notice);
  }
  *processOne(): Operation<boolean> {
    return yield* billingPass([
      () => this.checkouts.processOne(),
      () => this.portals.processOne(),
      () => this.checkoutReconciler.processOne(),
      () => this.ledger.processOne(),
    ]);
  }
  private *authorize(accountId: string): Operation<void> {
    const { db } = this.engine;
    const authorized = yield* scoped(function* () {
      const q = yield* readView(db);
      return yield* joined(() => q.billing.authorized(accountId));
    });
    if (!authorized) throw new Error("billing authorization lost");
  }
}

/** One bounded pass through independently retryable billing queues. */
export function* billingPass(flows: readonly (() => Operation<boolean>)[]): Operation<boolean> {
  let progressed = false;
  for (const flow of flows) {
    try {
      progressed = (yield* scoped(flow)) || progressed;
    } catch {
      // Each flow has persisted its own bounded retry. Scoped cleanup joins its
      // resources before advancing; cancellation unwinds instead of entering catch.
    }
  }
  return progressed;
}
