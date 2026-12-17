import { Signer } from "cesr";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";

/** A keystore's seed and its public half, as `createHabery({ seed, aeid })` takes them (qb64). */
export interface KeystoreSecrets {
  seed: string;
  aeid: string;
}

/**
 * One tenant's Agency key in a role:
 * `HKDF-SHA256(role key, "diddaemon/agency/v1/{role}/{tenant}")`. Every keystore of the tenant's agents in that role derives from it, and from nothing else.
 */
export function agencyKey(roleKey: Uint8Array, role: string, tenant: string): Uint8Array {
  const info = new TextEncoder().encode(`diddaemon/agency/v1/${role}/${tenant}`);
  return hkdf(sha256, roleKey, new Uint8Array(), info, 32);
}

/**
 * One account's keystore key: `HKDF-SHA256(agency key, "diddaemon/keystore/v1/{role}/{account}")`,
 * used directly as the Habery's seed. A key, not a passcode, so keri-ts does not stretch it at
 * every opening. Reproducible from the agency key alone; differs per role and per account.
 */
export function keystoreSecrets(
  agencyKey: Uint8Array,
  role: string,
  account: string,
): KeystoreSecrets {
  const raw = hkdf(
    sha256,
    agencyKey,
    new Uint8Array(),
    new TextEncoder().encode(`diddaemon/keystore/v1/${role}/${account}`),
    32,
  );
  try {
    const signer = new Signer({ code: "A", raw, transferable: false });
    return { seed: signer.qb64, aeid: signer.verfer.qb64 };
  } finally {
    raw.fill(0);
  }
}
