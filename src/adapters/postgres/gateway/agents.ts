import type { AgentRecord, AgentRegistry } from "../../../core/ports/agents.ts";
import type { Queryable } from "../queryable.ts";
import type { AgencyRole } from "../../../core/public-urls.ts";

/** The role_agents table. */
export class PostgresAgentRegistry implements AgentRegistry {
  constructor(private readonly sql: Queryable) {}

  async ofTenant(role: AgencyRole, tenant: string): Promise<AgentRecord[]> {
    const rows = await this.sql<AgentRecord[]>`SELECT r.account_id AS account,
      r.agent_aid AS aid FROM role_agents r JOIN accounts a USING(account_id)
      WHERE r.role = ${role} AND a.tenant = ${tenant}`;
    return rows.map(({ account, aid }) => ({ account, aid }));
  }

  async of(role: AgencyRole, account: string): Promise<string | undefined> {
    const [row] = await this.sql<{ agent_aid: string }[]>`SELECT agent_aid FROM role_agents
      WHERE role = ${role} AND account_id = ${account}`;
    return row?.agent_aid;
  }

  async ofRoot(
    role: AgencyRole,
    root: string,
  ): Promise<{ aid: string; tenant: string } | undefined> {
    const [row] = await this.sql<{ aid: string; tenant: string }[]>`SELECT r.agent_aid AS aid,
      a.tenant FROM role_agents r JOIN accounts a USING(account_id)
      WHERE r.role = ${role} AND a.aid = ${root}`;
    return row && { aid: row.aid, tenant: row.tenant };
  }

  async register(role: AgencyRole, account: string, aid: string): Promise<string | undefined> {
    // Any unique violation writes nothing: the account's own agent, or the AID being another's.
    await this.sql`INSERT INTO role_agents(role, account_id, agent_aid)
      VALUES (${role}, ${account}, ${aid}) ON CONFLICT DO NOTHING`;
    return await this.of(role, account);
  }
}
