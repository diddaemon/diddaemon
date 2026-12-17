/** One account's agent in a role's own map. */
export interface RoleAgent {
  account: string;
  tenant: string;
  aid: string;
  /** Whether the role has reported an edge that named this agent its mailbox. */
  authorized: boolean;
}

/** What reads see of a role's map of agents. */
export interface RoleAgentReads {
  /** The tenants the role has an agent in, each once. */
  tenants(): Promise<string[]>;
  /** The agents of `tenant`'s accounts. */
  ofTenant(tenant: string): Promise<RoleAgent[]>;
  /** The agents no edge has been reported as authorizing yet, and not abandoned. */
  awaitingAuthorization(): Promise<RoleAgent[]>;
  /** The edge AIDs the role's requests named for `account`: the only edges it reports. */
  edgesOf(account: string): Promise<string[]>;
}

/**
 * A role's own map of its accounts to their agents' AIDs, in the role's private store. The
 * gateway keeps its own record, written from the fact the role reports in the same Unit of Work
 * that writes this row.
 */
export interface RoleAgentStore extends RoleAgentReads {
  /**
   * Record `aid` as the account's agent: `registered` for a new row, `held` when the account
   * already has that agent, and `conflict`, writing nothing, when the account has another agent
   * or `aid` is another account's.
   */
  register(
    account: string,
    tenant: string,
    aid: string,
  ): Promise<"registered" | "held" | "conflict">;
  /** Record that the gateway took the report of an edge naming the account's agent its mailbox. */
  authorized(account: string): Promise<void>;
  /** Record that a request of the role named `edge` as one of `account`'s edges. */
  knowEdge(account: string, edge: string): Promise<void>;
  /**
   * Record that the account's enrollment ended without an agent worth reconciling, so the role's
   * start does not open it for an authorization that will not come. No effect without a row.
   */
  abandon(account: string): Promise<void>;
}
