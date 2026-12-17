/**
 * The stages a CustodyAgent runs for a rotation of the account's root to a new edge, over
 * bounded connections:
 *
 * ```
 * inbox -> intake -> rotations -> offers -> settlements -> reports
 * ```
 *
 * `rotations` requires custody's copy of the root to be at the head the gateway's request names,
 * learns the new edge, rotates the custodian member while its current key is still the one in the
 * root's key list, computes the rotation the root must have and reports it as a proposal with the
 * members, the custodian's introduction and the root's KEL, which the gateway records for the
 * pairing read. Custody signs nothing for the root here. `offers` is for a service-led account
 * only: it delivers the custodian's rotated KEL to the service signer and proposes the unsigned
 * rotation to it as a `/multisig/rot` exn, which its agent answers by authoring and signing it (an
 * edge-led account's new edge reads the proposal from the pairing read instead). `settlements`
 * waits until the keystore holds the lead's signature on the expected rotation, and only then
 * countersigns it, accepts it, hands a service-led account's agent the root's KEL and ends the
 * item with the root's KEL. So a rotation nobody finishes carries no signature of custody's, and
 * a later one at the same sequence number cannot meet a stale one that does.
 *
 * Nothing durable says which stage an item is in. Every step reads the keystore and finds its own
 * effect done after a crash (the custodian by its key in the root's key list, the countersignature
 * by the signatures held, the acceptance by the root's key state), so a restart feeds every open
 * item from `intake`.
 */
import type { Operation } from "effection";
import type { Inlet, Outlet } from "../../core/flow/connection.ts";
import { Requeue } from "../../core/flow/requeue.ts";
import type { ReportBody } from "../../core/ports/gateway-reports.ts";
import type { InboxItem } from "../../core/ports/inbox.ts";
import { PermanentError, type RotateOutcome, type RotateRequest } from "../operations.ts";
import {
  acceptedRotation,
  alignRotation,
  deliver,
  encode,
  expectedRotation,
  ingest,
  introduction,
  kel,
  leadSigned,
  proposeRotation,
  ROOT,
  signedAt,
} from "../keri.ts";
import { groupKeys, type Member } from "../members.ts";
import { attemptItem, endItem, type Item, POLL_MS, reportAccepted, reportItem } from "./item.ts";
import type { CustodyNet } from "./custody-enroll.ts";

/** One rotation in flight in its CustodyAgent. */
export interface RotateWork extends Item {
  deadline: Date;
  /** The rotation this run computed (or found accepted), which it reports. */
  proposal?: RotateOutcome;
  /** Whether this run delivered the proposal to the service signer. */
  offered?: boolean;
  /**
   * Whether custody reported its commit point: it holds the lead's signature and will
   * countersign, so the gateway no longer fails the rotation for its deadline.
   */
  settled?: boolean;
}

/** A rotation inbox item as its stages hold it. */
export const rotateWorkOf = (item: InboxItem): RotateWork => ({
  item,
  deadline: item.deadline,
  step: null,
  lastError: null,
});

const requestOf = (work: RotateWork) => work.item.payload as RotateRequest;

/** The member of the root's members with `role`. */
const memberOf = (members: readonly Member[], role: Member["role"]) =>
  members.find((member) => member.role === role)!;

/** The item's report: a proposal once the rotation is computed, else its progress. */
function bodyOf(work: RotateWork): ReportBody {
  const common = {
    tenant: work.item.tenant,
    ...(work.step === null ? {} : { step: work.step }),
    ...(work.lastError === null ? {} : { lastError: work.lastError }),
  };
  if (!work.proposal) return { type: "progress", ...common };
  const settled = work.settled ? { settled: true } : {};
  return { type: "proposal", ...common, ...settled, outcome: work.proposal };
}

/**
 * Read the keystore for what makes the rotation past failing: the root is accepted at the rotation
 * these members make, or custody's own signature is on it. Checked before anything else on every
 * look, so a restart that finds it finishes the rotation however late it is, and never fails it
 * at a deadline that lapsed meanwhile. Nothing is signed here.
 */
function markCommitted(net: CustodyNet, work: RotateWork): void {
  if (work.committed) return;
  const { hby, state: { custodian } } = net.agent;
  const { edge_aid, root, members: current } = requestOf(work);
  const members = current.map(({ role, aid }) => ({
    role,
    aid: role === "edge" ? edge_aid : aid,
  }));
  try {
    if (acceptedRotation(hby, root, members)) {
      work.committed = true;
      return;
    }
    const { said } = expectedRotation(hby, root, members);
    const position = members.findIndex((member) => member.aid === custodian.pre);
    work.committed = signedAt(hby, root, said!).includes(position);
  } catch {
    // A member's key state is not in the keystore yet: nothing was signed for it.
  }
}

/**
 * Compute the rotation the root must have next, on the head the request names, with the new
 * edge's key and the custodian's new keys, and keep it with what the new edge and the service
 * signer need. A rerun after the root was accepted at that rotation finds it by its keys and
 * computes nothing: the head the request names is no longer the root's.
 */
function* propose(net: CustodyNet, work: RotateWork): Operation<"next"> {
  const { hby, runtime, endpoint, state: { custodian } } = net.agent;
  const { edge, edge_aid, root, head, members: current } = requestOf(work);
  const members = current.map(({ role, aid }) => ({
    role,
    aid: role === "edge" ? edge_aid : aid,
  }));
  yield* ingest(runtime, edge);
  const introduced = encode(introduction(hby, custodian, endpoint));
  const accepted = acceptedRotation(hby, root, members);
  const kever = hby.db.getKever(root);
  if (accepted) {
    work.proposal = {
      group: root,
      prior: accepted.ked!.p as string,
      rotation: accepted.said!,
      members,
      custodian: { aid: custodian.pre, introduction: introduced },
      group_kel: encode(kel(hby, root)),
    };
    work.step = "custodian";
    return "next";
  }
  // The head is the root's last establishment event; a service-led account's issuances and
  // revocations anchor interaction events after it, and the rotation follows the latest one.
  if (!hby.habs.has(root) || kever?.lastEst.d !== head) {
    throw new PermanentError("Custody's copy of the root is not at the account's head");
  }
  if (kever.verfers.some((verfer) => verfer.qb64 === custodian.kever!.verfers[0].qb64)) {
    custodian.rotate();
  }
  const expected = expectedRotation(hby, root, members);
  work.proposal = {
    group: root,
    prior: kever.said,
    rotation: expected.said!,
    members,
    custodian: { aid: custodian.pre, introduction: encode(introduction(hby, custodian, endpoint)) },
    group_kel: encode(kel(hby, root)),
  };
  work.step = "custodian";
  return "next";
}

/**
 * A service-led account's offer: the custodian's rotated KEL to the service signer, so it can
 * reach custody and compute the rotation, then the unsigned rotation as a `/multisig/rot` exn
 * naming the root's new members. Its `rmids` are the members the next keys commit to,
 * `groupKeys(members).rmids`: the custodian alone, or the receiver holds the rotation as a change
 * of members. Nothing is offered once the root is accepted at the rotation.
 */
function* offer(net: CustodyNet, work: RotateWork): Operation<"next"> {
  const { hby, runtime, endpoint, state: { custodian } } = net.agent;
  if (requestOf(work).lead !== "service" || work.offered) return "next";
  const { group, rotation, members } = work.proposal!;
  if (hby.db.getKever(group)?.said === rotation) return "next";
  const { smids, rmids } = groupKeys(members);
  const service = memberOf(members, "service").aid;
  const expected = expectedRotation(hby, group, members);
  if (expected.said !== rotation) {
    throw new PermanentError("Custody's rotation of the root is not the one it proposed");
  }
  yield* deliver(runtime, custodian.pre, service, introduction(hby, custodian, endpoint));
  yield* proposeRotation(runtime, custodian, service, group, smids, rmids, expected);
  work.offered = true;
  work.step = "settle";
  return "next";
}

/**
 * Once the keystore holds the lead's signature at index 0 on the expected rotation (delivered to
 * the agent's path and escrowed there: the prior-next threshold is unmet), and only then,
 * countersign it, in this order:
 *
 * 1. Require the event custody computes itself from the members' keys to be the one it proposed,
 *    before storing any signature of its own on anything.
 * 2. Commit: report `settled` and wait until the gateway has taken the report. From then on the
 *    gateway never fails the rotation for its deadline, and it answers `ended` instead when it is
 *    already over, which ends this item before anything is signed. So custody's key state never
 *    follows a rotation the gateway has ended.
 * 3. Sign (`rotateGroupHab` authors the identical event and signs at the custodian's index with its
 *    prior-next index), and run one escrow pass to accept it.
 *
 * A rerun signs nothing again: not once the custodian's signature is held, nor once the root is at
 * the rotation; a signature found in the keystore is a commitment (`markCommitted`), finished at
 * any deadline. Then record the root's new members and, for a service-led account, hand its agent
 * the root's KEL with the rotation. Nothing delivered that is not the expected rotation signed by
 * the new lead is ever countersigned, so such a rotation waits until its deadline.
 */
function* settle(net: CustodyNet, work: RotateWork): Operation<"next" | "wait"> {
  const { hby, runtime, state: { custodian } } = net.agent;
  const { group, rotation, members } = work.proposal!;
  work.step = "settle";
  const accepted = () => hby.db.getKever(group)?.said === rotation;
  const position = members.findIndex((member) => member.role === "custodian");
  if (!accepted()) {
    if (!signedAt(hby, group, rotation).includes(position)) {
      if (!leadSigned(hby, group, rotation)) return "wait";
      if (expectedRotation(hby, group, members).said !== rotation) {
        throw new PermanentError("Custody's rotation of the root is not the one it proposed");
      }
      work.settled = true;
      yield* reportItem(net, work, bodyOf(work));
      if (!(yield* reportAccepted(net, work))) return "wait";
      const { smids, rmids, isith, nsith } = groupKeys(members);
      const signed = hby.rotateGroupHab(ROOT, smids, rmids, { isith, nsith });
      if (signed.serder.said !== rotation) {
        throw new PermanentError("Custody's rotation of the root is not the one it expected");
      }
    }
    work.committed = true;
    yield* runtime.protocol.processEscrowsOnce();
    if (!accepted()) return "wait";
  }
  work.committed = true;
  if (!alignRotation(hby, group, rotation)) {
    throw new Error("Custody could not record the root's new members");
  }
  if (requestOf(work).lead === "service") {
    yield* deliver(runtime, custodian.pre, memberOf(members, "service").aid, kel(hby, group));
  }
  return "next";
}

/** Compute the rotation and report it. */
export function* rotations(
  net: CustodyNet,
  inlet: Inlet<RotateWork>,
  out: Outlet<RotateWork>,
): Operation<never> {
  const waiting = new Requeue<RotateWork>();
  while (true) {
    const work = yield* waiting.next(inlet);
    markCommitted(net, work);
    const result = yield* attemptItem(net, work, propose(net, work));
    if (result === "gone") continue;
    yield* reportItem(net, work, bodyOf(work));
    if (result === "wait") waiting.park(work, POLL_MS);
    else yield* out.send(work);
  }
}

/** Offer a service-led account's rotation to its service signer. */
export function* rotationOffers(
  net: CustodyNet,
  inlet: Inlet<RotateWork>,
  out: Outlet<RotateWork>,
): Operation<never> {
  const waiting = new Requeue<RotateWork>();
  while (true) {
    const work = yield* waiting.next(inlet);
    markCommitted(net, work);
    const result = yield* attemptItem(net, work, offer(net, work));
    if (result === "gone") continue;
    yield* reportItem(net, work, bodyOf(work));
    if (result === "wait") waiting.park(work, POLL_MS);
    else yield* out.send(work);
  }
}

/** Countersign the rotation once its lead has signed it, and end the item. */
export function* settlements(net: CustodyNet, inlet: Inlet<RotateWork>): Operation<never> {
  const waiting = new Requeue<RotateWork>();
  while (true) {
    const work = yield* waiting.next(inlet);
    markCommitted(net, work);
    const result = yield* attemptItem(net, work, settle(net, work));
    if (result === "gone") continue;
    if (result === "wait") {
      yield* reportItem(net, work, bodyOf(work));
      waiting.park(work, POLL_MS);
      continue;
    }
    const proposal = work.proposal!;
    yield* endItem(net, work, {
      type: "outcome",
      tenant: work.item.tenant,
      status: "done",
      step: "done",
      outcome: { ...proposal, group_kel: encode(kel(net.agent.hby, proposal.group)) },
    });
  }
}
