/**
 * What the client library keeps on the device, in a {@link DeviceStorage} (the page's
 * `localStorage` by default), per diddaemon origin and tenant, and unencrypted (see SECURITY.md):
 *
 * - `diddaemon/edge-secret/{origin}/{tenant}`: `{ email, edge, salt }`, the edge secret of the
 *   account signed in last in the tenant: the stretched salt the edge key is derived from (base64url, 16 bytes), never
 *   the password. Written once the wallet opens, unless {@link keepEdgeSecret} turned it off.
 * - `diddaemon/seed/{origin}/{tenant}/{edge AID}`: `{ seed, root, relay }`, the account's keystore seed
 *   (qb64) as custody delivered it, unwrapped, the account root, which names the wallet's store
 *   (`diddaemon-{root}`), and the account's agent the wallet relays through (`{ aid, oobi }`).
 *   Written when the seed arrives; moved to the new edge by a password change.
 *
 * `openSession` reads both, and `signOut` clears them. Anyone who can read the storage can sign as
 * the person and open their wallet with them.
 */

/**
 * Where the library keeps what it keeps on the device: the part of the Web Storage interface it
 * uses. A browser's `localStorage` is one; a server or CLI passes its own, as durable or as
 * short-lived as it needs.
 */
export type DeviceStorage = Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">;

/** Process memory, for a runtime with no `localStorage`: kept until the process exits. */
class MemoryStorage implements DeviceStorage {
  readonly #items = new Map<string, string>();
  get length(): number {
    return this.#items.size;
  }
  key(index: number): string | null {
    return [...this.#items.keys()][index] ?? null;
  }
  getItem(key: string): string | null {
    return this.#items.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.#items.set(key, String(value));
  }
  removeItem(key: string): void {
    this.#items.delete(key);
  }
}

let memory: MemoryStorage | undefined;

/**
 * The storage a session uses when it is given none: the runtime's `localStorage` where it works,
 * as in a browser or Deno, otherwise one store in this process's memory. Node defines a
 * `localStorage` with no methods unless it is started with `--localstorage-file`, and older Node
 * has none.
 */
export function deviceStorage(): DeviceStorage {
  let local: Partial<Storage> | undefined;
  try {
    local = (globalThis as { localStorage?: Partial<Storage> }).localStorage;
  } catch {
    // A runtime whose localStorage getter throws has no usable one.
  }
  return typeof local?.getItem === "function" ? local as Storage : (memory ??= new MemoryStorage());
}

const EDGE_SECRET = "diddaemon/edge-secret/";
const SEED = "diddaemon/seed/";

let keeping = true;

/**
 * The library's one switch: whether it keeps the edge secret on the device, so a reload or a new
 * tab signs in with no password. Off, it deletes every edge secret kept in `storage` and asks for
 * the password at each open; the keystore seed is still kept. On by default.
 */
export function keepEdgeSecret(keep: boolean, storage: DeviceStorage = deviceStorage()): void {
  keeping = keep;
  if (keep) return;
  for (const key of keys(storage)) if (key.startsWith(EDGE_SECRET)) storage.removeItem(key);
}

/** Whether the edge secret is kept ({@link keepEdgeSecret}). */
export function keepsEdgeSecret(): boolean {
  return keeping;
}

/**
 * The edge secret this device keeps for `tenant` at `origin`, or undefined. The caller zeroes
 * `salt`.
 */
export function storedEdgeSecret(
  storage: DeviceStorage,
  origin: string,
  tenant: string,
): { email: string; edge: string; salt: Uint8Array } | undefined {
  if (!keeping) return undefined;
  const key = `${EDGE_SECRET}${origin}/${tenant}`;
  const stored = storage.getItem(key);
  if (!stored) return undefined;
  try {
    const { email, edge, salt } = JSON.parse(stored);
    if (typeof email !== "string" || typeof edge !== "string" || typeof salt !== "string") {
      throw new Error("malformed");
    }
    return { email, edge, salt: unb64(salt) };
  } catch {
    storage.removeItem(key);
    return undefined;
  }
}

/**
 * Keep the edge secret of `edge` for `tenant` at `origin`, replacing any other; nothing when
 * switched off.
 */
export function storeEdgeSecret(
  storage: DeviceStorage,
  origin: string,
  tenant: string,
  secret: { email: string; edge: string; salt: Uint8Array },
): void {
  if (!keeping) return;
  storage.setItem(
    `${EDGE_SECRET}${origin}/${tenant}`,
    JSON.stringify({ email: secret.email, edge: secret.edge, salt: b64(secret.salt) }),
  );
}

/**
 * What this device keeps for an edge: the account's keystore seed, the account root, and the
 * account's agent, the wallet's relay.
 */
export interface KeptSeed {
  seed: string;
  root: string;
  relay: { aid: string; oobi: string };
}

/** The keystore seed this device keeps for `edge` in `tenant` at `origin`, or undefined. */
export function storedSeed(
  storage: DeviceStorage,
  origin: string,
  tenant: string,
  edge: string,
): KeptSeed | undefined {
  const key = `${SEED}${origin}/${tenant}/${edge}`;
  const stored = storage.getItem(key);
  if (!stored) return undefined;
  try {
    const { seed, root, relay } = JSON.parse(stored);
    if (
      typeof seed === "string" && typeof root === "string" && typeof relay?.aid === "string" &&
      typeof relay.oobi === "string"
    ) return { seed, root, relay: { aid: relay.aid, oobi: relay.oobi } };
  } catch {
    // Malformed: forget it below.
  }
  storage.removeItem(key);
  return undefined;
}

export function storeSeed(
  storage: DeviceStorage,
  origin: string,
  tenant: string,
  edge: string,
  kept: KeptSeed,
): void {
  storage.setItem(`${SEED}${origin}/${tenant}/${edge}`, JSON.stringify(kept));
}

/** Clear what this device keeps for `edge` in `tenant` at `origin`: its seed, and its edge secret. */
export function forgetEdge(
  storage: DeviceStorage,
  origin: string,
  tenant: string,
  edge: string,
): void {
  storage.removeItem(`${SEED}${origin}/${tenant}/${edge}`);
  const secret = `${EDGE_SECRET}${origin}/${tenant}`;
  const stored = storage.getItem(secret);
  try {
    if (stored && JSON.parse(stored).edge !== edge) return;
  } catch {
    // A malformed record is nobody's; clear it.
  }
  storage.removeItem(secret);
}

function keys(storage: DeviceStorage): string[] {
  return Array.from({ length: storage.length }, (_, index) => storage.key(index)!);
}

const b64 = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
const unb64 = (text: string) =>
  Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));
