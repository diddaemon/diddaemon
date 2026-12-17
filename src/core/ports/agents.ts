import type { AgencyRole } from "../public-urls.ts";
/** One account's agent in one role. */
export interface AgentRecord {
  account: string;
  aid: string;
}

/** What reads see of the agent registry. */
export interface AgentReads {
  /** The `role` agents of the accounts of `tenant`. */
  ofTenant(role: AgencyRole, tenant: string): Promise<AgentRecord[]>;
  /** The `role` agent of `account`, or undefined. */
  of(role: AgencyRole, account: string): Promise<string | undefined>;
  /** The `role` agent of the account whose root is `root`, with its tenant, or undefined. */
  ofRoot(role: AgencyRole, root: string): Promise<{ aid: string; tenant: string } | undefined>;
}

/**
 * The gateway's record of agents: which agent AID each account has in each role, written only
 * from the facts the roles report (src/core/app/reports.ts `applyFact`). The keystore is found by
 * the account, so nothing else is stored.
 */
export interface AgentRegistry extends AgentReads {
  /**
   * Record `aid` as the account's `role` agent unless it already has one; the AID the registry
   * holds for the account afterwards, which differs from `aid` only when another was recorded
   * first. Undefined, writing nothing, when `aid` is already another account's agent.
   */
  register(role: AgencyRole, account: string, aid: string): Promise<string | undefined>;
}
