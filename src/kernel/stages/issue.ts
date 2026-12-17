import { type Hab, Schemer } from "keri-ts/runtime";
import type { Operation } from "effection";
import {
  beginOobi,
  issuanceStatus,
  localGroupMember,
  oobiStatus,
  proposeGroupIssuance,
} from "keri-ts/runtime";
import { base64ToBytes } from "../../keri/bytes.ts";
import { pinSchemers } from "../../keri/schemas.ts";
import {
  type Holder,
  type IssueOutcome,
  type IssuePayload,
  PermanentError,
} from "../operations.ts";
import { deliver, introduction } from "../keri.ts";
import {
  credentialOf,
  exchange,
  microsDate,
  registryName,
  summary,
  TRANSIENT_OOBI,
} from "../lane.ts";
import { retryAt } from "../../core/flow/backoff.ts";
import { anchorStep, refuseUnreachable, rootHab } from "./anchor.ts";
import type { Net, Step, Work } from "./work.ts";

const payloadOf = (work: Work) => work.item.payload as IssuePayload;

/** The registry an issuance makes for its one credential, if it exists in this keystore. */
export function issuanceRegistry(net: Net, work: Work) {
  return net.lane.acdc.registryByName(registryName(work.item.operation));
}

/**
 * The first stage of an issuance, in `rootWrites`: make the credential's registry and anchor its
 * inception in the root. keri-ts 2.2.0 starts DH issuance only from a registry with no updates
 * yet (ipex-v2.ts:375), so a registry carries exactly one credential. A rerun finds the registry
 * by name and, once its inception is accepted, passes. Before anything is made, an account whose
 * root has a member its agent cannot reach is refused.
 */
export function* registryAnchor(net: Net, work: Work): Operation<Step> {
  const l = net.lane;
  const payload = payloadOf(work);
  const hab = rootHab(net, payload.root);
  refuseUnreachable(net, hab, payload.members);
  const name = registryName(work.item.operation);
  const registry = l.acdc.registryByName(name) ?? l.acdc.makeRegistry(name, hab.pre);
  const accepted = registry.regser !== null; // the accepted inception, not a staged one
  if (accepted) return "next";
  return yield* anchorStep(net, work, hab, l.acdc.store.event(registry.regk!)!);
}

/**
 * `payload`'s schema in the agent's keystore, so nothing issued or presented escrows on a missing
 * schema.
 */
export function pinSchema(net: Net, payload: { schema_raw: string }): void {
  pinSchemers(net.lane.hby, [new Schemer({ raw: base64ToBytes(payload.schema_raw) })]);
}

/**
 * Learn the holder group's current KEL and route from its OOBI, and the location of the agent that
 * takes its messages, until `member` (the account's local member) can reach the holder: `next`
 * then, `wait` while they resolve or before the next try. Every OOBI is resolved afresh on every
 * run: without the holder's current KEL the agent escrows the group's end-role reply and cannot
 * send to it.
 *
 * The holder's OOBI may come from any host. Its root's `mailbox` (else `agent`) end role names the
 * agent the account is introduced to; when this store does not yet know where that agent listens,
 * its controller OOBI at the location the holder's OOBI gave, `{url}/oobi/{eid}/controller`, is
 * resolved too. A holder with neither role takes messages at its own `controller` location.
 *
 * An OOBI that resolved without a route is not final. An edge-led account is ready once custody
 * joins its root, and its browser names the CustodyAgent the root's `mailbox` only after that, so
 * until then the holder's OOBI serves the root's KEL and no end role. That, and an OOBI that failed
 * in transport, is learned again after a growing pause ({@link relearn}) until the operation's
 * deadline, which then fails it with the last reason. An OOBI that resolved without the holder's
 * key state, and a bare AID the agent never resolved, fail at once.
 */
export function holderLearned(net: Net, work: Work, payload: Holder, member: string): Step {
  const l = net.lane;
  const hab = l.hby.habs.get(member)!;
  const { holder, oobi } = payload;
  if (!oobi && !l.hby.db.getKever(holder)) {
    throw new PermanentError(
      `This account's agent has not resolved ${holder}: name the recipient by its OOBI`,
    );
  }
  const urls = oobi ? [oobi] : [];
  if (!resolved(net, work, urls)) return "wait";
  if (!l.hby.db.getKever(holder)) {
    throw new PermanentError(`The OOBI ${oobi} does not carry the key state of ${holder}`);
  }
  const agent = holderAgent(hab, holder);
  if (agent && agent.eid !== holder && !located(hab, agent.eid)) {
    if (!resolved(net, work, [...urls, `${agent.url}/oobi/${agent.eid}/controller`])) {
      return "wait";
    }
  }
  work.step = "resolved";
  if (agent && l.runtime.postman.canReach(member, holder)) return "next";
  relearn(net, work);
  throw new Error("The holder is not reachable yet: its OOBI gave no route to the holder's root");
}

/**
 * Resolve each of `urls` once in this round of learning: true once all have; false before the
 * round's pause ends, or while one is pending, whose phase is then the step. A failure in transport
 * or a 5xx throws after scheduling the next round; any other failure is final.
 */
function resolved(net: Net, work: Work, urls: readonly string[]): boolean {
  const l = net.lane;
  if (work.learnAfter && net.clock.now() < work.learnAfter && !work.begun?.length) return false;
  const begun = work.begun ??= [];
  for (const url of urls) {
    if (!begun.includes(url)) (beginOobi(l.oobis, url), begun.push(url));
  }
  let phase = "resolved";
  for (const url of urls) {
    const status = oobiStatus(l.oobis, url);
    if (status.state === "resolved") continue;
    if (status.state !== "failed") {
      phase = status.state;
      continue;
    }
    if (TRANSIENT_OOBI.test(status.reason)) {
      relearn(net, work);
      throw new Error(`The holder's OOBI ${url} failed: ${status.reason}`);
    }
    throw new PermanentError(
      `Unknown recipient: the holder's OOBI ${url} failed: ${status.reason}`,
    );
  }
  work.step = phase;
  return phase === "resolved";
}

/**
 * Where the holder root `holder` takes messages, as this store accepted its end roles: the agent
 * its `mailbox` (else `agent`) role names, else the root's own `controller` location; with the
 * http(s) URL of that location.
 */
export function holderAgent(hab: Hab, holder: string): { eid: string; url: string } | undefined {
  const ends = hab.endsFor(holder);
  for (const role of ["mailbox", "agent", "controller"]) {
    for (const [eid, urls] of Object.entries(ends[role] ?? {})) {
      const url = urls.https ?? urls.http;
      if (url) return { eid, url: url.replace(/\/+$/, "") };
    }
  }
}

/** Whether this store knows a location `eid` itself signed. */
function located(hab: Hab, eid: string): boolean {
  return Object.keys(hab.endsFor(eid).controller ?? {}).length > 0;
}

/**
 * Learn the holder, then deliver the account's introduction (the root's KEL, the agent
 * identifier's KEL and location, and the root's `agent` end role) to the agent that takes the
 * holder's messages ({@link holderAgent}), so the holder's answers can reach the account. `next`
 * once it is delivered, as it is once per run; `wait` while the holder is not yet learned.
 */
export function* meetHolder(
  net: Net,
  work: Work,
  payload: Holder & { schema_raw: string },
  hab: Hab,
  member: string,
): Operation<Step> {
  if (work.met) return "next";
  const l = net.lane;
  if (holderLearned(net, work, payload, member) === "wait") return "wait";
  work.step = "introduction";
  const agent = holderAgent(hab, payload.holder)!;
  yield* deliver(l.runtime, member, agent.eid, introduction(l.hby, hab, net.agent.endpoint));
  // So nothing this agent sends escrows on a schema the tenant pinned after this agent opened.
  pinSchema(net, payload);
  work.met = true;
  return "next";
}

/** Learn the holder again after a pause that doubles with each try. */
function relearn(net: Net, work: Work): void {
  work.begun = [];
  work.learnTries = (work.learnTries ?? 0) + 1;
  work.learnAfter = retryAt(net.clock.now(), work.learnTries);
}

/**
 * The second stage of an issuance, in `exchanges`: learn the holder, introduce the account to the
 * holder's agent, propose the group issuance (a rerun finds the Grant in `exns` or in the `epse`
 * escrow, and never authors a second), and follow it until the holder has done its part and the
 * issuer reads `done`. keri-ts ends an issuance as `interrupted` (an agent restart), `expired`,
 * `abandoned` or `failed`; none resumes, so the operation fails with keri-ts's reason. An
 * issuance the agent's restart cut before the holder's key exchange is not running either,
 * though keri-ts 2.2.2 reads it `active` until the Grant's deadline (issuance.ts:940-945): it
 * fails now, as interrupted. Once keri-ts reports the Grant's KRAM deadline, that is the
 * operation's deadline.
 */
export function* holderGrant(net: Net, work: Work): Operation<Step> {
  const l = net.lane;
  const payload = payloadOf(work);
  const hab = rootHab(net, payload.root);
  const credential = credentialOf(l, hab, work.item.operation, payload);
  // The issuer's own Grant stays in escrow (`epse`) until the holder answers it, so a rerun looks
  // there too: in `exns` alone it would find none and author a second Grant.
  const found = work.grant ?? exchange(
    l,
    hab.pre,
    "/ipex/grant",
    (s) => (s.sad!.a as { o?: string[] }).o?.[0] === credential.said,
    true,
  );
  if (!found) return yield* proposeGrant(net, work, hab, payload);
  work.grant = found;
  return followIssuance(net, work, found);
}

/**
 * Meet the holder, have the holder's agent resolve the schema, then propose the Grant; `wait`
 * while the holder is not yet learned or its agent does not yet serve the schema.
 */
function* proposeGrant(net: Net, work: Work, hab: Hab, payload: IssuePayload): Operation<Step> {
  const l = net.lane;
  const member = localGroupMember(l.hby, hab.pre).pre!;
  if ((yield* meetHolder(net, work, payload, hab, member)) === "wait") return "wait";
  if ((yield* holderSchema(net, work, payload, hab, member)) === "wait") return "wait";
  const credential = credentialOf(l, hab, work.item.operation, payload);
  // Kept in memory so a poll that runs before keri-ts shows the Grant never proposes a second.
  work.grant = (yield* proposeGroupIssuance(l.ops.issuance, {
    credential,
    options: { recipient: payload.holder, message: "" },
  })).grant;
  work.step = "issuance";
  return "wait";
}

/**
 * Have the holder's agent resolve the credential's schema before the Grant reaches it, so the
 * holder verifies the Grant at once and never escrows it on a missing schema. The account's agent
 * introduces the schema's data OOBI (`schema_oobi`) to the holder's agent in a `/introduce` reply
 * its endpoint signs, the way KERI introduces any OOBI: the holder's agent resolves it, and keri-ts
 * pins the bytes only if they are the SAID's. Then this agent resolves the same schema at the
 * holder's agent, `{holder agent URL}/oobi/{said}`, from the location the holder's OOBI gave:
 * `next` once the holder's agent serves those bytes. Until then the introduction and the check are
 * made again after a growing pause, and the operation's deadline fails it with the last reason.
 */
function* holderSchema(
  net: Net,
  work: Work,
  payload: IssuePayload,
  hab: Hab,
  member: string,
): Operation<Step> {
  const l = net.lane;
  const agent = holderAgent(hab, payload.holder)!;
  const served = `${agent.url}/oobi/${payload.schema}`;
  if (!work.schemaAsked) {
    if (work.schemaAfter && net.clock.now() < work.schemaAfter) return "wait";
    work.step = "schema";
    const introduce = net.agent.endpoint.reply("/introduce", {
      cid: net.agent.endpoint.pre,
      oobi: payload.schema_oobi,
    });
    yield* deliver(l.runtime, member, agent.eid, [introduce]);
    beginOobi(l.oobis, served);
    work.schemaAsked = true;
  }
  const status = oobiStatus(l.oobis, served);
  if (status.state === "pending") return "wait";
  if (status.state === "resolved") return "next";
  work.schemaAsked = false;
  work.schemaTries = (work.schemaTries ?? 0) + 1;
  work.schemaAfter = retryAt(net.clock.now(), work.schemaTries);
  throw new Error(
    `The holder's agent has not resolved the schema ${payload.schema} from ` +
      `${payload.schema_oobi}: asked for it, the holder's agent answered ${status.reason}`,
  );
}

function followIssuance(net: Net, work: Work, grant: string): Step {
  const issuance = net.lane.ops.issuance;
  const status = summary(issuanceStatus(issuance, grant));
  work.step = status.phase ?? status.state;
  if (status.deadline) work.deadline = microsDate(status.deadline);
  const interrupted = status.state === "active" &&
    status.phase === "awaitingExchangeConsent" && !issuance.liveOf(grant, "issuer");
  if (interrupted) {
    throw new PermanentError(
      "Issuance interrupted: the agent restarted before the holder's key exchange",
    );
  }
  const ended = status.state !== "active" && status.state !== "done";
  if (ended) throw new PermanentError(`Issuance ${status.state}: ${status.reason}`);
  return status.state === "done" ? "next" : "wait";
}

/**
 * What an issuance's keystore says so far, whatever stage it is in: its registry, the credential
 * and Grant it made, and the issuance's status, whether only a publication remains (the
 * credential is issued: no deadline fails it), and keri-ts's own phase of the issuance, which is
 * the step a finished issuance shows.
 */
export function issueEvidence(
  net: Net,
  work: Work,
): { outcome: IssueOutcome; settled: boolean; step?: string; deadline?: Date } {
  const l = net.lane;
  const payload = payloadOf(work);
  const registry = issuanceRegistry(net, work);
  const hab = l.hby.habs.get(payload.root);
  if (!registry?.regk || !hab) return { outcome: {}, settled: false };
  const credential = credentialOf(l, hab, work.item.operation, payload);
  // keri-ts drops an expired Grant from its escrows, so the one this run held is kept.
  const grant = work.grant ?? exchange(
    l,
    hab.pre,
    "/ipex/grant",
    (s) => (s.sad!.a as { o?: string[] }).o?.[0] === credential.said,
    true,
  );
  const outcome: IssueOutcome = { registry: registry.regk, credential: credential.said! };
  if (!grant) return { outcome, settled: false };
  const status = summary(issuanceStatus(l.ops.issuance, grant));
  return {
    outcome: { ...outcome, grant, status },
    settled: status.state === "done",
    step: status.phase ?? status.state,
    ...(status.deadline ? { deadline: microsDate(status.deadline) } : {}),
  };
}
