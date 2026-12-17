import type { AgentRecord, AgentRegistry } from "../../../src/core/ports/agents.ts";
import type { MemoryState } from "./state.ts";
import type { AgencyRole } from "../../../src/core/public-urls.ts";

export class MemoryAgentRegistry implements AgentRegistry {
  constructor(private readonly state: MemoryState) {}

  ofTenant(role: AgencyRole, tenant: string): Promise<AgentRecord[]> {
    const agents = this.state.agents.filter((a) =>
      a.role === role && this.state.accounts.get(a.account)?.tenant === tenant
    );
    return Promise.resolve(agents.map(({ account, aid }) => ({ account, aid })));
  }

  of(role: AgencyRole, account: string): Promise<string | undefined> {
    return Promise.resolve(
      this.state.agents.find((a) => a.role === role && a.account === account)?.aid,
    );
  }

  /** Roots live on the account aggregate, which the memory engine models from slice 4. */
  ofRoot(role: AgencyRole, root: string): Promise<{ aid: string; tenant: string } | undefined> {
    return Promise.reject(new Error(`The memory engine has no roots yet (${role}, ${root})`));
  }

  register(role: AgencyRole, account: string, aid: string): Promise<string | undefined> {
    if (!this.state.accounts.has(account)) {
      return Promise.reject(new Error(`No account ${account} for a ${role} agent`));
    }
    const held = this.state.agents.find((a) => a.role === role && a.account === account);
    if (held) return Promise.resolve(held.aid);
    if (this.state.agents.some((a) => a.aid === aid)) return Promise.resolve(undefined);
    this.state.agents.push({ role, account, aid });
    return Promise.resolve(aid);
  }
}
