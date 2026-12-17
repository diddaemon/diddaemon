import type { InboxItem, InboxStore, NewInboxItem } from "../../../core/ports/inbox.ts";
import type { OperationKind } from "../../../kernel/operations.ts";
import type { Queryable } from "../queryable.ts";

interface InboxRow {
  operation_id: string;
  seq: string;
  kind: OperationKind;
  account_id: string;
  tenant: string;
  payload: unknown;
  deadline: Date;
  ended_at: Date | null;
}

function item(row: InboxRow): InboxItem {
  return {
    operation: row.operation_id,
    seq: Number(row.seq),
    kind: row.kind,
    account: row.account_id,
    tenant: row.tenant,
    payload: row.payload,
    deadline: row.deadline,
    endedAt: row.ended_at,
  };
}

/** The role schema's inbox table. */
export class PostgresInboxStore implements InboxStore {
  constructor(private readonly sql: Queryable) {}

  async accept(i: NewInboxItem): Promise<boolean> {
    const rows = await this.sql`INSERT INTO inbox(operation_id, kind, account_id, tenant, payload,
        deadline)
      VALUES(${i.operation}, ${i.kind}, ${i.account}, ${i.tenant},
        ${this.sql.json(i.payload as never)}, ${i.deadline})
      ON CONFLICT DO NOTHING RETURNING seq`;
    return rows.length === 1;
  }

  async get(operation: string): Promise<InboxItem | undefined> {
    const [row] = await this.sql<InboxRow[]>`SELECT * FROM inbox WHERE operation_id = ${operation}`;
    return row && item(row);
  }

  async open(): Promise<InboxItem[]> {
    const rows = await this.sql<InboxRow[]>`SELECT * FROM inbox WHERE ended_at IS NULL
      ORDER BY seq`;
    return rows.map(item);
  }

  async openFor(account: string): Promise<InboxItem[]> {
    const rows = await this.sql<InboxRow[]>`SELECT * FROM inbox
      WHERE ended_at IS NULL AND account_id = ${account} ORDER BY seq`;
    return rows.map(item);
  }

  async end(operation: string, at: Date): Promise<boolean> {
    const rows = await this.sql`UPDATE inbox SET ended_at = ${at}
      WHERE operation_id = ${operation} AND ended_at IS NULL RETURNING seq`;
    return rows.length === 1;
  }

  async prune(before: Date): Promise<number> {
    const rows = await this.sql`DELETE FROM inbox WHERE ended_at < ${before} RETURNING seq`;
    return rows.length;
  }
}
