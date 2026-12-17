/**
 * The refill wire both sides share, and the edge's client for it. Custody's routes
 * (`src/roles/custody.ts`) import the route names and the types from here. A device whose store
 * lacks what the account's custodian holds asks the account's CustodyAgent for it, and gives back
 * what the custodian lacks, in three POSTs to `{custody URL}/{agent AID}/{status,pull,push}`.
 *
 * Every request and every answer is sealed (ESSR, `src/keri/essr.ts`), so the gateway and every
 * hop between the edge and custody carry ciphertext: credentials, salts and blind openings never
 * cross as signed plaintext.
 *
 * - The request carries `CESR-DESTINATION: {custodian AID}`, as KERIpy sets it; custody refuses a
 *   header naming anyone else with 400 and otherwise relies on the signed `dest`, never the
 *   header. It is the edge's KEL, an `/essr/req` exchange signed by the edge to the custodian,
 *   and the box sealed to the custodian's current key. The box holds an `exn` on the route naming
 *   the root, signed by the edge, then the request's CESR payload. A request that is not sealed
 *   answers 400. A box sealed to a key that is not the custodian's current one answers 409 with
 *   the custodian's KEL: the edge ingests it, if it is the custodian's, and asks again once,
 *   sealed to the new key; a second 409 is an error.
 * - The answer is the custodian's KEL, an `/essr/req` exchange signed by the custodian to the
 *   edge, and the box sealed to the edge's key. The box holds an `exn` on {@link REPLY_ROUTE}
 *   signed by the custodian with `{ request, result? }`, `request` the SAID of the request's `exn`,
 *   which the edge checks, then the answer's CESR payload. A refusal is not sealed: a plain-text
 *   body with a status that is not 200.
 *
 * The routes, as the box's `exn` and payload carry them:
 *
 * - `/status`, on {@link STATUS_ROUTE} with `{ root }`: `result` is the {@link WalletStatus}, the
 *   root's disclosures and presentation threads (the requests the group answered) in custody's
 *   store.
 * - `/pull`, on {@link PULL_ROUTE} with `{ root, grants, presentations, roots }`, all three lists
 *   of strings and all required (anything else answers 400), and the client names at most 100
 *   of any list in one request ({@link pullRequests}): the payload is one
 *   `exportDisclosureStream` per named Grant in the order asked, then one `exportApplyThread` per
 *   named Apply (`presentations`) in the order asked; for each named registry the custodian sends
 *   the edge a `/registry/root` copy, which reaches it by its ordinary mailbox poll.
 * - `/push`, on {@link PUSH_ROUTE} with `{ root }`, the request's payload the edge's own
 *   `exportDisclosureStream` and `exportApplyThread` streams, in any concatenation: `result` is
 *   the custodian's `CredentialImportResult`.
 *
 * The client's side is in four parts, which a caller puts together:
 *
 * - {@link refillPlan}: what to pull and what to push, from the wallet's holdings and custody's
 *   status. Pure.
 * - {@link RefillRoutes} ({@link refillRoutes}): the three routes, their sealing, their batching.
 * - {@link WalletHistory}: what the wallet reads, imports, exports and rebuilds.
 * - {@link restoreHistory} then {@link finishRefill}: the steps, in the order that is the contract.
 *
 * 1. Disclosures: pull the Grants custody lists and the wallet lacks, import them, rebuild the
 *    inventory.
 * 2. Presentation threads: pull, 100 Applies at a time, the threads custody lists that the wallet
 *    lacks any message of, and import them. After the disclosures, so the credentials a thread
 *    re-presents and their registry state are already in.
 * 3. Registry roots: pull a root copy of each registry custody holds and the wallet does not, and
 *    wait until the wallet holds each.
 * 4. Push the disclosures and threads the wallet lists and custody lacks, in pushes of at most
 *    512 KiB before sealing.
 *
 * {@link restoreHistory} is steps 1 and 2, after which the wallet holds every presentation answer
 * custody listed; {@link finishRefill} is steps 3 and 4. Import and rebuild are idempotent, so an
 * interrupted refill is repeated whole.
 */
import { concatBytes, parseBytes, type SerderACDC, type SerderKERI } from "cesr";
import { run } from "effection";
import {
  type AgentRuntime,
  type ApplyThread,
  type CredentialImportResult,
  type Exchanger,
  exportApplyThread,
  exportDisclosureStream,
  type GroupDisclosure,
  type Hab,
  type Habery,
  listApplyThreads,
  listGroupDisclosures,
  replaySources,
  settleRuntimeIngress,
} from "keri-ts/runtime";
import { openEssr, sealEssr } from "./essr.ts";
import { DESTINATION_HEADER } from "./seed.ts";

export const STATUS_ROUTE = "/wallet/status";
export const PULL_ROUTE = "/wallet/pull";
export const PUSH_ROUTE = "/wallet/push";
/** The route of the `exn` in a sealed answer, whatever the request's route. */
export const REPLY_ROUTE = "/wallet/reply";

/** How many SAIDs of one list a `/pull` names: its request is bounded to a few hundred SAIDs. */
const PULL_BATCH = 100;
/**
 * The most one `/push` carries after its request, before sealing: a sealed box is about a third
 * larger than what it holds, and custody's limit leaves room for that.
 */
const PUSH_BATCH_BYTES = 512 * 1024;
/** How long a refill waits for the registry root copies it asked custody for. */
const ROOT_COPY_MS = 30_000;
/** How often it looks. */
const ROOT_POLL_MS = 250;

/**
 * What the custodian holds for the root: its key state's head, disclosures, presentation threads
 * and registry roots.
 */
export interface WalletStatus {
  /** The root's sequence number and the SAID of that event, in the custodian's store. */
  sn: number;
  head: string;
  /** `listGroupDisclosures` for the root in the custodian's store. */
  disclosures: GroupDisclosure[];
  /** `listApplyThreads` for the root in the custodian's store. */
  presentations: ApplyThread[];
  /** The registries whose roots the custodian holds for the root (`RegistryRoot.held`). */
  registries: string[];
  /**
   * The schemas of the credentials the disclosures carry, which the account's agent serves at
   * `{agent path}/oobi/{said}`: a wallet resolves them before it imports the disclosures.
   */
  schemas: string[];
}

/** The schemas of every credential the Grants of `disclosures` carry, as `exc` retained them. */
export function disclosedSchemas(
  exc: Exchanger,
  disclosures: readonly GroupDisclosure[],
): string[] {
  const saids = new Set<string>();
  for (const { grant } of disclosures) {
    for (const nest of exc.retainedInput(grant)?.nests ?? []) {
      const schema = (nest.body as SerderACDC).schema;
      if (typeof schema === "string") saids.add(schema);
    }
  }
  return [...saids];
}

/** What one side holds for the root: custody's {@link WalletStatus}, or the wallet's own lists. */
export type Holdings = Pick<WalletStatus, "disclosures" | "presentations" | "registries">;

/** What a `/pull` names: Grants, Applies and registries, by SAID. */
export interface PullLists {
  grants: string[];
  presentations: string[];
  roots: string[];
}

/** What a refill pulls from custody and what it pushes back, by Grant, Apply and registry. */
export interface RefillPlan {
  pull: PullLists;
  push: { grants: string[]; presentations: string[] };
}

/**
 * The Applies of the threads in `theirs` with at least one exchange `mine` does not hold. Compared
 * per message, not per thread: a wallet can hold a thread's Apply from its mailbox and lack the
 * Offer that answered it.
 */
export function threadsLacking(theirs: ApplyThread[], mine: ApplyThread[]): string[] {
  const held = new Set<string>();
  for (const thread of mine) {
    for (const exchange of thread.exchanges) held.add(exchange.said);
  }
  const lacking: string[] = [];
  for (const thread of theirs) {
    const missing = thread.exchanges.some((exchange) => !held.has(exchange.said));
    if (missing) lacking.push(thread.apply);
  }
  return lacking;
}

/** `items`, in order, in slices of at most {@link PULL_BATCH}. */
function slices(items: string[]): string[][] {
  const out: string[][] = [];
  for (let at = 0; at < items.length; at += PULL_BATCH) out.push(items.slice(at, at + PULL_BATCH));
  return out;
}

/**
 * The `/pull` requests that carry `lists`: each names at most {@link PULL_BATCH} SAIDs of one
 * list, the Grants first, then the Applies, then the registries, each list in its order. Custody
 * answers 413 to a request that names more than it bounds.
 */
export function pullRequests(lists: PullLists): PullLists[] {
  const none: PullLists = { grants: [], presentations: [], roots: [] };
  return [
    ...slices(lists.grants).map((grants) => ({ ...none, grants })),
    ...slices(lists.presentations).map((presentations) => ({ ...none, presentations })),
    ...slices(lists.roots).map((roots) => ({ ...none, roots })),
  ];
}

/** The Grants of the disclosures in `theirs` that `mine` does not list. */
function grantsLacking(theirs: GroupDisclosure[], mine: GroupDisclosure[]): string[] {
  const held = new Set(mine.map((row) => row.grant));
  return theirs.map((row) => row.grant).filter((grant) => !held.has(grant));
}

/**
 * What the wallet pulls and pushes, given what it holds (`mine`) and what custody holds
 * (`theirs`). A pull only brings what custody already holds, so the push lists are the same
 * before the pulls as after them.
 */
export function refillPlan(mine: Holdings, theirs: Holdings): RefillPlan {
  return {
    pull: {
      grants: grantsLacking(theirs.disclosures, mine.disclosures),
      presentations: threadsLacking(theirs.presentations, mine.presentations),
      roots: theirs.registries.filter((registry) => !mine.registries.includes(registry)),
    },
    push: {
      grants: grantsLacking(mine.disclosures, theirs.disclosures),
      presentations: threadsLacking(mine.presentations, theirs.presentations),
    },
  };
}

/** The account's agent answered a refill request with a status that is not OK. */
/** The account's agent answered with an HTTP error: its status, never what the body said. */
export class CustodyAnswerError extends Error {
  override name = "CustodyAnswerError";
  constructor(readonly status: number) {
    super(`The account's agent answered HTTP ${status}`);
  }
}

/**
 * The account's agent's refill routes, asked as the root's edge. Every method rejects with
 * {@link CustodyAnswerError} when the agent's answer is not OK, and with `fetch`'s own error when
 * it does not answer.
 */
export interface RefillRoutes {
  /** `/status`. */
  status(): Promise<WalletStatus>;
  /** The disclosure streams of `grants`, in the order asked, one `/pull` per 100 Grants. */
  pullDisclosures(grants: string[]): Promise<Uint8Array>;
  /** The thread streams of `applies`, one `/pull` and one stream per 100 Applies. */
  pullThreads(applies: string[]): AsyncIterable<Uint8Array>;
  /** Has custody send the edge a root copy of each of `registries`, one `/pull` per 100. */
  pullRoots(registries: string[]): Promise<void>;
  /** `/push` `streams`, in as many pushes of at most 512 KiB as they need. */
  push(streams: Uint8Array[]): Promise<void>;
}

/** What {@link refillRoutes} needs to ask custody as the root's edge and to open its answers. */
export interface RefillRoutesOptions {
  /** The agent's path, `{custody URL}/{agent AID}`. */
  url: string;
  /** The edge's store: it holds the custodian's KEL and ingests the answers. */
  runtime: AgentRuntime;
  /** The edge member: signs every request, and the answers are sealed to its key. */
  edge: Hab;
  root: string;
  /** The custodian's AID, `custodianOf(hby, root)`. */
  custodian: string;
}

/** The custodian of `root` in `hby`: the one member the root's record names for rotation. */
export function custodianOf(hby: Habery, root: string): string {
  const custodians = hby.db.getHab(root)?.rmids ?? [];
  if (custodians.length !== 1) throw new Error("The root does not name one custodian");
  return custodians[0];
}

/** What a sealed answer carries: the answer's `exn` result and its CESR payload. */
interface Answer {
  result: unknown;
  payload: Uint8Array;
}

/**
 * {@link RefillRoutes} at `options.url` for `options.root`, asked as `options.edge`. Each call
 * seals its request to the custodian's current key as this store holds it, and opens the answer as
 * the custodian's: it must be sealed to this edge, signed by the custodian, and cite the request's
 * SAID, or the call rejects. A 409 is the one answer it acts on.
 */
export function refillRoutes(options: RefillRoutesOptions): RefillRoutes {
  const { url, runtime, edge, root, custodian } = options;
  const custodianKey = (): string => {
    const kever = runtime.hby.db.getKever(custodian);
    if (!kever) throw new Error("The custodian's key state is not in this store");
    return kever.verfers[0].qb64;
  };
  const openAnswer = async (body: Uint8Array, requestSaid: string): Promise<Answer> => {
    const opened = await run(() => openEssr(runtime, edge, body));
    const isCustodians = opened.sender === custodian;
    const isAnswer = opened.inner.route === REPLY_ROUTE;
    const attributes = opened.inner.ked?.a as { request?: unknown; result?: unknown };
    const citesRequest = attributes?.request === requestSaid;
    if (!isCustodians || !isAnswer || !citesRequest) {
      throw new Error("The account's agent answered with a message that is not its answer");
    }
    return { result: attributes.result, payload: opened.payload };
  };
  /**
   * Ingest the KEL a 409 carries, which must be the custodian's alone: the events of any other
   * identifier are not what the edge asked for, so the answer is refused.
   */
  const learnRotation = async (kel: Uint8Array): Promise<void> => {
    let prefixes: (string | null)[];
    try {
      prefixes = parseBytes(kel).map((frame) => (frame.body as SerderKERI).pre);
    } catch {
      prefixes = [];
    }
    const isCustodians = prefixes.length > 0 && prefixes.every((pre) => pre === custodian);
    if (!isCustodians) {
      throw new Error("The account's agent answered with a rotation that is not its custodian's");
    }
    await run(() => settleRuntimeIngress(runtime, [kel]));
  };
  /** One POST of the request, sealed to the custodian's key as this store holds it now. */
  const send = async (
    path: string,
    route: string,
    attributes: Record<string, unknown>,
    payload: Uint8Array,
  ): Promise<{ response: Response; said: string }> => {
    const sealed = sealEssr({
      sender: edge,
      recipient: custodian,
      recipientKey: custodianKey(),
      route,
      attributes: { root, ...attributes },
      payload,
    });
    const response = await fetch(`${url}${path}`, {
      method: "POST",
      headers: { "content-type": "application/cesr", [DESTINATION_HEADER]: custodian },
      body: sealed.wire as BodyInit,
    });
    return { response, said: sealed.said };
  };
  const post = async (
    path: string,
    route: string,
    attributes: Record<string, unknown>,
    payload: Uint8Array = new Uint8Array(),
  ): Promise<Answer> => {
    let sent = await send(path, route, attributes, payload);
    if (sent.response.status === 409) {
      // The request was sealed to a key the custodian has since rotated: learn it, ask once more.
      await learnRotation(new Uint8Array(await sent.response.arrayBuffer()));
      sent = await send(path, route, attributes, payload);
    }
    const { response, said } = sent;
    if (!response.ok) {
      await response.body?.cancel();
      throw new CustodyAnswerError(response.status);
    }
    return await openAnswer(new Uint8Array(await response.arrayBuffer()), said);
  };
  const pull = async (lists: PullLists): Promise<Uint8Array> => {
    return (await post("/pull", PULL_ROUTE, { ...lists })).payload;
  };
  const pushBatch = (batch: Uint8Array[]) => post("/push", PUSH_ROUTE, {}, concatBytes(...batch));
  return {
    status: async () => (await post("/status", STATUS_ROUTE, {})).result as WalletStatus,
    async pullDisclosures(grants) {
      const requests = pullRequests({ grants, presentations: [], roots: [] });
      const streams: Uint8Array[] = [];
      for (const request of requests) streams.push(await pull(request));
      return concatBytes(...streams);
    },
    async *pullThreads(applies) {
      for (const request of pullRequests({ grants: [], presentations: applies, roots: [] })) {
        yield await pull(request);
      }
    },
    async pullRoots(roots) {
      for (const request of pullRequests({ grants: [], presentations: [], roots })) {
        await pull(request);
      }
    },
    async push(streams) {
      let batch: Uint8Array[] = [];
      let size = 0;
      for (const stream of streams) {
        const overflows = size + stream.length > PUSH_BATCH_BYTES;
        if (overflows && batch.length > 0) {
          await pushBatch(batch);
          batch = [];
          size = 0;
        }
        batch.push(stream);
        size += stream.length;
      }
      if (batch.length > 0) await pushBatch(batch);
    },
  };
}

/** The wallet's side of a refill: what it holds for the root, and how history enters and leaves. */
export interface WalletHistory {
  /** The wallet's own lists for the root, as custody's `/status` gives custody's. */
  holdings(): Holdings;
  /** The registries whose roots the wallet holds now: `holdings().registries`, read alone. */
  registries(): string[];
  /**
   * Import a pulled stream. A stream carries no schemas, so the implementation makes sure the
   * wallet holds the tenant's before it imports.
   */
  import(bytes: Uint8Array): Promise<CredentialImportResult>;
  /** One stream per named Grant, then one per named Apply. */
  export(grants: string[], applies: string[]): Promise<Uint8Array[]>;
  /** Rebuild the wallet's inventory from its stores. */
  rebuild(): Promise<unknown>;
}

/** Where {@link storeHistory} reads: the wallet's keri-ts store and the root's edge member. */
export interface StoreHistoryOptions {
  /** The wallet's store: its `hby` holds the root, its `exc` the exchanges. */
  runtime: AgentRuntime;
  /** The member whose KEL the exports add. */
  edge: Hab;
  root: string;
}

/**
 * The parts of {@link WalletHistory} that read a keri-ts store directly, for `options.root` in
 * the store of `options.runtime`.
 */
export function storeHistory(
  options: StoreHistoryOptions,
): Pick<WalletHistory, "holdings" | "registries" | "export"> {
  const { runtime, edge, root } = options;
  const { hby } = runtime;
  const registries = () => runtime.registryRoot!.held(root);
  return {
    holdings: () => ({
      disclosures: listGroupDisclosures(hby, runtime.exc, root),
      presentations: listApplyThreads(hby, runtime.exc, root),
      registries: registries(),
    }),
    registries,
    export: (grants, applies) =>
      run(function* () {
        const sources = replaySources(runtime);
        const out: Uint8Array[] = [];
        for (const grant of grants) out.push(yield* exportDisclosureStream(sources, edge, grant));
        for (const apply of applies) out.push(yield* exportApplyThread(sources, edge, apply));
        return out;
      }),
  };
}

/**
 * Steps 1 and 2: pull and import the disclosures, then the presentation threads, of `pull`. When
 * it resolves the wallet holds every answer custody listed that would import.
 *
 * What does not import is treated by what it blocks. A disclosure stream that does not import
 * completely throws: the wallet would list credentials it cannot show. Presentation history that
 * does not import is logged and pulled again at the next reconcile, so it never blocks the
 * credentials or sign-in.
 */
export async function restoreHistory(
  routes: RefillRoutes,
  history: WalletHistory,
  pull: PullLists,
): Promise<void> {
  if (pull.grants.length > 0) {
    const imported = await history.import(await routes.pullDisclosures(pull.grants));
    if (!imported.complete) {
      throw new Error(`Custody's disclosures did not import: ${JSON.stringify(imported)}`);
    }
    await history.rebuild();
  }
  for await (const threads of routes.pullThreads(pull.presentations)) {
    const imported = await history.import(threads);
    if (!imported.complete) {
      console.error(
        `Custody's presentation history did not import completely; unaccepted: ` +
          imported.unaccepted.join(", "),
      );
    }
  }
}

/**
 * Steps 3 and 4: ask custody for the registry roots of `plan.pull`, wait for the wallet to hold
 * them, and push what `plan.push` names. Custody sends a root copy to the edge's mailbox, so it
 * arrives by the wallet's own poll, not in the answer.
 */
export async function finishRefill(
  routes: RefillRoutes,
  history: WalletHistory,
  plan: RefillPlan,
): Promise<void> {
  const { roots } = plan.pull;
  if (roots.length > 0) {
    await routes.pullRoots(roots);
    const held = await settled(() => {
      const registries = history.registries();
      return roots.every((registry) => registries.includes(registry));
    }, ROOT_COPY_MS);
    if (!held) throw new Error("The registry roots custody sent did not arrive");
  }
  const { grants, presentations } = plan.push;
  const nothingToPush = grants.length === 0 && presentations.length === 0;
  if (nothingToPush) return;
  await routes.push(await history.export(grants, presentations));
}

/**
 * Whether `holds` came true within `timeoutMs`, looked at every {@link ROOT_POLL_MS}. keri-ts
 * offers no wait for a retained root copy, only the keeper's list.
 */
async function settled(holds: () => boolean, timeoutMs: number): Promise<boolean> {
  const until = Date.now() + timeoutMs;
  while (!holds()) {
    if (Date.now() > until) return false;
    await new Promise((resolve) => setTimeout(resolve, ROOT_POLL_MS));
  }
  return true;
}
