import { concatBytes, t, Vrsn_2_0 } from "cesr";
import {
  acceptedRegistryEvidence,
  type AcdcV2Regery,
  buildCesrStreamRequest,
  type Hab,
  type Habery,
  messagize,
  query,
} from "keri-ts/runtime";
import type { PublicationResult } from "@keri-ts/registrar";

/**
 * The publication of a registry's TEL evidence to a tenant's registrar (`@keri-ts/registrar`):
 * one KERI v2 `tels/publish` query, signed by the publishing agent's endpoint identifier, whose
 * `q.stream` holds the issuer's KEL and the registry's `rip`/`bup` events and nothing private (no
 * opening, no blinder). The registrar answers in the HTTP response.
 */

/** The query route the registrar's `/ingest` takes. */
export const PUBLISH_ROUTE = "tels/publish";

/** What the registrar answers a publication with, by status: 200, 202 (pending) or 422. */
export type PublicationAnswer = PublicationResult;

/** The registry store of an agent. */
type RegistryStore = AcdcV2Regery["store"];

/**
 * The evidence of `regid` as the issuer `issuer` holds it: the issuer's whole KEL (v2 framing),
 * which anchors every event, then the registry's accepted TEL ({@link bareTel}). A repeat of it is
 * safe: the registrar takes the KEL events it already holds without refusal and answers with the
 * same head.
 */
export function publicationStream(
  hby: Habery,
  issuer: string,
  store: RegistryStore,
  regid: string,
): Uint8Array {
  return concatBytes(...hby.db.clonePreIter(issuer, 0, Vrsn_2_0), ...bareTel(store, regid));
}

/**
 * The accepted `rip` and `bup`s of `regid`, each framed with an empty attachment group. Not
 * `cloneTelIter`, which attaches every opening the store retained as public: keri-ts retains the
 * opening a group registry proposal carries to its members (`approveAcdcV2Registry`), and that
 * opening must reach no one else. Only a holder's disclosure opens an update for a verifier.
 */
function bareTel(store: RegistryStore, regid: string): Uint8Array[] {
  const chain = acceptedRegistryEvidence(store, regid);
  if (!chain) return [];
  return [chain.rip, ...chain.updates].map((event) =>
    messagize(event, new Uint8Array(), { gvrsn: Vrsn_2_0 })
  );
}

/** The signed `tels/publish` query carrying `stream`, as a CESR HTTP request body and headers. */
export function publicationRequest(signer: Hab, stream: Uint8Array): RequestInit {
  const message = signer.endorse(
    query(PUBLISH_ROUTE, { stream: t(stream) }, { pre: signer.pre, version: Vrsn_2_0 }),
    { gvrsn: Vrsn_2_0 },
  );
  return { method: "POST", ...buildCesrStreamRequest(message) };
}

/** Whether the registrar's answer names `head` as the accepted head of `regid`. */
export function acceptsHead(answer: PublicationAnswer, regid: string, head: string): boolean {
  return answer.heads?.[regid] === head;
}
