import type { BillingLeases } from "../core/ports/billing.ts";
import type { Clock } from "../core/ports/clock.ts";
import type { GatewayDatabase } from "../core/ports/gateway-stores.ts";

/** What billing's flows run on: the engine's Units of Work, billing's leases, and the clock. */
export interface BillingEngine {
  readonly db: GatewayDatabase;
  readonly leases: BillingLeases;
  readonly clock: Clock;
}
