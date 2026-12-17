import type { Account, EdgeAssociation } from "../../../src/core/ports/accounts.ts";
import type { RecoveryProof, SignupProof } from "../../../src/core/ports/proofs.ts";
import type { Delivery } from "../../../src/core/ports/deliveries.ts";
import type { InboxItem } from "../../../src/core/ports/inbox.ts";
import type { RoleAgent } from "../../../src/core/ports/role-agents.ts";
import type { Pin } from "../../../src/core/ports/role-identities.ts";
import type { StoredReport } from "../../../src/core/ports/reports.ts";
import type {
  PinnedIssuer,
  RecipientGrant,
  SignupGrant,
  Tenant,
} from "../../../src/core/ports/tenants.ts";
import type { Decision, OperationRecord } from "../../../src/kernel/operations.ts";
import type { StoredMember } from "../../../src/kernel/members.ts";
import type { VerifierResult } from "../../../src/kernel/operations.ts";

/** A pinned schema as the memory engine keeps it: its raw bytes, parsed on read. */
export interface SchemaRecord {
  tenant: string;
  said: string;
  name: string;
  raw: Uint8Array;
}

/** The `accounts` table: an account without its profile. */
export type AccountRow = Omit<Account, "email" | "display_name" | "edge_aid">;

/** The `profiles` table. */
export interface ProfileRow {
  tenant: string;
  email: string;
  display_name: string | null;
}

/** One edge association, with whether its edge has named the account's agent its mailbox. */
export interface EdgeRecord extends Omit<EdgeAssociation, "tenant"> {
  removal_head: string | null;
  agent_authorized: boolean;
}

/** An operation as the memory engine keeps it: what the account aggregate does not give it. */
export type OperationRow = Omit<OperationRecord, "account_lead" | "tenant" | "account_aid">;

/** One account's agent in one role. */
export interface AgentEntry {
  role: "agent" | "custody";
  account: string;
  aid: string;
}

/** Every table the memory engine holds. Plain data, so `structuredClone` is a snapshot. */
export interface MemoryState {
  tenants: Map<string, Tenant>;
  /** In pin order. */
  schemas: SchemaRecord[];
  /** Keyed by `tenant` and `email`. */
  grants: Map<string, SignupGrant & { tenant: string }>;
  /** Keyed by `tenant` and issuer AID. */
  recipientGrants: Map<string, RecipientGrant & { tenant: string }>;
  /** In pin order. */
  pinnedIssuers: (PinnedIssuer & { tenant: string })[];
  /** Keyed by `tenant`, `day` and `metric`. */
  usage: Map<string, number>;
  rateLimits: Map<number, Map<string, number>>;
  /** Each account row, by account id. */
  accounts: Map<string, AccountRow>;
  /** Each account's profile, by account id; an account whose enrollment was released has none. */
  profiles: Map<string, ProfileRow>;
  edges: EdgeRecord[];
  /** Each account's root members in key order. */
  members: Map<string, StoredMember[]>;
  operations: OperationRow[];
  deliveries: Delivery[];
  /** The next `seq` a delivery takes. */
  deliverySeq: number;
  /** Each role process's pinned AID, by slot. */
  roleIdentities: Pin[];
  verifierResults: VerifierResult[];
  agents: AgentEntry[];
  signupProofs: SignupProof[];
  recoveryProofs: RecoveryProof[];
}

/** The state a fresh baseline schema has: the unbound `default` tenant and nothing else. */
export function emptyState(): MemoryState {
  return {
    tenants: new Map([["default", {
      name: "default",
      title: "diddaemon",
      aid: null,
      signer_key: null,
      inception: null,
      status: "active",
      requests_per_minute: 1_000_000,
      created_at: new Date(),
    }]]),
    schemas: [],
    grants: new Map(),
    recipientGrants: new Map(),
    pinnedIssuers: [],
    usage: new Map(),
    rateLimits: new Map(),
    accounts: new Map(),
    profiles: new Map(),
    edges: [],
    members: new Map(),
    operations: [],
    deliveries: [],
    deliverySeq: 1,
    roleIdentities: [],
    verifierResults: [],
    agents: [],
    signupProofs: [],
    recoveryProofs: [],
  };
}

/** One key from its parts, for the maps keyed by more than one column. */
export const key = (...parts: string[]) => parts.join("\u0000");

/** Every table a role's memory engine holds: its inbox and its reports. */
export interface RoleMemoryState {
  /** In accept order. */
  inbox: InboxItem[];
  /** The next `seq` an inbox item takes. */
  inboxSeq: number;
  reports: Map<string, StoredReport>;
  /** The last `seq` a report took. */
  reportSeq: number;
  /** The decisions of the role's requests, by operation id. */
  decisions: Map<string, Decision>;
  /** The pinned gateway AID. */
  peers: Pin[];
  /** The role's own map of its accounts to their agents. */
  agents: RoleAgent[];
  /** The edge AIDs the role's requests named, by account. */
  edges: { account: string; edge: string }[];
  /** The accounts whose enrollment was abandoned. */
  abandoned: Set<string>;
}

/** The state a fresh role baseline has: empty queues. */
export function emptyRoleState(): RoleMemoryState {
  return {
    inbox: [],
    inboxSeq: 1,
    reports: new Map(),
    reportSeq: 0,
    decisions: new Map(),
    peers: [],
    agents: [],
    edges: [],
    abandoned: new Set(),
  };
}
