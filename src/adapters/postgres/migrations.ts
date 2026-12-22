import type { Sql } from "postgres";
import { createHash } from "node:crypto";
/** The schema's migrations, applied in order: the fresh baseline, then each later change. */
export const MIGRATIONS = ["001_baseline.sql", "002_cross_tenant.sql"] as const;

/** A role process's own migrations, in `migrations/role`, applied to the role's private schema. */
export const ROLE_MIGRATIONS = ["001_role_baseline.sql", "002_report_written_at.sql"] as const;

/** Fresh baseline initialization, then later schema changes; no legacy schema support. */
export class PostgresStore {
  constructor(readonly sql: Sql) {}
  async migrate(name: string, source: string): Promise<void> {
    if (!/^\d{3}_[a-z0-9_]+\.sql$/.test(name)) throw new Error("Invalid migration name");
    const checksum = createHash("sha256").update(source, "utf8").digest("hex");
    await this.sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(744914120)`;
      await tx`CREATE TABLE IF NOT EXISTS applied_migrations (
        name text PRIMARY KEY,
        checksum text NOT NULL CHECK(checksum ~ '^[0-9a-f]{64}$'),
        applied_at timestamptz NOT NULL DEFAULT clock_timestamp()
      )`;
      const [applied] = await tx`SELECT checksum FROM applied_migrations WHERE name=${name}`;
      if (applied) {
        if (applied.checksum !== checksum) throw new Error(`Migration checksum mismatch: ${name}`);
        return;
      }
      await tx.unsafe(source);
      await tx`INSERT INTO applied_migrations(name,checksum) VALUES(${name},${checksum})`;
    });
  }

  /** Apply every migration in {@link MIGRATIONS} from `directory`, in order. */
  async migrateAll(directory = "migrations"): Promise<void> {
    for (const name of MIGRATIONS) {
      await this.migrate(name, await Deno.readTextFile(`${directory}/${name}`));
    }
  }

  /**
   * Apply every migration in {@link ROLE_MIGRATIONS} from `directory`. The connection's
   * search_path is the role's schema, so the receipts and the tables land there and nowhere else.
   */
  async migrateRole(directory = "migrations/role"): Promise<void> {
    for (const name of ROLE_MIGRATIONS) {
      await this.migrate(name, await Deno.readTextFile(`${directory}/${name}`));
    }
  }
}
