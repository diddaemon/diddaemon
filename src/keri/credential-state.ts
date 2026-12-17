import { type SerderACDC, unblindBlindState } from "cesr";
import {
  acceptedRegistryEvidence,
  type AcdcV2Regery,
  type Hab,
  type RegistryDisclosure,
  vet,
  vetBinds,
  vetBlind,
} from "keri-ts/runtime";

/**
 * A credential's state, read only from the content of its registry's accepted TEL events:
 * each `bup` commits to a blinded target and state, and only an opening the reader holds says
 * what it is. A registry's sequence number, head ordinal or update count says nothing: keri-ts
 * authors updates that change no state (`vacate`). The issuer's agent and the holder's wallet both
 * read this way, over their own stores; neither reads another's.
 *
 * - `issued` or `revoked`: the latest update that binds the credential opens to that state.
 * - `unknown`: an update the reader cannot open (`missing: disclosure`), or no update binds yet.
 * - `unavailable`: an update's anchor is not in the reader's KEL (`missing: anchor`).
 * - `rejected`: the evidence does not verify (`reject`, with keri-ts's reason), `duplicity` among
 *   them, or the registry's inception names another issuer than the credential (`issuer`).
 */
export type RegistryRead =
  | { state: "issued" | "revoked" | "unknown" | "unavailable" }
  | { state: "rejected"; reason: string };

/** The credential-state labels diddaemon's registries carry; an update with none is vacuous. */
const STATES = ["issued", "revoked"];

/** The registry store of an agent or a wallet. */
type RegistryStore = AcdcV2Regery["store"];

/**
 * Decide `credential`'s state from the accepted TEL in `store`, verified against the KEL of
 * `hab`'s keystore, with the openings the reader holds: keri-ts's `vetBinds` over
 * `acceptedRegistryEvidence`, one opening per blinder. A registry with only its inception reads
 * `unknown`, and one whose inception names another issuer than the credential is rejected
 * (`issuer`).
 */
export function readCredentialState(
  hab: Hab,
  store: RegistryStore,
  credential: SerderACDC,
  openings: readonly RegistryDisclosure[],
): RegistryRead {
  const chain = acceptedRegistryEvidence(store, credential.regid!);
  if (!chain || chain.updates.length === 0) return { state: "unknown" };
  if (chain.rip.issuer !== credential.issuer) return { state: "rejected", reason: "issuer" };
  const result = vetBinds({
    ...chain,
    db: hab.db,
    acdc: credential,
    target: credential.said!,
    blinders: distinctOpenings(openings),
  });
  if (result.kind === "reject") return { state: "rejected", reason: result.reason };
  if (result.kind === "missing") {
    return { state: result.reason === "anchor" ? "unavailable" : "unknown" };
  }
  const state = result.state.state ?? "";
  return { state: STATES.includes(state) ? state as "issued" | "revoked" : "unknown" };
}

/** Openings with one per blinder: a Grant's, a root's and a retained one open the same updates. */
function distinctOpenings(openings: readonly RegistryDisclosure[]): RegistryDisclosure[] {
  return [...new Map(openings.map((opening) => [opening.d.nonce, opening])).values()];
}

/**
 * Whether `observed`, the updates of `regid` another party answered with (a verifier's read from
 * its tenant's observer), compete with the accepted updates in `store`, both anchored in the
 * issuer's KEL as `hab`'s keystore holds it: keri-ts's `vet` over the union reads `duplicity`. The
 * issuer authored two events at one ordinal, so no state of the registry can be trusted.
 */
export function duplicitous(
  hab: Hab,
  store: RegistryStore,
  regid: string,
  observed: readonly SerderACDC[],
): boolean {
  const chain = acceptedRegistryEvidence(store, regid);
  if (!chain) return false;
  const known = new Set(chain.updates.map((update) => update.said));
  const competing = observed.filter((update) => !known.has(update.said));
  const result = vet({ rip: chain.rip, updates: [...chain.updates, ...competing], db: hab.db });
  return result.kind === "reject" && result.reason === "duplicity";
}

/**
 * The openings a verifier retained in its own store for the accepted updates of `regid`: the
 * disclosures it verified with each presentation it accepted ({@link retainOpenings}). They open
 * the registry up to the head the verifier verified and no further, so an update past that head
 * reads `unknown` until a holder discloses it.
 */
export function heldOpenings(store: RegistryStore, regid: string): RegistryDisclosure[] {
  const chain = acceptedRegistryEvidence(store, regid);
  if (!chain) return [];
  return chain.updates.flatMap((update) => {
    const opening = store.publicOpening(update.said!);
    return opening ? [opening as RegistryDisclosure] : [];
  });
}

/**
 * Keep in `store`, against each accepted update of `regid` it opens, every opening of `openings`
 * (`RegistryStore.retainOpening`, which checks the exact stored body and its commitment). A
 * verifier keeps what it verified, so a later re-check reads the same disclosed state for as long
 * as the registry's head stays where it verified it.
 *
 * Invariant: keri-ts has no private slot for a disclosed opening (its derived-update store keeps a
 * root's derivations, not openings), so these land in the store's public-opening slot, which
 * `cloneTelIter` and keri-ts's own registry proofs attach. A verifier's store must therefore never
 * serve TELs or registry proofs of another issuer's registry to anyone: diddaemon publishes only
 * an agent's own registries, framed with no opening (`src/keri/publication.ts`), and no route
 * serves a registry from an agent's store.
 */
export function retainOpenings(
  store: RegistryStore,
  regid: string,
  openings: readonly RegistryDisclosure[],
): void {
  const chain = acceptedRegistryEvidence(store, regid);
  if (!chain) return;
  for (const update of chain.updates) {
    const opening = openings.find((candidate) => vetBlind(candidate, String(update.sad!.b)));
    if (opening) store.retainOpening(update, opening);
  }
}

/**
 * The openings `hab` derives, from the registry root it holds, for the accepted updates of
 * `credential`'s registry: the issuer's root, or the one a holder received by the issuance's key
 * exchange. Each update's blinder derives from the root and its own ordinal, as keri-ts's
 * `RegistryCustody` derives it and as its Unblind discloser opens one, so this opens exactly the
 * updates blinded from that root and no other. Empty without the root.
 */
export function rootOpenings(
  hab: Hab,
  store: RegistryStore,
  credential: SerderACDC,
): RegistryDisclosure[] {
  const regid = credential.regid!;
  const root = hab.mgr.getRegistryRoot(hab.pre, regid);
  const chain = root ? acceptedRegistryEvidence(store, regid) : null;
  if (!root || !chain) return [];
  return chain.updates.flatMap((update) => {
    const opening = unblindBlindState({
      said: String(update.sad!.b),
      salt: root.qb64,
      sn: BigInt(`0x${update.sad!.n}`),
      tier: "low",
      acdc: credential.said!,
      states: STATES,
    });
    return opening ? [opening as RegistryDisclosure] : [];
  });
}
