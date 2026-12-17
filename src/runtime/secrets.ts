import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
export interface RuntimeSecrets {
  vaultKey: Uint8Array;
}
interface DiskSecrets {
  version: 1;
  vaultKey: string;
}
const encode = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const decode = (value: string) => Uint8Array.from(atob(value), (c) => c.charCodeAt(0));

/** Explicit first-host secret file holding the key that seals email and billing envelopes. */
export async function loadSecrets(path: string, initialize = false): Promise<RuntimeSecrets> {
  if (initialize) {
    const material: DiskSecrets = {
      version: 1,
      vaultKey: encode(crypto.getRandomValues(new Uint8Array(32))),
    };
    try {
      const file = await Deno.open(path, { createNew: true, write: true, mode: 0o600 });
      try {
        const bytes = new TextEncoder().encode(JSON.stringify(material));
        let offset = 0;
        while (offset < bytes.length) offset += await file.write(bytes.subarray(offset));
        await file.sync();
      } finally {
        file.close();
      }
      const parent = await Deno.open(
        path.includes("/") ? path.slice(0, path.lastIndexOf("/")) || "/" : ".",
        { read: true },
      );
      try {
        await parent.sync();
      } finally {
        parent.close();
      }
    } catch (error) {
      if (!(error instanceof Deno.errors.AlreadyExists)) throw error;
    }
  }
  const info = await Deno.lstat(path);
  if (
    !info.isFile || info.isSymlink || (info.mode !== null && (info.mode & 0o077) !== 0) ||
    info.size > 4096
  ) throw new Error("Secret config must be a protected regular file (0600).");
  const data: DiskSecrets = JSON.parse(await Deno.readTextFile(path));
  if (data.version !== 1) throw new Error("Invalid runtime secret configuration");
  const vaultKey = decode(data.vaultKey);
  if (vaultKey.length !== 32) throw new Error("A 256-bit vault key is required");
  return { vaultKey };
}

/**
 * The key a role process keeps in place of the vault key: the vault key is zeroed once this is
 * derived, so the process holds only what opens its own role's keystores (src/agency).
 */
export function roleKey(vaultKey: Uint8Array, role: string): Uint8Array {
  return hkdf(
    sha256,
    vaultKey,
    new Uint8Array(),
    new TextEncoder().encode(`diddaemon/role-key/v1/${role}`),
    32,
  );
}
