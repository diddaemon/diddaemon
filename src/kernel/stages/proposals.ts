/**
 * Custody's proposals of an account's root, as the proposed member holds them: the
 * `/multisig/icp` and `/multisig/rot` exns keri-ts's Multiplexor accepted and keeps in the
 * keystore's `exns`, read by polling. They carry the group, its members, the members whose next
 * keys commit and the embedded inception or rotation, and nothing else: no introduction, account or operation id, so a stage pairs
 * one with its own inbox item by the members it names.
 */
import type { Habery } from "keri-ts/runtime";

/** A held proposal of a group's inception or rotation. */
export interface HeldProposal {
  /** The proposal's exn. */
  said: string;
  gid: string;
  /** The members, in key order. */
  smids: string[];
  /** The members whose next keys commit: the custodian alone for an account root. */
  rmids: string[];
  /** The member that sent it. */
  from: string;
  /** The SAID of the inception or rotation it embeds. */
  event: string;
}

/** The embedded inception's or rotation's SAID as the exn carries it, or an empty string. */
function embeddedEvent(embeds: unknown): string {
  const embedded = embeds as { icp?: { d?: unknown }; rot?: { d?: unknown } } | undefined;
  const said = embedded?.icp?.d ?? embedded?.rot?.d;
  return typeof said === "string" ? said : "";
}

const isTexts = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

/** Every `route` exn the keystore holds as a proposal, whoever sent it. */
export function heldProposals(hby: Habery, route: string): HeldProposal[] {
  const held: HeldProposal[] = [];
  for (const [, exn] of hby.db.exns.getTopItemIter()) {
    if (exn.route !== route) continue;
    const attributes = exn.ked?.a as Record<string, unknown> | undefined;
    const { gid, smids, rmids } = attributes ?? {};
    // Whoever reaches the agent's path can send an exn of any shape: one that is not a proposal
    // of a group's members is skipped, never thrown over.
    if (typeof gid !== "string" || !isTexts(smids) || !isTexts(rmids)) continue;
    held.push({
      said: exn.said!,
      gid,
      smids,
      rmids,
      from: exn.pre!,
      event: embeddedEvent(exn.ked!.e),
    });
  }
  return held;
}

/** Whether two member lists name the same members, whatever their order. */
export const sameMembers = (left: readonly string[], right: readonly string[]): boolean =>
  new Set(left).size === new Set(right).size && right.every((member) => left.includes(member));
