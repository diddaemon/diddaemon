import { type Hab, Schemer } from "keri-ts/runtime";
import type { Operation } from "effection";
import {
  beginOobi,
  groupRoundProposals,
  groupSigningMembers,
  issuanceStatus,
  localGroupMember,
  oobiStatus,
  proposeGroupIssuance,
} from "keri-ts/runtime";
import { base64ToBytes } from "../../keri/bytes.ts";
import { pinSchemers } from "../../keri/schemas.ts";
import {
  approveConsentedRound,
  type ConsentedGrant,
  refusedProposal,
  type RoundRefusal,
} from "../../keri/round-approval.ts";
import { expiredReason, expiredWait, waitOf } from "../../keri/issuance-expiry.ts";
import {
  type Holder,
  type IssueOutcome,
  type IssuePayload,
  PermanentError,
} from "../operations.ts";
import { deliver, introduction, keyState } from "../keri.ts";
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
import { inTurn } from "./root-turn.ts";
import type { Net, Step, Work } from "./work.ts";

const payloadOf = (work: Work) => work.item.payload as IssuePayload;

/**
 * The credential this issuance makes, computed once per run and kept on `work`: its SAID takes a
 * whole ACDC compaction, and the stage and its reports read it on every poll. Call it only once
 * the issuance's registry exists.
 */
function issuedCredential(net: Net, work: Work, hab: Hab, payload: IssuePayload) {
  return work.credential ??= credentialOf(net.lane, hab, work.item.operation, payload);
}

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
 * issuer reads `done`. keri-ts resumes a group's issuance after a restart. One it has ended
 * (`expired`, `failed` and the rest) does not resume, so the operation fails with keri-ts's
 * reason, or for an expired one with what it waited for (issuance-expiry.ts). Once keri-ts reports
 * the Grant's KRAM deadline, that is the operation's deadline.
 */
export function* holderGrant(net: Net, work: Work): Operation<Step> {
  const l = net.lane;
  const payload = payloadOf(work);
  const hab = rootHab(net, payload.root);
  const credential = issuedCredential(net, work, hab, payload);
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
  return yield* followIssuance(net, work, { grant: found, group: hab.pre });
}

/**
 * Meet the holder, introduce the schema's data OOBI to the agent that takes its messages and to
 * the root's other members, then propose the Grant; `wait` while the holder is not yet learned.
 *
 * The introduction is the `/introduce` reply KERI introduces any OOBI with, signed by the account
 * agent's endpoint, whose key state the account's introduction just delivered: `schema_oobi`, the
 * schema at the issuer's own agent. It is delivered before the Grant is proposed, through the same
 * route, so the holder's side normally resolves the schema first. Nothing waits on the holder for
 * it: whoever has resolved the holder's OOBI may send it a Grant, and a Grant that arrives before
 * its schema waits in the holder's missing-schema escrow until the holder resolves it. keri-ts on
 * the holder's side pins the bytes only if they are the SAID's; a schema it never resolves leaves
 * the Grant unanswered, and keri-ts ends the issuance at the Grant's exchange deadline.
 *
 * The root's other members (its edge and its custodian) each verify their copy of the Grant too,
 * so each is introduced to the schema the same way, behind the endpoint's key state. A member that
 * lacked it would keep its copy in the missing-schema escrow until the Grant expires, and keri-ts
 * verifies every escrowed copy again on each escrow pass, against the root's whole KEL: the cost
 * of that grows with every credential the root issues.
 */
function* proposeGrant(net: Net, work: Work, hab: Hab, payload: IssuePayload): Operation<Step> {
  const l = net.lane;
  const member = localGroupMember(l.hby, hab.pre).pre!;
  if ((yield* meetHolder(net, work, payload, hab, member)) === "wait") return "wait";
  work.step = "schema";
  const agent = holderAgent(hab, payload.holder)!;
  const endpoint = net.agent.endpoint;
  const introduce = endpoint.reply("/introduce", { cid: endpoint.pre, oobi: payload.schema_oobi });
  yield* deliver(l.runtime, member, agent.eid, [introduce]);
  for (const other of groupSigningMembers(l.hby, hab.pre)) {
    if (other !== member) {
      yield* deliver(l.runtime, member, other, [...keyState(l.hby, endpoint.pre), introduce]);
    }
  }
  const credential = issuedCredential(net, work, hab, payload);
  // Kept in memory so a poll that runs before keri-ts shows the Grant never proposes a second.
  work.grant = (yield* proposeGroupIssuance(l.ops.issuance, {
    credential,
    options: { recipient: payload.holder, message: "" },
  })).grant;
  work.step = "issuance";
  return "wait";
}

/**
 * The operation's step for what keri-ts reads of the issuance. An expired one still names the phase
 * it stopped in, which stays in `exchange`: the operation's step is `expired`.
 */
function stepOf(status: ReturnType<typeof summary>): string {
  if (status.state === "expired") return status.state;
  return status.phase ?? status.state;
}

/**
 * One look at the issuance: approve what its round asks the service signer to sign, then read where
 * it is. The account asked for this issuance and the agent proposed its Grant, which is the consent
 * the approval policy needs (round-approval.ts). Nothing is signed once the operation's deadline
 * has passed, since the operation then fails.
 */
function* followIssuance(net: Net, work: Work, consented: ConsentedGrant): Operation<Step> {
  const issuance = net.lane.ops.issuance;
  let read = issuanceStatus(issuance, consented.grant);
  if ("deadline" in read && read.deadline) work.deadline = microsDate(read.deadline);
  let refused: RoundRefusal | undefined;
  const isInTime = net.clock.now() < work.deadline;
  if (read.state === "active" && read.needs === "approval" && isInTime) {
    refused = yield* inTurn(net.rootTurn, () => approveConsentedRound(issuance, consented));
    read = issuanceStatus(issuance, consented.grant);
  }
  if (read.state === "active") {
    work.awaited = waitOf(read.phase);
    noteRefusal(work, refused ?? refusedProposal(issuance, consented));
  }
  const status = summary(read);
  work.step = stepOf(status);
  if (read.state === "expired") {
    work.expiredPhase = expiredWait(read.phase, work.awaited);
    throw new PermanentError(expiredReason(work.expiredPhase));
  }
  const ended = status.state !== "active" && status.state !== "done";
  if (ended) throw new PermanentError(`Issuance ${status.state}: ${status.reason}`);
  return status.state === "done" ? "next" : "wait";
}

/**
 * Record a proposal of the round that keri-ts refuses to sign on the operation: in its outcome, and
 * as its last error while it waits. The operation goes on: a proposal made again may be signed.
 */
export function noteRefusal(work: Work, refusal: RoundRefusal | undefined): void {
  if (work.refusal && !refusal) work.lastError = null;
  work.refusal = refusal;
  if (!refusal) return;
  const { kind, reason } = refusal;
  work.lastError = `The account's agent did not sign the issuance's ${kind}: ${reason}`;
}

/**
 * Whether the account signed the registry update that issues the credential. It takes effect
 * whatever the operation says, so from then on no deadline of the operation fails it; keri-ts ends
 * one that is never anchored.
 */
function isUpdateSigned(net: Net, regid: string, { grant, group }: ConsentedGrant): boolean {
  const { acdc, ops } = net.lane;
  if (acdc.store.headEvent(regid)?.ilk === "bup") return true;
  return groupRoundProposals(ops.issuance, { grant, group })
    .some(({ kind, approved }) => kind === "bup" && approved);
}

/**
 * What an issuance's keystore says so far, whatever stage it is in: its registry, the credential
 * and Grant it made, and the issuance's status, whether no deadline fails it any more (the
 * credential is issued, or its update is signed), and keri-ts's own phase of the issuance, which is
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
  const credential = issuedCredential(net, work, hab, payload);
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
    settled: status.state === "done" ||
      isUpdateSigned(net, registry.regk, { grant, group: hab.pre }),
    step: stepOf(status),
    ...(status.deadline ? { deadline: microsDate(status.deadline) } : {}),
  };
}
