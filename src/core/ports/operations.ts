import type { OperationKind, OperationRecord } from "../../kernel/operations.ts";

/** A new operation's row. */
export interface NewOperation {
  id: string;
  kind: OperationKind;
  account: string;
  payload: unknown;
  deadline: Date;
}

/** The operation's whole current state as its role reports it. */
export interface ReportedState {
  step: string | null;
  lastError: string | null;
  /** The credential is issued or revoked and only its publication remains. */
  settled: boolean;
  /** The outcome so far; null clears it, and absent leaves what the operation holds. */
  outcome?: object | null;
}

/** The role processes that report on an operation. */
export type ReportSlot = "agent" | "custody";

/**
 * What a role's report writes on its open operation. A report holds the operation's
 * whole state, because a newer report replaces an older one that may not have been sent: `state`
 * replaces step, last error, settled flag and outcome. `end` finishes the operation in the same
 * write; a failure carries no state and leaves the last one reported.
 */
export interface ReportUpdate {
  state?: ReportedState;
  /** The operation's new deadline: an exchange's KRAM deadline once it opens. */
  deadline?: Date;
  end?: { status: "done" } | { status: "failed"; reason: string };
}

/** How the store took a report: see {@link OperationStore.applyReport}. */
export type ReportApplied = "applied" | "stale" | "ended" | "unknown";

/** The operation reads a read view reaches. */
export interface OperationReads {
  /** One operation by its id. */
  get<K extends OperationKind = OperationKind>(id: string): Promise<OperationRecord<K> | undefined>;
  /**
   * The open operations that are not settled and whose deadline is before `cutoff`, oldest
   * first: what the gateway's deadline stage fails.
   */
  expired(cutoff: Date): Promise<OperationRecord[]>;
}

/**
 * The kernel's operations: opening one, applying a role's report and ending it. Every transition
 * writes only an open operation, answering false and writing nothing otherwise.
 */
export interface OperationStore extends OperationReads {
  /**
   * Insert `operation`; undefined when a unique index (a repeated revocation or request id) already
   * holds it.
   */
  open(operation: NewOperation): Promise<{ id: string } | undefined>;
  /** The kind of one open operation of `account` among `kinds`, if there is one. */
  openOf(account: string, kinds: readonly OperationKind[]): Promise<OperationKind | undefined>;
  /**
   * Apply `slot`'s report `seq` to the operation, in one write: `applied` when the operation is
   * open and `seq` is above the `seq` applied for that role (`agent_seq` or `custody_seq`: the
   * high-water mark is per operation and role, never across operations); `stale`, writing
   * nothing, when it is not; `ended`, writing nothing, when the operation is done or failed;
   * `unknown` for no such operation. The first terminal report wins: an ended operation takes
   * no other.
   */
  applyReport(
    id: string,
    slot: ReportSlot,
    seq: number,
    update: ReportUpdate,
  ): Promise<ReportApplied>;
  /**
   * Fail the operation for passing its deadline, in one conditional write: only if it is still
   * open, not settled and its deadline is before `cutoff` as the write sees it. A report
   * that settled it or moved its deadline after the deadline stage read it keeps it open (false).
   */
  expire(id: string, cutoff: Date, reason: string): Promise<boolean>;
}
