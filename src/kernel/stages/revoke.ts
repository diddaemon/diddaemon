import type { Operation } from "effection";
import { RegistryAuthor, RegistryCustody } from "keri-ts/runtime";
import { readCredentialState, rootOpenings } from "../../keri/credential-state.ts";
import { PermanentError, type RevokeOutcome, type RevokePayload } from "../operations.ts";
import { credentialOf, registryName } from "../lane.ts";
import { anchorStep, refuseUnreachable, rootHab } from "./anchor.ts";
import type { Net, Step, Work } from "./work.ts";

const payloadOf = (work: Work) => work.item.payload as RevokePayload;

/** The registry of the issuance this operation revokes, if it is in this keystore. */
export function revokedRegistry(net: Net, work: Work) {
  return net.lane.acdc.registryByName(registryName(payloadOf(work).issue));
}

/**
 * The credential's state as this keystore reads it from the accepted events of its own registry:
 * the issuer holds the root that blinds every update.
 */
function currentState(net: Net, work: Work) {
  const l = net.lane;
  const payload = payloadOf(work);
  const hab = rootHab(net, payload.root);
  const credential = credentialOf(l, hab, payload.issue, payload.issue_payload);
  const store = l.acdc.store;
  return readCredentialState(hab, store, credential, rootOpenings(hab, store, credential));
}

/**
 * The only root-writing stage of a revocation, in `rootWrites`: add the update that opens to
 * `revoked` to the credential's registry and anchor it, unless its state already reads revoked.
 * The update's opening is derived from the registry root, as the issuance's was, so the holder
 * that holds the root can open it for a verifier. A rerun restages the same pending update
 * (authoring.ts:140) and reuses its anchor. No one sends the holder the update: its wallet reads
 * the registry from its tenant's observer (`refreshCredentialStates`, src/client/credentials.ts),
 * or learns the anchoring event when a verifier's Unblind query names it: keri-ts holds the query
 * and asks for the issuer's KEL.
 */
export function* revocationAnchor(net: Net, work: Work): Operation<Step> {
  const l = net.lane;
  const payload = payloadOf(work);
  const hab = rootHab(net, payload.root);
  refuseUnreachable(net, hab, payload.members);
  const registry = revokedRegistry(net, work);
  if (!registry) throw new PermanentError("The credential's registry is not in this keystore");
  const current = currentState(net, work);
  if (current.state === "rejected") {
    throw new PermanentError(`The credential's registry is rejected: ${current.reason}`);
  }
  if (current.state === "revoked") return "next";
  if (!work.staged) {
    const credential = credentialOf(l, hab, payload.issue, payload.issue_payload);
    const custody = new RegistryCustody({
      hby: l.hby,
      hab,
      registry: l.acdc.store,
      store: l.derived,
    });
    work.staged = new RegistryAuthor(l.acdc, l.receiptor, custody).stage(
      registry,
      credential,
      "revoked",
    );
  }
  return yield* anchorStep(net, work, hab, work.staged.event, work.staged.opening);
}

/**
 * What a revocation's keystore says: the update that revoked the credential once its state reads
 * revoked, which is also when only the publication remains (no deadline fails it).
 */
export function revokeEvidence(
  net: Net,
  work: Work,
): { outcome: RevokeOutcome; settled: boolean } {
  const registry = revokedRegistry(net, work);
  if (!registry?.head) return { outcome: {}, settled: false };
  const revoked = currentState(net, work).state === "revoked";
  return revoked
    ? { outcome: { update: registry.head.qb64 }, settled: true }
    : { outcome: {}, settled: false };
}
