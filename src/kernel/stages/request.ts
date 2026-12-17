/**
 * The steps of a verifier's request: ask a holder for a presentation, follow the exchange,
 * and decide the credential's state from the issuer's registry evidence. Each step is
 * one look at the keystore that either passes the item on or says it waits; the stages in
 * `service-network.ts` run them and keep an item that waits at the back of their queue.
 *
 * ```
 * applies     learn the holder, introduce the account, ask with an Apply
 * exchanges   the holder's Offer, the verifier's Agree, the holder's Grant
 * verdicts    read the registry, ask the holder to Unblind, decide, record, Admit
 * ```
 *
 * Nothing durable says which step an item is in: each finds its own effect in the keystore (the
 * Apply and Agree in `exns` or the `epse` escrow, the Grant retained by keri-ts, the Admit). The
 * one thing the keystore cannot say is the verifier's decision: it is reported (written to the
 * role's `reports`, in a Unit of Work, before anything is Admitted) and restored from there when
 * the item is taken in again, so a restart never decides a presentation twice. From the Apply on,
 * the operation's deadline is the exchange's KRAM deadline as keri-ts computes it, and the request
 * fails when keri-ts ends the exchange first.
 */
import { SerderACDC, Vrsn_2_0 } from "cesr";
import type { Operation } from "effection";
import {
  envelopeFromFrame,
  type Hab,
  localGroupMember,
  presentationStatus,
  proposeGroupAdmit,
  proposeGroupNegotiation,
  type RegistryDisclosure,
  requestUnblind,
  sendCompletedGroupIpex,
  storedExchangeWire,
  timestampMicros,
  unblindingStatus,
} from "keri-ts/runtime";
import { bytesToBase64 } from "../../keri/bytes.ts";
import { type RegistryRead, retainOpenings } from "../../keri/credential-state.ts";
import { evidencedState, issuerEvidence, refusalReason } from "../credentials.ts";
import {
  PermanentError,
  type PresentedResult,
  type RequestOutcome,
  type RequestPayload,
} from "../operations.ts";
import { deliver, introduction } from "../keri.ts";
import { exchange, type Lane, microsDate } from "../lane.ts";
import { refuseUnreachable, rootHab } from "./anchor.ts";
import { holderLearned, pinSchema } from "./issue.ts";
import type { Net, Step, Work } from "./work.ts";

/** The credential-state labels an Unblind may open; "" is an update with no state. */
const UNBLIND_STATES = ["issued", "revoked", ""];

/**
 * How many times a presentation reads an observer that gives no evidence, with one pause between
 * reads. Each read timing out, the wait is at most 3 x 4 s + 2 x 250 ms = 12.5 s: within the
 * observer's own maximum observation age (15 s), within which a healthy observer has pulled.
 */
export const OBSERVE_ATTEMPTS = 3;

const payloadOf = (work: Work) => work.item.payload as RequestPayload;

/** The Apply this request asked the holder with, if keri-ts holds it, accepted or escrowed. */
function findApply(l: Lane, hab: Hab, payload: RequestPayload): string | undefined {
  return exchange(
    l,
    hab.pre,
    "/ipex/apply",
    (s) =>
      s.sad!.ri === payload.holder &&
      (s.sad!.a as { request?: string }).request === payload.request_id,
    true,
  );
}

/** The exchange's KRAM deadline as keri-ts computes it from the accepted Apply, if it is. */
function applyDeadline(l: Lane, apply: string): string | undefined {
  const accepted = l.hby.db.exns.get([apply]);
  return (accepted && l.runtime.exc.exchangeDeadline(accepted)) || undefined;
}

/**
 * The first step: learn the holder group's current KEL and its route from its OOBI, and the
 * holder's agent from its controller OOBI, then deliver the account's introduction to that agent
 * (the root's KEL, the agent identifier's KEL and location, and the root's `agent` end role), so
 * the holder's agent forwards the holder edge's answers to the account. Both OOBIs are resolved
 * afresh on every run: without the holder's current KEL the agent escrows the group's end-role
 * reply and cannot send to it. Then ask the holder group for a presentation of the schema,
 * carrying the request id (a rerun finds the Apply and never makes a second), and pass the item
 * on once keri-ts has accepted the Apply and so its lifetime. Before anything is made or sent, an
 * account whose root has a member its agent cannot reach is refused.
 */
export function* requestApply(net: Net, work: Work): Operation<Step> {
  const l = net.lane;
  const payload = payloadOf(work);
  const hab = rootHab(net, payload.root);
  refuseUnreachable(net, hab, payload.members);
  if (!work.met) {
    if (holderLearned(net, work, payload) === "wait") return "wait";
    const member = localGroupMember(l.hby, hab.pre).pre!;
    if (!l.runtime.postman.canReach(member, payload.holder)) {
      throw new PermanentError("Unknown recipient: no route to the holder");
    }
    work.step = "delivering";
    yield* deliver(
      l.runtime,
      member,
      payload.agent.aid,
      introduction(l.hby, hab, net.agent.endpoint),
    );
    // So the presentation does not escrow on a schema the tenant pinned after this agent opened.
    pinSchema(net, payload);
    work.met = true;
  }
  if (!work.apply) {
    const found = findApply(l, hab, payload);
    if (found) {
      // A rerun found the Apply a run before it made: that run may have died before it was sent.
      const answered = exchange(l, payload.holder, "/ipex/offer", (s) => s.sad!.p === found);
      if (!answered) yield* redeliver(net, hab, found);
      work.apply = found;
    } else {
      work.apply = (yield* proposeGroupNegotiation(l.ops.presentation.deps, l.ops.groupIpex, {
        verb: "apply",
        hab,
        options: {
          message: "",
          recipient: payload.holder,
          plan: [[payload.schema, "/", []]],
          attrs: { request: payload.request_id },
        },
      })).said;
    }
  }
  // An Apply keri-ts has not accepted yet has no lifetime: look again.
  return applyDeadline(l, work.apply) ? "next" : "wait";
}

/**
 * Fail the request once keri-ts has ended its exchange. `said` is the verifier's latest message,
 * the one the holder has yet to answer; keri-ts reads it `expired` past the exchange's KRAM
 * deadline, and gives the reason. The deadline keri-ts computed at the Apply stands in once the
 * message is answered or its KRAM record is pruned, compared as keri-ts compares it, on the
 * runtime's clock. That is deliberate, not the role's `Clock`: this check mirrors keri-ts's own
 * expiry, so it must agree with it. The operation's deadline on the role's `Clock` (the same
 * instant, reported at the Apply) is enforced separately by every attempt.
 */
function requestOpen(l: Lane, deadline: string, said: string): void {
  const status = presentationStatus(l.ops.presentation, said);
  if (status.state === "expired") throw new PermanentError(`Request expired: ${status.reason}`);
  if (BigInt(l.runtime.clock.now()) * 1000n >= timestampMicros(deadline)!) {
    throw new PermanentError(`Request expired: the exchange reached its KRAM deadline ${deadline}`);
  }
}

/** One wait on the holder's answer to `said`, while the exchange is open. */
function awaitHolder(net: Net, work: Work, said: string, deadline: string): Step {
  requestOpen(net.lane, deadline, said);
  const status = presentationStatus(net.lane.ops.presentation, said);
  work.step = "phase" in status ? status.phase : status.state;
  return "wait";
}

/**
 * The second step: once the holder's Offer answering the Apply is accepted, agree to it (a rerun
 * finds the Agree and never makes a second), then wait for the holder's Grant answering the Agree.
 * keri-ts 2.2.0 records no `erpy` answer pointer for an exchange answered by a group's Grant, so
 * the answer is found by its prior. A Grant presenting a state older than the registry head this
 * host knows waits in escrow until the Unblind brings its proofs current.
 */
export function* requestExchange(net: Net, work: Work): Operation<Step> {
  const l = net.lane;
  const payload = payloadOf(work);
  const hab = rootHab(net, payload.root);
  const apply = work.apply ?? findApply(l, hab, payload);
  const deadline = apply && applyDeadline(l, apply);
  if (!apply || !deadline) throw new Error("The Apply has no accepted exchange lifetime yet");
  const offer = exchange(l, payload.holder, "/ipex/offer", (s) => s.sad!.p === apply);
  if (!offer || !l.runtime.exc.complete(offer)) return awaitHolder(net, work, apply, deadline);
  let agree = work.agree;
  if (!agree) {
    agree = exchange(l, hab.pre, "/ipex/agree", (s) => s.sad!.p === offer, true);
    // Found by a rerun, not made by this run: it may have died before the Agree was sent.
    if (agree && !presentedGrant(l, payload, agree)) yield* redeliver(net, hab, agree);
  }
  if (!agree) {
    // An Agree dated past the deadline would be refused, by this agent's own KRAM first.
    requestOpen(l, deadline, apply);
    agree = (yield* proposeGroupNegotiation(l.ops.presentation.deps, l.ops.groupIpex, {
      verb: "agree",
      hab,
      priorSaid: offer,
      message: "",
    })).said;
  }
  work.agree = agree;
  return presentedGrant(l, payload, agree) ? "next" : awaitHolder(net, work, agree, deadline);
}

/** The holder's Grant answering `agree`, once keri-ts retains it. */
function presentedGrant(l: Lane, payload: RequestPayload, agree: string): string | undefined {
  const grant = exchange(l, payload.holder, "/ipex/grant", (s) => s.sad!.p === agree, true);
  return grant && l.runtime.exc.retainedInput(grant) ? grant : undefined;
}

/**
 * Whether the holder answered the Unblind of a live presentation Grant, or null while it may still
 * answer: request it as the group's own member S (the proposer the group's latest event elects)
 * once, then read it on each look. Done, keri-ts has verified the holder's openings and added them
 * to the Grant's accepted proofs ({@link grantOpenings}). keri-ts ends the Unblind at the Grant's
 * KRAM deadline (the request's); a holder that has not answered by then, or a Grant that is no
 * longer live, answers false. A rerun after a restart requests it again.
 */
function unblind(l: Lane, hab: Hab, grant: string): boolean | null {
  const unblinding = l.ops.unblinding, role = "requester" as const;
  if (!unblinding.liveOf(grant, role) && !unblinding.settledOf(grant, role)) {
    try {
      requestUnblind(unblinding, grant, {
        states: UNBLIND_STATES,
        proposer: localGroupMember(l.hby, hab.pre).pre!,
      });
    } catch {
      return false; // A Grant past its deadline or no longer live cannot be unblinded.
    }
  }
  const status = unblindingStatus(unblinding, grant, { role });
  if (status.state === "active") return null;
  return status.state === "done";
}

/** The openings the Grant's accepted proofs carry: the holder's own and its Unblind answer's. */
function grantOpenings(l: Lane, grant: string): RegistryDisclosure[] {
  const nests = l.runtime.exc.retainedInput(grant)?.nests ?? [];
  return nests.flatMap((nest) => {
    const { bsqs, bsss } = envelopeFromFrame(nest);
    return [...bsqs, ...bsss];
  });
}

/**
 * The third step. Without a decision yet: take the issuer's registry into this agent's store (its
 * own when this account issued the credential, otherwise the tenant's observer's, read up to
 * {@link OBSERVE_ATTEMPTS} times while it gives no evidence), ask the holder by Unblind to open
 * every update the Grant did not (the Unblind must come first: an Admit or Spurn closes the
 * presentation), and decide the state from that evidence and the openings this agent holds
 * ({@link evidencedState}). Only `issued` is admitted: `revoked`, `unknown` and `unavailable` are
 * recorded as failed with the state as the reason. The decision is reported before anything else
 * happens, and evidence that does not verify then fails the request with no state and never
 * `issued`. With a decision: Admit the credential when it reads `issued`, once. keri-ts refuses a
 * revoked one's Admit by design, and a Grant that answers an Agree cannot be Spurned
 * (ipex-building.ts:66), so the recorded result is the only answer to any other state.
 */
export function* requestDecide(net: Net, work: Work): Operation<Step> {
  if (work.decision) return "next";
  const l = net.lane;
  const payload = payloadOf(work);
  const hab = rootHab(net, payload.root);
  const grant = grantOf(l, hab, payload);
  if (!grant) throw new Error("The holder's Grant is not retained yet");
  const credential = l.runtime.exc.retainedInput(grant)!.nests?.[0]?.body;
  if (!(credential instanceof SerderACDC)) {
    throw new PermanentError("The Grant discloses no credential");
  }
  // The issuer's registry as the observer holds it is in this store before the Unblind is asked,
  // so the Unblind asks the holder to open every update past the ones it presented: a revocation
  // it was never sent among them. The holder derives each opening from its registry root.
  if (!work.evidence) {
    const evidence = yield* issuerEvidence(net.agent, net.registry.observer, credential);
    work.observations = (work.observations ?? 0) + 1;
    const mayRetry = evidence.kind === "unavailable" && work.observations < OBSERVE_ATTEMPTS;
    if (mayRetry) {
      work.step = "awaitingObserver";
      return "wait";
    }
    work.evidence = evidence;
  }
  const unblinded = unblind(l, hab, grant);
  if (unblinded === null) {
    work.step = "active";
    return "wait";
  }
  const disclosed = grantOpenings(l, grant);
  const read: RegistryRead = unblinded
    ? evidencedState(net.agent, credential, work.evidence, disclosed)
    : { state: "unavailable" };
  // Evidence that does not verify fails the request, recorded first: no state, never `issued`.
  const rejection = read.state === "rejected"
    ? `The credential's registry is rejected: ${read.reason}`
    : undefined;
  const state = read.state === "rejected" ? "unavailable" : read.state;
  // What it verified, kept in its own store: a later re-check reads the same state until the
  // registry's head moves past it.
  const verified = state === "issued" || state === "revoked";
  if (verified && work.evidence.kind === "observed") {
    retainOpenings(l.acdc.store, credential.regid!, disclosed);
  }
  const reason = rejection ?? refusalReason(credential, payload.schema, payload.holder, state);
  const presented = yield* storedExchangeWire(l.runtime.exc.retainedInput(grant)!);
  const result: PresentedResult = {
    status: reason ? "failed" : "verified",
    reason,
    credentialState: state,
    credential: credential.said!,
    issuer: credential.issuer!,
    schema: credential.schema as string,
    attributes: credential.sad!.a as Record<string, unknown>,
    grant,
    presented: bytesToBase64(presented),
  };
  work.decision = { result, ...(rejection ? { rejection } : {}) };
  return "next";
}

/**
 * The last step, run once the decision is kept. Evidence that did not verify fails the request.
 * An Admit accepts the credential, and a Grant that answers an Agree cannot be Spurned
 * (keri-ts ipex-building.js:42), so the only answer to a presentation that does not satisfy the
 * request is its recorded failed result: nothing is sent unless the result is `verified`, and the
 * exchange closes at its KRAM deadline. A verified one is Admitted once (a rerun finds the Admit),
 * and only while the exchange is still open and the decision is for this request's Grant: a
 * decision restored after the role was down past the deadline ends the request failed, its result
 * recorded as failed too. The item ends only after the Admit was sent: while it is not complete
 * the step waits, and a send that fails is tried again, so a restart finds the item open.
 */
export function* requestAdmit(net: Net, work: Work): Operation<Step> {
  const { decision } = work;
  if (!decision) throw new Error("The request has no decision to act on");
  if (decision.rejection) throw new PermanentError(decision.rejection);
  if (decision.result.status !== "verified") return "next";
  const l = net.lane;
  const payload = payloadOf(work);
  const hab = rootHab(net, payload.root);
  const grant = decision.result.grant;
  // An Admit keri-ts already holds is sent, never made again, whatever the clock says now.
  const admitted = admitOf(l, hab, grant);
  if (admitted) return yield* redeliver(net, hab, admitted);
  try {
    openForAdmit(net, work, hab, grant);
  } catch (error) {
    if (error instanceof PermanentError) {
      const reason = error.message;
      work.decision = {
        result: { ...decision.result, status: "failed", reason },
        rejection: reason,
      };
    }
    throw error;
  }
  try {
    yield* proposeGroupAdmit(l.ops.groupIpex, { hab, grant, message: "" });
  } catch (error) {
    work.admitError = (error as Error).message;
    return "next";
  }
  // The item ends once the Admit is complete and sent: the next look finds it.
  return "wait";
}

/**
 * Whether a decision may still be acted on: the Grant it names answers this request's Agree, the
 * exchange is open as keri-ts reads it, and neither the exchange's deadline nor the item's has
 * passed on the role's clock. Throws a {@link PermanentError} otherwise.
 */
function openForAdmit(net: Net, work: Work, hab: Hab, grant: string): void {
  const l = net.lane;
  const payload = payloadOf(work);
  const apply = work.apply ?? findApply(l, hab, payload);
  const agree = apply && (work.agree ?? agreeOf(l, hab, payload, apply));
  const answered = agree &&
    exchange(l, payload.holder, "/ipex/grant", (s) => s.sad!.p === agree, true);
  if (!agree || answered !== grant) {
    throw new PermanentError("The decision is not for the Grant that answers this request's Agree");
  }
  const kram = applyDeadline(l, apply);
  if (kram) {
    requestOpen(l, kram, agree);
    work.deadline = microsDate(kram);
  }
  if (net.clock.now() >= work.deadline) {
    throw new PermanentError(`Request expired: the deadline ${work.deadline.toISOString()} passed`);
  }
}

/**
 * Send an exchange this agent's keystore holds accepted and complete, as keri-ts sends a completed
 * group message: the stored message with its attachments, from the elected lead, never authored
 * again, and returns once the delivery has an outcome. The receiver takes a message it holds by its
 * SAID, so a repeat, or the same send keri-ts's own delivery makes, is harmless. `wait` while the
 * exchange is not complete; `next` once it is sent, or when another member is its lead. A failed
 * send throws. No Unit of Work is open: the send waits on the network.
 */
function* redeliver(net: Net, hab: Hab, said: string): Operation<Step> {
  const l = net.lane;
  const stored = l.hby.db.exns.get([said]);
  if (!stored || !l.runtime.exc.complete(said)) return "wait";
  if (!l.runtime.exc.lead(hab, said)) return "next";
  yield* sendCompletedGroupIpex(
    l.hby,
    l.runtime.postman,
    null,
    hab,
    stored,
    Vrsn_2_0,
    l.acdc.store,
    l.runtime.exc,
  );
  return "next";
}

const admitOf = (l: Lane, hab: Hab, grant: string) =>
  exchange(l, hab.pre, "/ipex/admit", (s) => s.sad!.p === grant, true);

/** The most of a credential's attributes a report carries. */
export const REPORTED_ATTRIBUTES_BYTES = 8 * 1024;
/** The most of the presented Grant a report carries. */
export const REPORTED_PRESENTED_BYTES = 32 * 1024;

/**
 * The summary of `result` a report carries: the whole of it unless the attributes or the
 * presented Grant are large, which are left out so the report stays well under the internal body
 * limit. The whole result stays in the role's `decisions`.
 */
export function reportedResult(result: PresentedResult): PresentedResult {
  const smallAttributes = JSON.stringify(result.attributes).length <= REPORTED_ATTRIBUTES_BYTES;
  const smallGrant = result.presented.length <= REPORTED_PRESENTED_BYTES;
  return {
    ...result,
    attributes: smallAttributes ? result.attributes : {},
    presented: smallGrant ? result.presented : "",
  };
}

/** The Agree this account made to the holder's Offer, if keri-ts holds it. */
function agreeOf(l: Lane, hab: Hab, payload: RequestPayload, apply: string): string | undefined {
  const offer = exchange(l, payload.holder, "/ipex/offer", (s) => s.sad!.p === apply);
  return offer && exchange(l, hab.pre, "/ipex/agree", (s) => s.sad!.p === offer, true);
}

/** The holder's retained Grant of this request, found from its Apply. */
function grantOf(l: Lane, hab: Hab, payload: RequestPayload): string | undefined {
  const apply = findApply(l, hab, payload);
  const agree = apply && agreeOf(l, hab, payload, apply);
  return agree ? presentedGrant(l, payload, agree) : undefined;
}

/**
 * What a request's keystore and decision say so far, whatever step it is in: the exchange as keri-ts
 * holds it and, once decided, the Grant, the Admit and the decision itself. The decision is the
 * item's own memory, so it is part of every report the item writes from the moment it has one.
 */
export function requestEvidence(
  net: Net,
  work: Work,
): { outcome: RequestOutcome; settled: false; step?: string; deadline?: Date } {
  const { decision } = work;
  const decided: RequestOutcome = decision
    ? {
      result: reportedResult(decision.result),
      ...(decision.rejection ? { rejection: decision.rejection } : {}),
    }
    : {};
  try {
    const l = net.lane;
    const payload = payloadOf(work);
    const hab = l.hby.habs.get(payload.root);
    const apply = hab && (work.apply ?? findApply(l, hab, payload));
    if (!hab || !apply) return { outcome: decided, settled: false };
    const deadline = applyDeadline(l, apply);
    const outcome: RequestOutcome = {
      apply,
      ...(deadline ? { deadline } : {}),
    };
    const agree = work.agree ?? agreeOf(l, hab, payload, apply);
    if (agree) {
      outcome.offer = exchange(l, payload.holder, "/ipex/offer", (s) => s.sad!.p === apply);
      outcome.agree = agree;
    }
    if (decision) {
      outcome.grant = decision.result.grant;
      const admit = admitOf(l, hab, decision.result.grant);
      if (admit) outcome.admit = admit;
      if (work.admitError) outcome.admit_error = work.admitError;
    }
    return {
      outcome: { ...outcome, ...decided },
      settled: false,
      ...(decision ? { step: "presented" } : {}),
      ...(deadline ? { deadline: microsDate(deadline) } : {}),
    };
  } catch {
    return { outcome: decided, settled: false };
  }
}
