/**
 * The agent's part of a service-led account's rotation: its rotate item at the head of
 * `rootWrites`, which holds every later root write back until the agent has adopted the rotation
 * or the item ends. The service signer is the root's lead, so the agent authors the rotation and
 * custody countersigns it; the service signer's own key does not change. Neither edge signs it.
 *
 * Each poll of the item reads what the gateway says of the rotation (a signed read, never what an
 * incoming proposal claims): that the gateway ended it, which ends the item at once, and the rotation
 * custody reported. The agent authors only what both its inbox item (the new edge) and custody's
 * proposal (the held `/multisig/rot` for that root, those members and that rotation) ask for, and
 * only the event it computes itself, to the SAID. It delivers the signed event to the custodian
 * and waits until its own copy of the root is at the rotation, which custody delivers once it has
 * countersigned, and the root's members follow it.
 *
 * Nothing durable says where the item is: a rerun finds the event it authored in the keystore by
 * its signature at index 0 and delivers it again, which is how a rotation re-run after an
 * abandoned one (never countersigned, so still held in keri-ts's escrow) gets custody to
 * countersign the escrowed event instead of authoring another.
 */
import type { Operation } from "effection";
import { PermanentError } from "../operations.ts";
import type { RotateRequest } from "../operations.ts";
import type { RotationView } from "../../core/ports/gateway-reads.ts";
import {
  alignRotation,
  deliver,
  expectedRotation,
  ingest,
  ROOT,
  signedAt,
  signedEvent,
} from "../keri.ts";
import { groupKeys } from "../members.ts";
import { heldProposals, sameMembers } from "./proposals.ts";
import type { Net, Step, Work } from "./work.ts";

/** How often the item asks the gateway about its rotation. */
const ASK_MS = 1000;

/** What the gateway says of the rotation, asked at most every {@link ASK_MS}. */
function* gatewayView(net: Net, work: Work): Operation<RotationView | undefined> {
  const now = Date.now();
  if (work.rotationAfter !== undefined && now < work.rotationAfter) return work.rotation;
  work.rotationAfter = now + ASK_MS;
  const { tenant, operation } = work.item;
  work.rotation = yield* net.gateway.rotation(tenant, operation);
  return work.rotation;
}

/**
 * One look at the rotation, `next` once the agent's own copy of the root is at it with its
 * members aligned, `wait` otherwise. Throws a {@link PermanentError} for what cannot succeed: the
 * gateway ended the rotation, or custody's rotation is not the one this agent's keys make.
 */
export function* rotationStep(net: Net, work: Work): Operation<Step> {
  const view = yield* gatewayView(net, work);
  if (!view) return "wait";
  const { hby, runtime, state: { service } } = net.agent;
  const { proposal } = view;
  // What the root already is comes first: a rotation the agent's own copy follows is adopted
  // whatever the gateway says now (custody may have ended it, or the gateway given up on it,
  // after countersigning).
  if (proposal && hby.db.getKever(proposal.group)?.said === proposal.rotation) {
    work.step = "adopt";
    return alignRotation(hby, proposal.group, proposal.rotation) ? "next" : "wait";
  }
  if (view.status === "failed") {
    throw new PermanentError(view.reason ?? "The gateway ended the rotation");
  }
  if (!proposal) {
    work.step = "author";
    return "wait";
  }
  const request = work.item.payload as RotateRequest;
  const { group, prior, rotation, members } = proposal;
  if (hby.habByName(ROOT)?.pre !== group) {
    throw new PermanentError("The agent holds no root that custody reports");
  }
  const named = members.map(({ aid }) => aid);
  const [lead, edge, custodian] = members;
  const ours = members.length === 3 && lead.aid === service.pre && edge.aid === request.edge_aid &&
    custodian.role === "custodian";
  if (!ours) {
    throw new PermanentError("Custody's rotation names members that are not the account's");
  }
  const held = heldProposals(hby, "/multisig/rot").find((candidate) =>
    candidate.gid === group && candidate.from === custodian.aid && candidate.event === rotation &&
    candidate.smids.join() === named.join() &&
    sameMembers(candidate.rmids, groupKeys(members).rmids)
  );
  if (!held) {
    work.step = "author";
    return "wait";
  }
  yield* ingest(runtime, request.edge);
  if (hby.db.getKever(group)?.said !== prior) {
    throw new PermanentError("The agent's copy of the root is not at the head custody rotates");
  }
  if (expectedRotation(hby, group, members).said !== rotation) {
    throw new PermanentError("The agent's rotation of the root is not the one custody expects");
  }
  if (!signedAt(hby, group, rotation).includes(0)) {
    const { smids, rmids, isith, nsith } = groupKeys(members);
    const authored = hby.rotateGroupHab(ROOT, smids, rmids, { isith, nsith });
    if (authored.serder.said !== rotation) {
      throw new PermanentError("The agent's rotation of the root is not the one custody expects");
    }
  }
  work.step = "author";
  if (!work.delivered) {
    yield* deliver(runtime, service.pre, custodian.aid, [signedEvent(hby, group, rotation)]);
    work.delivered = true;
  }
  return "wait";
}
