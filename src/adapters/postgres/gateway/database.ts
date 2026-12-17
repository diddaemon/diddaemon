import { type Operation } from "effection";
import type { Sql } from "postgres";
import type { Transaction } from "../../../core/ports/unit-of-work.ts";
import { transaction } from "../transaction.ts";
import { PostgresAccountStore } from "./accounts.ts";
import { PostgresAgentRegistry } from "./agents.ts";
import { PostgresBillingStore } from "./billing.ts";
import { PostgresDeliveryStore } from "./deliveries.ts";
import { PostgresOperationStore } from "./operations.ts";
import { PostgresOutboxStore } from "./outbox.ts";
import { PostgresPinStore } from "../pins.ts";
import { PostgresProofStore } from "./proofs.ts";
import type { Queryable } from "../queryable.ts";
import {
  PostgresCredentialQuery,
  PostgresDirectoryQuery,
  PostgresOperationQuery,
  PostgresPairingQuery,
  PostgresUsageQuery,
} from "./queries.ts";
import { PostgresRateLimitStore } from "./rate-limits.ts";
import { PostgresTenantStore } from "./tenants.ts";
import { PostgresVerifierResultStore } from "./verifier-results.ts";
import type { GatewayDatabase, Reads, Stores } from "../../../core/ports/gateway-stores.ts";

/**
 * The storage engine on PostgreSQL. Each Unit of Work reserves one connection and runs one
 * transaction on it: read-write for `write`, read-only repeatable-read for `view`, so a view
 * sees one snapshot and takes no row lock. The transaction rolls back when the caller's scope
 * ends without a commit, and the connection is released after it.
 */
export class PostgresDatabase implements GatewayDatabase {
  constructor(private readonly sql: Sql) {}

  *write(): Operation<Transaction<Stores>> {
    const { connection, commit } = yield* transaction(this.sql, "BEGIN READ WRITE");
    return { stores: storesOn(connection), commit };
  }

  *view(): Operation<Reads> {
    const { connection } = yield* transaction(
      this.sql,
      "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY",
    );
    return {
      ...storesOn(connection),
      directory: new PostgresDirectoryQuery(connection),
      pairing: new PostgresPairingQuery(connection),
      operations: new PostgresOperationQuery(connection),
      usage: new PostgresUsageQuery(connection),
      credentials: new PostgresCredentialQuery(connection),
    };
  }
}

/** The stores bound to one Unit of Work's open transaction. */
function storesOn(sql: Queryable): Stores {
  return {
    tenants: new PostgresTenantStore(sql),
    accounts: new PostgresAccountStore(sql),
    operations: new PostgresOperationStore(sql),
    deliveries: new PostgresDeliveryStore(sql),
    roleIdentities: new PostgresPinStore(sql, "role_identities"),
    verifierResults: new PostgresVerifierResultStore(sql),
    agents: new PostgresAgentRegistry(sql),
    rateLimits: new PostgresRateLimitStore(sql),
    billing: new PostgresBillingStore(sql),
    proofs: new PostgresProofStore(sql),
    outbox: new PostgresOutboxStore(sql),
  };
}
