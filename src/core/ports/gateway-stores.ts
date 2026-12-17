import type { Database } from "./unit-of-work.ts";
import type { AccountReads, AccountStore } from "./accounts.ts";
import type { OperationStore } from "./operations.ts";
import type { DeliveryReads, DeliveryStore } from "./deliveries.ts";
import type { OutboxStore } from "./outbox.ts";
import type { ProofStore } from "./proofs.ts";
import type { AgentReads, AgentRegistry } from "./agents.ts";
import type { BillingReads, BillingStore } from "./billing.ts";
import type {
  CredentialQuery,
  DirectoryQuery,
  OperationQuery,
  PairingQuery,
  UsageQuery,
} from "./queries.ts";
import type { PinReads, PinStore } from "./role-identities.ts";
import type { RateLimitStore } from "./rate-limits.ts";
import type { TenantReads, TenantStore } from "./tenants.ts";
import type { VerifierResultReads, VerifierResultStore } from "./verifier-results.ts";

/** The repositories one read-write Unit of Work reaches. It has no `commit`: only its owner commits. */
export interface Stores {
  readonly tenants: TenantStore;
  readonly accounts: AccountStore;
  readonly operations: OperationStore;
  readonly deliveries: DeliveryStore;
  readonly roleIdentities: PinStore;
  readonly verifierResults: VerifierResultStore;
  readonly agents: AgentRegistry;
  readonly rateLimits: RateLimitStore;
  readonly billing: BillingStore;
  readonly proofs: ProofStore;
  readonly outbox: OutboxStore;
}

/** The read methods and query ports one read-only Unit of Work reaches. */
export interface Reads {
  readonly tenants: TenantReads;
  readonly accounts: AccountReads;
  readonly deliveries: DeliveryReads;
  readonly roleIdentities: PinReads;
  readonly verifierResults: VerifierResultReads;
  readonly agents: AgentReads;
  readonly billing: BillingReads;
  readonly directory: DirectoryQuery;
  readonly pairing: PairingQuery;
  readonly operations: OperationQuery;
  readonly usage: UsageQuery;
  readonly credentials: CredentialQuery;
}

/** The gateway's storage engine: its own store set and its own reads. */
export type GatewayDatabase = Database<Stores, Reads>;
