/**
 * The stages a ServiceAgent runs for a service-led enrollment, over bounded connections:
 *
 * ```
 * inbox -> intake -> introductions -> authorings -> reports
 * ```
 *
 * (`intake` is the Agent's own, src/kernel/stages/service-network.ts: it takes every kind of the
 * inbox and hands an enrollment here.)
 *
 * `introductions` makes the account's service signer known to custody: it learns the edge and
 * reports the signer's AID and introduction, which the gateway hands custody as its request.
 * `authorings` waits for custody's proposal of the root, held in the keystore as an
 * `/multisig/icp` exn, and authors the root's inception as its lead: it never acts on a proposal
 * alone, only on one that names this item's own members and whose inception it makes itself, the
 * same event, to the SAID. It then makes the agent identifier the root's `agent` and `mailbox`,
 * delivers the signed event to the custodian, makes the tenant's registrar the root's `registrar`
 * once that registrar has a public location, and ends the item.
 *
 * Nothing durable says which stage an item is in. Every step reads the keystore and finds its own
 * effect done after a crash (the group by its AID, the end roles accepted, the proposal held), so
 * a restart feeds every open item from `intake`.
 */
import { call, type Operation } from "effection";
import {
  endpointRoleAccepted,
  type Hab,
  proposeGroupEndpointRole,
  proposeGroupMailbox,
  resolveOobi,
  Roles,
} from "keri-ts/runtime";
import type { RegistryUrls } from "../credentials.ts";
import { retryAt } from "../../core/flow/backoff.ts";
import type { EnrollmentRoot, GatewayReads } from "../../core/ports/gateway-reads.ts";
import type { Inlet, Outlet } from "../../core/flow/connection.ts";
import { Requeue } from "../../core/flow/requeue.ts";
import type { ReportBody } from "../../core/ports/gateway-reports.ts";
import type { InboxItem } from "../../core/ports/inbox.ts";
import { type EnrollIntroduced, type EnrollRequest, PermanentError } from "../operations.ts";
import { deliver, encode, expectedInception, ingest, introduction, kel, ROOT } from "../keri.ts";
import { accountMembers, groupKeys } from "../members.ts";
import { attemptItem, endItem, type Item, type ItemNet, POLL_MS, reportItem } from "./item.ts";
import { type HeldProposal, heldProposals, sameMembers } from "./proposals.ts";
import type { ServiceAgent } from "../../agency/agent.ts";

/** What the stages of one ServiceAgent's enrollment work with. */
export interface AgentEnrollNet extends ItemNet {
  agent: ServiceAgent;
  /** What the agent reads of the gateway. */
  gateway: GatewayReads;
  /** The tenant's registrar and observer; absent on a host that runs no registry role. */
  registry?: RegistryUrls;
}

/** One enrollment in flight in its ServiceAgent. */
export interface EnrollWork extends Item {
  deadline: Date;
  /** The service signer's AID and introduction, once this run made them. */
  introduced?: EnrollIntroduced;
  /** The root custody reported to the gateway, once this run learned it. */
  root?: EnrollmentRoot;
  /** How many times this run asked the gateway for it, and not before when it asks again. */
  rootAsked?: number;
  rootAfter?: Date;
}

const requestOf = (work: EnrollWork) => work.item.payload as EnrollRequest;

/** The service signer's introduction as keri-ts's Poster needs it to reach the signer. */
function introducedBy(agent: ServiceAgent): EnrollIntroduced {
  const { hby, endpoint, state: { service } } = agent;
  return {
    service: { aid: service.pre, introduction: encode(introduction(hby, service, endpoint)) },
  };
}

/** The item's report body: its state so far. */
function bodyOf(work: EnrollWork): ReportBody {
  return {
    type: "progress",
    tenant: work.item.tenant,
    ...(work.step === null ? {} : { step: work.step }),
    ...(work.lastError === null ? {} : { lastError: work.lastError }),
    ...(work.introduced ? { outcome: work.introduced } : {}),
  };
}

/** Learn the edge, and make the service signer's introduction for custody. */
function* introduce(net: AgentEnrollNet, work: EnrollWork): Operation<"next"> {
  const { runtime } = net.agent;
  yield* ingest(runtime, requestOf(work).edge);
  work.introduced = introducedBy(net.agent);
  work.step = "service";
  return "next";
}

/**
 * The proposal that is this item's own, if custody has made one: a held `/multisig/icp` exn for
 * the root custody reported to the gateway (its group and its embedded inception), naming exactly
 * this agent's service signer and the request's edge, then a custodian that sent it and is the
 * root's only next-key member. Any other proposal is noise and is never looked at again: whoever
 * can reach the agent's path can send one, and none of them is authored.
 */
function ownProposal(
  agent: ServiceAgent,
  request: EnrollRequest,
  root: EnrollmentRoot,
): HeldProposal | undefined {
  const { hby, state: { service } } = agent;
  const held = hby.habByName(ROOT)?.pre;
  return heldProposals(hby, "/multisig/icp").find((proposal) => {
    const [first, second, custodian] = proposal.smids;
    const members = accountMembers("service", {
      service: service.pre,
      edge: request.edge_aid,
      custodian: custodian ?? "",
    });
    const named = proposal.smids.length === 3 && first === service.pre &&
      second === request.edge_aid && proposal.from === custodian;
    const reported = proposal.gid === root.group && proposal.event === root.inception;
    return named && reported && sameMembers(proposal.rmids, groupKeys(members).rmids) &&
      (held === undefined || held === proposal.gid);
  });
}

/**
 * The root custody reported to the gateway for this item, fetched with no Unit of Work open and
 * kept once it is known. While there is none, or the gateway does not answer, the item waits and
 * asks again after a growing pause (`retryAt`).
 */
function* reportedRoot(
  net: AgentEnrollNet,
  work: EnrollWork,
): Operation<EnrollmentRoot | undefined> {
  if (work.root) return work.root;
  const now = net.clock.now();
  if (work.rootAfter && now < work.rootAfter) return undefined;
  work.rootAsked = (work.rootAsked ?? 0) + 1;
  work.rootAfter = retryAt(now, work.rootAsked);
  const { tenant, operation } = work.item;
  work.root = yield* net.gateway.root(tenant, operation);
  return work.root;
}

/**
 * Author the root's inception as its lead S for `proposal`: make the group (`makeGroupHab`,
 * accepted at once: S's signature meets the threshold) unless a re-run finds it, require it to be
 * the inception custody proposed, make the agent identifier the root's `agent` and its `mailbox`
 * ({@link endRoles}), and deliver the signed event to the custodian at its agent's path through
 * the Poster. A re-run delivers it again, harmlessly.
 */
function* author(
  net: AgentEnrollNet,
  work: EnrollWork,
  proposal: HeldProposal,
): Operation<"next"> {
  const { agent } = net;
  const { hby, runtime, state: { service } } = agent;
  const custodian = proposal.smids[2];
  const members = accountMembers("service", {
    service: service.pre,
    edge: requestOf(work).edge_aid,
    custodian,
  });
  if (!hby.habs.has(proposal.gid)) {
    // The inception these members' own keys make, checked before anything is made: a proposal
    // that is not that event leaves no group in this keystore.
    const expected = expectedInception(hby, members);
    if (expected.pre !== proposal.gid || expected.said !== proposal.event) {
      throw new PermanentError("The agent's inception of the root is not the one custody proposed");
    }
    const { smids, rmids, isith, nsith } = groupKeys(members);
    const made = hby.makeGroupHab(ROOT, service, smids, rmids, undefined, {
      isith,
      nsith,
      toad: 0,
    });
    if (made.hab.pre !== proposal.gid) {
      throw new PermanentError(
        "The agent's inception of the root is not the one custody proposed",
      );
    }
  }
  if (hby.db.getKever(proposal.gid)?.said !== proposal.event) {
    throw new PermanentError("The agent does not hold the inception custody proposed");
  }
  work.step = "author";
  const root = hby.habs.get(proposal.gid)!;
  yield* endRoles(agent, root);
  yield* deliver(runtime, service.pre, custodian, kel(hby, proposal.gid));
  if (net.registry) yield* registrarRole(agent, root, net.registry);
  return "next";
}

/** How long one read of the tenant's registrar may take. */
const REGISTRAR_TIMEOUT_MS = 5000;

/**
 * Make the tenant's registrar the root's `registrar`, on S's signature alone as `agent` is, so
 * the root's own OOBI (`{agent URL}/oobi/{root}`) names where its registries are, with the
 * location the registrar signed, and a verifier in any tenant or deployment that pins the root by
 * that OOBI finds them. Done once, here at enrolment, never before a publication, so nothing
 * stands between a revocation and its publication. The agent learns its registrar's AID from the
 * registrar itself (deployment configuration: the issuer trusts its own infrastructure) and its
 * KEL and location from its controller OOBI. A registrar with no public location (a host without
 * an HTTPS source) is named by no role; one that is down is a wait, so the enrollment retries
 * until its deadline.
 */
function* registrarRole(agent: ServiceAgent, root: Hab, registry: RegistryUrls): Operation<void> {
  const { hby, runtime } = agent;
  const { aid, located } = yield* call(async () => {
    const answer = await fetch(`${registry.registrar}/aid`, {
      signal: AbortSignal.timeout(REGISTRAR_TIMEOUT_MS),
    });
    if (!answer.ok) {
      await answer.body?.cancel();
      throw new Error(`The registrar's AID answered ${answer.status}`);
    }
    return await answer.json() as { aid: string; located: boolean };
  });
  if (!located || endpointRoleAccepted(hby, root.pre, Roles.registrar, aid)) return;
  if (!hby.db.getKever(aid)) {
    const oobi = `${registry.registrar}/oobi/${aid}/controller`;
    const resolved = yield* resolveOobi(
      runtime.results,
      { oobiery: runtime.oobiery, db: hby.db },
      oobi,
    );
    if (resolved.status.state !== "resolved") {
      throw new Error(`The registrar's OOBI is ${resolved.status.state}`);
    }
  }
  yield* proposeGroupEndpointRole(hby, runtime.protocol, runtime.postman, root, {
    eid: aid,
    role: Roles.registrar,
    allow: true,
  });
  if (!endpointRoleAccepted(hby, root.pre, Roles.registrar, aid)) {
    throw new Error("The root's registrar end role is not accepted yet");
  }
}

/**
 * Make the agent identifier the root's `agent` and its `mailbox`, each on S's signature alone,
 * before custody joins the root (each is accepted at once: S's signature meets the threshold). The
 * `agent` role is how counterparties reach the root and query its KEL (keri-ts never queries a
 * mailbox): the root's OOBI `{agent URL}/oobi/{root}/agent/{agent AID}`. The `mailbox` role is
 * what the administrator's edge needs to relay through the agent and poll the root's mail there;
 * the edge rejoins by `{agent URL}/oobi/{root}/mailbox/{agent AID}`. The Grants the root sends
 * later carry its newer KEL events themselves.
 *
 * Counterparties get only the agent OOBI; the mailbox OOBI goes only to the administrator's edge,
 * which relays and so sends once. keri-ts's Poster sends once per role a sender holds, so a party
 * holding both roles would deliver twice. Custody reads none of the root's own end roles.
 */
function* endRoles(agent: ServiceAgent, root: Hab): Operation<void> {
  const { hby, runtime } = agent;
  const holds = (role: string) => endpointRoleAccepted(hby, root.pre, role, agent.aid);
  if (!holds(Roles.agent)) {
    yield* proposeGroupEndpointRole(hby, runtime.protocol, runtime.postman, root, {
      eid: agent.aid,
      role: Roles.agent,
      allow: true,
    });
  }
  if (!holds(Roles.mailbox)) {
    yield* proposeGroupMailbox(hby, runtime.protocol, runtime.postman, root, agent.aid);
  }
  if (!holds(Roles.agent) || !holds(Roles.mailbox)) {
    throw new Error("The root's agent and mailbox end roles are not accepted yet");
  }
}

/**
 * The enrollment's authoring step: learn the root custody reported, wait for its proposal in the
 * keystore, then author on it.
 */
function* authoring(net: AgentEnrollNet, work: EnrollWork): Operation<"next" | "wait"> {
  const root = yield* reportedRoot(net, work);
  if (!root) return "wait";
  const proposal = ownProposal(net.agent, requestOf(work), root);
  if (!proposal) return "wait";
  return yield* author(net, work, proposal);
}

/** An enrollment inbox item as its stages hold it. */
export const enrollWorkOf = (item: InboxItem): EnrollWork => ({
  item,
  deadline: item.deadline,
  step: null,
  lastError: null,
});

/** Learn the edge and report the service signer's introduction. */
export function* introductions(
  net: AgentEnrollNet,
  inlet: Inlet<EnrollWork>,
  out: Outlet<EnrollWork>,
): Operation<never> {
  const waiting = new Requeue<EnrollWork>();
  while (true) {
    const work = yield* waiting.next(inlet);
    const result = yield* attemptItem(net, work, introduce(net, work));
    if (result === "gone") continue;
    yield* reportItem(net, work, bodyOf(work));
    if (result === "wait") waiting.park(work, POLL_MS);
    else yield* out.send(work);
  }
}

/** Author the root once custody has proposed it, and end the item. */
export function* authorings(net: AgentEnrollNet, inlet: Inlet<EnrollWork>): Operation<never> {
  const waiting = new Requeue<EnrollWork>();
  while (true) {
    const work = yield* waiting.next(inlet);
    const result = yield* attemptItem(net, work, authoring(net, work));
    if (result === "gone") continue;
    if (result === "wait") {
      yield* reportItem(net, work, bodyOf(work));
      waiting.park(work, POLL_MS);
      continue;
    }
    yield* endItem(net, work, {
      type: "outcome",
      tenant: work.item.tenant,
      status: "done",
      step: "author",
      outcome: work.introduced!,
    });
  }
}
