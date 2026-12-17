import type { Database } from "./unit-of-work.ts";
import type { DecisionReads, DecisionStore } from "./decisions.ts";
import type { InboxReads, InboxStore } from "./inbox.ts";
import type { PinReads, PinStore } from "./role-identities.ts";
import type { RoleAgentReads, RoleAgentStore } from "./role-agents.ts";
import type { ReportReads, ReportStore } from "./reports.ts";

/**
 * The repositories one role's Unit of Work reaches, in the role's own store: the requests it
 * accepted, the reports it owes, the decisions its requests made and its map of agents. Ending an
 * inbox item and writing its report share one.
 */
export interface RoleStores {
  readonly inbox: InboxStore;
  readonly reports: ReportStore;
  readonly decisions: DecisionStore;
  readonly peers: PinStore;
  readonly agents: RoleAgentStore;
}

/** The read methods one role view reaches. */
export interface RoleReads {
  readonly inbox: InboxReads;
  readonly reports: ReportReads;
  readonly decisions: DecisionReads;
  readonly peers: PinReads;
  readonly agents: RoleAgentReads;
}

/** A role's own storage engine, beside the gateway's `Database`; same guarantees. */
export type RoleDatabase = Database<RoleStores, RoleReads>;
