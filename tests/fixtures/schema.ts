import type { Sql } from "postgres";
import { PostgresStore } from "../../src/adapters/postgres/migrations.ts";

/** Initialize fresh fixture state through the same atomic baseline receipt used by runtime startup. */
export async function initializeTestSchema(sql: Sql): Promise<void> {
  await new PostgresStore(sql).migrateAll();
}
