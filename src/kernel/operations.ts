import type { Member, StoredMember } from "./members.ts";
import type { AccountLead } from "../account-profile.ts";
import type { ExpiredWait } from "../keri/issuance-expiry.ts";
import type { RoundRefusal } from "../keri/round-approval.ts";

/**
 * The kernel's operations. Every kind runs as stages over the roles' durable queues
 * (src/kernel/stages), with no phase on the row: the roles report what they did and the gateway
 * applies it. A rotation of an account's root runs in custody and, for a service-led account, in
 * the account's agent as well, each a stage over its own inbox that reads its keystore to find
 * where it is and tells the gateway what it did:
 *
 * rotate, edge-led:      custody proposes, the new edge signs, custody countersigns
 * rotate, service-led:   custody proposes, the agent authors, custody countersigns, the agent adopts
 *
 * Any open operation can end `failed` (see {@link PermanentError} and its `deadline`).
 */
export type OperationKind = "enroll" | "rotate" | "issue" | "revoke" | "request";
/**
 * The credential kinds that write to the root's history: an issuance and a revocation anchor
 * registry events in the root's KEL. None is listed while a rotation is open, and a rotation is
 * not opened while one is open. A verifier's request anchors nothing and runs alongside a
 * rotation.
 */
export const ROOT_WRITING_KINDS: readonly OperationKind[] = ["issue", "revoke"];
/** Where an operation is: `open` until it ends `done` or `failed`, both terminal. */
export type OperationStatus = "open" | "done" | "failed";
/** Whether an operation in `status` has ended: `done` and `failed` are terminal. */
const isTerminal = (status: OperationStatus): boolean => status !== "open";
/**
 * A step or a stage throws this for what cannot succeed however often it runs: evidence that is
 * invalid, a recipient that does not exist, an operation keri-ts has ended (an exchange past its
 * KRAM deadline among them). The operation fails at once with the message as its reason. Any
 * other throw is recorded and retried until the operation's deadline.
 */
export class PermanentError extends Error {
  override name = "PermanentError";
}

/**
 * Why a verifier's request failed once its exchange passed its own KRAM deadline: keri-ts's expired
 * reason (presenting.ts, which does not export it), so the same reason ends the operation whether
 * keri-ts read the exchange expired or refused the agent's own message at that deadline first.
 * Callers recognise expiry by it. An issuance's reason names what it waited for
 * (issuance-expiry.ts); callers recognise its expiry by the step `expired` and `expired_phase`.
 */
export const REQUEST_EXPIRED =
  "Request expired: The presentation reached its original exchange deadline";

/**
 * How long an issuance or a verifier's request may take until its exchange opens, and a
 * revocation its anchor: an operation's deadline from its opening. Once the exchange opens, its
 * KRAM deadline, as keri-ts reports it, replaces it.
 */
export const CREDENTIAL_BUDGET_MS = 10 * 60_000;

/** A credential operation's deadline when it is opened at `now`. */
export const credentialDeadline = (now: Date): Date =>
  new Date(now.getTime() + CREDENTIAL_BUDGET_MS);

/** The step a rotation shows before its roles have reported any: custody acts first. */
const ROTATION_START_LABEL = "custodian";

/** What the pairing read shows as a rotation's state: its step while it is open, else how it ended. */
export function rotationStateLabel(status: OperationStatus, step: string | null): string {
  return isTerminal(status) ? status : step ?? ROTATION_START_LABEL;
}

/** The step a rotation's reads show: `done` once it is done, else the one last reported. */
export function rotationStepLabel(status: OperationStatus, step: string | null): string {
  return status === "done" ? "done" : step ?? ROTATION_START_LABEL;
}

/**
 * The step an enrollment shows before its roles have reported any: the first of its lead's roles
 * to act. After that it shows the step a role last reported (no code branches on it).
 */
const enrollmentStart = (lead: AccountLead): string => lead === "service" ? "service" : "custodian";

/** What the pairing read shows as an enrollment's state: its step while it is open, else how it ended. */
export function enrollmentState(
  status: OperationStatus,
  step: string | null,
  lead: AccountLead,
): string {
  return isTerminal(status) ? status : step ?? enrollmentStart(lead);
}

/** The step an enrollment's reads show: `done` once it is done, else the one last reported. */
export function enrollmentStep(
  status: OperationStatus,
  step: string | null,
  lead: AccountLead,
): string {
  return status === "done" ? "done" : step ?? enrollmentStart(lead);
}

export interface EnrollPayload {
  /** The edge's AID and signed inception (base64 CESR). */
  edge_aid: string;
  edge: string;
}

/**
 * What the gateway hands a role for an enrollment: the edge, the account's lead, and for a
 * service-led account custody's request the service signer's AID and introduction (base64 CESR),
 * which the agent reported and the gateway passes on. Public, self-verifying bytes: no role reads
 * a table of the gateway's for them.
 */
export interface EnrollRequest extends EnrollPayload {
  lead: AccountLead;
  service?: { aid: string; introduction: string };
}

/**
 * What the agent reports of a service-led enrollment while it is open: the service signer's AID
 * and its introduction (base64 CESR), which custody needs before it can address it.
 */
export interface EnrollIntroduced {
  service: { aid: string; introduction: string };
}

/**
 * What the gateway keeps of an enrollment's outcome: the service signer's AID as the agent first
 * reported it, which custody's root must name, and the root custody reported (its KEL once
 * joined). Members live in the account's own rows.
 */
export interface EnrollRecord {
  service?: { aid: string };
  group?: string;
  inception?: string;
  group_kel?: string;
}

/**
 * What custody reports of an enrollment (typed outcome): the root, the SAID of the inception
 * it must have and its members in key order with the OOBI material to reach each, once it has
 * computed them (its proposal); the root's KEL as custody holds it once it joined the root.
 */
export interface EnrollOutcome {
  group: string;
  inception: string;
  members: StoredMember[];
  group_kel?: string;
}

/**
 * Rotate the account's root to a new edge: its AID and signed inception (base64 CESR), and what
 * the roles that run the rotation need so that neither reads a table of the gateway's: the
 * root, the head custody must hold (the root's last establishment event) and the account's
 * current members by role, which the rotation replaces the edge in.
 */
export interface RotatePayload {
  edge_aid: string;
  edge: string;
  root: string;
  head: string;
  members: Member[];
}

/** A rotation's request to custody and, for a service-led account, to its agent. */
export interface RotateRequest extends RotatePayload {
  lead: AccountLead;
}

/**
 * What custody reports of a rotation (typed outcome): the root, the SAID of its latest event
 * (the rotation follows it), the SAID of the rotation it must have, its members in key order after
 * it, the custodian's introduction (base64 CESR) carrying its rotated KEL, and the root's KEL as
 * custody holds it: up to the head the rotation follows in its proposal, and with the accepted
 * rotation once custody has countersigned.
 */
export interface RotateOutcome {
  group: string;
  prior: string;
  rotation: string;
  members: Member[];
  custodian: { aid: string; introduction: string };
  group_kel: string;
}

/**
 * A holder root and the OOBI the account's agent learns it from: any OOBI of the root, from any
 * host. Without one the agent must already hold the root's key state and route. The agent finds
 * where the holder takes messages, and the agent it introduces the account to, from the root's
 * `mailbox`, `agent` or `controller` end roles and the locations its OOBI gave.
 */
export interface Holder {
  holder: string;
  oobi?: string;
}

/** Issue one credential of `schema` to the holder root `holder`. */
export interface IssuePayload extends Holder {
  schema: string;
  /**
   * What the account's agent needs so it reads no gateway table: the schema's own bytes
   * (base64), the account's root, and the root's members by role.
   */
  schema_raw: string;
  /**
   * The schema's data OOBI, which the account's agent introduces to the holder's agent before the
   * Grant: the issuer's own agent's, `{agent URL}/oobi/{said}`.
   */
  schema_oobi: string;
  root: string;
  members: Member[];
  /** The schema's own attributes; the stage adds `d`, `i` and `dt`. */
  attributes: Record<string, unknown>;
  /** Issuance time, fixed when the operation is made so the credential is the same on a rerun. */
  dt: string;
}

/** A Grant's progress as the stage last read it from the runtime's operation status. */
export interface ExchangeStatus {
  state: string;
  phase?: string;
  /** The Grant's KRAM deadline, while the issuance is open: the holder may accept until then. */
  deadline?: string;
  needs?: string;
  reason?: string;
  failure?: { attempts: number; reason: string; retryAt: string };
}

/**
 * What an issuance reports and ends with (typed outcome): the credential's own registry, the
 * credential and the issuance Grant it made, and the issuance's exchange status as the stage last
 * read it from keri-ts.
 */
export interface IssueOutcome {
  registry?: string;
  credential?: string;
  grant?: string;
  status?: ExchangeStatus;
  /** Set once the Grant's exchange deadline ended the issuance: what it still waited for. */
  expired_phase?: ExpiredWait;
  /** The query or registry update of the Grant's round that keri-ts would not sign, and why. */
  refusal?: RoundRefusal;
}

/** What a revocation ends with: the revocation update's SAID. */
export interface RevokeOutcome {
  update?: string;
}

/** Revoke the credential an issue operation made. */
export interface RevokePayload {
  issue: string;
  /** The issuance's own payload: the credential the agent re-derives is built from it. */
  issue_payload: IssuePayload;
  root: string;
  members: Member[];
}

/**
 * Ask `holder` for a presentation of `schema` under the caller's request id. It carries what the
 * account's agent needs so it reads no gateway table: the schema's own bytes (base64), the
 * account's root, and the root's members by role.
 */
export interface RequestPayload extends Holder {
  schema: string;
  schema_raw: string;
  request_id: string;
  root: string;
  members: Member[];
}

/** A verifier's recorded answer to a presentation request. */
export interface VerifierResult {
  account: string;
  requestId: string;
  status: "verified" | "failed";
  reason: string | null;
  credentialState: string;
  credential: string;
  issuer: string;
  schema: string;
  attributes: Record<string, unknown>;
  grant: string;
  /** The presented Grant's stored wire, base64 CESR. */
  presented: string;
}

/** What a verifier recorded for a request, as the report carries it: the request names the rest. */
export type PresentedResult = Omit<VerifierResult, "account" | "requestId">;

/**
 * What a request decided: its result as the verifier made it, whole, and the reason the request
 * ends failed when the registry's evidence was rejected. The role keeps it in its own store; the
 * report carries a summary of it.
 */
export interface Decision {
  result: PresentedResult;
  rejection?: string;
}

/**
 * What a request reports and ends with (typed outcome): the exchange as keri-ts holds it, the
 * verifier's decision once it made one, and its Admit.
 */
export interface RequestOutcome {
  /**
   * The Apply's SAID, and the exchange's KRAM deadline as keri-ts computes it (the Apply's date
   * plus the agent's exchange lifetime): the holder may answer until then.
   */
  apply?: string;
  deadline?: string;
  /** The holder's Offer answering the Apply, and the verifier's Agree to it. */
  offer?: string;
  agree?: string;
  /** The holder's Grant, and the verifier's Admit or why keri-ts refused it. */
  grant?: string;
  admit?: string;
  admit_error?: string;
  /**
   * The verifier's decision, recorded before it Admits: the gateway writes it as the request's
   * verifier result when the operation ends. A presentation whose evidence is rejected also
   * names why the request fails, so a restart that finds the decision ends it the same way.
   */
  result?: PresentedResult;
  rejection?: string;
}

/** What a re-check of presented bytes (`verify`) answers. */
export interface VerifyResult {
  status: "valid" | "revoked" | "unknown" | "invalid" | "unavailable";
  reason?: string;
}

/** The payload of each kind. */
export interface Payloads {
  enroll: EnrollPayload;
  rotate: RotatePayload;
  issue: IssuePayload;
  revoke: RevokePayload;
  request: RequestPayload;
}
/** The typed outcome of each kind. */
interface Outcomes {
  enroll: EnrollRecord;
  rotate: RotateOutcome;
  issue: IssueOutcome;
  revoke: RevokeOutcome;
  request: RequestOutcome;
}

export interface OperationRecord<K extends OperationKind = OperationKind> {
  id: string;
  kind: K;
  account_id: string;
  /** The lead of the operation's account. */
  account_lead: AccountLead;
  /** The account's tenant: the operation runs in this tenant's Agency. */
  tenant: string;
  /** The account's root AID, once enrollment has assigned one. */
  account_aid: string | null;
  status: OperationStatus;
  payload: Payloads[K];
  /**
   * When the operation gives up, always set from the Clock: an enrollment's is its sign-up
   * proof's expiry, a rotation's the one its opener supplies, a credential operation's a fixed
   * budget from its opening ({@link CREDENTIAL_BUDGET_MS}) until its exchange opens, then the
   * exchange's KRAM deadline.
   */
  deadline: Date;
  /** The latest throw, retried until the deadline. */
  last_error: string | null;
  /**
   * What a role running the operation last reported as its step (shown by status reads; no code
   * branches on it), and null before any report.
   */
  step: string | null;
  /** The operation's typed outcome as its role last reported it; null before any. */
  outcome: Outcomes[K] | null;
  /**
   * Whether an operation is past failing: its credential is issued or revoked and only its
   * publication remains, so the gateway's deadline stage never fails it.
   */
  settled: boolean;
  /** The highest agent report `seq` applied to this operation; 0 for none. */
  agent_seq: number;
  /** The highest custody report `seq` applied to this operation; 0 for none. */
  custody_seq: number;
  /** Why the operation is `failed`. */
  reason: string | null;
  created_at: Date;
}
