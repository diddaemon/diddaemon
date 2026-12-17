import type {
  Delivery,
  DeliveryRole,
  DeliveryStore,
  NewDelivery,
} from "../../../core/ports/deliveries.ts";
import type { Queryable } from "../queryable.ts";

interface DeliveryRow {
  seq: string;
  operation_id: string;
  role: DeliveryRole;
  body: unknown;
  attempts: number;
  not_before: Date;
  last_error: string | null;
}

function delivery(row: DeliveryRow): Delivery {
  return {
    seq: Number(row.seq),
    operation: row.operation_id,
    role: row.role,
    body: row.body,
    attempts: row.attempts,
    notBefore: row.not_before,
    lastError: row.last_error,
  };
}

/** The deliveries table. */
export class PostgresDeliveryStore implements DeliveryStore {
  constructor(private readonly sql: Queryable) {}

  async enqueue(d: NewDelivery): Promise<boolean> {
    const rows = await this.sql`INSERT INTO deliveries(operation_id, role, body, not_before)
      VALUES(${d.operation}, ${d.role}, ${this.sql.json(d.body as never)}, ${d.notBefore})
      ON CONFLICT DO NOTHING RETURNING seq`;
    return rows.length === 1;
  }

  async due(now: Date, limit: number): Promise<Delivery[]> {
    const rows = await this.sql<DeliveryRow[]>`SELECT * FROM deliveries WHERE not_before <= ${now}
      ORDER BY not_before, seq LIMIT ${limit}`;
    return rows.map(delivery);
  }

  async of(operation: string): Promise<Delivery[]> {
    const rows = await this.sql<DeliveryRow[]>`SELECT * FROM deliveries
      WHERE operation_id = ${operation} ORDER BY seq`;
    return rows.map(delivery);
  }

  async failed(
    operation: string,
    role: DeliveryRole,
    error: string,
    notBefore: Date,
  ): Promise<boolean> {
    const rows = await this.sql`UPDATE deliveries SET attempts = attempts + 1,
      last_error = ${error}, not_before = ${notBefore}
      WHERE operation_id = ${operation} AND role = ${role} RETURNING seq`;
    return rows.length === 1;
  }

  async delivered(operation: string, role: DeliveryRole): Promise<boolean> {
    const rows = await this.sql`DELETE FROM deliveries
      WHERE operation_id = ${operation} AND role = ${role} RETURNING seq`;
    return rows.length === 1;
  }

  async dropFor(operation: string): Promise<number> {
    const rows = await this.sql`DELETE FROM deliveries WHERE operation_id = ${operation}
      RETURNING seq`;
    return rows.length;
  }
}
