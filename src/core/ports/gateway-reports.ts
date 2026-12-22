import type { Operation } from "effection";
import type {
  EnrollIntroduced,
  EnrollOutcome,
  IssueOutcome,
  RequestOutcome,
  RevokeOutcome,
  RotateOutcome,
} from "../../kernel/operations.ts";

/** What a report of any staged kind carries as its outcome. */
export type ReportedOutcome =
  | IssueOutcome
  | RevokeOutcome
  | RequestOutcome
  | EnrollIntroduced
  | EnrollOutcome
  | RotateOutcome;

/**
 * What a role reports about one operation. A report holds the operation's whole current
 * state (step, outcome so far, settled, deadline, last error), because a newer report replaces an
 * older one that may not have been sent, and the gateway replaces its view with the latest body.
 * "Only what changed" means a stage writes a new report only when that state differs from the
 * last one it wrote. A field left out is empty, not unchanged, except `deadline`, which the
 * gateway set and keeps until a report names a new one. `tenant` is the operation's tenant, which
 * the signature covers.
 */
export type ReportBody =
  | {
    type: "progress";
    tenant: string;
    step?: string;
    lastError?: string;
    /** ISO 8601: the exchange's KRAM deadline once it opens. */
    deadline?: string;
    /** The credential is issued or revoked and only its publication remains. */
    settled?: boolean;
    outcome?: ReportedOutcome;
  }
  | {
    /**
     * Custody's report of an enrollment once it has computed the root (the root, the inception it
     * must have and the members with their introductions), or of a rotation once it has computed
     * the event the root must have next. Every report custody writes after it is of this type and
     * holds the same, so the gateway records it whichever it applies.
     */
    type: "proposal";
    tenant: string;
    step?: string;
    lastError?: string;
    /**
     * A rotation's commit point: custody has the lead's signature and will countersign once the
     * gateway has taken this report. The gateway answers `ended` to it when the rotation is over.
     */
    settled?: boolean;
    outcome: EnrollOutcome | RotateOutcome;
  }
  | {
    type: "outcome";
    tenant: string;
    status: "done";
    step?: string;
    outcome: ReportedOutcome;
  }
  | {
    type: "outcome";
    tenant: string;
    status: "failed";
    reason: string;
    /** The state it failed in: the step it was at and what it had made. */
    step?: string;
    outcome?: ReportedOutcome;
  };

/** The most edges one authorization fact names. */
export const MAX_REPORTED_EDGES = 256;

/**
 * What a role reports about one account that no operation owns: a fact about the role's
 * own keystore, which the gateway cannot read. The gateway checks it against the account's own
 * rows and the slot that signed it before it records anything, and records it idempotently, so a
 * fact repeated, or sent late, writes nothing. A fact holds the whole state of its subject and
 * only ever adds to what the gateway holds, so an older fact arriving after a newer one is
 * harmless.
 */
export type FactBody =
  | {
    /** The account's agent was made: its AID, in the role that signed the fact. */
    type: "agent";
    tenant: string;
    aid: string;
  }
  | {
    /**
     * These identifiers named the agent `agent` their mailbox in its keystore. The gateway
     * records those that are the account's own edges, and ignores the rest.
     */
    type: "authorized";
    tenant: string;
    agent: string;
    edges: string[];
  };

/** A fact as the role sends it: the account it is about, and the fact. */
export interface SentFact {
  account: string;
  body: FactBody;
}

/** The subject of the reports row that holds the account's agent fact. */
export const agentFactSubject = (account: string) => `account/${account}/agent`;

/** The subject of the reports row that holds the account's authorization fact. */
export const authorizationFactSubject = (account: string) => `account/${account}/edges`;

/** Whether a stored report's body is a fact, to be sent to the facts route. */
export function isFact(body: { type?: unknown }): body is FactBody {
  return body.type === "agent" || body.type === "authorized";
}

/** A report as the role sends it: its subject's operation, and its `seq` in the role's store. */
export interface SentReport {
  operation: string;
  /** Rises per subject in the role's store; the gateway applies only above the one it applied. */
  seq: number;
  body: ReportBody;
}

/**
 * How the gateway took a report: `applied`; `stale` (an older or repeated `seq`: nothing
 * written); `ended` (the operation is over: the role drops the report and its work).
 */
export type ReportAnswer = "applied" | "stale" | "ended";

/**
 * The gateway refuses a report for good: it is malformed, too large, or about something the
 * gateway does not know, and sending it again would be refused again. The role drops the row and
 * goes on with the next.
 */
export class GatewayRefused extends Error {
  override name = "GatewayRefused";
}

/**
 * The gateway cannot take a fact yet but will once something else has reached it (an
 * authorization fact before the account's agent fact). The role keeps the row, backs it off and
 * sends it again; it is no refusal.
 */
export class GatewayNotReady extends Error {
  override name = "GatewayNotReady";
}

/**
 * A role's driven port to the gateway. The HTTP adapter signs a
 * `POST /internal/operations/{id}/report` (or `POST /internal/accounts/{id}/facts`) between
 * processes; an embedded wallet wires an in-process adapter that calls the report use case
 * directly.
 */
export interface GatewayReports {
  /**
   * Send `report`; throws {@link GatewayRefused} when the gateway refuses it for good, and any
   * other error when it did not answer 2xx.
   */
  send(report: SentReport): Operation<ReportAnswer>;
  /**
   * Send `fact`; `applied` when the gateway recorded something, `stale` when it already held it.
   * Throws {@link GatewayRefused} when the gateway refuses it for good (it is malformed, or not
   * a fact the signing role may report about that account), {@link GatewayNotReady} when it must
   * wait for another fact, and any other error when it did not answer 2xx.
   */
  sendFact(fact: SentFact): Operation<ReportAnswer>;
}
