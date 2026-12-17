import type { Pin, PinStore } from "../../core/ports/role-identities.ts";
import type { Queryable } from "./queryable.ts";

/** The tables that hold pins: the gateway's and a role's own. */
export type PinTable = "role_identities" | "peers";

interface PinRow {
  slot: string;
  aid: string;
  pinned_at: Date;
}

/** `role_identities` in the gateway's schema, or `peers` in a role's. */
export class PostgresPinStore implements PinStore {
  constructor(private readonly sql: Queryable, private readonly table: PinTable) {}

  async held(slot: string): Promise<string | undefined> {
    const [row] = await this.sql<{ aid: string }[]>`SELECT aid FROM ${
      this.sql(this.table)
    } WHERE slot = ${slot}`;
    return row?.aid;
  }

  async all(): Promise<Pin[]> {
    const rows = await this.sql<PinRow[]>`SELECT * FROM ${this.sql(this.table)} ORDER BY slot`;
    return rows.map((row) => ({ slot: row.slot, aid: row.aid, pinnedAt: row.pinned_at }));
  }

  async pin(slot: string, aid: string, at: Date): Promise<string> {
    await this.sql`INSERT INTO ${this.sql(this.table)}(slot, aid, pinned_at)
      VALUES(${slot}, ${aid}, ${at}) ON CONFLICT (slot) DO NOTHING`;
    return (await this.held(slot))!;
  }
}
