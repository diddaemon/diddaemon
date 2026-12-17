import type { RoleAgent, RoleAgentStore } from "../../../core/ports/role-agents.ts";
import type { Queryable } from "../queryable.ts";

interface AgentRow {
  account_id: string;
  tenant: string;
  agent_aid: string;
  authorized_at: Date | null;
  abandoned_at: Date | null;
}

const agentOf = (row: AgentRow): RoleAgent => ({
  account: row.account_id,
  tenant: row.tenant,
  aid: row.agent_aid,
  authorized: row.authorized_at !== null,
});

/** The role schema's agents table. */
export class PostgresRoleAgentStore implements RoleAgentStore {
  constructor(private readonly sql: Queryable) {}

  async tenants(): Promise<string[]> {
    const rows = await this.sql<{ tenant: string }[]>`SELECT DISTINCT tenant FROM agents
      ORDER BY tenant`;
    return rows.map((row) => row.tenant);
  }

  async ofTenant(tenant: string): Promise<RoleAgent[]> {
    const rows = await this.sql<
      AgentRow[]
    >`SELECT account_id, tenant, agent_aid, authorized_at, abandoned_at
      FROM agents WHERE tenant = ${tenant}`;
    return rows.map(agentOf);
  }

  async awaitingAuthorization(): Promise<RoleAgent[]> {
    const rows = await this.sql<
      AgentRow[]
    >`SELECT account_id, tenant, agent_aid, authorized_at, abandoned_at
      FROM agents WHERE authorized_at IS NULL AND abandoned_at IS NULL ORDER BY account_id`;
    return rows.map(agentOf);
  }

  async edgesOf(account: string): Promise<string[]> {
    const rows = await this.sql<{ edge_aid: string }[]>`SELECT edge_aid FROM edges
      WHERE account_id = ${account} ORDER BY edge_aid`;
    return rows.map((row) => row.edge_aid);
  }

  async knowEdge(account: string, edge: string): Promise<void> {
    await this.sql`INSERT INTO edges(account_id, edge_aid) VALUES (${account}, ${edge})
      ON CONFLICT DO NOTHING`;
  }

  async abandon(account: string): Promise<void> {
    await this.sql`UPDATE agents SET abandoned_at = clock_timestamp()
      WHERE account_id = ${account} AND abandoned_at IS NULL`;
  }

  async register(
    account: string,
    tenant: string,
    aid: string,
  ): Promise<"registered" | "held" | "conflict"> {
    // Any unique violation writes nothing: the account's own agent, or the AID being another's.
    const written = await this.sql`INSERT INTO agents(account_id, tenant, agent_aid)
      VALUES (${account}, ${tenant}, ${aid}) ON CONFLICT DO NOTHING RETURNING account_id`;
    if (written.length > 0) return "registered";
    const [held] = await this.sql<{ agent_aid: string }[]>`SELECT agent_aid FROM agents
      WHERE account_id = ${account}`;
    return held?.agent_aid === aid ? "held" : "conflict";
  }

  async authorized(account: string): Promise<void> {
    await this.sql`UPDATE agents SET authorized_at = clock_timestamp()
      WHERE account_id = ${account} AND authorized_at IS NULL`;
  }
}
