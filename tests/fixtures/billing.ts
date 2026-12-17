import type { Sql } from "postgres";
import { PostgresDatabase } from "../../src/adapters/postgres/gateway/database.ts";
import { PostgresBillingLeases } from "../../src/adapters/postgres/gateway/billing.ts";
import { systemClock } from "../../src/core/ports/clock.ts";
import type { BillingEngine } from "../../src/billing/engine.ts";

/** Billing's flows on the PostgreSQL behind `sql`, at the system time. */
export function billingEngine(sql: Sql): BillingEngine {
  return {
    db: new PostgresDatabase(sql),
    leases: new PostgresBillingLeases(sql),
    clock: systemClock,
  };
}
