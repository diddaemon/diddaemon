import type { TenantStore } from "../core/ports/tenants.ts";

export const USAGE_METRICS = [
  "requests",
  "enroll",
  "rotate",
  "issue",
  "revoke",
  "request",
  "verify",
] as const;
export type UsageMetric = (typeof USAGE_METRICS)[number];

/**
 * Admitted requests per tenant, counted in memory and added to today's (UTC) row by `flush`. A
 * write per request made every request wait on that one row and, while the database's disk was
 * slow, on the table's growth: past the app's lock timeout the request failed.
 */
export class RequestCounts {
  #counts = new Map<string, number>();

  add(tenant: string): void {
    this.#counts.set(tenant, (this.#counts.get(tenant) ?? 0) + 1);
  }

  /** Write the counts so far to `day` (UTC, `YYYY-MM-DD`) and start counting afresh. */
  async flush(tenants: TenantStore, day: string): Promise<void> {
    const counts = this.#counts;
    this.#counts = new Map();
    for (const [tenant, n] of counts) await tenants.addUsage(tenant, day, "requests", n);
  }
}
