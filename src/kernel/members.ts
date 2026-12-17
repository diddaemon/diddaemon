import type { AccountLead } from "../account-profile.ts";

/**
 * Group membership of an account root, as pure data. Members are identified by AID and role; key
 * order, weights and next-key members are derived here from the ordered list and nowhere else.
 */
export type MemberRole = AccountLead | "custodian";

/** One member of an account's root group as stored, in key order. */
export interface StoredMember {
  role: MemberRole;
  aid: string;
  /** The member's OOBI material for the pairing read; null for the edge. */
  introduction: string | null;
}

export interface Member {
  role: MemberRole;
  aid: string;
}

export interface GroupKeys {
  smids: string[];
  rmids: string[];
  isith: string[];
  nsith: string;
}

/**
 * The ordered member list of an account. The lead comes first, because keri-ts elects the member
 * that runs credential exchanges by the lowest signature index on the latest establishment event:
 * the account's lead. A service-led account has its service first, then its edge; an edge-led
 * account has no service. The account's one custodian is last.
 */
export function accountMembers(
  lead: AccountLead,
  parts: { edge: string; service?: string; custodian: string },
): Member[] {
  if ((lead === "service") !== (parts.service !== undefined)) {
    throw new Error(`A ${lead}-led account ${lead === "service" ? "needs" : "has no"} service`);
  }
  return [
    ...(parts.service === undefined ? [] : [{ role: "service" as const, aid: parts.service }]),
    { role: "edge", aid: parts.edge },
    { role: "custodian", aid: parts.custodian },
  ];
}

/**
 * The agent that relays for an account: an edge-led account's CustodyAgent, a service-led
 * account's own agent, which hosts its service member.
 */
export function relayRole(lead: AccountLead): "custody" | "agent" {
  return lead === "edge" ? "custody" : "agent";
}

/**
 * Keys of the root's inception: ordinary signers (edge, service) weigh "1" and the custodian "0",
 * so the custodian can never sign for the root; the next keys are the custodian's alone, at "1",
 * so nothing can rotate the root without it.
 */
export function groupKeys(members: readonly Member[]): GroupKeys {
  return {
    smids: members.map((m) => m.aid),
    rmids: members.filter((m) => m.role === "custodian").map((m) => m.aid),
    isith: members.map((m) => m.role === "custodian" ? "0" : "1"),
    nsith: "1",
  };
}
