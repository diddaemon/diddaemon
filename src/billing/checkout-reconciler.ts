import { type Operation, scoped } from "effection";
import { joined, withOwnership } from "../core/effects.ts";
import type { BillingNotice, BillingSession } from "../core/ports/billing.ts";
import { commit, readView, unitOfWork } from "../core/ports/unit-of-work.ts";
import type { BillingEngine } from "./engine.ts";
interface Provider {
  checkoutStatus(sessionId: string): Operation<{
    sessionId: string;
    accountId: string;
    customerId: string;
    subscriptionId?: string;
    status: "open" | "complete" | "expired";
  }>;
}
interface Inbox {
  receive(notice: BillingNotice): Operation<void>;
}
/** Lost webhooks cannot strand a completed checkout. Status only wakes the subscription ledger. */
export class CheckoutReconciler {
  constructor(private engine: BillingEngine, private provider: Provider, private inbox: Inbox) {}
  *processOne(): Operation<boolean> {
    const { db, leases, clock } = this.engine, provider = this.provider, inbox = this.inbox;
    const candidate = yield* scoped(function* () {
      const q = yield* readView(db);
      return yield* joined(() => q.billing.nextReconciliation(clock.now().getTime()));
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
        locked = yield* joined(() => leased.tryLock("reconciliation", candidate.account_id));
        if (!locked) return false;
        const row = yield* joined(() => leased.reconciliation(candidate.operation_id));
        if (
          !row || row.reconciled_at !== null ||
          Number(row.reconciliation_after) > clock.now().getTime()
        ) {
          return false;
        }
        const current = yield* provider.checkoutStatus(row.session_id);
        if (
          current.sessionId !== row.session_id || current.accountId !== row.account_id ||
          current.customerId !== row.customer_id
        ) {
          throw new Error("checkout reconciliation identity mismatch");
        }
        if (current.status === "complete") {
          if (!current.subscriptionId || !/^sub_[A-Za-z0-9]+$/.test(current.subscriptionId)) {
            throw new Error("completed subscription checkout has no subscription reference");
          }
          // Commit the idempotent inbox record first. A crash before our terminal
          // marker merely repeats this exact notice, never invents paid authority.
          yield* inbox.receive({
            eventId: "checkout-reconcile:" + row.session_id,
            customerId: row.customer_id,
            subscriptionId: current.subscriptionId!,
          });
        } else if (current.status !== "open" && current.status !== "expired") {
          throw new Error("unknown checkout status");
        }
        const now = clock.now().getTime();
        const reconciledAt = current.status === "open" ? null : now;
        yield* joined(() =>
          leased.recordReconciliation(row.operation_id, current.status, now + 60000, reconciledAt)
        );
        return true;
      }, async () => {
        if (!lease) return;
        try {
          if (locked) await lease.unlock("reconciliation", candidate.account_id);
        } finally {
          lease.release();
        }
      });
    } catch (error) {
      yield* scoped(function* () {
        const s = yield* unitOfWork(db);
        yield* joined(() =>
          s.billing.deferReconciliation(candidate.operation_id, clock.now().getTime() + 60000)
        );
        yield* commit(s);
      });
      throw error;
    }
  }
}
