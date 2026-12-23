/**
 * The stages one account's ServiceAgent runs for its issuances and revocations: named
 * generator components over the role's durable inbox and bounded in-process connections. A
 * service-led enrollment's two stages, `introductions` and `authorings`, run beside them
 * (`agent-enroll.ts`), fed by the same `intake`.
 *
 * ```
 * inbox -> intake -> rootWrites -+-> publications -> exchanges -> finalPublications -> reports
 *                                +--------------------------------^
 * ```
 *
 * A verifier's request writes nothing to the root's history, so it does not wait in `rootWrites`:
 *
 * ```
 * inbox -> intake -> applies -> exchanges -> verdicts -> reports
 * ```
 *
 * `applies` meets the holder and asks it, `exchanges` follows the Offer, the Agree and the Grant,
 * and `verdicts` decides the state, reports the decision, Admits and ends the item.
 *
 * `intake` takes the account's open inbox items in accept order. `rootWrites` is strictly
 * head-of-line: an issuance's registry anchor, a revocation's anchor and a rotation of the root
 * (`agent-rotate.ts`) are the only writes to the root's history, so two operations of one account
 * write one after the other, and a rotation holds the head until the agent has adopted it. `publications`
 * sends the registry to the tenant's registrar, `exchanges` meets the holder and follows the
 * Grant, and `finalPublications` publishes what the credential's issuing or revocation anchored,
 * then ends the item. An item that waits on remote evidence is parked at the back of its stage
 * with a not-before time kept in memory; none holds a Unit of Work while it waits.
 *
 * Nothing durable says which stage an item is in. Every step reads its keystore and finds its
 * own effect done after a crash (the registry by name, the anchor it authored, the Grant in `exns`
 * or `epse`), so a restart feeds every open item from `intake` and each passes the stages that
 * have nothing left to do. Keystore writes come first, then the role's database; a stage opens a
 * Unit of Work only after its I/O, and ends an item in the same one that writes its outcome.
 */
import { call, type Operation, scoped, sleep, spawn, suspend } from "effection";
import {
  type Connection,
  connection,
  type Inlet,
  type Outlet,
} from "../../core/flow/connection.ts";
import type { Wake } from "../../core/flow/wake.ts";
import type { InboxItem } from "../../core/ports/inbox.ts";
import { Requeue } from "../../core/flow/requeue.ts";
import type { ReportBody } from "../../core/ports/gateway-reports.ts";
import { commit, readView, unitOfWork } from "../../core/ports/unit-of-work.ts";
import { type IssueOutcome, PermanentError, REQUEST_EXPIRED } from "../operations.ts";
import { expiredReason } from "../../keri/issuance-expiry.ts";
import { authorings, type EnrollWork, enrollWorkOf, introductions } from "./agent-enroll.ts";
import { CAPACITY, POLL_MS, startDown, storeDown } from "./item.ts";
import { holderGrant, issuanceRegistry, issueEvidence, registryAnchor } from "./issue.ts";
import { publishRegistry } from "./publication.ts";
import { anchorPending } from "./anchor.ts";
import { rotationStep } from "./agent-rotate.ts";
import { revocationAnchor, revokedRegistry, revokeEvidence } from "./revoke.ts";
import {
  requestAdmit,
  requestApply,
  requestDecide,
  requestEvidence,
  requestExchange,
} from "./request.ts";
import { type Net, type Publication, type Step, type Work, workOf } from "./work.ts";
import { putIfChanged } from "../../core/app/role-reports.ts";
import { errorText } from "../../core/error-text.ts";

/** The pause before a publication that never fails is sent again. */
const REPUBLISH_MS = 1000;

/** What an item's keystore says about it: its outcome so far, and whether only a publication remains. */
interface Evidence {
  outcome: object;
  settled: boolean;
  /** The step a finished item shows, when the keystore has a better one than the stage's. */
  step?: string;
  /** The exchange's KRAM deadline once keri-ts reports it: it replaces the operation's. */
  deadline?: Date;
}

/**
 * The item's evidence: what its keystore holds, and what this run noted of an issuance that the
 * keystore does not say, what it waited for when it expired and what keri-ts refused to sign.
 */
function evidenceOf(net: Net, work: Work): Evidence {
  const evidence = keystoreEvidence(net, work);
  const noted: IssueOutcome = {
    ...(work.expiredPhase ? { expired_phase: work.expiredPhase } : {}),
    ...(work.refusal ? { refusal: work.refusal } : {}),
  };
  return { ...evidence, outcome: { ...evidence.outcome, ...noted } };
}

/** One `switch` on the kind: the evidence each staged kind leaves in the keystore. */
function keystoreEvidence(net: Net, work: Work): Evidence {
  try {
    switch (work.item.kind) {
      case "issue":
        return issueEvidence(net, work);
      case "revoke":
        return revokeEvidence(net, work);
      case "request":
        return requestEvidence(net, work);
      case "rotate":
        // Once custody committed to countersign, the agent keeps the head of `rootWrites` until it
        // has adopted the rotation, however late.
        return { outcome: {}, settled: work.rotation?.settled === true };
      default:
        return { outcome: {}, settled: false };
    }
  } catch {
    return { outcome: {}, settled: false };
  }
}

/** The account and item a store failure is reported against. */
const whoOf = (work: Work) => `account ${work.item.account}, item ${work.item.operation}`;

/**
 * Write the item's whole state as its report, unless the last report written says the same, in
 * the role's own Unit of Work and after the keystore was read.
 */
export function* report(net: Net, work: Work): Operation<void> {
  const { outcome, settled, deadline } = evidenceOf(net, work);
  // The exchange's KRAM deadline is reported as soon as the Grant is out, so the gateway's
  // deadline stage never fails an issuance whose Grant is live.
  if (deadline) work.deadline = work.exchangeDeadline = deadline;
  const moved = work.deadline.getTime() !== work.item.deadline.getTime();
  const body: ReportBody = {
    type: "progress",
    tenant: work.item.tenant,
    ...(work.step === null ? {} : { step: work.step }),
    ...(work.lastError === null ? {} : { lastError: work.lastError }),
    ...(moved ? { deadline: work.deadline.toISOString() } : {}),
    ...(settled || work.heldPending ? { settled: true } : {}),
    ...(Object.keys(outcome).length > 0 ? { outcome } : {}),
  };
  const { operation, account } = work.item;
  const down = startDown();
  for (let tries = 1;; tries++) {
    try {
      yield* scoped(function* () {
        const s = yield* unitOfWork(net.db);
        // The whole decision first, in the Unit of Work that reports its summary: a restart
        // finds it here, and a report too large to send cannot lose it.
        if (work.decision && !work.decisionKept) {
          yield* call(() => s.decisions.put(operation, account, work.decision!));
        }
        yield* putIfChanged(
          s,
          { subject: operation, account, body, terminal: false },
          net.clock.now(),
        );
        yield* commit(s);
      });
      if (work.decision) work.decisionKept = true;
      return;
    } catch (error) {
      yield* storeDown(whoOf(work), "writing a report", error, tries, down);
    }
  }
}

/** The outcome report of an item that went through every stage. */
function doneBody(net: Net, work: Work): ReportBody {
  const { outcome, step = work.step } = evidenceOf(net, work);
  const shown = step === null ? {} : { step };
  return {
    type: "outcome",
    tenant: work.item.tenant,
    status: "done",
    outcome,
    ...shown,
  } as ReportBody;
}

/** How an item ends. */
type End = { status: "done" } | { status: "failed"; reason: string };

/**
 * End the item: its outcome report and the end of its inbox item in one Unit of Work. The
 * first terminal report written wins, so a report written twice after a crash is one.
 */
function* finish(net: Net, work: Work, end: End): Operation<void> {
  const { operation, account, tenant } = work.item;
  const body: ReportBody = end.status === "failed"
    ? {
      type: "outcome",
      tenant,
      status: "failed",
      reason: end.reason,
      ...(work.step === null ? {} : { step: work.step }),
      ...(Object.keys(evidenceOf(net, work).outcome).length > 0
        ? { outcome: evidenceOf(net, work).outcome }
        : {}),
    }
    : doneBody(net, work);
  const down = startDown();
  for (let tries = 1;; tries++) {
    try {
      yield* scoped(function* () {
        const s = yield* unitOfWork(net.db);
        yield* call(() => s.inbox.end(operation, net.clock.now()));
        yield* call(() => s.decisions.drop(operation));
        yield* putIfChanged(
          s,
          { subject: operation, account, body, terminal: true },
          net.clock.now(),
        );
        yield* commit(s);
      });
      break;
    } catch (error) {
      yield* storeDown(whoOf(work), "ending an item", error, tries, down);
    }
  }
  net.inFlight.delete(operation);
  if (end.status === "failed") {
    console.error(`kernel ${work.item.kind} ${operation} failed: ${end.reason}`);
  }
}

/** Whether the item is still open in the inbox: the gateway's `ended` answer ends it there. */
function* stillOpen(net: Net, work: Work): Operation<boolean> {
  const down = startDown();
  for (let tries = 1;; tries++) {
    try {
      return yield* scoped(function* () {
        const q = yield* readView(net.db);
        const held = yield* call(() => q.inbox.get(work.item.operation));
        return held !== undefined && held.endedAt === null;
      });
    } catch (error) {
      yield* storeDown(whoOf(work), "reading the inbox", error, tries, down);
    }
  }
}

/**
 * Run one step of `work` under the failure policy: an item the gateway ended is dropped, one past
 * its deadline on this role's clock fails unless its credential is already issued or revoked, a
 * `PermanentError` fails it at once, and any other throw is kept as its last error and the item
 * waits. `gone` is an item that ended (or was dropped) and goes no further.
 */
export function* attempt(net: Net, work: Work, step: Operation<Step>): Operation<Step | "gone"> {
  const { operation } = work.item;
  if (!(yield* stillOpen(net, work))) {
    net.inFlight.delete(operation);
    return "gone";
  }
  const lapsed = () => {
    const evidence = evidenceOf(net, work);
    if (evidence.deadline) work.deadline = work.exchangeDeadline = evidence.deadline;
    if (work.heldPending) work.heldPending = anchorPending(net, work);
    return !evidence.settled && !work.heldPending && net.clock.now() >= work.deadline;
  };
  // An item that was throwing when its deadline passed says why it could not go on.
  const gaveUp = () =>
    `Gave up: the deadline ${work.deadline.toISOString()} passed` +
    (work.lastError === null ? "" : `: ${work.lastError}`);
  // Once the Grant exists keri-ts ends the exchange at its own KRAM deadline and says why, which
  // the step reports; before it, the item's deadline decides.
  // A request that decided has only its Admit left, whatever the clock says. One that asked is
  // read by keri-ts first, which says why it expired; the clock only ends one that still waits.
  const asked = work.apply !== undefined && work.decision === undefined;
  const offered = work.grant !== undefined; // only an issuance proposes a Grant
  const owned = work.grant !== undefined || work.decision !== undefined || asked;
  if (!owned && lapsed()) return yield* fail(net, work, gaveUp());
  try {
    const result = yield* step;
    if (result === "next") work.lastError = null;
    if (result === "wait" && (asked || offered) && lapsed()) {
      return yield* fail(net, work, expired(work, asked, offered) ?? gaveUp());
    }
    return result;
  } catch (error) {
    const message = errorText(error);
    if (error instanceof PermanentError) return yield* fail(net, work, message);
    work.lastError = message;
    if (lapsed()) return yield* fail(net, work, expired(work, asked, offered) ?? gaveUp());
    console.error(`kernel ${work.item.kind} stage threw`, operation, message);
    return "wait";
  }
}

/**
 * The expired reason of an offer (`offered`: the issuance's Grant is out) or a request that `asked`
 * and has not decided, once the clock passed the exchange's own KRAM deadline: at that moment
 * keri-ts may refuse the agent's own message with KRAM's lifetime reason, or read the exchange
 * live for one more look, before it reads it `expired`, and the operation must end with the same
 * reason either way, so an issuance's names what it waited for at the last look. Undefined while
 * keri-ts has reported no exchange deadline.
 */
function expired(work: Work, asked: boolean, offered: boolean): string | undefined {
  if (!work.exchangeDeadline) return;
  if (offered) {
    work.step = "expired";
    work.expiredPhase = work.awaited;
    return expiredReason(work.awaited);
  }
  if (asked) return REQUEST_EXPIRED;
}

/**
 * End the item `failed`, unless an anchor of its own may still take effect: a pending root event
 * the edge signs later is accepted whatever the operation says, and a failed issuance or
 * revocation would then take effect silently. Such an item stays open and reports itself
 * `settled` with the reason as its last error and `anchorPending` as its step, so neither this
 * role nor the gateway's deadline stage ends it; what an operator reads is an open operation
 * whose `step` is `anchorPending`, until the anchor is accepted or the root's pending event is
 * cleared.
 */
function* fail(net: Net, work: Work, reason: string): Operation<Step | "gone"> {
  if (anchorPending(net, work)) {
    work.heldPending = true;
    work.step = "anchorPending";
    work.lastError = reason;
    return "wait";
  }
  yield* finish(net, work, { status: "failed", reason });
  return "gone";
}

/**
 * Take the account's open inbox items in accept order, each once, with one `switch` on the kind:
 * an enrollment into `introductions`, a request into `applies`, any other kind (an issuance, a revocation, a rotation) into `rootWrites`. A request that decided before a restart gets its decision back
 * from its own report and goes on to `verdicts`. It reads again whenever `wake` says a request was accepted.
 */
function* intake(
  net: Net,
  wake: Wake,
  rootWrites: Outlet<Work>,
  requests: Outlet<Work>,
  decided: Outlet<Work>,
  enrollments: Outlet<EnrollWork>,
): Operation<never> {
  const { account } = net.agent;
  while (true) {
    const open = yield* openItems(net, account);
    for (const item of open) {
      if (net.inFlight.has(item.operation)) continue;
      net.inFlight.add(item.operation);
      switch (item.kind) {
        case "enroll":
          yield* enrollments.send(enrollWorkOf(item));
          break;
        case "request": {
          const work = workOf(item);
          yield* restoreDecision(net, work);
          // keri-ts keeps a retained Grant in memory, so a request that decided before a restart
          // has nothing left to learn from the exchange: it goes on to its Admit.
          yield* (work.decision ? decided : requests).send(work);
          break;
        }
        default:
          yield* rootWrites.send(workOf(item));
      }
    }
    yield* wake.wait();
  }
}

/**
 * Give a request the decision the role kept for it: one made before a restart is never made
 * again.
 */
function* restoreDecision(net: Net, work: Work): Operation<void> {
  const down = startDown();
  for (let tries = 1;; tries++) {
    try {
      const held = yield* scoped(function* () {
        const q = yield* readView(net.db);
        return yield* call(() => q.decisions.get(work.item.operation));
      });
      work.decision = held;
      work.decisionKept = held !== undefined;
      return;
    } catch (error) {
      yield* storeDown(whoOf(work), "reading the item's decision", error, tries, down);
    }
  }
}

/** The account's open inbox items, oldest first; the read is tried again while the store is down. */
function* openItems(net: Net, account: string): Operation<InboxItem[]> {
  const down = startDown();
  for (let tries = 1;; tries++) {
    try {
      return yield* scoped(function* () {
        const q = yield* readView(net.db);
        return yield* call(() => q.inbox.openFor(account));
      });
    } catch (error) {
      yield* storeDown(`account ${account}`, "reading the inbox", error, tries, down);
    }
  }
}

/**
 * Strictly head-of-line: an item stays here, polled, until its anchor is accepted or it fails,
 * and the next item waits behind it. An item whose root writes are already done passes at once.
 */
function* rootWrites(
  net: Net,
  inlet: Inlet<Work>,
  issuances: Outlet<Publication>,
  revocations: Outlet<Publication>,
): Operation<never> {
  while (true) {
    const work = yield* inlet.receive();
    let result: Step | "gone";
    do {
      switch (work.item.kind) {
        case "issue":
          result = yield* attempt(net, work, registryAnchor(net, work));
          break;
        case "revoke":
          result = yield* attempt(net, work, revocationAnchor(net, work));
          break;
        case "rotate":
          result = yield* attempt(net, work, rotationStep(net, work));
          break;
        default:
          yield* finish(net, work, {
            status: "failed",
            reason: `The agent runs no ${work.item.kind} operation`,
          });
          result = "gone";
      }
      if (result !== "wait") break;
      yield* report(net, work);
      yield* sleep(POLL_MS);
    } while (true);
    if (result === "gone") continue;
    yield* report(net, work);
    if (work.item.kind === "rotate") {
      yield* finish(net, work, { status: "done" });
      continue;
    }
    if (work.item.kind === "issue") {
      const regid = issuanceRegistry(net, work)!.regk!;
      yield* issuances.send({ work, regid, publication: "issuance" });
    } else {
      const regid = revokedRegistry(net, work)!.regk!;
      yield* revocations.send({ work, regid, publication: "revocation" });
    }
  }
}

/**
 * Publish registries to the tenant's registrar. An item the registrar has not accepted goes to the
 * back with a delay. With `onward` the item continues there (an issuance's registry, before
 * anything goes to the holder); without it the publication was the last step and the item ends.
 */
function* publications(
  net: Net,
  inlet: Inlet<Publication>,
  onward?: Outlet<Work>,
): Operation<never> {
  const waiting = new Requeue<Publication>();
  while (true) {
    const job = yield* waiting.next(inlet);
    const { work } = job;
    const { settled } = evidenceOf(net, work);
    const publish = publishRegistry(net, work, job.regid, job.publication, settled);
    const result = yield* attempt(net, work, publish);
    if (result === "gone") continue;
    yield* report(net, work);
    if (result === "wait") {
      waiting.park(job, job.publication === "issuance" ? POLL_MS : REPUBLISH_MS);
    } else if (onward) {
      yield* onward.send(work);
    } else {
      yield* finish(net, work, { status: "done" });
    }
  }
}

/** Meet the holder, author the Grant and follow it until the holder has done its part. */
function* exchanges(net: Net, inlet: Inlet<Work>, out: Outlet<Publication>): Operation<never> {
  const waiting = new Requeue<Work>();
  while (true) {
    const work = yield* waiting.next(inlet);
    const result = yield* attempt(net, work, holderGrant(net, work));
    if (result === "gone") continue;
    yield* report(net, work);
    if (result === "wait") {
      waiting.park(work, POLL_MS);
      continue;
    }
    // The exchange anchored the issued update: publish the registry again before it is done.
    const regid = issuanceRegistry(net, work)!.regk!;
    yield* out.send({ work, regid, publication: "issued" });
  }
}

/** Meet the holder and ask it for a presentation. */
function* applies(net: Net, inlet: Inlet<Work>, out: Outlet<Work>): Operation<never> {
  const waiting = new Requeue<Work>();
  while (true) {
    const work = yield* waiting.next(inlet);
    const result = yield* attempt(net, work, requestApply(net, work));
    if (result === "gone") continue;
    yield* report(net, work);
    if (result === "wait") waiting.park(work, POLL_MS);
    else yield* out.send(work);
  }
}

/** Follow the holder's Offer, agree to it and wait for its Grant. */
function* requestExchanges(net: Net, inlet: Inlet<Work>, out: Outlet<Work>): Operation<never> {
  const waiting = new Requeue<Work>();
  while (true) {
    const work = yield* waiting.next(inlet);
    const result = yield* attempt(net, work, requestExchange(net, work));
    if (result === "gone") continue;
    yield* report(net, work);
    if (result === "wait") waiting.park(work, POLL_MS);
    else yield* out.send(work);
  }
}

/**
 * Decide the presentation, report the decision before anything else, Admit a credential that
 * reads `issued` and end the item. Evidence that does not verify fails the item once its failed
 * result is reported.
 */
function* verdicts(net: Net, inlet: Inlet<Work>): Operation<never> {
  const waiting = new Requeue<Work>();
  while (true) {
    const work = yield* waiting.next(inlet);
    let result = yield* attempt(net, work, requestDecide(net, work));
    if (result === "gone") continue;
    yield* report(net, work);
    if (result === "next") {
      result = yield* attempt(net, work, requestAdmit(net, work));
      if (result === "gone") continue;
      yield* report(net, work);
    }
    if (result === "wait") waiting.park(work, POLL_MS);
    else yield* finish(net, work, { status: "done" });
  }
}

/** The connections between an Agent's stages. */
interface Wires {
  rootWrites: Connection<Work>;
  issuances: Connection<Publication>;
  exchanges: Connection<Work>;
  finals: Connection<Publication>;
  applies: Connection<Work>;
  requestExchanges: Connection<Work>;
  verdicts: Connection<Work>;
  enrollments: Connection<EnrollWork>;
  proposals: Connection<EnrollWork>;
}

/**
 * Run the stages of `net`'s Agent until its scope ends; `wake` tells `intake` a request was
 * accepted. The connections are bounded and acyclic, so a full one holds its sender, and a stage
 * that is behind holds the stages before it and, at the end, the HTTP answer to the gateway.
 */
export function* serviceNetwork(net: Net, wake: Wake): Operation<void> {
  const wires: Wires = {
    rootWrites: connection(CAPACITY),
    issuances: connection(CAPACITY),
    exchanges: connection(CAPACITY),
    finals: connection(CAPACITY),
    applies: connection(CAPACITY),
    requestExchanges: connection(CAPACITY),
    verdicts: connection(CAPACITY),
    enrollments: connection(CAPACITY),
    proposals: connection(CAPACITY),
  };
  yield* spawn(() =>
    intake(
      net,
      wake,
      wires.rootWrites.outlet,
      wires.applies.outlet,
      wires.verdicts.outlet,
      wires.enrollments.outlet,
    )
  );
  yield* spawn(() => introductions(net, wires.enrollments.inlet, wires.proposals.outlet));
  yield* spawn(() => authorings(net, wires.proposals.inlet));
  yield* spawn(() =>
    rootWrites(net, wires.rootWrites.inlet, wires.issuances.outlet, wires.finals.outlet)
  );
  yield* spawn(() => publications(net, wires.issuances.inlet, wires.exchanges.outlet));
  yield* spawn(() => exchanges(net, wires.exchanges.inlet, wires.finals.outlet));
  yield* spawn(() => publications(net, wires.finals.inlet));
  yield* spawn(() => applies(net, wires.applies.inlet, wires.requestExchanges.outlet));
  yield* spawn(() => requestExchanges(net, wires.requestExchanges.inlet, wires.verdicts.outlet));
  yield* spawn(() => verdicts(net, wires.verdicts.inlet));
  yield* suspend();
}
