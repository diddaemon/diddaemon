import { sha256 } from "@noble/hashes/sha2.js";
export function registrationDigest(token: string): string {
  return Array.from(
    sha256(new TextEncoder().encode("diddaemon/registration/v1\0" + token)),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
}
