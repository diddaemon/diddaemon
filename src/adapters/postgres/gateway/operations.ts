import type {
  NewOperation,
  OperationReads,
  OperationStore,
  ReportApplied,
  ReportSlot,
  ReportUpdate,
} from "../../../core/ports/operations.ts";
import type { OperationKind, OperationRecord } from "../../../kernel/operations.ts";
import type { Queryable } from "../queryable.ts";

/** An operation row as the table gives it: the counters come back as strings. */
type OperationRow = Omit<OperationRecord, "agent_seq" | "custody_seq"> & {
  agent_seq: string;
  custody_seq: string;
};

function operationOf<K extends OperationKind>(row: OperationRow): OperationRecord<K> {
  return {
    ...row,
    agent_seq: Number(row.agent_seq),
    custody_seq: Number(row.custody_seq),
  } as OperationRecord<K>;
}

/** The operation reads of the operations table. */
export class PostgresOperationReads implements OperationReads {
  constructor(protected readonly sql: Queryable) {}

  async get<K extends OperationKind = OperationKind>(
    id: string,
  ): Promise<OperationRecord<K> | undefined> {
    const [row] = await this.sql<OperationRow[]>`SELECT i.*, a.lead AS account_lead, a.tenant,
      a.aid AS account_aid FROM operations i JOIN accounts a USING(account_id)
      WHERE i.id=${id}`;
    return row && operationOf<K>(row);
  }

  async expired(cutoff: Date): Promise<OperationRecord[]> {
    const rows = await this.sql<OperationRow[]>`SELECT i.*, a.lead AS account_lead, a.tenant,
        a.aid AS account_aid
      FROM operations i JOIN accounts a USING(account_id)
      WHERE i.status='open' AND NOT i.settled AND i.deadline < ${cutoff}
      ORDER BY i.deadline`;
    return rows.map((row) => operationOf(row));
  }
}

/** The operations table. */
export class PostgresOperationStore extends PostgresOperationReads implements OperationStore {
  async open(operation: NewOperation): Promise<{ id: string } | undefined> {
    const { id, kind, account, payload, deadline } = operation;
    const [row] = await this.sql<{ id: string }[]>`
      INSERT INTO operations(id, kind, account_id, payload, deadline)
      VALUES(${id}, ${kind}, ${account}, ${this.sql.json(payload as never)}, ${deadline})
      ON CONFLICT DO NOTHING RETURNING id`;
    return row && { id: row.id };
  }

  async openOf(
    account: string,
    kinds: readonly OperationKind[],
  ): Promise<OperationKind | undefined> {
    const [open] = await this.sql<{ kind: OperationKind }[]>`SELECT kind FROM operations
      WHERE account_id=${account} AND kind = ANY(${kinds as string[]}) AND status='open' LIMIT 1`;
    return open?.kind;
  }

  async applyReport(
    id: string,
    slot: ReportSlot,
    seq: number,
    update: ReportUpdate,
  ): Promise<ReportApplied> {
    const { state, deadline = null } = update;
    const has = state !== undefined;
    const writesOutcome = has && state.outcome !== undefined;
    const outcome = state?.outcome ? this.sql.json(state.outcome as never) : null;
    const ending = update.end?.status ?? "open";
    const reason = update.end?.status === "failed" ? update.end.reason : null;
    const done = ending === "done";
    // Each role has its own high-water mark: two roles report on one enrollment.
    const column = this.sql(slot === "agent" ? "agent_seq" : "custody_seq");
    const applied = await this.sql`UPDATE operations
      SET ${column}=${seq},
      step=CASE WHEN ${has} THEN ${state?.step ?? null} ELSE step END,
      outcome=CASE WHEN ${writesOutcome} THEN ${outcome} ELSE outcome END,
      settled=CASE WHEN ${has} THEN ${state?.settled ?? false} ELSE settled END,
      last_error=CASE WHEN ${done} THEN NULL WHEN ${has} THEN ${state?.lastError ?? null}
        ELSE last_error END,
      deadline=COALESCE(${deadline}, deadline),
      status=${ending}, reason=${reason}, updated_at=clock_timestamp()
      WHERE id=${id} AND status='open' AND ${column} < ${seq} RETURNING id`;
    if (applied.length > 0) return "applied";
    const [held] = await this.sql<{ status: string }[]>`SELECT status FROM operations
      WHERE id=${id}`;
    if (!held) return "unknown";
    return held.status === "open" ? "stale" : "ended";
  }

  async expire(id: string, cutoff: Date, reason: string): Promise<boolean> {
    const failed = await this.sql`UPDATE operations SET status='failed', reason=${reason},
      updated_at=clock_timestamp()
      WHERE id=${id} AND status='open' AND NOT settled AND deadline < ${cutoff} RETURNING id`;
    return failed.length > 0;
  }
}
