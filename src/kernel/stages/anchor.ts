import type { SerderACDC } from "cesr";
import type { Operation } from "effection";
import {
  groupSigningMembers,
  type Hab,
  localGroupMember,
  proposeRegistryEvent,
  unreachableGroupMembers,
} from "keri-ts/runtime";
import type { Member } from "../members.ts";
import { PermanentError } from "../operations.ts";
import { registryName } from "../lane.ts";
import { inTurn } from "./root-turn.ts";
import type { Net, RegistryOpening, Step, Work } from "./work.ts";

/** The account's root, as its own agent holds it. */
export function rootHab(net: Net, root: string): Hab {
  const hab = net.lane.hby.habs.get(root);
  if (!hab) throw new PermanentError("The agent holds no group for this account");
  return hab;
}

/**
 * Refuse, before anything is made or sent, an account whose root has a member its agent cannot
 * reach. Every group event and exchange S proposes goes to every other member (keri-ts delivers to
 * each, whatever its weight), and keri-ts retries an unreachable one until the exchange's
 * deadline. The gateway's routes already refuse an account whose edge has not authorized its agent
 * (409 `edge_not_authorized`), so this fires only when that record and the agent's store
 * disagree. `members` is the root's members by role, as the request carried them.
 */
export function refuseUnreachable(net: Net, hab: Hab, members: readonly Member[]): void {
  const { hby, runtime } = net.lane;
  const [unreachable] = unreachableGroupMembers(
    hby,
    runtime.postman,
    localGroupMember(hby, hab.pre),
    groupSigningMembers(hby, hab.pre),
  );
  if (!unreachable) return;
  const role = members.find((member) => member.aid === unreachable)?.role ?? "unknown";
  const why = role === "edge" ? ": the edge has not authorized the agent as its mailbox" : "";
  throw new PermanentError(
    `The account's agent has no route to the root's ${role} member ${unreachable}${why}`,
  );
}

/**
 * One look at the anchor of `event` in the account's root: propose it to the group the first time
 * this run asks (a rerun proposes again and reuses the anchor it authored), then read keri-ts's
 * status of it. `next` once the group has accepted it, `wait` while it is pending.
 */
export function* anchorStep(
  net: Net,
  work: Work,
  hab: Hab,
  event: SerderACDC,
  opening?: RegistryOpening,
): Operation<Step> {
  const { lane: l } = net;
  if (work.anchoring?.said !== event.said) {
    const proposed = yield* inTurn(
      net.rootTurn,
      () => proposeAnchor(net, work, hab, event, opening),
    );
    if (proposed === "wait") return "wait";
  }
  const status = l.runtime.counselor.status(work.anchoring!.ref);
  if (status.state === "complete") return "next";
  if (status.state !== "pending") throw new Error(`Anchor ${status.state}`);
  work.step = status.stage;
  return "wait";
}

/**
 * Propose the anchor of `event`, holding the turn to sign for the root; `wait` while a root event
 * this item did not propose is pending.
 */
function* proposeAnchor(
  net: Net,
  work: Work,
  hab: Hab,
  event: SerderACDC,
  opening?: RegistryOpening,
): Operation<Step> {
  const { lane: l } = net;
  // Only one root event is pending at a time. keri-ts adopts whatever is pending at the next
  // sequence number and throws when it does not seal the event it was asked for, which would
  // fail an issuance of this account that is anchoring its own issued update meanwhile. So the
  // head of `rootWrites` writes only when nothing it did not propose is pending, and waits here.
  // A pending event that seals this very event is this item's own, left by a run that died
  // before it was accepted: the proposal adopts it.
  const head = l.hby.db.getKever(hab.pre)!;
  const pending = l.hby.db.pses.getLast(hab.pre, head.sn + 1);
  const sealed = pending ? l.hby.db.getEvtSerder(hab.pre, pending)?.seals : undefined;
  const own = sealed?.some((seal) => (seal as { d?: string }).d === event.said);
  if (pending && !own) {
    work.step = "rootEventPending";
    if (work.waitingBehind !== pending) {
      work.waitingBehind = pending;
      const ilk = l.hby.db.getEvtSerder(hab.pre, pending)?.ilk ?? "unknown";
      console.error(
        `kernel ${work.item.kind} ${work.item.operation} waits behind a pending root ` +
          `${ilk} event ${pending}`,
      );
    }
    return "wait";
  }
  const proposed = yield* proposeRegistryEvent(l.registryDeps, hab, event, opening);
  work.anchoring = { said: event.said!, ref: proposed.event };
  return "next";
}

/** The SAID of the TEL event this item anchors on the root, if the keystore knows it yet. */
function ownEventSaid(net: Net, work: Work): string | undefined {
  const l = net.lane;
  switch (work.item.kind) {
    case "issue": {
      const regk = l.acdc.registryByName(registryName(work.item.operation))?.regk;
      return (regk ? l.acdc.store.event(regk)?.said : undefined) ?? undefined;
    }
    case "revoke":
      return work.staged?.event.said ?? undefined;
    default:
      return undefined;
  }
}

/**
 * Whether an anchor of this item may still take effect: the one it proposed is pending with the
 * group, or the root's pending event is an interaction event whose seals name this item's own TEL
 * event. A pending event of another's (a rotation awaiting custody's countersignature, say) is
 * not this item's: it will not take this item's effect, so the item may fail behind it.
 */
export function anchorPending(net: Net, work: Work): boolean {
  const l = net.lane;
  if (work.anchoring) {
    try {
      return l.runtime.counselor.status(work.anchoring.ref).state === "pending";
    } catch {
      return false;
    }
  }
  const root = (work.item.payload as { root: string }).root;
  const head = l.hby.db.getKever(root);
  const pending = head ? l.hby.db.pses.getLast(root, head.sn + 1) : null;
  const serder = pending ? l.hby.db.getEvtSerder(root, pending) : undefined;
  const said = ownEventSaid(net, work);
  if (!serder || serder.ilk !== "ixn" || !said) return false;
  return serder.seals.some((seal) => (seal as { d?: string }).d === said);
}
