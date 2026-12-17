/**
 * Reports: a role tells the gateway what its stages did, and the gateway ends what no role
 * ends.
 *
 * The gateway's side, {@link applyReport}, applies a report in one Unit of Work and only above the
 * highest `seq` it applied for that operation. An older or repeated report answers `stale` and an
 * ended operation `ended`, both written as nothing, so a report replayed by a restart, a
 * duplicate or a late one is a no-op. The first terminal report wins, because an ended operation
 * takes no other. {@link failExpired} is the deadline stage: it fails an open, unsettled
 * operation a grace past its deadline, so a role that is down leaves nothing open for good.
 *
 * {@link applyFact} is the gateway's side of the facts route: what a role reports about an account
 * that no operation owns (its agent was made; an edge named it its mailbox). The gateway records
 * a fact only after it has checked it against the signature and the account's own rows.
 *
 * The role's side, {@link sendPending}, is a stage over its `reports` table that needs no
 * keystore: it sends each pending report or fact with no Unit of Work open and writes the outcome
 * after.
 */
import { call, type Operation, scoped, sleep } from "effection";
import {
  type EnrollIntroduced,
  type EnrollOutcome,
  type EnrollPayload,
  type EnrollRecord,
  type EnrollRequest,
  type OperationKind,
  type OperationRecord,
  type PresentedResult,
  type RequestOutcome,
  type RequestPayload,
  type RotateOutcome,
} from "../../kernel/operations.ts";
import { canonical } from "../canonical.ts";
import { isLowercaseUuid } from "../ids.ts";
import type { Clock } from "../ports/clock.ts";
import {
  type FactBody,
  MAX_REPORTED_EDGES,
  type ReportAnswer,
  ReportBody,
  ReportedOutcome,
} from "../ports/gateway-reports.ts";
import type { ReportSlot, ReportUpdate } from "../ports/operations.ts";
import type { EnrollmentRoot, RotationView } from "../ports/gateway-reads.ts";
import type { DispatchRequest } from "../ports/role-dispatch.ts";
import { commit, readView, unitOfWork } from "../ports/unit-of-work.ts";
import type { StoredMember } from "../../kernel/members.ts";
import type { GatewayDatabase, Stores } from "../ports/gateway-stores.ts";

/** What makes the gateway refuse a report. */
export type ReportRefusal = "malformed" | "unknown" | "forbidden" | "conflict" | "premature";

/** A report the gateway does not take, with why; the HTTP adapter turns it into a status. */
export class ReportRefused extends Error {
  override name = "ReportRefused";
  constructor(readonly refusal: ReportRefusal, message: string) {
    super(message);
  }
}

/** The signed caller of a report: the slot that signed it and the tenant its signature covers. */
export interface ReportCaller {
  slot: string;
  tenant: string;
}

/** A report as it arrives: its `seq` and its body. */
export interface ReceivedReport {
  seq: number;
  body: ReportBody;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

const malformed = (message: string) => new ReportRefused("malformed", message);

/** Refuse `fields` of `value` other than `allowed`. */
function onlyFields(value: Record<string, unknown>, allowed: readonly string[]): void {
  if (Object.keys(value).some((field) => !allowed.includes(field))) {
    throw malformed("The report has an unknown field.");
  }
}

/**
 * The report in `body`, a signed request's exact bytes: `{seq, type, tenant, ...}`. Refuses what
 * is not a progress or an outcome report of the shape {@link ReportBody} states.
 */
export function parseReport(body: Uint8Array): ReceivedReport {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder().decode(body));
  } catch {
    throw malformed("The report is not JSON.");
  }
  if (!isObject(value)) throw malformed("The report is not an object.");
  const { seq, type, tenant, ...rest } = value;
  if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 1) {
    throw malformed("The report has no seq.");
  }
  if (typeof tenant !== "string" || tenant === "") throw malformed("The report names no tenant.");
  switch (type) {
    case "progress":
      return { seq, body: progressOf(tenant, rest) };
    case "proposal":
      return { seq, body: proposalOf(tenant, rest) };
    case "outcome":
      return { seq, body: outcomeOf(tenant, rest) };
    default:
      throw malformed("The report is of an unknown type.");
  }
}

/** The text fields of a verifier's decision. */
const RESULT_TEXT = ["credentialState", "credential", "issuer", "schema", "grant", "presented"];

/**
 * Refuse an outcome that is not an object, or whose verifier's decision (a request's `result`) is
 * not the shape the gateway records.
 */
function checkOutcome(outcome: unknown): void {
  if (!isObject(outcome)) throw malformed("The outcome is not an object.");
  const { result, service, group, rotation } = outcome;
  if (service !== undefined) checkIntroduced(service);
  if (rotation !== undefined) checkRotateOutcome(outcome);
  else if (group !== undefined) checkEnrollOutcome(outcome);
  if (result === undefined) return;
  const shaped = isObject(result) && ["verified", "failed"].includes(result.status as string) &&
    (result.reason === null || typeof result.reason === "string") &&
    isObject(result.attributes) && RESULT_TEXT.every((field) => typeof result[field] === "string");
  if (!shaped) throw malformed("The outcome's result is not a verifier's decision.");
}

const isText = (value: unknown): value is string => typeof value === "string" && value !== "";

/** Refuse a service signer's introduction that is not an AID and base64 text. */
function checkIntroduced(service: unknown): void {
  const shaped = isObject(service) && isText(service.aid) && isText(service.introduction);
  if (!shaped) throw malformed("The service introduction is not an AID and an introduction.");
}

/** The member roles an enrollment's members may name. */
const MEMBER_ROLES = ["edge", "service", "custodian"];

/**
 * Refuse an enrollment outcome that is not the root, its inception, its members in key order with
 * their introductions (text, or null for the edge) and, once joined, the root's KEL.
 */
function checkEnrollOutcome(outcome: Record<string, unknown>): void {
  const { group, inception, members, group_kel: kel } = outcome;
  const member = (value: unknown) =>
    isObject(value) && MEMBER_ROLES.includes(value.role as string) && isText(value.aid) &&
    (value.introduction === null || isText(value.introduction));
  const shaped = isText(group) && isText(inception) && Array.isArray(members) &&
    members.length > 0 && members.every(member) && (kel === undefined || isText(kel));
  if (!shaped) throw malformed("The outcome is not an enrollment's root and members.");
}

/**
 * Refuse a rotation outcome that is not the root, the SAID of its latest event and of the rotation
 * it must have, its members in key order, the custodian's introduction and the root's KEL.
 */
function checkRotateOutcome(outcome: Record<string, unknown>): void {
  const { group, prior, rotation, members, custodian, group_kel: kel } = outcome;
  const member = (value: unknown) =>
    isObject(value) && MEMBER_ROLES.includes(value.role as string) && isText(value.aid);
  const shaped = isText(group) && isText(prior) && isText(rotation) && Array.isArray(members) &&
    members.length > 0 && members.every(member) && isObject(custodian) && isText(custodian.aid) &&
    isText(custodian.introduction) && isText(kel);
  if (!shaped) throw malformed("The outcome is not a rotation's root and members.");
}

/** The proposal of a root's inception or rotation: its state so far, and the outcome that holds it. */
function proposalOf(tenant: string, rest: Record<string, unknown>): ReportBody {
  onlyFields(rest, ["step", "lastError", "settled", "outcome"]);
  const { step, lastError, settled, outcome } = rest;
  if (step !== undefined && typeof step !== "string") throw malformed("step is not text.");
  if (settled !== undefined && typeof settled !== "boolean") {
    throw malformed("settled is not a boolean.");
  }
  if (lastError !== undefined && typeof lastError !== "string") {
    throw malformed("lastError is not text.");
  }
  if (!isObject(outcome) || outcome.group === undefined) {
    throw malformed("A proposal carries the root and its members.");
  }
  checkOutcome(outcome);
  return { type: "proposal", tenant, ...rest } as ReportBody;
}

function progressOf(tenant: string, rest: Record<string, unknown>): ReportBody {
  onlyFields(rest, ["step", "lastError", "deadline", "settled", "outcome"]);
  const { step, lastError, deadline, settled, outcome } = rest;
  if (step !== undefined && typeof step !== "string") throw malformed("step is not text.");
  if (lastError !== undefined && typeof lastError !== "string") {
    throw malformed("lastError is not text.");
  }
  if (deadline !== undefined && (typeof deadline !== "string" || isNaN(Date.parse(deadline)))) {
    throw malformed("The deadline is not a date.");
  }
  if (settled !== undefined && typeof settled !== "boolean") {
    throw malformed("settled is not a boolean.");
  }
  if (outcome !== undefined) checkOutcome(outcome);
  return { type: "progress", tenant, ...rest } as ReportBody;
}

function outcomeOf(tenant: string, rest: Record<string, unknown>): ReportBody {
  const { status, outcome, reason } = rest;
  if (status === "done" && isObject(outcome)) {
    checkOutcome(outcome);
    onlyFields(rest, ["status", "outcome", "step"]);
    if (rest.step !== undefined && typeof rest.step !== "string") {
      throw malformed("step is not text.");
    }
    return { type: "outcome", tenant, status, outcome, ...rest } as ReportBody;
  }
  if (status === "failed" && typeof reason === "string" && reason !== "") {
    onlyFields(rest, ["status", "reason", "step", "outcome"]);
    if (rest.step !== undefined && typeof rest.step !== "string") {
      throw malformed("step is not text.");
    }
    if (outcome !== undefined) checkOutcome(outcome);
    return { type: "outcome", tenant, status, reason, ...rest } as ReportBody;
  }
  throw malformed("The outcome report is neither done nor failed.");
}

/**
 * The outcome the operation keeps: a request's verifier decision is written as its own record when
 * the operation ends, so it is not kept twice.
 */
function keptOutcome(outcome: ReportedOutcome | undefined): ReportedOutcome | null {
  if (!outcome) return null;
  const { result: _decision, ...kept } = outcome as RequestOutcome;
  return kept;
}

/**
 * The outcome an enrollment keeps: the root, its inception and, once joined, its KEL. The members
 * are the account's own rows, written when the proposal is applied.
 */
function keptEnrollment(held: OperationRecord<"enroll">, outcome: EnrollOutcome): EnrollRecord {
  const { members: _members, ...kept } = outcome;
  return { ...kept, ...(held.outcome?.service ? { service: held.outcome.service } : {}) };
}

/**
 * The service signer an agent's first report names, kept on the operation so custody's root can be
 * held to it. Only the first is kept: custody's request follows it, so custody has reported on
 * nothing when it is written, and a later report of the agent leaves what is there.
 */
function introducedRecord(
  held: OperationRecord<"enroll">,
  body: ReportBody,
): EnrollRecord | undefined {
  if (held.outcome !== null || body.type === "proposal" || !body.outcome) return undefined;
  const { service } = body.outcome as EnrollIntroduced;
  return service ? { service: { aid: service.aid } } : undefined;
}

/** The decision a request's report carries, if it does. */
const decisionOf = (body: ReportBody): PresentedResult | undefined =>
  (body.outcome as RequestOutcome | undefined)?.result;

/** What `body` writes on its operation: its whole state, replacing what the gateway held. */
function updateOf(body: ReportBody): ReportUpdate {
  switch (body.type) {
    case "proposal":
      throw new ReportRefused(
        "forbidden",
        "Only an enrollment or a rotation has a root to propose.",
      );
    case "progress": {
      const { step = null, lastError = null, settled = false } = body;
      const outcome = keptOutcome(body.outcome);
      const deadline = body.deadline === undefined ? {} : { deadline: new Date(body.deadline) };
      return { state: { step, lastError, settled, outcome }, ...deadline };
    }
    case "outcome":
      if (body.status === "failed") {
        const { step = null } = body;
        const outcome = keptOutcome(body.outcome);
        return {
          state: { step, lastError: null, settled: false, outcome },
          end: { status: "failed", reason: body.reason },
        };
      }
      return {
        state: {
          step: body.step ?? null,
          lastError: null,
          settled: true,
          outcome: keptOutcome(body.outcome),
        },
        end: { status: "done" },
      };
  }
}

/**
 * The slots that may report on an operation of each kind. An enrollment and a rotation are
 * reported on by both roles that run them (an enrollment's introduction and a rotation's
 * authoring and adoption by the agent, custody's proposal and outcome) and the credential kinds by
 * the agent alone.
 */
const REPORTERS: Readonly<Record<OperationKind, readonly string[]>> = {
  enroll: ["agent", "custody"],
  rotate: ["agent", "custody"],
  issue: ["agent"],
  revoke: ["agent"],
  request: ["agent"],
};

/** The role a signed caller reports as, once `REPORTERS` admitted it. */
const reporterOf = (slot: string): ReportSlot => slot === "custody" ? "custody" : "agent";

/**
 * What an enrollment's report writes: its step and error. Custody's proposal, and its outcome,
 * also replace the root the operation holds; the agent's introduction is not kept on the
 * operation (custody's request carries it on), and neither role ends the enrollment but custody,
 * whose `done` is the join: the agent's own `done` only says it authored.
 */
function enrollmentUpdate(
  held: OperationRecord<"enroll">,
  slot: ReportSlot,
  body: ReportBody,
): ReportUpdate {
  switch (body.type) {
    case "progress": {
      const { step = null, lastError = null } = body;
      const introduced = slot === "agent" ? introducedRecord(held, body) : undefined;
      const outcome = introduced ? { outcome: introduced } : {};
      return { state: { step, lastError, settled: false, ...outcome } };
    }
    case "proposal": {
      const { step = null, lastError = null } = body;
      const outcome = keptEnrollment(held, body.outcome as EnrollOutcome);
      return { state: { step, lastError, settled: false, outcome } };
    }
    case "outcome": {
      if (body.status === "failed") {
        return {
          state: { step: body.step ?? null, lastError: null, settled: false },
          end: { status: "failed", reason: body.reason },
        };
      }
      const state = { step: body.step ?? null, lastError: null, settled: false };
      if (slot === "agent") {
        const introduced = introducedRecord(held, body);
        return { state: introduced ? { ...state, outcome: introduced } : state };
      }
      const outcome = keptEnrollment(held, body.outcome as EnrollOutcome);
      return { state: { ...state, outcome }, end: { status: "done" } };
    }
  }
}

/**
 * What a rotation's report writes: its step and error. Custody's proposal, and its outcome, also
 * replace the outcome the operation holds; the agent's reports only tell its step. Custody's
 * `done` ends the rotation, since it is the countersignature the account's rows follow; the agent's
 * own `done` only says it adopted, so its item can leave the head of its `rootWrites`.
 *
 * `settled` is custody's commit point: it reports it, and waits until the gateway has applied the
 * report, before it signs anything for the root. Once applied it never clears (a later report of
 * either role leaves it), the deadline stage never fails the rotation, and the agent's failure
 * does not end it: the root's key state may follow it from then on, so only custody ends it, `done`
 * or `failed`.
 */
function rotationUpdate(
  held: OperationRecord<"rotate">,
  slot: ReportSlot,
  body: ReportBody,
): ReportUpdate {
  const committed = slot === "custody" && "settled" in body && body.settled === true;
  const settled = held.settled || committed;
  switch (body.type) {
    case "progress": {
      const { step = null, lastError = null } = body;
      return { state: { step, lastError, settled } };
    }
    case "proposal": {
      const { step = null, lastError = null } = body;
      return { state: { step, lastError, settled, outcome: body.outcome } };
    }
    case "outcome": {
      const step = body.step ?? null;
      const state = { step, lastError: null, settled };
      if (body.status === "failed") {
        if (slot === "agent" && held.settled) return { state };
        return { state, end: { status: "failed", reason: body.reason } };
      }
      if (slot === "agent") return { state };
      return { state: { ...state, outcome: body.outcome }, end: { status: "done" } };
    }
  }
}

/**
 * Apply `report` to `operation`, for `caller` whose signature the gateway verified. Idempotent by
 * operation and `seq`: the store applies it only above the highest `seq` applied for the
 * operation, in the one write that also drops the deliveries of an operation the report ends.
 * Refuses an operation that is not this tenant's (`unknown`), and a slot that may
 * not report on its kind (`forbidden`).
 */
export function* applyReport(
  services: { db: GatewayDatabase },
  caller: ReportCaller,
  operation: string,
  report: ReceivedReport,
): Operation<ReportAnswer> {
  if (!isLowercaseUuid(operation)) throw new ReportRefused("unknown", "No such operation.");
  if (report.body.tenant !== caller.tenant) {
    throw new ReportRefused("forbidden", "The report names another tenant than its signature.");
  }
  return yield* scoped(function* () {
    const s = yield* unitOfWork(services.db);
    const held = yield* call(() => s.operations.get(operation));
    if (!held || held.tenant !== caller.tenant) {
      throw new ReportRefused("unknown", "No such operation.");
    }
    if (!REPORTERS[held.kind].includes(caller.slot)) {
      throw new ReportRefused("forbidden", `${caller.slot} does not report on ${held.kind}.`);
    }
    const slot = reporterOf(caller.slot);
    const { body } = report;
    // The one place the report use case branches on the operation's kind: what it checks of the
    // report, what it writes on the operation, and what a report applied does besides, in the same
    // Unit of Work. A request's ending report writes the verifier's decision; an enrollment's
    // reports record the root and activate the account, and the agent's introduction is passed on
    // to custody as its first request; a rotation's record the custodian's KEL and swap the edge.
    // An issuance or a revocation writes only its operation.
    switch (held.kind) {
      case "request": {
        checkDecision(held, body);
        const applied = yield* writeReport(s, held, slot, report, updateOf(body));
        if (applied === "applied" && body.type === "outcome") {
          yield* recordDecision(s, held, body);
        }
        return yield* commitApplied(s, applied);
      }
      case "enroll": {
        const enrolling = held as OperationRecord<"enroll">;
        checkEnrollment(enrolling, slot, body);
        const applied = yield* writeReport(
          s,
          held,
          slot,
          report,
          enrollmentUpdate(enrolling, slot, body),
        );
        if (applied === "applied") yield* enrollmentEffects(s, enrolling, slot, body);
        return yield* commitApplied(s, applied);
      }
      case "rotate": {
        const rotating = held as OperationRecord<"rotate">;
        checkRotation(rotating, slot, body);
        const applied = yield* writeReport(
          s,
          held,
          slot,
          report,
          rotationUpdate(rotating, slot, body),
        );
        if (applied === "applied") yield* rotationEffects(s, rotating, slot, body);
        return yield* commitApplied(s, applied);
      }
      default: {
        const applied = yield* writeReport(s, held, slot, report, updateOf(body));
        return yield* commitApplied(s, applied);
      }
    }
  });
}

/**
 * Write `update` on the operation `held` as `slot`'s report `report`, and drop the deliveries of
 * an operation it ends: the store applies it only above the highest `seq` applied for the
 * operation. Refuses an operation that vanished (`unknown`).
 */
function* writeReport(
  s: Stores,
  held: OperationRecord,
  slot: ReportSlot,
  report: ReceivedReport,
  update: ReportUpdate,
): Operation<ReportAnswer> {
  const operation = held.id;
  const applied = yield* call(() => s.operations.applyReport(operation, slot, report.seq, update));
  if (applied === "unknown") throw new ReportRefused("unknown", "No such operation.");
  if (applied === "applied" && update.end) yield* call(() => s.deliveries.dropFor(operation));
  return applied;
}

/** Commit what a report applied wrote; a report that was not applied wrote nothing. */
function* commitApplied(s: Stores, applied: ReportAnswer): Operation<ReportAnswer> {
  if (applied === "applied") yield* commit(s);
  return applied;
}

/** The shape of an AID's text. */
const AID_TEXT = /^[A-Za-z0-9_-]{44}$/;

const isAid = (value: unknown): value is string =>
  typeof value === "string" && AID_TEXT.test(value);

/**
 * The fact in `value`, as {@link FactBody} states it; refuses what is not exactly one. The body
 * of a fact names its tenant, which the signature covers, and nothing the gateway cannot check
 * against its own rows.
 */
function factOf(value: unknown): FactBody {
  if (!isObject(value)) throw malformed("The fact is not an object.");
  const { type, tenant, ...rest } = value;
  if (typeof tenant !== "string" || tenant === "") throw malformed("The fact names no tenant.");
  switch (type) {
    case "agent":
      onlyFields(rest, ["aid"]);
      if (!isAid(rest.aid)) throw malformed("The agent is not an AID.");
      return { type, tenant, aid: rest.aid };
    case "authorized": {
      onlyFields(rest, ["agent", "edges"]);
      const { agent, edges } = rest;
      const shaped = Array.isArray(edges) && edges.length > 0 &&
        edges.length <= MAX_REPORTED_EDGES && edges.every(isAid);
      if (!isAid(agent) || !shaped) throw malformed("The fact is not an agent and its edges.");
      return { type, tenant, agent, edges: [...edges as string[]] };
    }
    default:
      throw malformed("The fact is of an unknown type.");
  }
}

/** The fact in `body`, a signed request's exact bytes. */
export function parseFact(body: Uint8Array): FactBody {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder().decode(body));
  } catch {
    throw malformed("The fact is not JSON.");
  }
  return factOf(value);
}

/** The agent role a signed slot reports as, or undefined for a slot that reports no fact. */
function factRole(slot: string): "agent" | "custody" | undefined {
  switch (slot) {
    case "agent":
    case "custody":
      return slot;
    default:
      return undefined;
  }
}

/**
 * Record the fact `body` a role reported about `account`, for `caller` whose signature the gateway
 * verified, and answer `applied` when it wrote something and `stale` when it already held it.
 *
 * What binds a fact to an account, and what the gateway checks of it:
 * - The signed tenant is the fact's, and it is the account's: a role reports only on the accounts
 *   of the tenant its signature names. An account that is not that tenant's is `unknown`.
 * - The signing slot is the role the fact is in: custody and the agent role each report their own
 *   agent, and the agent role reports edges, and nothing else reports a fact. The agent role
 *   serves only service-led accounts, so its fact about an edge-led one is `forbidden`.
 * - An account's agent is recorded once: another AID for it, or an AID that is another account's
 *   agent, is a `conflict` and writes nothing.
 * - An authorization names the agent the gateway holds for the account in the slot that signed it
 *   (`premature`, to be sent again, while it holds none),
 *   and only the account's own edges, not revoked, are recorded; any other AID in it is ignored.
 *   The gateway cannot read the keystore, so it takes the role's word that an edge named the
 *   agent its mailbox, and only about the account's own edges.
 */
export function* applyFact(
  services: { db: GatewayDatabase },
  caller: ReportCaller,
  account: string,
  body: FactBody,
): Operation<ReportAnswer> {
  if (!isLowercaseUuid(account)) throw new ReportRefused("unknown", "No such account.");
  const fact = factOf(body);
  if (fact.tenant !== caller.tenant) {
    throw new ReportRefused("forbidden", "The fact names another tenant than its signature.");
  }
  const role = factRole(caller.slot);
  if (!role) throw new ReportRefused("forbidden", `${caller.slot} reports no fact.`);
  return yield* scoped(function* () {
    const s = yield* unitOfWork(services.db);
    const held = yield* call(() => s.accounts.byId(account));
    if (!held || held.tenant !== caller.tenant) {
      throw new ReportRefused("unknown", "No such account.");
    }
    if (role === "agent" && held.lead !== "service") {
      throw new ReportRefused("forbidden", "The agent role serves only service-led accounts.");
    }
    switch (fact.type) {
      case "agent": {
        const registered = yield* call(() => s.agents.of(role, account));
        if (registered === fact.aid) return "stale";
        if (registered) {
          throw new ReportRefused(
            "conflict",
            `The account already has ${role} agent ${registered}.`,
          );
        }
        const recorded = yield* call(() => s.agents.register(role, account, fact.aid));
        if (recorded !== fact.aid) {
          throw new ReportRefused("conflict", `Agent ${fact.aid} is another account's.`);
        }
        yield* commit(s);
        return "applied";
      }
      case "authorized": {
        if (role !== "agent") {
          throw new ReportRefused("forbidden", `${role} reports no edge authorization.`);
        }
        const registered = yield* call(() => s.agents.of(role, account));
        if (!registered) {
          // The agent fact is queued before this one, and may not have arrived yet.
          throw new ReportRefused("premature", "The account has no agent yet.");
        }
        if (registered !== fact.agent) {
          throw new ReportRefused("forbidden", "The account's agent is not the one reported.");
        }
        const edges = yield* call(() => s.accounts.recordAgentAuthorized(account, fact.edges));
        if (edges.length === 0) return "stale";
        yield* commit(s);
        return "applied";
      }
    }
  });
}

/**
 * The root custody reported for the service-led enrollment `operation`, for the agent role that
 * runs it: undefined until custody has reported it, and for an enrollment that failed. The agent
 * authors only this root, so a proposal that reaches its keystore from anyone else is noise.
 * Refuses (`unknown`) an operation that is not this tenant's enrollment, and (`forbidden`) any
 * slot but the agent's and any account the agent does not lead.
 */
export function* readRoot(
  services: { db: GatewayDatabase },
  caller: ReportCaller,
  operation: string,
): Operation<EnrollmentRoot | undefined> {
  if (!isLowercaseUuid(operation)) throw new ReportRefused("unknown", "No such operation.");
  const held = yield* scoped(function* () {
    const q = yield* readView(services.db);
    return yield* call(() => q.operations.get<"enroll">(operation));
  });
  if (!held || held.tenant !== caller.tenant || held.kind !== "enroll") {
    throw new ReportRefused("unknown", "No such operation.");
  }
  if (caller.slot !== "agent" || held.account_lead !== "service") {
    throw new ReportRefused("forbidden", `${caller.slot} does not read this enrollment's root.`);
  }
  const { group, inception } = held.outcome ?? {};
  if (held.status === "failed" || !group || !inception) return undefined;
  return { group, inception };
}

/**
 * What the agent of a service-led account may know of its rotation `operation`: whether the
 * gateway has ended it and why, and the root and rotation custody reported once it has. The agent
 * authors only what its inbox item and this proposal ask for, and an ended rotation tells it to let
 * go of the head of its `rootWrites`. Refuses (`unknown`) an operation that is not this tenant's
 * rotation, and (`forbidden`) any slot but the agent's and any account the agent does not lead.
 */
export function* readRotation(
  services: { db: GatewayDatabase },
  caller: ReportCaller,
  operation: string,
): Operation<RotationView> {
  if (!isLowercaseUuid(operation)) throw new ReportRefused("unknown", "No such operation.");
  const held = yield* scoped(function* () {
    const q = yield* readView(services.db);
    return yield* call(() => q.operations.get<"rotate">(operation));
  });
  if (!held || held.tenant !== caller.tenant || held.kind !== "rotate") {
    throw new ReportRefused("unknown", "No such operation.");
  }
  if (caller.slot !== "agent" || held.account_lead !== "service") {
    throw new ReportRefused("forbidden", `${caller.slot} does not read this rotation.`);
  }
  const { status, reason, settled } = held;
  const proposed = held.outcome;
  const proposal = proposed
    ? {
      group: proposed.group,
      prior: proposed.prior,
      rotation: proposed.rotation,
      members: proposed.members,
    }
    : undefined;
  return { status, reason, settled, ...(proposal ? { proposal } : {}) };
}

/**
 * Refuse a rotation report that is not its role's to send: the agent reports only a service-led
 * account's authoring and adoption and nothing about the root (a `proposal` is custody's), and
 * custody's new root has the members the rotation's payload gives, the new edge replacing the old
 * one and every other member being the account's current one, so a compromised custody cannot
 * rotate to another edge, lead or signer. Its `done` carries the root's KEL with the rotation.
 */
function checkRotation(held: OperationRecord<"rotate">, slot: ReportSlot, body: ReportBody): void {
  if (slot === "agent") {
    if (held.account_lead !== "service") {
      throw malformed("An edge-led account's rotation has no agent to report.");
    }
    if (body.type === "proposal") {
      throw new ReportRefused("forbidden", "The agent does not propose a rotation.");
    }
    return;
  }
  const outcome = body.type === "proposal" || body.type === "outcome" && body.status === "done"
    ? body.outcome as RotateOutcome
    : undefined;
  if (body.type === "outcome" && body.status === "done" && !outcome?.rotation) {
    throw malformed("Custody's done report carries the rotation and the root's KEL.");
  }
  if (!outcome) return;
  // Custody ends with the rotation it proposed, and does not change it once it committed.
  const proposed = held.outcome?.rotation;
  const done = body.type === "outcome";
  if ((done || held.settled) && proposed !== outcome.rotation) {
    throw malformed("The rotation is not the one custody proposed.");
  }
  const { payload } = held;
  const expected = payload.members.map(({ role, aid }) => ({
    role,
    aid: role === "edge" ? payload.edge_aid : aid,
  }));
  const sameMembers = canonical(outcome.members) === canonical(expected);
  if (outcome.group !== payload.root || !sameMembers) {
    throw malformed("The rotation's root and members are not the account's, with the new edge.");
  }
}

/**
 * Refuse an enrollment report that is not its role's to send: the agent reports only a service-led
 * account's introduction and nothing about the root (a `proposal` is custody's), and custody's
 * root has the members its account's lead gives, the edge being the one the enrollment names and,
 * service-led, the service signer being the one the agent reported, so a compromised custody
 * cannot enroll another edge, lead or signer.
 */
function checkEnrollment(
  held: OperationRecord<"enroll">,
  slot: ReportSlot,
  body: ReportBody,
): void {
  if (slot === "agent") {
    if (held.account_lead !== "service") {
      throw malformed("An edge-led account's enrollment has no agent to report.");
    }
    if (body.type === "proposal") {
      throw new ReportRefused("forbidden", "The agent does not propose an enrollment's root.");
    }
    return;
  }
  const outcome = body.type === "proposal" || body.type === "outcome" && body.status === "done"
    ? body.outcome as EnrollOutcome
    : undefined;
  if (
    body.type === "outcome" && body.status === "done" && !outcome?.group_kel
  ) {
    throw malformed("Custody's done report carries the root's KEL.");
  }
  if (!outcome) return;
  const serviceLed = held.account_lead === "service";
  const roles = serviceLed ? ["service", "edge", "custodian"] : ["edge", "custodian"];
  const edge = outcome.members.find((m) => m.role === "edge");
  const rightMembers = outcome.members.map((m) => m.role).join() === roles.join() &&
    edge?.aid === held.payload.edge_aid;
  if (!rightMembers) throw malformed("The root's members are not the account's lead's.");
  const service = outcome.members.find((m) => m.role === "service");
  if (serviceLed && (!held.outcome?.service || service?.aid !== held.outcome.service.aid)) {
    throw malformed("The root's service member is not the signer its agent reported.");
  }
}

/**
 * A rotation's effects on the accounts, from custody's reports alone: its proposal records the
 * custodian's rotated KEL for the new edge's pairing read, and its `done` swaps the edge in the
 * Unit of Work that ends the operation.
 */
function* rotationEffects(
  s: Stores,
  held: OperationRecord<"rotate">,
  slot: ReportSlot,
  body: ReportBody,
): Operation<void> {
  if (slot !== "custody") return;
  const reported = body.type === "proposal" || body.type === "outcome" && body.status === "done"
    ? body.outcome as RotateOutcome
    : undefined;
  if (!reported) return;
  const account = held.account_id;
  yield* call(() => s.accounts.introduceCustodian(account, reported.custodian.introduction));
  if (body.type === "outcome") {
    yield* call(() => s.accounts.rotateEdge(account, reported.rotation, held.payload.edge_aid));
  }
}

/** The enrollment's effects on the accounts and on custody's first request. */
function* enrollmentEffects(
  s: Stores,
  held: OperationRecord<"enroll">,
  slot: ReportSlot,
  body: ReportBody,
): Operation<void> {
  if (slot === "agent") {
    const introduced = body.type === "proposal" || !body.outcome
      ? undefined
      : body.outcome as EnrollIntroduced;
    // Custody's request is written until custody has reported: a repeat of the agent's report
    // writes it again at worst, and custody's inbox holds one item per operation.
    if (introduced?.service && held.custody_seq === 0) {
      yield* call(() => s.deliveries.enqueue(custodyRequest(held, introduced)));
    }
    return;
  }
  const account = held.account_id;
  const proposed = body.type === "proposal" || body.type === "outcome" && body.status === "done"
    ? body.outcome as EnrollOutcome
    : undefined;
  if (!proposed) return;
  const members: StoredMember[] = proposed.members;
  if (!(yield* rootRecorded(s, account, proposed.group, members))) {
    yield* call(() => s.accounts.assignRoot(account, proposed.group, members));
  }
  if (body.type === "outcome") {
    yield* call(() => s.accounts.activate(account, proposed.inception, held.payload.edge_aid));
  }
}

/** Whether the account already holds this root and these members: nothing to write again. */
function* rootRecorded(
  s: Stores,
  account: string,
  group: string,
  members: readonly StoredMember[],
): Operation<boolean> {
  const held = yield* call(() => s.accounts.byId(account));
  if (held?.aid !== group) return false;
  const stored = yield* call(() => s.accounts.members(account));
  return canonical(stored) === canonical(members);
}

/** The request custody takes a service-led enrollment's after the agent introduced its signer. */
function custodyRequest(held: OperationRecord<"enroll">, introduced: EnrollIntroduced) {
  const request: EnrollRequest = {
    edge_aid: (held.payload as EnrollPayload).edge_aid,
    edge: (held.payload as EnrollPayload).edge,
    lead: held.account_lead,
    service: introduced.service,
  };
  const body: DispatchRequest = {
    operation: held.id,
    kind: "enroll",
    tenant: held.tenant,
    account: held.account_id,
    deadline: held.deadline.toISOString(),
    payload: request,
  };
  return { operation: held.id, role: "custody" as const, body, notBefore: new Date(0) };
}

/**
 * Refuse a request's report whose decision cannot be what the verifier's rules make: `verified`
 * means no reason, the state `issued` and the schema the request asked for, and `failed` has a
 * reason; and a request does not end `done` without a decision. A credential of another schema
 * may read `issued` and still fail, so the state alone does not make a result `verified`.
 */
function checkDecision(request: OperationRecord, body: ReportBody): void {
  const result = decisionOf(body);
  if (!result) {
    if (body.type === "outcome" && body.status === "done") {
      throw malformed("A request's done report carries a result.");
    }
    return;
  }
  const asked = (request.payload as RequestPayload).schema;
  const verified = result.status === "verified";
  if (verified !== (result.reason === null)) {
    throw malformed("A result is verified exactly when it has no reason.");
  }
  if (verified && (result.credentialState !== "issued" || result.schema !== asked)) {
    throw malformed("A verified result is of an issued credential of the schema asked for.");
  }
}

/**
 * Write the verifier's decision the ending report of a request carries, in the Unit of Work that
 * ends the request. A second report cannot get here (an ended operation answers `ended`),
 * and the store ignores a second record of one request.
 */
function* recordDecision(s: Stores, request: OperationRecord, body: ReportBody): Operation<void> {
  const decision = decisionOf(body);
  if (!decision) return;
  const { request_id: requestId } = request.payload as RequestPayload;
  yield* call(() =>
    s.verifierResults.record({ ...decision, account: request.account_id, requestId })
  );
}

/**
 * Give a request the gateway failed for its deadline a failed result, so that every ended request
 * has one. A result the role reported first is kept: the store records a request's result once.
 */
function* recordLapse(s: Stores, operation: OperationRecord): Operation<void> {
  if (operation.kind !== "request") return;
  const { request_id: requestId, schema } = operation.payload as RequestPayload;
  yield* call(() =>
    s.verifierResults.record({
      account: operation.account_id,
      requestId,
      status: "failed",
      reason: "deadline",
      credentialState: "unavailable",
      credential: "",
      issuer: "",
      schema,
      attributes: {},
      grant: "",
      presented: "",
    })
  );
}

/**
 * How long past its deadline the gateway waits for a role's own end of a staged operation before
 * it fails the operation itself: the roles' clocks may differ from the gateway's, and a role that
 * is merely slow to report should not lose the race.
 */
export const DEADLINE_GRACE_MS = 60_000;

/** What the gateway's deadline stage works with. */
export interface DeadlineServices {
  db: GatewayDatabase;
  clock: Clock;
}

/**
 * Fail every open, unsettled staged operation whose deadline is more than `graceMs` past, and
 * delete the deliveries it still owed; how many it failed. A report that arrives afterwards
 * answers `ended`. Each operation ends in a Unit of Work of its own, and an operation a report
 * ended meanwhile is not failed twice.
 */
export function* failExpired(services: DeadlineServices, graceMs: number): Operation<number> {
  const { db, clock } = services;
  const cutoff = new Date(clock.now().getTime() - graceMs);
  const expired = yield* scoped(function* () {
    const q = yield* readView(db);
    return yield* call(() => q.operations.expired(cutoff));
  });
  let failed = 0;
  for (const operation of expired) {
    const reason = `Gave up: its deadline ${operation.deadline.toISOString()} passed and no ` +
      `report ended it`;
    const ended = yield* scoped(function* () {
      const s = yield* unitOfWork(db);
      const ended = yield* call(() => s.operations.expire(operation.id, cutoff, reason));
      if (ended) {
        yield* call(() => s.deliveries.dropFor(operation.id));
        yield* recordLapse(s, operation);
      }
      yield* commit(s);
      return ended;
    });
    if (ended) {
      failed++;
      console.error(`kernel ${operation.kind} ${operation.id} failed: ${reason}`);
    }
  }
  return failed;
}

/** The gateway's deadline stage: a pass every `tockMs`, for as long as the caller's scope lives. */
export function* runDeadlines(
  services: DeadlineServices,
  graceMs: number,
  tockMs = 1000,
): Operation<never> {
  while (true) {
    try {
      yield* failExpired(services, graceMs);
    } catch (error) {
      console.error("deadline pass failed", error instanceof Error ? error.message : error);
    }
    yield* sleep(tockMs);
  }
}
