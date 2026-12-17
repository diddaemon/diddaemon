import type { RoleAgent, RoleAgentStore } from "../../../src/core/ports/role-agents.ts";
import type { RoleMemoryState } from "./state.ts";

/** A role's map of agents over the memory engine's state. */
export class MemoryRoleAgentStore implements RoleAgentStore {
  constructor(private readonly state: RoleMemoryState) {}

  tenants(): Promise<string[]> {
    return Promise.resolve([...new Set(this.state.agents.map((agent) => agent.tenant))].sort());
  }

  ofTenant(tenant: string): Promise<RoleAgent[]> {
    return Promise.resolve(this.state.agents.filter((agent) => agent.tenant === tenant));
  }

  awaitingAuthorization(): Promise<RoleAgent[]> {
    return Promise.resolve(
      this.state.agents.filter((agent) =>
        !agent.authorized && !this.state.abandoned.has(agent.account)
      ),
    );
  }

  edgesOf(account: string): Promise<string[]> {
    return Promise.resolve(
      this.state.edges.filter((edge) => edge.account === account).map((edge) => edge.edge).sort(),
    );
  }

  knowEdge(account: string, edge: string): Promise<void> {
    if (!this.state.edges.some((held) => held.account === account && held.edge === edge)) {
      this.state.edges.push({ account, edge });
    }
    return Promise.resolve();
  }

  abandon(account: string): Promise<void> {
    if (this.state.agents.some((agent) => agent.account === account)) {
      this.state.abandoned.add(account);
    }
    return Promise.resolve();
  }

  register(
    account: string,
    tenant: string,
    aid: string,
  ): Promise<"registered" | "held" | "conflict"> {
    const held = this.state.agents.find((agent) => agent.account === account);
    if (held) return Promise.resolve(held.aid === aid ? "held" : "conflict");
    if (this.state.agents.some((agent) => agent.aid === aid)) return Promise.resolve("conflict");
    this.state.agents.push({ account, tenant, aid, authorized: false });
    return Promise.resolve("registered");
  }

  authorized(account: string): Promise<void> {
    const held = this.state.agents.find((agent) => agent.account === account);
    if (held) held.authorized = true;
    return Promise.resolve();
  }
}
