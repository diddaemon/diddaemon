/**
 * diddaemon's approval policy for what a group's credential issuance asks a member to sign.
 *
 * keri-ts signs nothing for a group member by itself. During an issuance three things wait until
 * the member's host approves each: the issuing group's DH query (`qry`), the holding group's DH
 * reply (`rpy`), and the blinded registry update with the KEL event that anchors it (`bup`). The
 * owner's rule for keri-ts is the reason: "We should not sign things for members automatically in
 * keri-ts. Maybe diddaemon or onedoorhome might, yet not in keri-ts. That is not acceptable for a
 * library to make that decision." and "These are good candidates to have diddaemon or onedoorhome
 * automate on behalf of the user, the group's DH query, a holder group's DH reply, and the blinded
 * update. We just do not want to make that decision in the library."
 *
 * diddaemon makes the decision here, and nowhere else. For a member whose keys it holds (an
 * account's service signer in its ServiceAgent, a holder's edge in the client library's wallet):
 *
 * - It approves a `qry`, `rpy` or `bup` of a Grant this member consented to through diddaemon: the
 *   Grant the agent proposed for an issuance its account asked for, or the offer the person
 *   accepted. The caller names that Grant and its group, and only theirs are read.
 * - It approves nothing of any other Grant, and nothing of any other kind, a kind keri-ts adds
 *   later included. An Admit, a Grant and a root event each stay a consent of their own.
 * - It leaves a `bup` waiting while another event of the group is pending at the place of its anchor.
 *   keri-ts leaves it to the host not to sign two events at one sequence number. Once the other is
 *   accepted, keri-ts lists the update again under the next event.
 * - A proposal keri-ts refuses is not approved again while keri-ts still lists it as refused. The
 *   caller records why.
 */
import type { Operation } from "effection";
import {
  approveGroupRoundProposal,
  type GroupRoundKind,
  type GroupRoundProposal,
  groupRoundProposals,
  type IssuanceOperations,
  RoundProposalRefused,
} from "keri-ts/runtime";

/** What this policy approves; see the module's docstring before adding to it. */
const APPROVED_KINDS: readonly GroupRoundKind[] = ["qry", "rpy", "bup"];

/** A Grant the local member consented to through diddaemon, and the group it is a member of. */
export interface ConsentedGrant {
  grant: string;
  /** The account root that issues or receives it. */
  group: string;
}

/** A proposal keri-ts would not sign. */
export interface RoundRefusal {
  /** The proposal: the query, the reply, or the update's anchoring event. */
  id: string;
  kind: GroupRoundKind;
  /** keri-ts's reason, such as `updateMismatch`. */
  reason: string;
}

/** Whether the policy approves `proposal` for a member that consented to `consented`. */
export function policyApproves(proposal: GroupRoundProposal, consented: ConsentedGrant): boolean {
  const isOfConsent = proposal.grant === consented.grant && proposal.group === consented.group;
  const isApprovedKind = APPROVED_KINDS.includes(proposal.kind);
  const isWaiting = !proposal.approved && proposal.refusal === undefined;
  return isOfConsent && isApprovedKind && isWaiting;
}

/**
 * The proposals of the consented Grant's round that this policy approves now. Read them again right
 * before each approval: an update is listed under another event, with another id, once the group's
 * KEL has moved on, and then needs a new approval.
 */
export function approvableProposals(
  ops: IssuanceOperations,
  consented: ConsentedGrant,
): GroupRoundProposal[] {
  const { grant, group } = consented;
  return groupRoundProposals(ops, { grant, group })
    .filter((proposal) => policyApproves(proposal, consented) && isPlaceFree(ops, proposal));
}

/** Whether no other event of the group is pending where the proposal's anchor would go. */
export function isPlaceFree({ deps }: IssuanceOperations, proposal: GroupRoundProposal): boolean {
  const { event } = proposal;
  if (!event) return true;
  const pending = deps.hby.db.pses.getLast(event.pre, event.sn);
  return !pending || pending === event.said;
}

/** Why keri-ts refuses a proposal of the consented Grant's round, if it refuses one. */
export function refusedProposal(
  ops: IssuanceOperations,
  { grant, group }: ConsentedGrant,
): RoundRefusal | undefined {
  for (const { id, kind, refusal } of groupRoundProposals(ops, { grant, group })) {
    if (refusal !== undefined) return { id, kind, reason: refusal };
  }
}

/**
 * Approve what waits in the consented Grant's round, each proposal once. Call it when keri-ts's
 * status of the issuance reads `needs: "approval"`. Returns the refusal that stopped it, if one
 * did; any other error is thrown, and the proposal still waits.
 */
export function* approveConsentedRound(
  ops: IssuanceOperations,
  consented: ConsentedGrant,
): Operation<RoundRefusal | undefined> {
  for (const { id, kind } of approvableProposals(ops, consented)) {
    try {
      yield* approveGroupRoundProposal(ops, id);
    } catch (error) {
      if (error instanceof RoundProposalRefused) return { id, kind, reason: error.reason };
      throw error;
    }
  }
}
