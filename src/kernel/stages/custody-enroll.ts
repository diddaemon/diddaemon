/**
 * The stages a CustodyAgent runs for an enrollment, over bounded connections:
 *
 * ```
 * inbox -> intake -> proposals -> offers -> joins -> reports
 * ```
 *
 * `proposals` creates nothing the Agent's opening did not (its custodian and its agent
 * identifier): it learns the edge (and, service-led, the service signer), computes the inception
 * the root must have from the members' keys and reports it with the members and their
 * introductions, which the gateway records for the pairing read. `offers` is for a service-led
 * account only: it delivers the custodian's introduction to the service signer and proposes the
 * unsigned inception to it as an `/multisig/icp` exn, which the service's agent answers by
 * authoring and signing it (an edge-led account's edge reads the proposal from the pairing read
 * instead). `joins` waits until the keystore holds the root accepted at the proposed inception,
 * delivered to custody's agent path by the root's lead, joins it as the custodian and ends the
 * item with the root's KEL. Custody signs no inception: it only checks that the root it accepted
 * is the expected one.
 *
 * Nothing durable says which stage an item is in. Every step reads the keystore and finds its own
 * effect done after a crash (the inception is computed from the members' keys, the proposal and
 * every delivery are harmless to repeat, `joinGroupHab` is idempotent), so a restart feeds every
 * open item from `intake`.
 */
import type { Operation } from "effection";
import type { Inlet, Outlet } from "../../core/flow/connection.ts";
import { Requeue } from "../../core/flow/requeue.ts";
import type { ReportBody } from "../../core/ports/gateway-reports.ts";
import type { InboxItem } from "../../core/ports/inbox.ts";
import type { EnrollOutcome, EnrollRequest } from "../operations.ts";
import {
  deliver,
  encode,
  expectedInception,
  ingest,
  introduction,
  kel,
  proposeInception,
  ROOT,
} from "../keri.ts";
import { accountMembers, groupKeys, type Member, type MemberRole } from "../members.ts";
import { attemptItem, endItem, type Item, type ItemNet, POLL_MS, reportItem } from "./item.ts";
import type { CustodyAgent } from "../../agency/agent.ts";
import type { StoredMember } from "../members.ts";

/** What the stages of one CustodyAgent work with. */
export interface CustodyNet extends ItemNet {
  agent: CustodyAgent;
}

/** One enrollment in flight in its CustodyAgent. */
export interface CustodyWork extends Item {
  deadline: Date;
  /** The root and its members, once this run computed them. */
  proposal?: EnrollOutcome;
  /** The root's members as the stages address them. */
  members?: Member[];
  /** Whether this run delivered the proposal to the service signer. */
  offered?: boolean;
}

/** An enrollment inbox item as its stages hold it. */
export const custodyWorkOf = (item: InboxItem): CustodyWork => ({
  item,
  deadline: item.deadline,
  step: null,
  lastError: null,
});

const requestOf = (work: CustodyWork) => work.item.payload as EnrollRequest;

/** The item's report: a proposal once the root is computed, else its progress. */
function bodyOf(work: CustodyWork): ReportBody {
  const common = {
    tenant: work.item.tenant,
    ...(work.step === null ? {} : { step: work.step }),
    ...(work.lastError === null ? {} : { lastError: work.lastError }),
  };
  if (!work.proposal) return { type: "progress", ...common };
  return { type: "proposal", ...common, outcome: work.proposal };
}

/**
 * Learn the edge (and the service signer), compute the inception the root must have from the
 * members' keys, and keep it with the members' introductions for the pairing read. Custody sends
 * nothing here.
 */
function* propose(net: CustodyNet, work: CustodyWork): Operation<"next"> {
  const { hby, runtime, endpoint, state: { custodian } } = net.agent;
  const { edge, edge_aid, lead, service } = requestOf(work);
  yield* ingest(runtime, edge, ...(service ? [service.introduction] : []));
  const members = accountMembers(lead, {
    edge: edge_aid,
    service: service?.aid,
    custodian: custodian.pre,
  });
  const expected = expectedInception(hby, members);
  const custodianIntroduction = encode(introduction(hby, custodian, endpoint));
  const introductions: Record<MemberRole, string | null> = {
    edge: null,
    service: service?.introduction ?? null,
    custodian: custodianIntroduction,
  };
  const stored: StoredMember[] = members.map(({ role, aid }) => ({
    role,
    aid,
    introduction: introductions[role],
  }));
  work.members = members;
  work.proposal = { group: expected.pre!, inception: expected.said!, members: stored };
  work.step = "custodian";
  return "next";
}

/**
 * A service-led account's offer: the custodian's introduction to the service signer, so it can
 * reach custody, then the unsigned inception as an `/multisig/icp` exn naming the root's members.
 * Its `rmids` are the members the next keys commit to, `groupKeys(members).rmids`: the custodian
 * alone. An edge-led account's root is made by its edge, which has no agent to offer to.
 */
function* offer(net: CustodyNet, work: CustodyWork): Operation<"next"> {
  const { hby, runtime, endpoint, state: { custodian } } = net.agent;
  const { service } = requestOf(work);
  if (!service || work.offered) return "next";
  const { smids, rmids } = groupKeys(work.members!);
  const icp = expectedInception(hby, work.members!);
  yield* deliver(runtime, custodian.pre, service.aid, introduction(hby, custodian, endpoint));
  yield* proposeInception(runtime, custodian, service.aid, smids, rmids, icp);
  work.offered = true;
  work.step = "settle";
  return "next";
}

/**
 * Wait until the keystore holds the root accepted at the proposed inception: the lead delivers
 * its signed event to the agent's path, and the agent's protocol handler ingests it in that
 * request. One escrow pass covers events that arrived out of order. Then join the root as the
 * custodian. A re-run joins again, harmlessly. Nothing delivered that is not the proposed
 * inception signed by the lead gives the root that key state, so such an enrollment waits until
 * its deadline.
 */
function* join(net: CustodyNet, work: CustodyWork): Operation<"next" | "wait"> {
  const { hby, runtime, state: { custodian } } = net.agent;
  const { group, inception } = work.proposal!;
  const accepted = () => hby.db.getKever(group)?.said === inception;
  work.step = "settle";
  if (!accepted()) yield* runtime.protocol.processEscrowsOnce();
  if (!accepted()) return "wait";
  const { smids, rmids } = groupKeys(work.members!);
  hby.joinGroupHab(group, ROOT, custodian, smids, rmids);
  return "next";
}

/** Compute the root and report it. */
export function* proposals(
  net: CustodyNet,
  inlet: Inlet<CustodyWork>,
  out: Outlet<CustodyWork>,
): Operation<never> {
  const waiting = new Requeue<CustodyWork>();
  while (true) {
    const work = yield* waiting.next(inlet);
    const result = yield* attemptItem(net, work, propose(net, work));
    if (result === "gone") continue;
    yield* reportItem(net, work, bodyOf(work));
    if (result === "wait") waiting.park(work, POLL_MS);
    else yield* out.send(work);
  }
}

/** Offer a service-led account's root to its service signer. */
export function* offers(
  net: CustodyNet,
  inlet: Inlet<CustodyWork>,
  out: Outlet<CustodyWork>,
): Operation<never> {
  const waiting = new Requeue<CustodyWork>();
  while (true) {
    const work = yield* waiting.next(inlet);
    const result = yield* attemptItem(net, work, offer(net, work));
    if (result === "gone") continue;
    yield* reportItem(net, work, bodyOf(work));
    if (result === "wait") waiting.park(work, POLL_MS);
    else yield* out.send(work);
  }
}

/** Join the root once its lead's inception is accepted, and end the item. */
export function* joins(net: CustodyNet, inlet: Inlet<CustodyWork>): Operation<never> {
  const waiting = new Requeue<CustodyWork>();
  while (true) {
    const work = yield* waiting.next(inlet);
    const result = yield* attemptItem(net, work, join(net, work));
    if (result === "gone") continue;
    if (result === "wait") {
      yield* reportItem(net, work, bodyOf(work));
      waiting.park(work, POLL_MS);
      continue;
    }
    const { hby } = net.agent;
    const proposal = work.proposal!;
    yield* endItem(net, work, {
      type: "outcome",
      tenant: work.item.tenant,
      status: "done",
      step: "done",
      outcome: { ...proposal, group_kel: encode(kel(hby, proposal.group)) },
    });
  }
}
