import type { DecisionStore } from "../../../core/ports/decisions.ts";
import type { Decision } from "../../../kernel/operations.ts";
import type { Queryable } from "../queryable.ts";

/** The role schema's decisions table. */
export class PostgresDecisionStore implements DecisionStore {
  constructor(private readonly sql: Queryable) {}

  async get(operation: string): Promise<Decision | undefined> {
    const [row] = await this.sql<{ body: Decision }[]>`SELECT body FROM decisions
      WHERE operation_id = ${operation}`;
    return row?.body;
  }

  async put(operation: string, account: string, decision: Decision): Promise<void> {
    await this.sql`INSERT INTO decisions(operation_id, account_id, body)
      VALUES(${operation}, ${account}, ${this.sql.json(decision as never)})
      ON CONFLICT DO NOTHING`;
  }

  async drop(operation: string): Promise<void> {
    await this.sql`DELETE FROM decisions WHERE operation_id = ${operation}`;
  }
}
