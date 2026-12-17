import { createHash } from "node:crypto";
import { call, type Operation, scoped, sleep } from "effection";
import { errorText } from "../error-text.ts";
import type { Clock } from "../ports/clock.ts";
import { commit, unitOfWork } from "../ports/unit-of-work.ts";
import type { GatewayDatabase, Stores } from "../ports/gateway-stores.ts";

const MINUTE_MS = 60_000;

/** Requests admitted per minute for each signer, counted in this process. */
export const SIGNER_REQUESTS_PER_MINUTE = 1_000_000;
/** Recovery requests one email may receive a minute, whether or not it has an account. */
export const RECOVERY_REQUESTS_PER_MINUTE = 3;
/** Password changes one account may ask for a minute. */
export const PASSWORD_CHANGES_PER_MINUTE = 3;
/** Billing reads one account may make a minute. */
export const BILLING_READS_PER_MINUTE = 60;
/** Billing webhook deliveries the host accepts a minute, from every sender together. */
export const BILLING_WEBHOOKS_PER_MINUTE = 120;

/**
 * Count one attempt under `key` in the current minute; whether it is within `limit` a minute.
 * The minute comes from the caller's clock, and the key is stored only as a digest.
 */
export async function withinRateLimit(
  stores: Pick<Stores, "rateLimits">,
  key: string,
  limit: number,
  now: Date,
): Promise<boolean> {
  const minute = Math.floor(now.getTime() / MINUTE_MS);
  const digest = createHash("sha256").update(key).digest("hex");
  return (await stores.rateLimits.hit(minute, digest)) <= limit;
}

/** What durable admission counts with: the engine and the clock its minutes come from. */
export interface AdmissionContext {
  db: GatewayDatabase;
  clock: Clock;
}

/** Count one attempt under `key` in a Unit of Work of its own; whether it is within `limit`. */
export function* admitted(
  context: AdmissionContext,
  key: string,
  limit: number,
): Operation<boolean> {
  return yield* scoped(function* () {
    const s = yield* unitOfWork(context.db);
    const within = yield* call(() => withinRateLimit(s, key, limit, context.clock.now()));
    yield* commit(s);
    return within;
  });
}

/** How often the gateway forgets the minutes no limit counts any more. */
const RATE_LIMIT_PRUNE_EVERY_MS = 10 * MINUTE_MS;

/**
 * The gateway's rate-limit pruning stage: every ten minutes, forget the counts of minutes before
 * the previous one. The previous minute stays, so a hit at a minute's end or a small clock skew
 * never loses its count.
 */
export function* pruneRateLimits(context: AdmissionContext): Operation<never> {
  while (true) {
    try {
      yield* scoped(function* () {
        const s = yield* unitOfWork(context.db);
        const minute = Math.floor(context.clock.now().getTime() / MINUTE_MS);
        yield* call(() => s.rateLimits.prune(minute - 1));
        yield* commit(s);
      });
    } catch (error) {
      console.error("pruning the rate limits failed", errorText(error));
    }
    yield* sleep(RATE_LIMIT_PRUNE_EVERY_MS);
  }
}

/** Whether the account may read its billing state now; counts the read. */
export function billingReadAdmitted(
  context: AdmissionContext,
  accountId: string,
): Operation<boolean> {
  return admitted(context, "billing-read:" + accountId, BILLING_READS_PER_MINUTE);
}

/** Whether the host accepts one more billing webhook delivery now; counts it. */
export function billingWebhookAdmitted(context: AdmissionContext): Operation<boolean> {
  return admitted(context, "billing-webhook-global", BILLING_WEBHOOKS_PER_MINUTE);
}

/** Per-minute request counts by key, kept in this process. */
export class Limits {
  readonly #counts = new Map<string, { window: number; count: number }>();

  /** Seconds until the key may try again, or 0 when this request is admitted. */
  #take(key: string, limit: number, now: number): number {
    const window = Math.floor(now / MINUTE_MS), seen = this.#counts.get(key);
    if (!seen || seen.window !== window) {
      this.#counts.set(key, { window, count: 1 });
      return 0;
    }
    if (seen.count >= limit) return Math.ceil(((window + 1) * MINUTE_MS - now) / 1000);
    seen.count += 1;
    return 0;
  }

  /**
   * Charges one request, at `now` in milliseconds, to its signer and its tenant; the wait in
   * seconds when either is full.
   */
  admit(
    signer: string,
    tenant: { name: string; requests_per_minute: number },
    now: number,
  ): number {
    const window = Math.floor(now / MINUTE_MS);
    for (const [key, seen] of this.#counts) if (seen.window !== window) this.#counts.delete(key);
    return this.#take("signer:" + signer, SIGNER_REQUESTS_PER_MINUTE, now) ||
      this.#take("tenant:" + tenant.name, tenant.requests_per_minute, now);
  }
}
