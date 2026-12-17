import { parseBytes, SerderACDC, SerderKERI } from "cesr";
import { call, type Operation, scoped, useAbortSignal } from "effection";
import {
  envelopeFromFrame,
  type Hab,
  type RegistryDisclosure,
  verifyExchangeProofs,
} from "keri-ts/runtime";
import {
  duplicitous,
  heldOpenings,
  readCredentialState,
  type RegistryRead,
  rootOpenings,
} from "../keri/credential-state.ts";
import { observationRequest, OBSERVED_HEAD, observedAnswer } from "../keri/observation.ts";
import type { VerifyResult } from "./operations.ts";
import type { ServiceAgent } from "../agency/agent.ts";
import { errorText } from "../core/error-text.ts";

/**
 * What a ServiceAgent reads of the issuer's registry to decide a credential's state: the
 * evidence a verifier's request decides from ({@link issuerEvidence}, {@link evidencedState}) and
 * the re-check of presented bytes (`verifyPresentation`). The request's own stages are in
 * src/kernel/stages/request.ts. Every read is of this agent's own keystore, and the issuer's public
 * registry evidence is taken into it from the tenant's observer.
 */

/** How long one read of the observer may take before it counts as unanswered. */
const OBSERVE_TIMEOUT_MS = 4000;

/** A tenant's registrar and observer (src/roles/registry.ts). */
export interface RegistryUrls {
  /** Where the tenant's agents publish their registries: `{registrar}/ingest`. */
  registrar: string;
  /** Where the tenant's verifiers read another issuer's registry: `{observer}/`. */
  observer: string;
}

/**
 * Re-check presented bytes against this agent's current evidence, run by the calling account's own
 * ServiceAgent: it writes nothing but the issuer's public registry evidence it reads from the
 * tenant's `observer` into its own store. Presented bytes are valid when they are exactly one Grant
 * whose body and credential verify, whose sender signatures satisfy the sender's key state as the
 * agent holds it, and whose credential reads `issued` from that evidence with the openings this
 * agent holds ({@link evidencedState}). Bytes carry no live exchange, so nothing is unblinded: when
 * the registry's head moved past what a presentation disclosed, the answer is `unknown` until a new
 * presentation discloses it.
 */
export function* verifyPresentation(
  agent: ServiceAgent,
  bytes: Uint8Array,
  observer: string,
): Operation<VerifyResult> {
  const invalid = (reason: string): VerifyResult => ({ status: "invalid", reason });
  let frames;
  try {
    frames = parseBytes(bytes);
  } catch (error) {
    return invalid(`Not CESR: ${(error as Error).message}`);
  }
  const [frame] = frames, serder = frame?.body;
  if (frames.length !== 1 || !(serder instanceof SerderKERI) || serder.route !== "/ipex/grant") {
    return invalid("Not exactly one IPEX Grant");
  }
  if (!serder.verify()) return invalid("The Grant's SAID does not verify");
  const credential = frame.nests?.[0]?.body;
  if (!(credential instanceof SerderACDC) || !credential.verify()) {
    return invalid("The disclosed credential does not verify");
  }
  if ((serder.sad!.a as { o?: string[] }).o?.[0] !== credential.said) {
    return invalid("The Grant does not disclose this credential");
  }
  const tsgs = envelopeFromFrame(frame).tsgs.filter((g) => g.pre === serder.pre);
  const proofs = verifyExchangeProofs(agent.hby.db, serder, { tsgs });
  if (!tsgs.length || proofs.invalid || proofs.missing.length) {
    return proofs.missing.length && !proofs.invalid
      ? { status: "unavailable", reason: "The sender's key state is unknown here" }
      : invalid("The Grant's signatures do not verify");
  }
  const evidence = yield* issuerEvidence(agent, observer, credential);
  if (evidence.kind === "unavailable") return { status: "unavailable", reason: evidence.reason };
  const read = evidencedState(agent, credential, evidence, []);
  if (read.state === "rejected") {
    return invalid(`The registry evidence is rejected: ${read.reason}`);
  }
  return RECHECKED[read.state];
}

/**
 * The issuer's registry evidence a verifier decides from. `own`: this account issued the
 * credential, so its own registry and the root that blinds its updates decide. `observed`: the
 * tenant's observer answered with the issuer's KEL and the registry's TEL up to the head it
 * names, now this agent's accepted head too. `duplicitous`: the observer answered with an update
 * that competes with one this agent holds, both anchored by the issuer. `unavailable`: the
 * observer gave no evidence this agent accepts as current (down, stale, not knowing the registry,
 * or an answer that is empty, broken or behind what this agent already holds).
 */
export type IssuerEvidence =
  | { kind: "own"; hab: Hab }
  | { kind: "observed" }
  | { kind: "duplicitous" }
  | { kind: "unavailable"; reason: string };

/**
 * The evidence for `credential`'s registry: this account's own registry when it issued it, else
 * one read of the tenant's observer. Only public evidence crosses: no agent opens another's
 * keystore, and the observer opens nothing.
 */
export function* issuerEvidence(
  agent: ServiceAgent,
  observer: string,
  credential: SerderACDC,
): Operation<IssuerEvidence> {
  const hab = agent.hby.habs.get(credential.issuer!);
  if (hab) return { kind: "own", hab };
  return yield* observe(agent, observer, credential);
}

/**
 * Read `credential`'s registry from the tenant's observer as this agent's endpoint identifier (one
 * of the observer's enrolled readers), within {@link OBSERVE_TIMEOUT_MS} and aborted if the caller
 * halts. A 200 is evidence only when it carries the registry's inception and an unbroken update
 * chain ending at the head the observer names ({@link observedAnswer}); then only the issuer's KEL
 * and that registry's events are taken into this agent's own stores, and the answer is current
 * only when that head is now this agent's accepted head. Anything else is `unavailable` with the
 * reason, never a state: the observer down or unreachable, stale or pending (503), not knowing the
 * registry (404), not yet knowing this agent (401, 403), an empty, broken or malformed answer, or
 * one behind the head this agent holds. An answered update competing with a held one is
 * `duplicitous`.
 */
function* observe(
  agent: ServiceAgent,
  observer: string,
  credential: SerderACDC,
): Operation<IssuerEvidence> {
  const regid = credential.regid!;
  const store = agent.runtime.acdc!.store;
  const unavailable = (reason: string): IssuerEvidence => ({ kind: "unavailable", reason });
  try {
    const answer = yield* scoped(function* () {
      const halted = yield* useAbortSignal();
      const signal = AbortSignal.any([halted, AbortSignal.timeout(OBSERVE_TIMEOUT_MS)]);
      const request = { ...observationRequest(agent.endpoint, regid), signal };
      const response = yield* call(() => fetch(`${observer}/`, request));
      const body = new Uint8Array(yield* call(() => response.arrayBuffer()));
      return { status: response.status, head: response.headers.get(OBSERVED_HEAD), body };
    });
    if (answer.status !== 200) {
      const text = new TextDecoder().decode(answer.body.slice(0, 200));
      return unavailable(`The observer answered ${answer.status}: ${text}`);
    }
    const checked = observedAnswer(answer.body, credential.issuer!, regid, answer.head);
    if (checked.kind === "refused") {
      return unavailable(`The observer's answer is not evidence: ${checked.reason}`);
    }
    yield* agent.runtime.reactor.processBytes(checked.stream);
    const held = store.head(regid)?.qb64;
    if (held === answer.head) return { kind: "observed" };
    if (duplicitous(agent.endpoint, store, regid, checked.updates)) return { kind: "duplicitous" };
    return unavailable(
      `The observer's answer ends at ${answer.head}, not at the head ${held} this account holds`,
    );
  } catch (error) {
    return unavailable(`The observer gave no evidence: ${errorText(error)}`);
  }
}

/**
 * A credential's state as this account decides it from `evidence` in its own keystore: the
 * `state` of keri-ts's `vetBinds` over the registry's accepted events with the openings this agent
 * holds. The issuer holds the root that blinds every update (`rootOpenings`). A verifier holds the
 * openings it retained from presentations it accepted (`heldOpenings`) and those `disclosed` with
 * the presentation in hand: a head that moved past them reads `unknown`, never `issued` and never
 * `revoked`. Duplicity is rejected. The registry's inception must name the credential's issuer.
 */
export function evidencedState(
  agent: ServiceAgent,
  credential: SerderACDC,
  evidence: IssuerEvidence,
  disclosed: readonly RegistryDisclosure[],
): RegistryRead {
  const store = agent.runtime.acdc!.store;
  if (evidence.kind === "unavailable") return { state: "unavailable" };
  if (evidence.kind === "duplicitous") return { state: "rejected", reason: "duplicity" };
  if (evidence.kind === "own") {
    const { hab } = evidence;
    return readCredentialState(hab, store, credential, rootOpenings(hab, store, credential));
  }
  const openings = [...heldOpenings(store, credential.regid!), ...disclosed];
  return readCredentialState(agent.endpoint, store, credential, openings);
}

/** The re-check (`verify`) answer for each state {@link evidencedState} reads. */
const RECHECKED: Record<Exclude<RegistryRead["state"], "rejected">, VerifyResult> = {
  issued: { status: "valid" },
  revoked: { status: "revoked" },
  unknown: {
    status: "unknown",
    reason: "The registry holds an update no disclosure this account holds opens: " +
      "request a new presentation",
  },
  unavailable: {
    status: "unavailable",
    reason: "The registry's update is not anchored in the issuer's key state this account holds",
  },
};

/**
 * Why a presented credential fails the verifier's request, or null when it satisfies it: it is of
 * another schema than the one asked for, was issued to someone other than the holder asked, or
 * does not read `issued` (`revoked`, `unknown` or `unavailable`, the state itself the reason). The
 * first reason that applies is the one recorded.
 */
export function refusalReason(
  credential: SerderACDC,
  schema: string,
  holder: string,
  state: string,
): string | null {
  const attributes = credential.sad!.a as Record<string, unknown>;
  if (credential.schema !== schema) return "The credential is not of the requested schema";
  if (attributes.i !== holder) return "The credential was not issued to the holder";
  if (state !== "issued") return state;
  return null;
}
