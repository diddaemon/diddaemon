import type { Capability } from "../../account-profile.ts";
import type {
  EnrollRecord,
  IssueOutcome,
  IssuePayload,
  OperationStatus,
  RequestOutcome,
  RequestPayload,
  RevokeOutcome,
  RevokePayload,
  RotateOutcome,
} from "../../kernel/operations.ts";
import type { MemberRole } from "../../kernel/members.ts";
import type { OperationReads } from "./operations.ts";
import type { UsageMetric } from "../../tenancy/usage.ts";
import type { AccountLead } from "../../account-profile.ts";
import type { AgencyRole } from "../public-urls.ts";
import type { VerifierResult } from "../../kernel/operations.ts";

/** A participant of a tenant's directory: a ready, enrolled account that issues or verifies. */
export interface DirectoryEntry {
  aid: string;
  capabilities: Capability[];
  /** Always present: an account that issues or verifies has one (src/account-profile.ts). */
  displayName: string;
  /** The account's ServiceAgent, which serves its OOBI. */
  agentAid: string;
}

/** The directory's participants. */
export interface DirectoryQuery {
  /** The tenant's participants in AID order. */
  participants(tenant: string): Promise<DirectoryEntry[]>;
}

/**
 * A rotation as a pairing read shows it: its status, the step its roles last reported, the
 * rotation custody reported (and the root's KEL with it) and why it failed.
 */
export interface RotationProgress {
  status: OperationStatus;
  step: string | null;
  outcome: RotateOutcome | null;
  reason: string | null;
}

/**
 * An enrollment as a pairing read shows it: its status, the step its roles last reported, the
 * root and inception custody reported (and its KEL once joined) and why it failed.
 */
export interface EnrollmentProgress {
  status: OperationStatus;
  step: string | null;
  outcome: EnrollRecord | null;
  reason: string | null;
}

/** One member of an account's group as stored, in key order. */
export interface PairedMember {
  role: MemberRole;
  aid: string;
  introduction: string | null;
}

/** What an edge reads to follow and join its account. */
export interface Pairing {
  account: {
    id: string;
    tenant: string;
    lead: AccountLead;
    capabilities: Capability[];
    status: string;
    aid: string | null;
  };
  enrollment: EnrollmentProgress;
  /** The account's latest rotation, if it has had one. */
  rotation: RotationProgress | null;
  members: PairedMember[];
  /** The account's agent in each role it has one in. */
  agents: Partial<Record<AgencyRole, string>>;
}

/** The pairing read. */
export interface PairingQuery {
  /** The pairing of the account `edgeAid` is associated with, or undefined. */
  ofEdge(edgeAid: string): Promise<Pairing | undefined>;
}

/** A self-service sign-up's progress: its account once the email proof made one. */
export interface SignupOperation {
  accountId: string | null;
  /** The enrollment's status and the step its roles last reported, once there is an account. */
  status: OperationStatus | null;
  step: string | null;
  lead: AccountLead | null;
  reason: string | null;
}

/** A manager's enrollment or rotation, with its account and the edge it names. */
export interface ManagedOperation {
  status: OperationStatus;
  /** The step the operation's roles last reported; null before any. */
  step: string | null;
  reason: string | null;
  accountId: string;
  aid: string | null;
  email: string | null;
  lead: AccountLead;
  edgeAid: string;
  /** The named edge's association, once it has one. */
  edgeStatus: "pending" | "active" | "revoked" | null;
  /** Whether the edge has named the account's agent its mailbox (service-led accounts). */
  agentAuthorized: boolean;
}

/** The operation reads, and the operations callers poll. */
export interface OperationQuery extends OperationReads {
  /** A sign-up by its operation id, or undefined. */
  signup(operationId: string): Promise<SignupOperation | undefined>;
  /** A manager's enrollment or rotation in `tenant` by its id, or undefined. */
  managed(
    tenant: string,
    kind: "enroll" | "rotate",
    id: string,
  ): Promise<ManagedOperation | undefined>;
}

/** A tenant's usage. */
export interface UsageQuery {
  /**
   * The tenant's usage over one month (`YYYY-MM`, UTC); every metric is present. Requests are
   * the counted admissions; each other metric is the number of operations of that kind its accounts
   * opened.
   */
  month(tenant: string, period: string): Promise<Record<UsageMetric, number>>;
  /** The tenant's ready accounts by lead; every lead is present. */
  readyAccounts(tenant: string): Promise<Record<AccountLead, number>>;
  /** The tenant's agents by role; every role is present. */
  agents(tenant: string): Promise<Record<AgencyRole, number>>;
}

/** An issuance or a revocation as its account reads it. */
export type CredentialOperation =
  & {
    id: string;
    status: OperationStatus;
    reason: string | null;
    created_at: Date;
    /** The step its role last reported, and null before any. */
    step: string | null;
  }
  & (
    | { kind: "issue"; payload: IssuePayload; outcome: IssueOutcome | null }
    | { kind: "revoke"; payload: RevokePayload; outcome: RevokeOutcome | null }
  );

/** An issuance with the revocation of it, once one exists. */
export interface IssuedCredential {
  issue: Extract<CredentialOperation, { kind: "issue" }>;
  revocation: { id: string; status: OperationStatus; reason: string | null } | null;
}

/** An account a recipient names, as the issuer and verifier routes decide whether it holds. */
export interface RecipientAccount {
  aid: string | null;
  status: string;
  capabilities: Capability[];
}

/** A verifier's presentation request, with the result it recorded once it has. */
export interface PresentationRequest {
  status: OperationStatus;
  payload: RequestPayload;
  /** The step its role last reported. */
  step: string | null;
  /** What its role last reported of the exchange; null before any report. */
  outcome: RequestOutcome | null;
  /** Why the request itself failed. */
  reason: string | null;
  verdict: Omit<VerifierResult, "account" | "requestId"> | null;
}

/** What the credential use cases read of an account's operations and of its recipients. */
export interface CredentialQuery {
  /** Whether the account's active edge has named the account's agent its mailbox. */
  agentAuthorized(account: string): Promise<boolean>;
  /**
   * The account of `tenant` with the email, or the account of any tenant whose root AID or one of
   * whose edges is `aid`; undefined when there is none.
   */
  recipient(
    by: { tenant: string; email: string } | { aid: string },
  ): Promise<RecipientAccount | undefined>;
  /** The account's issuance or revocation `id`, or undefined. */
  operation(account: string, id: string): Promise<CredentialOperation | undefined>;
  /** The revocation of the issuance `issue`, or undefined. */
  revocationOf(issue: string): Promise<CredentialOperation | undefined>;
  /** The account's issuances in the order it made them, each with its revocation. */
  issued(account: string): Promise<IssuedCredential[]>;
  /** The account's presentation request `requestId`, or undefined. */
  request(account: string, requestId: string): Promise<PresentationRequest | undefined>;
}
