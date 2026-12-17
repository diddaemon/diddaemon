import { type Operation, scoped } from "effection";
import { SealedBillingLinks } from "./sealed-link.ts";
import { joined, withOwnership } from "../core/effects.ts";
import type { BillingSession, CheckoutRow } from "../core/ports/billing.ts";
import { commit, readView, unitOfWork } from "../core/ports/unit-of-work.ts";
import { isUuid } from "../core/ids.ts";
import type { BillingEngine } from "./engine.ts";
import { HOSTED_CHECKOUT_HOST, isHostedUrl } from "./hosted-url.ts";

interface Provider {
  createCustomer(accountId: string, operationId: string): Operation<string>;
  checkout(
    input: { accountId: string; customerId: string; priceId: string; operationId: string },
  ): Operation<{ sessionId: string; url: string; expiresAt: number }>;
}
/** Durable creation intent precedes both Stripe mutations. A ready URL is not paid authorization. */
export class CheckoutFlow {
  private links: SealedBillingLinks;
  constructor(
    private engine: BillingEngine,
    private provider: Provider,
    private priceId: string,
    key: Uint8Array,
  ) {
    if (!/^price_[A-Za-z0-9]+$/.test(priceId)) throw new Error("configured price required");
    this.links = new SealedBillingLinks(key, "checkout");
  }
  close() {
    this.links.close();
  }
  *admit(accountId: string, operationId: string) {
    if (!isUuid(operationId)) {
      throw new Error("operation reference required");
    }
    const { db, clock } = this.engine, priceId = this.priceId;
    yield* scoped(function* () {
      const s = yield* unitOfWork(db);
      yield* joined(async () => {
        if (!(await s.billing.lockAccount(accountId))) {
          throw new Error("billing authorization lost");
        }
        if (await s.billing.hasLiveSubscription(accountId)) {
          throw new Error("manage the existing subscription before starting another checkout");
        }
        await s.billing.expireCheckouts(accountId, clock.now().getTime());
        const existing = await s.billing.checkout(operationId);
        if (existing) {
          if (existing.account_id !== accountId || existing.price_id !== priceId) {
            throw new Error("checkout request conflict");
          }
          return;
        }
        // The account row serializes admission. Multiple tabs reuse one active checkout.
        if (await s.billing.hasActiveCheckout(accountId)) return;
        // Local URL expiration says nothing about whether Stripe created a subscription.
        // Only terminal provider expiry or a completed authoritative ledger update
        // allows replacement. The durable inbox commits before its discovery marker.
        if (await s.billing.hasUnresolvedCheckout(accountId)) {
          throw new Error("reconciling earlier checkout before replacement");
        }
        await s.billing.queueCheckout({
          operationId,
          accountId,
          priceId,
          customerRequestId: crypto.randomUUID(),
          checkoutRequestId: crypto.randomUUID(),
          createdAt: clock.now().getTime(),
        });
      });
      yield* commit(s);
    });
    return yield* this.get(accountId);
  }
  *get(accountId: string) {
    const { db } = this.engine;
    const row = yield* scoped(function* () {
      const q = yield* readView(db);
      return yield* joined(() => q.billing.latestCheckout(accountId));
    });
    if (!row) return undefined;
    const now = this.engine.clock.now().getTime();
    return {
      operation_id: row.operation_id,
      state: row.state,
      ...(row.state === "ready" && Number(row.expires_at) > now
        ? {
          url: yield* joined(() => this.links.open(row.envelope!, context(row))),
          expires_at: Number(row.expires_at),
        }
        : {}),
    };
  }
  *processOne(): Operation<boolean> {
    const { db, leases, clock } = this.engine, provider = this.provider, links = this.links;
    const candidate = yield* scoped(function* () {
      const q = yield* readView(db);
      return yield* joined(() => q.billing.nextCheckout(clock.now().getTime()));
    });
    if (!candidate) return false;
    let lease: BillingSession | undefined;
    let locked = false;
    try {
      return yield* withOwnership(function* () {
        yield* joined(async () => {
          lease = await leases.reserve();
        });
        const leased = lease!;
        locked = yield* joined(() => leased.tryLock("checkout", candidate.account_id));
        if (!locked) return false;
        const row = (yield* joined(() => leased.checkout(candidate.operation_id)))!;
        if (row.state !== "queued") return false;
        // Do not create a second chargeable session after an ambiguous idempotency window.
        if (clock.now().getTime() - Number(row.created_at) >= 23 * 3600000) {
          yield* joined(() => leased.markForReview(row.operation_id));
          return true;
        }
        let binding = yield* joined(() => leased.customer(row.account_id));
        if (!binding) {
          const customerId = yield* provider.createCustomer(
            row.account_id,
            row.customer_request_id,
          );
          if (!/^cus_[A-Za-z0-9]+$/.test(customerId)) {
            throw new Error("provider customer reference invalid");
          }
          yield* joined(() => leased.bindCustomer(row.account_id, customerId, row.price_id));
          binding = (yield* joined(() => leased.customer(row.account_id)))!;
          if (binding.customer_id !== customerId) throw new Error("customer creation conflict");
        }
        if (binding.price_id !== row.price_id) throw new Error("billing catalog changed");
        const session = yield* provider.checkout({
          accountId: row.account_id,
          customerId: binding.customer_id,
          priceId: row.price_id,
          operationId: row.checkout_request_id,
        });
        const unexpired = Number.isSafeInteger(session.expiresAt) &&
          session.expiresAt > clock.now().getTime();
        if (!isHostedUrl(session.url, HOSTED_CHECKOUT_HOST) || !unexpired) {
          throw new Error("hosted session invalid or expired");
        }
        const envelope = yield* joined(() =>
          links.seal(
            session.url,
            context({
              ...row,
              session_id: session.sessionId,
              expires_at: String(session.expiresAt),
            }),
          )
        );
        yield* joined(() =>
          leased.publishCheckout(row.operation_id, {
            sessionId: session.sessionId,
            envelope,
            expiresAt: session.expiresAt,
          })
        );
        return true;
      }, async () => {
        if (!lease) return;
        try {
          if (locked) await lease.unlock("checkout", candidate.account_id);
        } finally {
          lease.release();
        }
      });
    } catch (error) {
      yield* scoped(function* () {
        const s = yield* unitOfWork(db);
        yield* joined(() =>
          s.billing.deferCheckout(candidate.operation_id, clock.now().getTime() + 60000)
        );
        yield* commit(s);
      });
      throw error;
    }
  }
}

function context(row: CheckoutRow) {
  return [
    row.account_id,
    row.operation_id,
    row.checkout_request_id,
    row.price_id,
    row.session_id,
    String(row.expires_at),
  ];
}
