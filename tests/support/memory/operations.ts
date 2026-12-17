import type {
  NewOperation,
  OperationStore,
  ReportApplied,
  ReportSlot,
  ReportUpdate,
} from "../../../src/core/ports/operations.ts";
import type {
  ManagedOperation,
  OperationQuery,
  SignupOperation,
} from "../../../src/core/ports/queries.ts";
import type { VerifierResultStore } from "../../../src/core/ports/verifier-results.ts";
import type { OperationKind, OperationRecord } from "../../../src/kernel/operations.ts";
import type { MemoryState, OperationRow } from "./state.ts";
import type { VerifierResult } from "../../../src/kernel/operations.ts";

/**
 * The kernel's operations over the memory engine's table, with the unique indexes of the baseline
 * schema: one enrollment per account, one open rotation per account, one request id per account
 * and one revocation per issue.
 */
export class MemoryOperationStore implements OperationStore {
  constructor(private readonly state: MemoryState) {}

  open(operation: NewOperation): Promise<{ id: string } | undefined> {
    if (this.#held(operation)) return Promise.resolve(undefined);
    this.state.operations.push({
      id: operation.id,
      kind: operation.kind,
      account_id: operation.account,
      status: "open",
      payload: structuredClone(operation.payload) as never,
      deadline: operation.deadline,
      last_error: null,
      reason: null,
      step: null,
      outcome: null,
      settled: false,
      agent_seq: 0,
      custody_seq: 0,
      created_at: new Date(),
    });
    return Promise.resolve({ id: operation.id });
  }

  get<K extends OperationKind = OperationKind>(
    id: string,
  ): Promise<OperationRecord<K> | undefined> {
    const record = this.state.operations.find((i) => i.id === id);
    const account = record && this.state.accounts.get(record.account_id);
    if (!record || !account) return Promise.resolve(undefined);
    return Promise.resolve(this.#withAccount(record) as OperationRecord<K>);
  }

  expired(cutoff: Date): Promise<OperationRecord[]> {
    const listed = this.state.operations
      .filter((i) => isOpen(i) && !i.settled && i.deadline.getTime() < cutoff.getTime())
      .sort((a, b) => a.deadline.getTime() - b.deadline.getTime())
      .map((i) => this.#withAccount(i));
    return Promise.resolve(listed);
  }

  applyReport(
    id: string,
    slot: ReportSlot,
    seq: number,
    update: ReportUpdate,
  ): Promise<ReportApplied> {
    const record = this.state.operations.find((i) => i.id === id);
    if (!record) return Promise.resolve("unknown");
    if (!isOpen(record)) return Promise.resolve("ended");
    const mark = slot === "agent" ? "agent_seq" : "custody_seq";
    if (record[mark] >= seq) return Promise.resolve("stale");
    record[mark] = seq;
    const { state } = update;
    if (state) {
      record.step = state.step;
      if (state.outcome !== undefined) record.outcome = structuredClone(state.outcome) as never;
      record.settled = state.settled;
      record.last_error = state.lastError;
    }
    if (update.deadline) record.deadline = update.deadline;
    const end = update.end;
    if (end?.status === "done") Object.assign(record, { status: "done", last_error: null });
    if (end?.status === "failed") Object.assign(record, { status: "failed", reason: end.reason });
    return Promise.resolve("applied");
  }

  expire(id: string, cutoff: Date, reason: string): Promise<boolean> {
    const record = this.#open(id);
    const expired = record && !record.settled && record.deadline.getTime() < cutoff.getTime();
    if (!expired) return Promise.resolve(false);
    Object.assign(record, { status: "failed", reason });
    return Promise.resolve(true);
  }

  openOf(account: string, kinds: readonly OperationKind[]): Promise<OperationKind | undefined> {
    const open = this.state.operations.find((i) =>
      i.account_id === account && kinds.includes(i.kind) && isOpen(i)
    );
    return Promise.resolve(open?.kind);
  }

  /** The record of `id` while it is open. */
  #open(id: string): OperationRow | undefined {
    return this.state.operations.find((i) => i.id === id && isOpen(i));
  }

  #withAccount(record: OperationRow): OperationRecord {
    const account = this.state.accounts.get(record.account_id)!;
    return structuredClone({
      ...record,
      account_lead: account.lead,
      tenant: account.tenant,
      account_aid: account.aid,
    }) as OperationRecord;
  }

  /** Whether a primary key or unique index already holds `operation`. */
  #held(operation: NewOperation): boolean {
    const payload = operation.payload as { issue?: string; request_id?: string };
    return this.state.operations.some((i) => {
      const other = i.payload as { issue?: string; request_id?: string };
      if (i.id === operation.id) return true;
      const sameAccount = i.account_id === operation.account && i.kind === operation.kind;
      if (sameAccount && operation.kind === "enroll") return true;
      if (sameAccount && operation.kind === "rotate") return isOpen(i);
      if (sameAccount && operation.kind === "request") {
        return other.request_id === payload.request_id;
      }
      return operation.kind === "revoke" && i.kind === "revoke" && other.issue === payload.issue;
    });
  }
}

/** The verifier's recorded answers over the memory engine's table, one per request. */
export class MemoryVerifierResultStore implements VerifierResultStore {
  constructor(private readonly state: MemoryState) {}

  get(account: string, requestId: string): Promise<{ credentialState: string } | undefined> {
    const found = this.state.verifierResults.find((r) =>
      r.account === account && r.requestId === requestId
    );
    return Promise.resolve(found && { credentialState: found.credentialState });
  }

  record(result: VerifierResult): Promise<void> {
    const held = this.state.verifierResults.some((r) =>
      r.account === result.account && r.requestId === result.requestId
    );
    if (!held) this.state.verifierResults.push(structuredClone(result));
    return Promise.resolve();
  }
}

/** The operation reads of a view; the memory engine has no polled status reads. */
export class MemoryOperationQuery extends MemoryOperationStore implements OperationQuery {
  signup(): Promise<SignupOperation | undefined> {
    return Promise.reject(new Error("The memory engine has no operations.signup"));
  }

  managed(): Promise<ManagedOperation | undefined> {
    return Promise.reject(new Error("The memory engine has no operations.managed"));
  }
}

const isOpen = (operation: OperationRow) => operation.status === "open";
