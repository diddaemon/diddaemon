/// <reference lib="dom" />
/**
 * diddaemon's browser client: one session per signed-in person, made of the edge key derived from
 * the email and password and a keri-ts web wallet in IndexedDB whose edge identifier signs with
 * that key. The edge is non-transferable and the wallet never stores its key: each open derives
 * it again and holds it in memory for the session. The wallet's keystore is encrypted under the
 * account seed, which custody holds and releases only to the account root's current edge, so the
 * wallet opens once the root exists; until then the session works in a throwaway in-memory store
 * that holds only the edge. The library keeps the edge secret and the seed on the device
 * (`device-store.ts`).
 *
 * An edge-led account's wallet is reconciled with its custodian, the root's co-member, which holds what the
 * wallet holds ({@link reconcile}): a browser without the wallet's store opens it empty, rejoins
 * the root and pulls the rest from custody; a browser with its store opens that.
 * Framework-free; `apiBase` is the diddaemon origin, so another web app can use it too.
 */
import { openWebWallet, type WebWallet, type WebWalletHealth } from "@keri-ts/wallet/web";
import { parseBytes, type SerderKERI, type Siger, type Signer } from "cesr";
import { createScope, run, spawn, suspend, withResolvers } from "effection";
import { MemStoreOpener } from "keri-ts/db";
import {
  addMailbox,
  type AgentRuntime,
  createAgentRuntime,
  Deck,
  FetchHttpClient,
  type Hab,
  type Habery,
  type KramConfig,
  messagize,
  openHabery,
  type PosterOutcomes,
  type Relay,
  relayAuthorized,
  resolveOobi,
  runAgentRuntime,
  settleRuntimeIngress,
  systemClock,
} from "keri-ts/runtime";
import { requireSent } from "../keri/delivery.ts";
import { walletKramConfig } from "../keri/kram.ts";
import {
  custodianOf,
  CustodyAnswerError,
  finishRefill,
  refillPlan,
  refillRoutes,
  restoreHistory,
  storeHistory,
  type WalletHistory,
  type WalletStatus,
} from "../keri/refill.ts";
import { rootInception, rootRotation } from "../keri/root.ts";
import { escrowedSchemaOobis } from "../keri/schemas.ts";
import { keystoreSecret, newAccountSeed, requestSeed, SeedRequestRefused } from "../keri/seed.ts";
import { signHttpRequest } from "../signing/http.ts";
import {
  type DeviceStorage,
  deviceStorage,
  forgetEdge,
  type KeptSeed,
  storedEdgeSecret,
  storedSeed,
  storeEdgeSecret,
  storeSeed,
} from "./device-store.ts";
import {
  type DerivedEdge,
  EDGE_DERIVATION_PROFILE,
  edgeFromSalt,
  stretchEdgeSalt,
  validateAccountEmail,
} from "./edge.ts";
import type { MemberRole } from "../kernel/members.ts";
import { CAPABILITIES, type Capability, SUPPORTED_CAPABILITIES } from "../account-profile.ts";
import type { EdgePublicEvidence } from "./edge-evidence.ts";
import type { AccountLead } from "../account-profile.ts";

export { type DeviceStorage, keepEdgeSecret } from "./device-store.ts";

/** The local alias of an edge identifier in the wallet. */
export const edgeAlias = (edge: string) => `${EDGE_DERIVATION_PROFILE.stem}${edge}`;
/** The local alias of the account group in the wallet. */
export const ACCOUNT_ALIAS = "account";

export interface SessionOptions {
  /** Origin of the diddaemon API, for example `https://diddaemon.example`. */
  apiBase: string;
  /**
   * The tenant the account is in, sent as `DIDDaemon-Tenant` on every signed call; diddaemon's
   * own page uses `default`.
   */
  tenant: string;
  /**
   * The typed email and password. Without a password the session opens from the edge secret this
   * device keeps for `apiBase` (for `email`, when given), or fails with
   * {@link PasswordRequiredError}.
   */
  email?: string;
  password?: string;
  /**
   * Only for an account the server already knows (sign-in): on a device with no seed for this
   * edge, a signed pairing read must succeed first, so a wrong password fails with
   * {@link ApiError} 401 and keeps nothing.
   */
  existing?: boolean;
  /**
   * Where the library keeps the edge secret and the account seed on this device: the runtime's
   * `localStorage` by default, or process memory where there is none. A server or CLI that signs
   * in as an edge passes its own.
   */
  storage?: DeviceStorage;
}

export interface Session {
  readonly apiBase: string;
  readonly tenant: string;
  /** The canonical email. */
  readonly email: string;
  /** The session's edge; {@link changePassword} replaces it once the root's rotation commits. */
  readonly edge: EdgePublicEvidence;
  /**
   * The wallet. It opens with the account seed: at `openSession` on a device that keeps the seed,
   * otherwise in `completeEnrollment` or `signIn` once custody released it. Reading it before then
   * throws.
   */
  readonly wallet: WebWallet;
  /**
   * Whether the open wallet has been reconciled with custody since it opened: true once a
   * reconcile has asked custody for every presentation answer it holds and tried to import them,
   * and always for a service-led account. An import can fail, so this does not say the wallet holds
   * each answer: {@link custodyAnswered} does. While false the wallet may hold a verifier's
   * request from its mailbox without the answer it already gave, so `listRequests` lists no
   * unanswered request.
   */
  readonly reconciled: boolean;
  /**
   * The Applies custody's last `/status` listed as answered threads, for the open wallet; empty
   * before a reconcile. A request in it was answered, here or elsewhere, whether or not the
   * wallet imported the answer, so `listRequests` lists it as answered and `presentCredential`
   * refuses it.
   */
  readonly custodyAnswered: ReadonlySet<string>;
  /** Close the wallet and the throwaway store, and zero the edge signer. */
  close(): Promise<void>;
}

/** No password was given and this device keeps no edge secret for the account. */
export class PasswordRequiredError extends Error {
  override name = "PasswordRequiredError";
  constructor() {
    super("Enter the password to sign in on this device.");
  }
}
/** `changePassword` was given a current password that is not this session's. */
export class WrongPasswordError extends Error {
  override name = "WrongPasswordError";
  constructor() {
    super("The current password is incorrect.");
  }
}

export type { AccountLead, Capability, MemberRole };
export { CAPABILITIES, SUPPORTED_CAPABILITIES };

export interface AccountSummary {
  id: string;
  /** The role of the member that leads the account's root; it never changes. */
  lead: AccountLead;
  /** What the account may do with credentials. */
  capabilities: Capability[];
  status: string;
  /** The account root: a group identifier this wallet's edge is a signing member of. */
  group: string;
  /**
   * Members in key order; the first is the lead: `[edge, custodian]` for an edge-led account,
   * `[service, edge, custodian]` for a service-led account.
   */
  members: { role: MemberRole; aid: string; you: boolean }[];
}

/** Where `completeEnrollment` is. */
export type EnrollmentStage =
  | "preparing"
  | "signing"
  | "settling"
  | "joining"
  | "agent"
  | "ready";

/** Where `changePassword`, `confirmRecovery` and `finishRotation` are in the root's rotation. */
export type RotationStage = "requesting" | "authorizing" | "committing";

export interface EnrollmentOptions {
  onProgress?: (stage: EnrollmentStage | RotationStage) => void;
  /** Overall budget; default three minutes. */
  timeoutMs?: number;
}

/** A diddaemon API answer other than 2xx; `code` is the service's error code, when it gives one. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly retryAfter: string | null,
    readonly code?: string,
  ) {
    super(message);
  }
}

/**
 * What a wait rejects with when the service ends the work it was waiting for: an enrollment, an
 * issuance, a presentation request, or the wallet's side of one. `reason` is the service's (or
 * keri-ts's) own text; the work is over and will not resume, so do not retry the wait.
 */
export class OperationFailedError extends Error {
  constructor(readonly reason: string) {
    super(`The operation failed: ${reason}`);
    this.name = "OperationFailedError";
  }
}

/** `GET /v1/config`. */
interface Config {
  /** How long the server's agents hold an exchange open; the wallet holds it open as long. */
  kram: { exchange_lifetime_ms: number };
}

/** A pairing read that names the account's agent. */
type NamedPairing = Pairing & { agent: Relay };

interface Pairing {
  account: { id: string; lead: AccountLead; capabilities: Capability[]; status: string };
  /** The root, and its KEL once custody holds the accepted inception. */
  group: { aid: string; kel: string | null } | null;
  /**
   * `url` is where a member is reached; `introduction` the OOBI material to reach it. The
   * custodian has no location of its own: its introduction carries its KEL, its agent
   * identifier's inception and location, and its `agent` end role naming that identifier, and
   * its `url` is the agent's, `{custody URL}/{agent AID}`.
   */
  members: { role: MemberRole; aid: string; url: string | null; introduction: string | null }[];
  /**
   * The account's agent, which the wallet and the throwaway store relay every KERI message
   * through: an edge-led account's CustodyAgent, a service-led account's ServiceAgent. `oobi` is the agent's
   * own controller OOBI, `{agent path}/oobi/{agent AID}/controller`. Null until the agent exists.
   */
  agent: Relay | null;
  /** `expected`: the SAID of the inception the root must have, once custody has named the root. */
  enrollment: { state: string; expected: string | null; reason: string | null };
  /**
   * The account's latest rotation; `expected`: the SAID of the rotation the root must have next,
   * once custody has named it.
   */
  rotation: { state: string; expected: string | null; reason: string | null } | null;
}

/** The throwaway store: in memory, holding the held edge and nothing it keeps. */
interface EdgeStore {
  hby: Habery;
  runtime: AgentRuntime;
  edge: Hab;
  close(): Promise<void>;
}

/** What only the library holds for an open session. */
interface Held {
  /** Where the session keeps what it keeps on the device. */
  storage: DeviceStorage;
  signer: Signer;
  derived: DerivedEdge;
  /** The edge secret, until the wallet opens and the library keeps it (or the session closes). */
  salt: Uint8Array;
  wallet?: WebWallet;
  /**
   * The wallet a reconcile restored the presentation answers into. {@link Session.reconciled} is
   * whether it is the open wallet, so a wallet that was closed, deleted or replaced is
   * unreconciled again with no reset.
   */
  reconciledWallet?: WebWallet;
  /** The Applies custody listed as answered threads at the last reconcile, for that wallet. */
  custodyAnswered?: { wallet: WebWallet; applies: ReadonlySet<string> };
  /** What the wallet opened with: the account seed, the root and the account's agent. */
  kept?: KeptSeed;
  /** The account's lead, once a sign-in read it: only an edge-led account's wallet reconciles. */
  lead?: AccountLead;
  /** The reconcile in progress, which every caller shares. */
  reconciling?: Promise<void>;
  /** Set while the account's agent does not answer `/status`. */
  unreachable?: boolean;
  store?: Promise<EdgeStore>;
  /** The wallet closing, which an open waits for (it holds the store's lock until it is done). */
  closing?: Promise<void>;
  /** The server's `/v1/config`, read once per session. */
  config?: Promise<Config>;
}

const held = new WeakMap<Session, Held>();

function heldOf(session: Session): Held {
  const state = held.get(session);
  if (!state) throw new Error("The session is closed.");
  return state;
}

/** The server's `/v1/config`, read at the session's first need of it. */
function serverConfig(session: Session): Promise<Config> {
  const state = heldOf(session);
  return state.config ??= (async () => {
    const response = await fetch(`${session.apiBase}/v1/config`);
    const config = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new ApiError(
        response.status,
        config.message ?? "The service configuration is unavailable",
        null,
      );
    }
    return config as Config;
  })().catch((error) => {
    state.config = undefined;
    throw error;
  });
}

/**
 * The KRAM option the wallet and the throwaway store open with: the wallet's windows, with the
 * server's exchange lifetime for exchange messages (src/keri/kram.ts `walletKramConfig`).
 */
async function sessionKram(session: Session) {
  return walletKramConfig((await serverConfig(session)).kram.exchange_lifetime_ms);
}

/** Where a signed call goes: the API origin and the tenant it acts in. */
interface Place {
  readonly apiBase: string;
  readonly tenant: string;
}

/** Sign `request` as `edge` in `tenant` (docs/http-request-signing.md). */
function signAs(
  signer: Signer,
  edge: string,
  tenant: string,
  request: Request,
  maxBodyBytes = 16_384,
): Promise<Request> {
  return signHttpRequest(request, { signer, resource: edge, tenant, maxBodyBytes });
}

/** A non-2xx answer as {@link ApiError}. */
async function refusal(response: Response): Promise<ApiError> {
  const result = await response.json().catch(() => ({}));
  return new ApiError(
    response.status,
    result.message ?? "Request failed",
    response.headers.get("retry-after"),
    result.code,
  );
}

/**
 * One JSON call to `place` signed as `edge`, a POST when `body` is given; a non-2xx answer
 * throws {@link ApiError}.
 */
async function callAs<T>(
  { apiBase, tenant }: Place,
  signer: Signer,
  edge: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const request = new Request(
    new URL(path, apiBase),
    body === undefined ? undefined : {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    },
  );
  const response = await fetch(await signAs(signer, edge, tenant, request));
  if (!response.ok) throw await refusal(response);
  return await response.json() as T;
}

/**
 * Put the edge in a store opened with the edge's signer held (`heldSigners`): on first use, adopt
 * its signed inception keyless, so the store holds the edge's KEL and never its key.
 */
export function adoptEdge(hby: Habery, edge: DerivedEdge): void {
  if (hby.habs.has(edge.evidence.aid)) return;
  hby.makeSignedHab(edgeAlias(edge.evidence.aid), undefined, {
    serder: edge.inception,
    sigers: edge.sigers,
  });
}

/**
 * The wallet's IndexedDB name: one wallet per account, named by its root.
 */
const walletName = (root: string) => `diddaemon-${root}`;

/** The account's agent's own path, `{role URL}/{agent AID}`, from its controller OOBI. */
const agentPath = (relay: Relay) => relay.oobi.slice(0, relay.oobi.indexOf("/oobi/"));

/**
 * Open the session's throwaway store: a keri-ts Habery in memory under a random seed, holding
 * the edge, with its runtime running in relay mode through the account's agent `relay`. It
 * authorizes the agent as the edge's mailbox, authors and delivers a root event through it, and
 * requests the seed, so the sealed reply never enters the wallet. Gone when
 * it closes.
 */
async function openEdgeStore(
  derived: DerivedEdge,
  kram: KramConfig,
  relay: Relay,
): Promise<EdgeStore> {
  const [scope, destroy] = createScope();
  const opened = withResolvers<EdgeStore>();
  // The store lives as long as this task: it suspends once the store is open, until destroyed.
  scope.run(function* () {
    const hby = yield* openHabery({
      name: "edge",
      opener: new MemStoreOpener(),
      skipConfig: true,
      ...keystoreSecret(newAccountSeed()),
      heldSigners: [derived.signer],
    });
    try {
      // KRAM as in the wallet: the custodian's sealed seed reply is an exchange like any other.
      const runtime = yield* createAgentRuntime(hby, new FetchHttpClient(), systemClock, {
        kram,
        relay,
      });
      try {
        adoptEdge(hby, derived);
        const edge = hby.habs.get(derived.evidence.aid)!;
        yield* spawn(() => runAgentRuntime(runtime, { hab: edge, pollMailbox: false }));
        opened.resolve({ hby, runtime, edge, close: () => destroy() });
        yield* suspend();
      } finally {
        yield* runtime.close();
      }
    } finally {
      yield* hby.close(true);
    }
  }).catch((error) => {
    opened.reject(error);
    void destroy();
  });
  return await run(() => opened.operation);
}

function edgeStore(session: Session, relay: Relay): Promise<EdgeStore> {
  const state = heldOf(session);
  return state.store ??= sessionKram(session).then((kram) =>
    openEdgeStore(state.derived, kram, relay)
  );
}

/**
 * Make the account's agent the store's edge's mailbox, before the edge sends a root event
 * through it: resolve the agent's OOBI, then post the edge's `mailbox` reply and KEL to the
 * agent's `mailboxes` route. A store whose edge already names the agent is left as it is.
 */
async function meetAgent(store: EdgeStore, relay: Relay): Promise<void> {
  const { hby, runtime, edge } = store;
  if (relayAuthorized(hby, edge.pre, relay)) return;
  await run(function* () {
    const resolved = yield* resolveOobi(
      runtime.results,
      { oobiery: runtime.oobiery, db: hby.db },
      relay.oobi,
    );
    if (resolved.status.state !== "resolved") {
      throw new Error(`The account's agent OOBI ${resolved.status.state}`);
    }
    const status = yield* addMailbox(
      {
        hby,
        http: runtime.http,
        reactor: runtime.reactor,
        protocol: runtime.protocol,
        clock: runtime.clock,
      },
      edge,
      relay.aid,
    );
    if (status.state !== "authorized") {
      throw new Error(`The account's agent did not authorize the edge: ${status.state}`);
    }
  });
}

/**
 * Open the wallet with the account seed, the edge's signer held and the edge in it. A browser
 * with the wallet's store opens it; a browser without it
 * opens it empty, and the root is rejoined and the rest pulled from custody ({@link reconcile}).
 */
async function openWallet(session: Session, kept: KeptSeed): Promise<WebWallet> {
  const state = heldOf(session);
  const { seed, root, relay } = kept;
  await state.closing?.catch(() => {});
  state.kept = kept;
  const wallet = await startWallet(session, walletName(root), seed, relay);
  // The library keeps the edge secret once the wallet opens, unless switched off.
  storeEdgeSecret(state.storage, session.apiBase, session.tenant, {
    email: session.email,
    edge: session.edge.aid,
    salt: state.salt,
  });
  return wallet;
}

/**
 * Open the wallet's stores with the account seed, the edge's signer held as it opens (so its
 * runtime's first poll for the edge is signed), delivering through the account's agent `relay`,
 * and put the edge in it.
 */
async function startWallet(
  session: Session,
  name: string,
  seed: string,
  relay: Relay,
): Promise<WebWallet> {
  const state = heldOf(session);
  const kram = await sessionKram(session);
  const wallet = await openWebWallet({
    name,
    ...keystoreSecret(seed),
    heldSigners: [state.signer],
    // The wallet's KRAM windows, stated rather than left to the library (src/keri/kram.ts).
    runtime: { kram },
    // The wallet sends, queries, polls and resolves OOBIs only through the account's agent.
    delivery: relay,
  });
  try {
    adoptEdge(wallet.hby, state.derived);
    // The wallet holds two identifiers, the edge and the account's root, and a query that names no
    // signer goes out only when one is the default. The edge signs: it is the one the agent serves.
    wallet.runtime.querying.configure({ hab: wallet.hby.habs.get(state.derived.evidence.aid)! });
  } catch (error) {
    await wallet.close();
    throw error;
  }
  state.wallet = wallet;
  return wallet;
}

/** Close the open wallet, if any; resolves once every close so far is done. */
function closeWallet(state: Held): Promise<void> {
  const { wallet } = state;
  state.wallet = undefined;
  const previous = state.closing ?? Promise.resolve();
  const closing = (async () => {
    await previous.catch(() => {});
    await wallet?.close();
  })();
  state.closing = closing;
  return closing;
}

/**
 * Close the open wallet, if any, and delete this browser's store of the account's wallet, so the
 * next open starts empty: no store ever holds two edges.
 */
async function deleteWallet(state: Held, root: string): Promise<void> {
  await closeWallet(state);
  const factory = globalThis.indexedDB, name = walletName(root);
  for (const { name: database } of await factory.databases()) {
    if (database && isWalletDatabase(name, database)) await deleteDatabase(factory, database);
  }
}

/** Whether `database` is one of the durable databases keri-ts keeps for the wallet `name`. */
function isWalletDatabase(name: string, database: string): boolean {
  if (!database.startsWith("keri-ts:[")) return false;
  try {
    const [base, store, family, kind, ...rest] = JSON.parse(database.slice("keri-ts:".length));
    return base === "" && store === name && typeof family === "string" && kind === "durable" &&
      rest.length === 0;
  } catch {
    return false; // Not one of keri-ts's names.
  }
}

function deleteDatabase(factory: IDBFactory, name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const deleting = factory.deleteDatabase(name);
    deleting.onsuccess = () => resolve();
    deleting.onerror = () => reject(deleting.error);
    deleting.onblocked = () => reject(new Error(`${name} is open elsewhere`));
  });
}

/**
 * Derive the edge (from the password, or from the edge secret this device keeps) and open the
 * session. On a device that keeps the account seed for this edge the wallet opens now, with no
 * call to custody; otherwise it opens once custody
 * releases the seed (`completeEnrollment`, `signIn`). A wrong password derives another edge,
 * which has no seed here and no account; with `existing`, the server refuses it before anything
 * is kept.
 */
export async function openSession(options: SessionOptions): Promise<Session> {
  const { apiBase, tenant, existing = false, storage = deviceStorage() } = options;
  const origin = new URL(apiBase).origin;
  let email: string, salt: Uint8Array;
  let fromStore = false;
  if (options.password !== undefined) {
    if (options.email === undefined) throw new Error("An email is required with a password");
    email = validateAccountEmail(options.email);
    salt = await stretchEdgeSalt(tenant, email, options.password);
  } else {
    const stored = storedEdgeSecret(storage, origin, tenant);
    if (
      !stored ||
      (options.email !== undefined && validateAccountEmail(options.email) !== stored.email)
    ) {
      stored?.salt.fill(0);
      throw new PasswordRequiredError();
    }
    ({ email, salt } = stored);
    fromStore = true;
  }
  let derived: DerivedEdge;
  try {
    derived = edgeFromSalt(salt);
  } catch (error) {
    salt.fill(0);
    throw error;
  }
  const { signer } = derived;
  const aid = derived.evidence.aid;
  let closing: Promise<void> | undefined;
  let edge = derived.evidence;
  const session: Session = {
    apiBase: origin,
    tenant,
    email,
    get edge() {
      return held.get(session)?.derived.evidence ?? edge;
    },
    get reconciled(): boolean {
      const state = held.get(session);
      if (!state?.wallet) return false;
      return state.reconciledWallet === state.wallet;
    },
    get custodyAnswered(): ReadonlySet<string> {
      const answered = held.get(session)?.custodyAnswered;
      if (!answered || answered.wallet !== held.get(session)?.wallet) return new Set();
      return answered.applies;
    },
    get wallet(): WebWallet {
      const state = held.get(session);
      if (!state?.wallet) {
        throw new Error("The wallet opens once the account root exists; sign in first.");
      }
      return state.wallet;
    },
    close: () =>
      closing ??= (async () => {
        const state = held.get(session);
        if (state) edge = state.derived.evidence;
        held.delete(session);
        try {
          if (state) await closeWallet(state);
          await (await state?.store?.catch(() => undefined))?.close();
        } finally {
          if (state) {
            state.salt.fill(0);
            state.signer.raw.fill(0);
          }
        }
      })(),
  };
  held.set(session, { storage, signer, derived, salt });
  try {
    const kept = storedSeed(storage, origin, tenant, aid);
    if (kept) {
      try {
        await openWallet(session, kept);
      } catch (error) {
        // The service refuses an edge that is no longer the account's: forget what is kept for it.
        if (error instanceof ApiError && error.status === 401) {
          forgetEdge(storage, origin, tenant, aid);
        }
        throw error;
      }
    } else if (existing) {
      const path = `${origin}/v1/edges/${aid}/pairing`;
      const known = await fetch(await signAs(signer, aid, tenant, new Request(path)));
      if (!known.ok) {
        // An edge secret kept for an edge with no account is of no use: forget it.
        if (fromStore) forgetEdge(storage, origin, tenant, aid);
        throw new ApiError(known.status, "No account has this edge", null);
      }
    }
    return session;
  } catch (error) {
    await session.close();
    throw error;
  }
}

/** Close the session and clear what the library keeps on this device for its edge. */
export async function signOut(session: Session): Promise<void> {
  forgetEdge(heldOf(session).storage, session.apiBase, session.tenant, session.edge.aid);
  await session.close();
}

/** Sign `request` with the session's edge key (docs/http-request-signing.md). */
export async function signRequest(session: Session, request: Request): Promise<Request> {
  return await signAs(heldOf(session).signer, session.edge.aid, session.tenant, request);
}

/** `fetch` one request signed with the session's edge key; relative inputs resolve to `apiBase`. */
export async function signedFetch(
  session: Session,
  input: string | URL,
  init?: RequestInit,
): Promise<Response> {
  return await fetch(
    await signRequest(session, new Request(new URL(input, session.apiBase), init)),
  );
}

/** One signed JSON call, a POST when `body` is given; a non-2xx answer throws {@link ApiError}. */
export async function apiCall<T>(session: Session, path: string, body?: unknown): Promise<T> {
  return await callAs(session, heldOf(session).signer, session.edge.aid, path, body);
}

function edgeHab(session: Session): Hab {
  return session.wallet.hby.habs.get(session.edge.aid)!;
}

const decode = (base64: string) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));

/** Process OOBI-style CESR material into a store's runtime. */
async function ingest(runtime: AgentRuntime, material: Uint8Array[]): Promise<void> {
  await run(() => settleRuntimeIngress(runtime, material));
}

/** The members' introductions in a pairing read, as CESR. */
const introductions = (pairing: Pairing) =>
  pairing.members.flatMap((m) => m.introduction ? [decode(m.introduction)] : []);

/**
 * Take the onboarding steps the wallet lists for its relay (`relayStatus()`), in its order:
 * resolve the agent's OOBI, make the agent each edge's mailbox, and make it the account root's
 * mailbox (the group's reply, which an edge-led account's edge signature alone completes; an
 * account's root already names it, and its wallet holds that reply from its rejoin). Then
 * nothing may be missing, and the agent must hold each root's reply ({@link deliverRootMailbox}),
 * by `deadline`.
 */
async function onboard(wallet: WebWallet, relay: Relay, deadline: number): Promise<void> {
  for (const next of wallet.relayStatus()) {
    if (next.step === "resolve-oobi") {
      const resolved = await wallet.oobis.resolve(next.oobi);
      if (resolved.outcome !== "resolved") throw new Error(`The agent's OOBI ${resolved.outcome}`);
    } else if (next.step === "authorize-member") {
      const added = await wallet.mailboxes.add(next.pre, relay.aid);
      if (added.outcome !== "authorized") {
        throw new Error(`The account's agent did not authorize the edge: ${added.outcome}`);
      }
    } else {
      await wallet.groups.proposeMailbox(next.pre, relay.aid);
      const done = await wallet.groups.completeMailbox(next.pre, relay.aid);
      if (done.outcome !== "authorized") throw new Error(`The group mailbox was ${done.outcome}`);
    }
  }
  const missing = wallet.relayStatus();
  if (missing.length > 0) {
    throw new Error(`The wallet's relay is not ready: ${JSON.stringify(missing)}`);
  }
  const { hby } = wallet;
  for (const hab of hby.habs.values()) {
    if (hby.db.getHab(hab.pre)?.mid) await deliverRootMailbox(wallet, relay, hab.pre, deadline);
  }
}

/**
 * Make sure the account's agent holds the root's `mailbox` reply naming it, delivering the
 * reply again when it does not. keri-ts accepts the reply in the wallet as the edge signs it,
 * before it reaches the agent, and keeps no outbox of the delivery: a page that navigates away
 * mid-delivery leaves a wallet whose relay status lists nothing missing while its agent cannot
 * route to the root, so nothing can reach the account. So this reads the agent's own state: the
 * root's mailbox OOBI as the agent serves it. When that names no route, the wallet posts its
 * accepted reply to the agent's mailbox admin route again, then reads until the agent serves it.
 * An agent that already holds it is sent nothing.
 */
async function deliverRootMailbox(
  wallet: WebWallet,
  relay: Relay,
  root: string,
  deadline: number,
): Promise<void> {
  for (let sent = false;;) {
    if (await agentServesRootMailbox(relay, root)) return;
    if (!sent) {
      const done = await wallet.groups.completeMailbox(root, relay.aid);
      if (done.outcome !== "authorized") {
        throw new Error(`Delivering the root's mailbox reply again was ${done.outcome}`);
      }
      sent = true;
      continue;
    }
    if (Date.now() > deadline) {
      throw new Error("Timed out waiting for the account's agent to hold the root's mailbox reply");
    }
    await pause(500);
  }
}

/** Whether the root's mailbox OOBI, as the account's agent serves it, names the agent. */
async function agentServesRootMailbox(relay: Relay, root: string): Promise<boolean> {
  const served = await fetch(`${agentPath(relay)}/oobi/${root}/mailbox/${relay.aid}`);
  if (!served.ok) {
    await served.body?.cancel();
    return false;
  }
  return parseBytes(new Uint8Array(await served.arrayBuffer())).some(({ body }) => {
    const reply = body as SerderKERI;
    const a = reply.sad?.a as { cid?: string; role?: string; eid?: string } | undefined;
    return reply.ilk === "rpy" && reply.route === "/end/role/add" && a?.cid === root &&
      a?.role === "mailbox" && a?.eid === relay.aid;
  });
}

/**
 * Resolve from the account's own agent, whose URL is `agentUrl`, each schema of `saids` the wallet
 * does not hold, and each one an exchange in its missing-schema escrow waits on, by its data OOBI
 * `{agent URL}/oobi/{said}`: keri-ts pins the bytes only when they are the SAID's. The account's
 * agent resolved the schema of every Grant to the root before the issuer sent it, so it serves the
 * schemas of everything the account holds, listed by its tenant or not. Resolves to the URLs that
 * did not resolve, each with keri-ts's reason.
 */
export async function resolveSchemas(
  session: Session,
  agentUrl: string,
  saids: readonly string[] = [],
): Promise<{ url: string; reason: string }[]> {
  const { hby, oobis } = session.wallet;
  const base = agentUrl.replace(/\/+$/, "");
  const urls = new Set([
    ...saids.filter((said) => !hby.db.schema.get(said)).map((said) => `${base}/oobi/${said}`),
    ...escrowedSchemaOobis(hby, base),
  ]);
  const unresolved = [];
  for (const url of urls) {
    const resolved = await oobis.resolve(url);
    if (resolved.outcome !== "resolved") {
      unresolved.push({
        url,
        reason: resolved.outcome === "failed" ? resolved.reason : "timed out",
      });
    }
  }
  return unresolved;
}

/**
 * Reconcile an edge-led account's wallet with custody, the root's co-member, on the account's agent's refill routes, each request an `exn` naming the root and signed
 * by this edge (src/keri/refill.ts):
 *
 * 1. `/status`: what custody holds for the root: disclosures, presentation threads (the requests
 *    the group answered) and registry roots.
 * 2. `restoreHistory`: pull and import the disclosures the wallet lacks, rebuild the inventory,
 *    then pull and import the presentation threads it lacks any message of. The schemas of
 *    custody's credentials are resolved from the account's agent before the first import. The wallet is then reconciled
 *    ({@link Session.reconciled}). A thread that does not import is logged, so the Applies the
 *    status listed are kept ({@link Session.custodyAnswered}) and read as answered either way.
 * 3. `finishRefill`: pull a root copy of each registry custody holds and the wallet does not, and
 *    wait for its keeper to hold each; push the disclosures and threads custody lacks.
 *
 * Import and rebuild are idempotent, so an interrupted reconcile is repeated whole. Callers share
 * the reconcile in progress; nothing is done for a service-led account. When `/status` does not
 * answer, {@link walletHealth} reads `custody-unreachable` and the wallet keeps what it holds. A 403
 * means this edge is no longer the root's: the library forgets what it keeps for it, closes the
 * wallet, deletes its store, and rejects with {@link ApiError} 403, as a refused sign-in does.
 */
export function reconcile(session: Session): Promise<void> {
  const state = heldOf(session);
  return state.reconciling ??= reconcileWallet(session, state).finally(() => {
    state.reconciling = undefined;
  });
}

async function reconcileWallet(session: Session, state: Held): Promise<void> {
  if (state.lead !== "edge") {
    state.reconciledWallet = state.wallet;
    return;
  }
  const { root, relay } = state.kept!;
  const wallet = session.wallet;
  const edge = edgeHab(session);
  const routes = refillRoutes({
    url: agentPath(relay),
    runtime: wallet.runtime,
    edge,
    root,
    custodian: custodianOf(wallet.hby, root),
  });

  let status: WalletStatus;
  try {
    status = await routes.status();
    state.unreachable = false;
  } catch (error) {
    const refused = error instanceof CustodyAnswerError && error.status === 403;
    if (!refused) {
      // Not answering and answering with a refusal both leave the wallet as it is; say which.
      console.error("The account's agent did not give its refill status:", error);
      state.unreachable = true;
      return;
    }
    forgetEdge(state.storage, session.apiBase, session.tenant, session.edge.aid);
    await deleteWallet(state, root);
    throw new ApiError(403, "The account's agent refused this device's edge: sign in again.", null);
  }

  state.custodyAnswered = {
    wallet,
    applies: new Set(status.presentations.map((thread) => thread.apply)),
  };

  // A stream carries no schemas: the ones custody's credentials name are resolved from the
  // account's agent once, before the first import.
  let schemas: Promise<void> | undefined;
  const resolveHeld = async () => {
    const unresolved = await resolveSchemas(session, agentPath(relay), status.schemas);
    if (unresolved.length) {
      const [{ url, reason }] = unresolved;
      throw new Error(`The schema OOBI ${url} did not resolve: ${reason}`);
    }
  };
  const history: WalletHistory = {
    ...storeHistory({ runtime: wallet.runtime, edge, root }),
    import: async (bytes) => {
      await (schemas ??= resolveHeld());
      return await wallet.credentials.importStream(bytes);
    },
    rebuild: () => wallet.credentials.rebuild(),
  };
  const plan = refillPlan(history.holdings(), status);
  await restoreHistory(routes, history, plan.pull);
  state.reconciledWallet = wallet;
  await finishRefill(routes, history, plan);
}

/**
 * Ask for an account with the edge's inception. Returns the operation id; the server emails a
 * link carrying it.
 */
export async function signUp(
  session: Session,
  { operationId = crypto.randomUUID() }: { operationId?: string } = {},
): Promise<string> {
  await apiCall(session, "/v1/auth/signup", {
    email: session.email,
    edge: session.edge.inceptionBase64,
    operation_id: operationId,
  });
  return operationId;
}

/** Redeem the emailed link's token as the edge that signed up. */
export async function verifyEmail(
  session: Session,
  { token, operationId }: { token: string; operationId: string },
): Promise<void> {
  await apiCall(session, "/v1/auth/verify-email", {
    token,
    edge: session.edge.inceptionBase64,
    operation_id: operationId,
  });
}

function summary(session: Session, pairing: Pairing): AccountSummary {
  return {
    id: pairing.account.id,
    lead: pairing.account.lead,
    capabilities: pairing.account.capabilities,
    status: pairing.account.status,
    group: pairing.group!.aid,
    members: pairing.members.map((m) => ({
      role: m.role,
      aid: m.aid,
      you: m.aid === session.edge.aid,
    })),
  };
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Whether the wallet holds the account root as a local group, with this edge as its recorded
 * local member, and accepted key state whose signing keys include this edge's (a
 * non-transferable edge's AID is its key).
 */
function joined(wallet: WebWallet, pairing: Pairing, edge: string): boolean {
  const group = pairing.group && wallet.hby.habs.get(pairing.group.aid);
  return wallet.hby.db.getHab(pairing.group!.aid)?.mid === edge &&
    !!group?.kever?.verfers.some((verfer) => verfer.qb64 === edge);
}

/**
 * Author an edge-led account's root in the throwaway store: compute its inception from this edge's key
 * and the custodian's keys (from the custodian's KEL, which the store has verified), check it is
 * the root the service names, sign it alone at index 0, and deliver it to the custodian through
 * the account's agent (`deliverToCustodian`). One signature meets the threshold, so the root
 * exists from here on; custody signs nothing.
 */
async function deliverInception(
  session: Session,
  store: EdgeStore,
  pairing: Pairing,
): Promise<void> {
  const custodianAid = pairing.members.find((m) => m.role === "custodian")!.aid;
  const custodian = store.hby.db.getKever(custodianAid);
  if (!custodian) throw new Error("The custodian's key state did not verify");
  const event = rootInception(
    session.edge.key,
    custodian.verfers[0].qb64,
    custodian.ndigers[0].qb64,
  );
  if (event.pre !== pairing.group!.aid || event.said !== pairing.enrollment.expected) {
    throw new Error("The account root the service names is not the one this edge computes");
  }
  const sigers = [heldOf(session).signer.sign(event.raw, { index: 0, only: true }) as Siger];
  await deliverToCustodian(store, custodianAid, messagize(event, { sigers, pipelined: false }));
}

/**
 * Deliver signed bytes from the store's edge to the custodian through the store's Poster, which
 * runs in relay mode: one `/fwd` to the account's agent, which ingests it for its local custodian.
 */
async function deliverToCustodian(
  store: EdgeStore,
  custodian: string,
  signed: Uint8Array,
): Promise<void> {
  const { postman } = store.runtime;
  await run(function* () {
    const outcomes: PosterOutcomes = new Deck();
    postman.sendStream({
      src: store.edge.pre,
      dest: custodian,
      topic: "/replay",
      msgs: [signed],
    }, outcomes);
    yield* requireSent(postman, outcomes, "Delivery to the custodian");
  });
}

/**
 * Obtain the account seed and open the wallet with it. In the throwaway store: ingest the
 * members' introductions and the root's KEL from the pairing read, ask the custodian for the seed
 * as the root's edge, and open the reply there, authenticated as the account's custodian. The
 * library keeps the seed as received, then opens the wallet and closes the throwaway store. A
 * refusal (this edge is not the root's current edge) clears what the library kept for the edge.
 */
async function obtainSeedAndOpen(session: Session, pairing: NamedPairing): Promise<WebWallet> {
  const relay = pairing.agent;
  const store = await edgeStore(session, relay);
  await ingest(store.runtime, [...introductions(pairing), decode(pairing.group!.kel!)]);
  const custodian = pairing.members.find((m) => m.role === "custodian")!;
  let seed: string;
  try {
    seed = await run(() =>
      requestSeed(store.runtime, store.edge, {
        url: custodian.url!,
        root: pairing.group!.aid,
        custodian: custodian.aid,
      })
    );
  } catch (error) {
    if (error instanceof SeedRequestRefused) {
      forgetEdge(heldOf(session).storage, session.apiBase, session.tenant, session.edge.aid);
      throw new ApiError(error.status, error.message, null);
    }
    throw error;
  }
  const kept = { seed, root: pairing.group!.aid, relay };
  storeSeed(heldOf(session).storage, session.apiBase, session.tenant, session.edge.aid, kept);
  const wallet = await openWallet(session, kept);
  const state = heldOf(session);
  const closing = state.store;
  state.store = undefined;
  await (await closing)?.close();
  return wallet;
}

/**
 * Follow the account through the server's pairing data until it is ready, then bring the wallet
 * to the accepted root. An edge-led account's edge first authors the root's inception and delivers it to
 * the custodian from the throwaway store; a service-led account's agent authors its own, and its edge
 * signs nothing. Once the root is ready, a device without the account seed obtains it from
 * custody and opens the wallet (`openWallet`). A store whose root names another edge as its local
 * member (the root rotated to this edge since) is deleted and the wallet opened again empty. When
 * the wallet holds no root, it records the accepted root. A
 * edge-led account enrolling here adopts it (`joinGroupHab` on the root's KEL from the pairing data): the
 * root's mailbox OOBI does not exist yet. Otherwise (a service-led account, or an edge-led account's browser
 * without the wallet's store) the wallet rejoins it by the root's mailbox OOBI at its agent, which
 * also gives it the root's mailbox reply. Then the wallet takes the relay's onboarding steps until
 * none is missing ({@link onboard}); for an enrolling edge-led account that ends with the root's mailbox
 * reply naming its agent. An edge-led account's rejoin that wrote the root's record (`written`) means the
 * wallet holds none of its credentials either, so it is reconciled with custody ({@link
 * reconcile}) before this resolves.
 */
export async function completeEnrollment(
  session: Session,
  { onProgress = () => {}, timeoutMs = 180_000 }: EnrollmentOptions = {},
): Promise<AccountSummary> {
  const deadline = Date.now() + timeoutMs, state = heldOf(session);
  const pairingPath = `/v1/edges/${session.edge.aid}/pairing`;
  const readPairing = async () => {
    const read = await apiCall<Pairing>(session, pairingPath);
    if (read.enrollment.state === "failed") {
      throw new OperationFailedError(read.enrollment.reason ?? "enrollment failed");
    }
    return read;
  };
  const until = async <T>(read: () => Promise<T | undefined> | T | undefined, what: string) => {
    for (;;) {
      const value = await read();
      if (value !== undefined) return value;
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
      await pause(500);
    }
  };
  const ready = (read: Pairing) => read.account.status === "ready" && !!read.group?.kel;
  // The agent is named once its fact has reached the gateway: wait for it, within the deadline.
  const named = (read: Pairing): NamedPairing | undefined =>
    read.agent ? { ...read, agent: read.agent } : undefined;
  onProgress("preparing");
  let pairing = await until(async () => {
    const read = await readPairing();
    return ready(read) || read.enrollment.expected ? named(read) : undefined;
  }, "custody to name the account root and the account's agent");
  state.lead = pairing.account.lead;
  const edgeLed = state.lead === "edge", authoring = !ready(pairing) && edgeLed;
  if (authoring) {
    onProgress("signing");
    const store = await edgeStore(session, pairing.agent);
    await ingest(store.runtime, introductions(pairing));
    await meetAgent(store, pairing.agent);
    await deliverInception(session, store, pairing);
  }
  onProgress("settling");
  pairing = await until(async () => {
    const read = await readPairing();
    return ready(read) ? named(read) : undefined;
  }, "the account to be ready");
  const kept = storedSeed(state.storage, session.apiBase, session.tenant, session.edge.aid);
  let wallet = state.wallet ??
    (kept ? await openWallet(session, kept) : await obtainSeedAndOpen(session, pairing));
  const group = pairing.group!.aid, relay = pairing.agent;
  const member = wallet.hby.db.getHab(group)?.mid;
  if (member && member !== session.edge.aid) {
    // This browser's store names an edge the root no longer has: start it again empty.
    await deleteWallet(state, group);
    wallet = await openWallet(session, state.kept!);
  }
  let refill = false;
  if (!joined(wallet, pairing, session.edge.aid)) {
    onProgress("joining");
    if (authoring) {
      await ingest(wallet.runtime, [...introductions(pairing), decode(pairing.group!.kel!)]);
      // No wallet-level call adopts an accepted group, so this goes to the Habery beneath it.
      wallet.hby.joinGroupHab(
        group,
        ACCOUNT_ALIAS,
        edgeHab(session),
        pairing.members.map((m) => m.aid),
        pairing.members.filter((m) => m.role === "custodian").map((m) => m.aid),
      );
    } else {
      await ingest(wallet.runtime, introductions(pairing));
      const rejoined = await wallet.groups.rejoin({
        oobi: `${agentPath(relay)}/oobi/${group}/mailbox/${relay.aid}`,
        group,
        member: session.edge.aid,
        alias: ACCOUNT_ALIAS,
      });
      if (rejoined.outcome !== "joined") {
        throw new Error(`Rejoining the account root ${rejoined.outcome}`);
      }
      refill = edgeLed && rejoined.written;
    }
    if (!joined(wallet, pairing, session.edge.aid)) {
      throw new Error("The account root did not verify");
    }
  }
  onProgress("agent");
  await onboard(wallet, relay, deadline);
  if (refill) await reconcile(session);
  onProgress("ready");
  return summary(session, pairing);
}

/**
 * Make the account's agent this session's edge's mailbox, with no wallet, account seed or browser
 * storage: once the account is ready, the session's in-memory edge store resolves the agent's OOBI
 * and posts the edge's `mailbox` reply and KEL to the agent's `mailboxes` route ({@link meetAgent}).
 * `completeEnrollment` does the same as part of signing in. A service-led account's agent sends every
 * group message to the root's edge, and reaches it only from then on, so a service-led account whose
 * tenant's manager enrolled it, or rotated it to a new edge, runs this once as that edge before its
 * first credential operation; until then those operations answer 409 `edge_not_authorized` and the
 * manager's enrollment or rotation reads `awaiting_edge`. A store whose edge already names the
 * agent is left as it is. Throws {@link OperationFailedError} if the enrollment failed.
 */
export async function authorizeAgent(
  session: Session,
  { timeoutMs = 180_000 }: { timeoutMs?: number } = {},
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const pairingPath = `/v1/edges/${session.edge.aid}/pairing`;
  for (;;) {
    const pairing = await apiCall<Pairing>(session, pairingPath);
    if (pairing.enrollment.state === "failed") {
      throw new OperationFailedError(pairing.enrollment.reason ?? "enrollment failed");
    }
    if (pairing.account.status === "ready" && pairing.agent) {
      await meetAgent(await edgeStore(session, pairing.agent), pairing.agent);
      return;
    }
    if (Date.now() > deadline) throw new Error("Timed out waiting for the account to be ready");
    await pause(500);
  }
}

/**
 * Sign in to an existing account. A wallet that the session opened with the seed this device
 * keeps, and that already holds the account root with this edge as its member, opens with no
 * request to the service, and an edge-led account's is reconciled with custody in the background
 * ({@link reconcile}). Otherwise (a new device, cleared storage, a rotated root) it continues
 * through {@link completeEnrollment}, which obtains the seed from custody and, on a browser without
 * the wallet's store, rejoins the root and reconciles before it resolves. Throws {@link ApiError} 401 when no account has this edge, which is also what a wrong
 * password gives, and 403 when custody refuses this edge the seed (it is no longer the root's
 * edge); either way the library forgets what it kept for the edge.
 */
export async function signIn(
  session: Session,
  options: EnrollmentOptions = {},
): Promise<AccountSummary> {
  let pairing: Pairing;
  try {
    pairing = await apiCall<Pairing>(session, `/v1/edges/${session.edge.aid}/pairing`);
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      forgetEdge(heldOf(session).storage, session.apiBase, session.tenant, session.edge.aid);
    }
    throw error;
  }
  const state = heldOf(session);
  if (
    pairing.account.status === "ready" && state.wallet &&
    joined(state.wallet, pairing, session.edge.aid)
  ) {
    await onboard(state.wallet, pairing.agent!, Date.now() + (options.timeoutMs ?? 180_000));
    state.lead = pairing.account.lead;
    void reconcile(session).catch((error) => console.error(error));
    return summary(session, pairing);
  }
  return await completeEnrollment(session, options);
}

/**
 * Ask to recover the account after a forgotten password. Open the session with the email and the
 * new password (`openSession({apiBase, email, password})`, not `existing`): its edge is the new
 * edge, which signs the request and whose inception it carries. The answer is the same whether or
 * not the email has an account; if it has, the server emails a link carrying the operation id and
 * a proof. Returns the operation id.
 */
export async function recover(
  session: Session,
  { operationId = crypto.randomUUID() }: { operationId?: string } = {},
): Promise<string> {
  await apiCall(session, "/v1/auth/recovery", {
    email: session.email,
    edge: session.edge.inceptionBase64,
    operation_id: operationId,
  });
  return operationId;
}

/**
 * Finish a recovery from its emailed link, on any device: the session is opened with the email
 * and the same new password, so its edge is the one that asked. Redeem the proof, which opens the
 * rotation of the account's root to this edge, then {@link finishRotation}. Throws
 * {@link OperationFailedError} if the rotation fails, {@link ApiError} 409 when the link is
 * invalid, expired or used, or the account cannot rotate now.
 */
export async function confirmRecovery(
  session: Session,
  { token, operationId }: { token: string; operationId: string },
  options: EnrollmentOptions = {},
): Promise<AccountSummary> {
  options.onProgress?.("requesting");
  await apiCall(session, "/v1/auth/recovery/confirm", {
    token,
    edge: session.edge.inceptionBase64,
    operation_id: operationId,
  });
  return await finishRotation(session, options);
}

/**
 * Complete the open rotation of the account's root to this session's edge, however it was
 * opened: a recovery's confirmed link, or the tenant's manager (`startRotation` in
 * `src/tenancy/client.ts`, from the inception of an edge opened with the email and the new
 * password). For an edge-led account, author and deliver the rotation as this edge (a service-led account's
 * agent authors its own); wait until custody has countersigned and this edge is the root's. Then
 * delete this browser's store of the wallet, if it has one, and sign in as on a device without
 * stores: the seed from custody, an empty wallet, the root
 * rejoined as this edge and the rest pulled from custody ({@link reconcile}), so the wallet holds
 * every credential custody holds. Throws {@link OperationFailedError} if the rotation fails.
 */
export async function finishRotation(
  session: Session,
  options: EnrollmentOptions = {},
): Promise<AccountSummary> {
  const state = heldOf(session);
  const pairing = await completeRotation(
    session,
    state.derived,
    (relay) => edgeStore(session, relay),
    options,
  );
  await deleteWallet(state, pairing.group!.aid);
  return await signIn(session, options);
}

/**
 * Change the password of the signed-in account. Check `currentPassword` is this session's, derive
 * the new edge, and ask with a call the current edge signs, carrying the new edge's inception; the
 * server emails the account a notice. For an edge-led account, author and deliver the root's rotation as
 * the new edge (a service-led account's agent authors its own), and wait until custody has
 * countersigned: until then the old password still works. Then the old wallet closes and this
 * browser's store of it is deleted; the session's edge is the new one, the edge secret the library
 * keeps is the new one's, and the old edge is refused everywhere. It signs in again as on a device
 * without stores, so the new wallet pulls from custody
 * everything it held.
 * Throws {@link WrongPasswordError}, {@link OperationFailedError} when the rotation fails (the
 * session keeps its edge), and {@link ApiError} 409 when the account cannot rotate now.
 */
export async function changePassword(
  session: Session,
  { currentPassword, newPassword }: { currentPassword: string; newPassword: string },
  { operationId = crypto.randomUUID(), ...options }: EnrollmentOptions & {
    operationId?: string;
  } = {},
): Promise<AccountSummary> {
  const current = edgeFromSalt(
    await stretchEdgeSalt(session.tenant, session.email, currentPassword),
  );
  const matches = current.evidence.aid === session.edge.aid;
  current.signer.raw.fill(0);
  if (!matches) throw new WrongPasswordError();
  const salt = await stretchEdgeSalt(session.tenant, session.email, newPassword);
  let next: DerivedEdge;
  try {
    next = edgeFromSalt(salt);
    if (next.evidence.aid === session.edge.aid) {
      throw new Error("Choose a password other than the current one.");
    }
  } catch (error) {
    salt.fill(0);
    throw error;
  }
  let store: Promise<EdgeStore> | undefined, pairing: Pairing;
  try {
    options.onProgress?.("requesting");
    await apiCall(session, "/v1/auth/password", {
      edge: next.evidence.inceptionBase64,
      operation_id: operationId,
    });
    const nextStore = (relay: Relay) =>
      store ??= sessionKram(session).then((kram) => openEdgeStore(next, kram, relay));
    pairing = await completeRotation(session, next, nextStore, options);
  } catch (error) {
    salt.fill(0);
    next.signer.raw.fill(0);
    throw error;
  } finally {
    await (await store?.catch(() => undefined))?.close();
  }
  await deleteWallet(heldOf(session), pairing.group!.aid);
  await replaceEdge(session, next, salt);
  return await signIn(session, options);
}

/**
 * The rotation has committed and the old wallet is closed: make `next` the session's edge. The
 * kept seed moves to the new edge; the edge secret kept is the new one's.
 */
async function replaceEdge(session: Session, next: DerivedEdge, salt: Uint8Array): Promise<void> {
  const state = heldOf(session);
  const old = state.derived.evidence.aid, { apiBase, tenant } = session;
  const { storage } = state;
  const kept: KeptSeed | undefined = storedSeed(storage, apiBase, tenant, old);
  try {
    await (await state.store?.catch(() => undefined))?.close();
  } finally {
    state.salt.fill(0);
  }
  state.signer.raw.fill(0);
  Object.assign(state, { signer: next.signer, derived: next, salt, store: undefined });
  forgetEdge(storage, apiBase, tenant, old);
  if (kept) storeSeed(storage, apiBase, tenant, next.evidence.aid, kept);
  storeEdgeSecret(storage, apiBase, tenant, {
    email: session.email,
    edge: next.evidence.aid,
    salt,
  });
}

/**
 * Follow the account's open rotation as its new edge `next` (whose association is pending, which
 * the pairing read accepts) until it commits. For an edge-led account, once custody names the rotation:
 * in `store` (a throwaway store holding `next`), ingest the custodian's introduction (its rotated
 * KEL) and the root's KEL, compute `rootRotation` on the root's head from the new edge's key and
 * the custodian's new keys, check its SAID is the one named, sign it alone at index 0 and deliver
 * it to the custodian. A service-led account's agent authors its own; the edge signs nothing.
 */
async function completeRotation(
  place: Place,
  next: DerivedEdge,
  store: (relay: Relay) => Promise<EdgeStore>,
  { onProgress = () => {}, timeoutMs = 180_000 }: EnrollmentOptions,
): Promise<Pairing> {
  const deadline = Date.now() + timeoutMs;
  const aid = next.evidence.aid;
  const read = async (what: string, until: (pairing: Pairing) => boolean) => {
    for (;;) {
      const pairing = await callAs<Pairing>(place, next.signer, aid, `/v1/edges/${aid}/pairing`);
      const rotation = pairing.rotation;
      if (rotation?.state === "failed") {
        throw new OperationFailedError(rotation.reason ?? "the rotation failed");
      }
      if (until(pairing)) return pairing;
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
      await pause(500);
    }
  };
  const done = (pairing: Pairing) => pairing.rotation?.state === "done";
  let pairing = await read(
    "custody to name the rotation",
    (p) => done(p) || !!p.rotation?.expected,
  );
  if (!done(pairing) && pairing.account.lead === "edge") {
    onProgress("authorizing");
    const throwaway = await store(pairing.agent!);
    const { hby, runtime } = throwaway;
    await ingest(runtime, [...introductions(pairing), decode(pairing.group!.kel!)]);
    await meetAgent(throwaway, pairing.agent!);
    const custodian = pairing.members.find((m) => m.role === "custodian")!.aid;
    const keys = hby.db.getKever(custodian), head = hby.db.getKever(pairing.group!.aid);
    if (!keys || !head) throw new Error("The account root's key state did not verify");
    const event = rootRotation(
      pairing.group!.aid,
      head.said!,
      head.sn + 1,
      next.evidence.key,
      keys.verfers[0].qb64,
      keys.ndigers[0].qb64,
    );
    if (event.said !== pairing.rotation!.expected) {
      throw new Error("The rotation the service names is not the one this edge computes");
    }
    const sigers = [next.signer.sign(event.raw, { index: 0, only: true }) as Siger];
    await deliverToCustodian(throwaway, custodian, messagize(event, { sigers, pipelined: false }));
  }
  onProgress("committing");
  pairing = await read("the rotation to commit", done);
  return pairing;
}

/**
 * The wallet's health: keri-ts's; or, while
 * keri-ts reads `ok`, `custody-unreachable` once the account's agent did not answer the last
 * `/status` ({@link reconcile}): keri-ts has no health state for a relay that does not answer.
 */
export type WalletHealth =
  | WebWalletHealth
  | { status: "custody-unreachable" };

/** The wallet's health, as keri-ts reports it, or `custody-unreachable`. */
export function walletHealth(session: Session): WalletHealth {
  const state = heldOf(session);
  const health = session.wallet.health();
  return health.status === "ok" && state.unreachable ? { status: "custody-unreachable" } : health;
}
