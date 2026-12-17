import type { RateLimitStore } from "../../../core/ports/rate-limits.ts";
import type { Queryable } from "../queryable.ts";

/** The rate_limits table: one row per minute and key. */
export class PostgresRateLimitStore implements RateLimitStore {
  constructor(private readonly sql: Queryable) {}

  async hit(minute: number, key: string): Promise<number> {
    const [row] = await this.sql<{ attempts: number }[]>`
      INSERT INTO rate_limits(minute,key,attempts) VALUES(${minute},${key},1)
      ON CONFLICT(minute,key) DO UPDATE SET attempts=rate_limits.attempts+1 RETURNING attempts`;
    return row.attempts;
  }

  async prune(minute: number): Promise<number> {
    const { count } = await this.sql`DELETE FROM rate_limits WHERE minute < ${minute}`;
    return count;
  }
}
