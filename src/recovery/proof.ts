import { sha256 } from "@noble/hashes/sha2.js";

/**
 * How long a proof of authority on a request lasts: an emailed link (sign-up, recovery) and the
 * old edge's signed password-change request alike. A rotation opened by one fails if it has not
 * committed by then.
 */
export const PROOF_LIFETIME_MS = 15 * 60_000;

/** Domain-separated lookup digest of a recovery email proof's token. */
export function recoveryProofDigest(token: string): string {
  return Array.from(
    sha256(new TextEncoder().encode("diddaemon/recovery/v1\0" + token)),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
}

/** A one-time email proof token: 32 random bytes, base64url. */
export function newProofToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_")
    .replace(/=+$/, "");
}
