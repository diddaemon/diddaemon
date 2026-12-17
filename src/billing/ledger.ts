import { type Operation, scoped } from "effection";
import { joined, withOwnership } from "../core/effects.ts";
import { entitlement, type SubscriptionState } from "./entitlements.ts";
import type { BillingNotice, BillingSession } from "../core/ports/billing.ts";
import { commit, readView, unitOfWork } from "../core/ports/unit-of-work.ts";
import type { BillingEngine } from "./engine.ts";

interface SubscriptionProvider {
  subscription(id: string): Operation<SubscriptionState>;
}
/** Signed notifications wake a serialized current-state fetch; they never supply entitlement state. */
export class BillingLedger {
  constructor(private engine: BillingEngine, private provider: SubscriptionProvider) {}
  /** Internal only: a durable customer-creation flow must supply this provider result. */
  *bind(accountId: string, customerId: string, priceId: string): Operation<void> {
    const { db } = this.engine;
    yield* scoped(function* () {
      const s = yield* unitOfWork(db);
      yield* joined(async () => {
        await s.billing.bindCustomer(accountId, customerId, priceId);
        const row = (await s.billing.customer(accountId))!;
        if (row.customer_id !== customerId || row.price_id !== priceId) {
          throw new Error("billing customer binding is immutable");
        }
      });
      yield* commit(s);
    });
  }
  /** Call only after exact-byte Stripe signature verification; acknowledge after this commit. */
  *receive(notice: BillingNotice): Operation<void> {
    const { db, clock } = this.engine;
    yield* scoped(function* () {
      const s = yield* unitOfWork(db);
      yield* joined(async () => {
        await s.billing.recordEvent(notice, clock.now().getTime());
        const row = (await s.billing.event(notice.eventId))!;
        if (
          row.customer_id !== notice.customerId || row.subscription_id !== notice.subscriptionId
        ) {
          throw new Error("billing event references are immutable");
        }
      });
      yield* commit(s);
    });
  }
  *access(accountId: string, now = this.engine.clock.now().getTime()) {
    const { db } = this.engine;
    const { expected, rows } = yield* scoped(function* () {
      const q = yield* readView(db);
      return yield* joined(async () => {
        const binding = await q.billing.customer(accountId);
        const expected = {
          accountId,
          customerId: binding?.customer_id ?? "",
          priceId: binding?.price_id ?? "",
        };
        const rows = await q.billing.checkedWithin(expected.customerId, now - 300000, now);
        return { expected, rows };
      });
    });
    const candidates = rows.map((row) => {
      const result = entitlement(row.state, expected, now);
      if (result.validUntil !== undefined) {
        result.validUntil = Math.min(result.validUntil, Number(row.checked_at) + 300000);
      }
      return result;
    });
    return candidates.find((candidate) => candidate.expansion) ??
      candidates.find((candidate) => candidate.ordinary) ?? entitlement(undefined, expected, now);
  }
  *processOne(): Operation<boolean> {
    const { db, leases, clock } = this.engine, provider = this.provider;
    const target = yield* scoped(function* () {
      const q = yield* readView(db);
      return yield* joined(() => q.billing.nextLedgerWork(clock.now().getTime()));
    });
    if (!target) return false;
    let lease: BillingSession | undefined;
    let locked = false;
    try {
      return yield* withOwnership(function* () {
        yield* joined(async () => {
          lease = await leases.reserve();
        });
        const leased = lease!;
        locked = yield* joined(() => leased.tryLock("ledger", target.customer_id));
        if (!locked) return false;
        if (target.event_id) {
          const event = (yield* joined(() => leased.event(target.event_id!)))!;
          if (event.complete) return false;
        } else {
          // Another worker may have refreshed between candidate selection and
          // acquisition of the customer lease. Do not perform redundant fetches.
          const due = yield* joined(() =>
            leased.refreshDue(target.subscription_id, clock.now().getTime())
          );
          if (!due) return false;
        }
        const binding = yield* joined(() => leased.customerById(target.customer_id));
        if (!binding) {
          if (target.event_id) {
            yield* joined(() => leased.deferEvent(target.event_id!, clock.now().getTime() + 60000));
          }
          return false;
        }
        // This fetch is authoritative even if the triggering event arrived late or twice.
        const current = yield* provider.subscription(target.subscription_id);
        if (
          current.accountId !== binding.account_id || current.customerId !== binding.customer_id ||
          current.subscriptionId !== target.subscription_id || current.priceId !== binding.price_id
        ) {
          yield* joined(() => leased.invalidateSubscription(target.subscription_id));
          throw new Error("provider billing identity or catalog mismatch");
        }
        const previous = yield* joined(() => leased.subscription(current.subscriptionId));
        const now = clock.now().getTime();
        const state: SubscriptionState = { ...current };
        // Never trust a provider adapter to set the locally observed grace timestamp.
        delete state.pastDueSince;
        if (state.status === "past_due") {
          state.pastDueSince = previous?.status === "past_due" ? previous.pastDueSince ?? now : now;
        }
        yield* joined(() => leased.acceptSubscription(state, now, target.event_id));
        return true;
      }, async () => {
        if (!lease) return;
        try {
          if (locked) await lease.unlock("ledger", target.customer_id);
        } finally {
          lease.release();
        }
      });
    } catch (error) {
      const retryAt = clock.now().getTime() + 60000;
      yield* scoped(function* () {
        const s = yield* unitOfWork(db);
        yield* joined(async () => {
          if (target.event_id) await s.billing.deferEvent(target.event_id, retryAt);
          await s.billing.deferSubscription(target.subscription_id, retryAt);
        });
        yield* commit(s);
      });
      throw error;
    }
  }
}
