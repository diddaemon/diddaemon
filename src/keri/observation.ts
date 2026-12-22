import {
  type CesrFrame,
  concatBytes,
  Counter,
  parseBytes,
  SerderACDC,
  SerderKERI,
  Vrsn_2_0,
} from "cesr";
import { buildCesrRequest, type Hab, query } from "keri-ts/runtime";

/**
 * A verifier's read of a registry from its tenant's observer (`@keri-ts/observer`): one KERI
 * v2 `tels` query, signed by the reading agent's endpoint identifier, that the observer answers in
 * the HTTP response with the issuer's KEL and the registry's TEL as it last observed them (200), or
 * 404 for a registry it does not know, or 503 while its observation is pending or stale. The answer
 * is unsigned public evidence: the verifier takes it into its own store and verifies it there. It
 * carries no opening; only a holder's disclosure opens an update.
 */

/** The query route the observer answers for one registry. */
export const OBSERVE_ROUTE = "tels";

/** The header naming the registry head the observer answered with. */
export const OBSERVED_HEAD = "Observer-Registry-Head";

/** The signed `tels` query for `regid`, as a CESR HTTP request body and headers. */
export function observationRequest(signer: Hab, regid: string): RequestInit {
  const message = signer.endorse(
    query(OBSERVE_ROUTE, { i: regid }, { pre: signer.pre, version: Vrsn_2_0 }),
    { gvrsn: Vrsn_2_0 },
  );
  return { method: "POST", ...buildCesrRequest(message) };
}

/**
 * An observer's answer for one registry, checked and narrowed: `stream` holds only the issuer's
 * KEL events and the registry's own `rip` and `bup`s, as a v2 stream to take into a verifier's
 * store; `updates` is the update chain it carries. `refused` says why the answer is not evidence.
 */
export type ObservedAnswer =
  | { kind: "answer"; stream: Uint8Array; updates: SerderACDC[] }
  | { kind: "refused"; reason: string };

/**
 * Check `evidence`, an observer's answer for `regid` naming `head` as the registry's head
 * ({@link OBSERVED_HEAD}): it must be a chain ({@link observedChain}) that ends at `head`.
 */
export function observedAnswer(
  evidence: Uint8Array,
  issuer: string,
  regid: string,
  head: string | null,
): ObservedAnswer {
  const checked = observedChain(evidence, issuer, regid);
  if (checked.kind === "refused") return checked;
  const last = checked.updates.at(-1)?.said ?? regid;
  if (head !== last) {
    return { kind: "refused", reason: `The answer ends at ${last}, not at its head ${head}` };
  }
  return checked;
}

/**
 * Check `evidence`, an observer's answer for `regid`: it must parse, and carry the registry's
 * inception and an unbroken update chain from it (each update's ordinal and prior). Every other
 * frame is dropped: nothing but the issuer's own KEL and this registry's events enters the
 * reader's store, which verifies them there.
 */
export function observedChain(
  evidence: Uint8Array,
  issuer: string,
  regid: string,
): ObservedAnswer {
  let frames: CesrFrame[];
  try {
    frames = parseBytes(evidence);
  } catch (error) {
    return { kind: "refused", reason: `The answer does not parse: ${(error as Error).message}` };
  }
  const kel = frames.filter(({ body }) => body instanceof SerderKERI && body.pre === issuer);
  const rips = frames.filter(({ body }) => isRegistryEvent(body, "rip", regid));
  const updates = frames.filter(({ body }) => isRegistryEvent(body, "bup", regid));
  if (rips.length !== 1) return { kind: "refused", reason: "The answer carries no inception" };
  const chain = updates.map(({ body }) => body as SerderACDC);
  if (!linked(regid, chain)) {
    return { kind: "refused", reason: "The answer's updates are no chain" };
  }
  const stream = concatBytes(
    Counter.makeGVC(Vrsn_2_0),
    ...[...kel, ...rips, ...updates].map(frameBytes),
  );
  return { kind: "answer", stream, updates: chain };
}

/** Whether `body` is the `ilk` event of the registry `regid`. */
function isRegistryEvent(body: unknown, ilk: "rip" | "bup", regid: string): boolean {
  if (!(body instanceof SerderACDC) || body.ilk !== ilk) return false;
  return ilk === "rip" ? body.said === regid : body.sad?.rd === regid;
}

/** Whether `updates` run from the inception `regid` at ordinal 1, each naming the one before. */
function linked(regid: string, updates: readonly SerderACDC[]): boolean {
  return updates.every((update, index) => {
    const prior = index === 0 ? regid : updates[index - 1].said;
    const ordinal = String(update.sad?.n);
    const hex = /^[0-9a-f]+$/.test(ordinal);
    return hex && BigInt(`0x${ordinal}`) === BigInt(index + 1) && update.sad?.p === prior;
  });
}

/** One parsed frame's bytes again: its body and its attachment groups. */
function frameBytes(frame: CesrFrame): Uint8Array {
  return concatBytes(frame.body.raw, ...frame.attachments.map((group) => group.raw));
}
