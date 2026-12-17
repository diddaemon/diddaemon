import { MtrDex } from "cesr";
import { parseSignedInception } from "../keri/inception.ts";

/** What the host binds a tenant to: its AID, the one key it trusts for it, and the evidence. */
export type ControllerEvidence = Readonly<{
  aid: string;
  key: string;
  inceptionBase64: string;
}>;

/**
 * Validate a tenant AID's signed inception, base64 CESR. The accepted profile: one Ed25519 key
 * (transferable `D` or non-transferable `B`), threshold 1, no witnesses, not delegated. The
 * prefix may be the key itself or a digest, and next keys are not inspected: the host trusts
 * this inception's key and does not follow rotations.
 */
export function validateControllerEvidence(input: string): ControllerEvidence {
  const { event, key, wireBase64 } = parseSignedInception(input);
  if (key[0] !== MtrDex.Ed25519 && key[0] !== MtrDex.Ed25519N) {
    throw new Error("controller inception key must be Ed25519");
  }
  if (event.backs.length !== 0 || event.bn !== 0) {
    throw new Error("controller inception must have no witnesses");
  }
  return Object.freeze({ aid: event.pre!, key, inceptionBase64: wireBase64 });
}
