import { call, type Operation } from "effection";
import { PostgresStore } from "../../src/adapters/postgres/migrations.ts";
import { PostgresRoleDatabase } from "../../src/adapters/postgres/role/database.ts";
import { useTestDatabase } from "../fixtures/database.ts";

/**
 * A role's own store in a database of its own: the role baseline applied to a fresh test
 * database, so a test that runs a gateway and several roles keeps each on its own database.
 */
export function* useRoleStore(prefix: string): Operation<PostgresRoleDatabase> {
  const { sql } = yield* useTestDatabase(prefix, 4);
  yield* call(() => new PostgresStore(sql).migrateRole());
  return new PostgresRoleDatabase(sql);
}
