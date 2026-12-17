import { type Operation, scoped } from "effection";
import { SealedBillingLinks } from "./sealed-link.ts";
import { joined, withOwnership } from "../core/effects.ts";
import type { BillingSession, PortalRow } from "../core/ports/billing.ts";
import { commit, readView, unitOfWork } from "../core/ports/unit-of-work.ts";
import { isUuid } from "../core/ids.ts";
import type { BillingEngine } from "./engine.ts";
import { HOSTED_PORTAL_HOST, isHostedUrl } from "./hosted-url.ts";

interface Provider {
  portal(customerId: string, operationId: string): Operation<string>;
}
// Stripe's unvisited portal sessions expire after five minutes. Start our shorter
// replay window BEFORE the first provider attempt, including ambiguous retries.
// https://docs.stripe.com/customer-management
const replayWindow = 4 * 60000;
function aad(row: PortalRow) {
  return [
    "diddaemon/billing-portal/v1",
    row.account_id,
    row.customer_id,
    row.operation_id,
    String(row.expires_at),
  ];
}
/** Creating a portal grants billing management; it never creates paid entitlement. */
export class BillingPortalFlow {
  private readonly links: SealedBillingLinks;
  constructor(private engine: BillingEngine, private provider: Provider, key: Uint8Array) {
    this.links = new SealedBillingLinks(key, "portal");
  }
  close() {
    this.links.close();
  }
  private seal(row: PortalRow, url: string) {
    return this.links.seal(url, aad(row));
  }
  private async project(row: PortalRow) {
    const usable = row.state !== "expired" &&
      Number(row.expires_at) > this.engine.clock.now().getTime();
    let url: string | undefined;
    if (usable && row.state === "ready") {
      if (!row.envelope) throw new Error("invalid sealed portal");
      url = await this.links.open(row.envelope, aad(row));
    }
    return {
      operation_id: row.operation_id,
      state: usable ? row.state : "expired",
      ...(url ? { url, expires_at: Number(row.expires_at) } : {}),
    };
  }
  *admit(accountId: string, operationId: string) {
    if (!isUuid(operationId)) {
      throw new Error("operation reference required");
    }
    const { db, clock } = this.engine, project = this.project.bind(this);
    return yield* scoped(function* () {
      const s = yield* unitOfWork(db);
      const projected = yield* joined(async () => {
        if (!(await s.billing.lockAccount(accountId))) {
          throw new Error("billing authorization lost");
        }
        const binding = await s.billing.customer(accountId);
        if (!binding) throw new Error("billing customer not established");
        const now = clock.now().getTime();
        await s.billing.expirePortals(accountId, now);
        const prior = await s.billing.portal(operationId);
        if (prior) {
          if (
            prior.account_id !== accountId || prior.customer_id !== binding.customer_id
          ) {
            throw new Error("portal request conflict");
          }
          return project(prior);
        }
        const active = await s.billing.activePortal(accountId);
        if (active) return project(active);
        const created = await s.billing.queuePortal({
          operationId,
          accountId,
          customerId: binding.customer_id,
          providerRequestId: crypto.randomUUID(),
          createdAt: now,
          expiresAt: now + replayWindow,
        });
        return project(created);
      });
      yield* commit(s);
      return projected;
    });
  }
  *get(accountId: string) {
    const { db } = this.engine;
    const row = yield* scoped(function* () {
      const q = yield* readView(db);
      return yield* joined(() => q.billing.latestPortal(accountId));
    });
    return row ? yield* joined(() => this.project(row)) : undefined;
  }
  *processOne(): Operation<boolean> {
    const { db, leases, clock } = this.engine,
      provider = this.provider,
      seal = this.seal.bind(this);
    const candidate = yield* scoped(function* () {
      const q = yield* readView(db);
      return yield* joined(() => q.billing.nextPortal(clock.now().getTime()));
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
        locked = yield* joined(() => leased.tryLock("portal", candidate.account_id));
        if (!locked) return false;
        const row = (yield* joined(() => leased.portal(candidate.operation_id)))!;
        if (row.state !== "queued") return false;
        const authorized = yield* joined(() =>
          leased.portalAuthorized(row.account_id, row.customer_id)
        );
        if (!authorized || Number(row.expires_at) <= clock.now().getTime()) {
          yield* joined(() => leased.expirePortal(row.operation_id));
          return true;
        }
        const raw = yield* provider.portal(row.customer_id, row.provider_request_id);
        if (!isHostedUrl(raw, HOSTED_PORTAL_HOST)) throw new Error("invalid hosted billing portal");
        const envelope = yield* joined(() => seal(row, raw));
        const publishedAt = clock.now().getTime();
        yield* joined(() => leased.publishPortal(row.operation_id, envelope, publishedAt));
        return true;
      }, async () => {
        if (!lease) return;
        try {
          if (locked) await lease.unlock("portal", candidate.account_id);
        } finally {
          lease.release();
        }
      });
    } catch (error) {
      yield* scoped(function* () {
        const s = yield* unitOfWork(db);
        yield* joined(() =>
          s.billing.deferPortal(candidate.operation_id, clock.now().getTime() + 15000)
        );
        yield* commit(s);
      });
      throw error;
    }
  }
}
