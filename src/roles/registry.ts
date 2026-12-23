/**
 * The registry role: for each tenant, one registrar and one observer, each a
 * component with its own keystore and signing identifier and no account keys. They live in
 * neither custody nor any agent's keystore, and reach agents only over HTTP.
 *
 * - The **registrar** (`@keri-ts/registrar`, run with `fullEvidence`) takes the `tels/publish`
 *   queries the tenant's ServiceAgents send after a registry inception and after each revocation,
 *   and answers its observer's `tels/bulk` pulls.
 * - The **observer** (`@keri-ts/observer`) pulls its registrar over HTTPS on its own cadence and
 *   answers the tenant's verifiers' `tels` queries with the issuer's KEL and the registry's TEL.
 *   Anyone reads one registry of it at `GET {observer}/registries/{regid}`, as a holder's wallet
 *   does to learn a revocation: public evidence, with no opening.
 *
 * Enrolment is data read on a tock, not a callback. Each component reads the tenant's service
 * agents from `AgentRegistry.ofTenant` in a view of its own and makes its allowlist that set: the
 * registrar's publishers and the observer's readers. KRAM authenticates a caller from the KEL its
 * receiver already holds, so each component also resolves the controller OOBI of every agent whose
 * KEL it does not hold yet, through its own runtime. Until both are done for an agent created a
 * moment ago, that agent's queries answer 403 or 401, which its flow treats as a wait. The
 * registrar learns its observer's KEL from the observer directly at start. keri-ts keeps the
 * allowlists in memory, so they are rebuilt at every start.
 *
 * The role's loopback listener serves `/keri/registry/{tenant}/registrar/...` and
 * `/keri/registry/{tenant}/observer/...`; the gateway forwards `/keri/registry/*` to it. The
 * observer accepts only an HTTPS source, so its source is this role's public base over HTTPS (in a
 * deployment, the public origin behind Caddy). Without one the tenant's observer keeps its
 * keystore and allowlist but does not pull, and its route answers 503.
 *
 * **Across tenants and deployments.** With a source, each registrar signs its own https location,
 * `{source}/{tenant}/registrar/`, and a `controller` end role, and serves them as its controller
 * OOBI (`GET {registrar}/oobi/{aid}/controller`); `GET {registrar}/aid` names it to its own
 * tenant's agents, which make it their roots' `registrar` at enrolment. Any observer may introduce
 * itself (`POST {registrar}/introductions`, src/roles/introductions.ts) and then pull in bulk.
 * Each tenant's observer reads the issuers its tenant pinned on the enrolment tock, resolves each
 * one's OOBI in its own runtime, and adds as a source the https location that the registrar named
 * by the issuer's accepted `registrar` end role signed, introducing itself there first. keri-ts
 * fixes an Observer's sources at construction, so a changed source list replaces the tenant's
 * Observer (`PulledObserver`), which keeps the current readers; the enrolment tock is its only
 * writer.
 */
import {
  healthResponse,
  internalGate,
  isInternalPath,
  type RoleInternal,
} from "../core/app/internal.ts";
import { createObservationBaser, type ObservationBaser, Observer } from "@keri-ts/observer";
import { Registrar } from "@keri-ts/registrar";
import {
  call,
  type Operation,
  resource,
  type Scope,
  sleep,
  spawn,
  type Task,
  useScope,
} from "effection";
import { concatBytes } from "cesr";
import {
  type AgentRuntime,
  beginOobi,
  createAgentRuntime,
  FetchHttpClient,
  type Hab,
  type Habery,
  isCesrContentType,
  oobiStatus,
  Roles,
  runAgentRuntime,
  settleRuntimeIngress,
  systemClock,
} from "keri-ts/runtime";
import type {
  GatewayReads,
  IssuerSource,
  ServiceAgentRecord,
} from "../core/ports/gateway-reads.ts";
import { errorText } from "../core/error-text.ts";
import { boundedBytesOperation } from "../runtime/owned-body.ts";
import {
  introducedAid,
  IntroductionRefused,
  Introductions,
  MAX_INTRODUCTION_BYTES,
} from "./introductions.ts";
import { agencyKey, keystoreSecrets } from "../agency/keys.ts";
import { useHabery } from "../agency/keystore.ts";
import { kramConfig, type KramWindows } from "../keri/kram.ts";
import { kel } from "../kernel/keri.ts";
import { observationRequest } from "../keri/observation.ts";

const ROLE = "registry";
/** How often each component reads its tenant's agents again, and the role its tenants. */
const TOCK_MS = 1000;
/** How soon the role asks the gateway for its tenants again after a read failed. */
const RETRY_MS = 250;
/** How often the observer pulls its registrar: keri-ts's default, 5 s. */
const PULL_MS = 5000;

/** Where a tenant's observer pulls from: this role's public base, over HTTPS. */
export interface ObserverSource {
  /** e.g. `https://diddaemon.example.org/keri/registry`; `{url}/{tenant}/registrar/` is pulled. */
  url: string;
  /** An absolute path to the CA that signs the source's certificate, when not a public one. */
  caFile?: string;
  /** The certificate's DNS name when `url` names an IP address. */
  certName?: string;
}

export interface RegistryNetworkOptions {
  /** DIDDAEMON_DATA_DIR; a tenant's keystores are `<dataDir>/roles/registry/<tenant>/<component>`. */
  dataDir: string;
  /** `roleKey(vault key, "registry")`. The role keeps a copy and zeroes it when it closes. */
  roleKey: Uint8Array;
  /** What the role reads of the gateway by signed request: the tenants and their service agents. */
  reads: GatewayReads;
  /** Loopback listen port; 0 picks a free one. */
  port: number;
  /**
   * Public base of the agent role, e.g. `https://host/keri/agent`: a service agent's controller
   * OOBI is `{agentUrl}/{tenant}/{aid}/oobi/{aid}/controller`.
   */
  agentUrl: string;
  /** The observers' source; absent, no observer pulls. */
  source?: ObserverSource;
  /** The windows of the components' KRAM, which every query to them must pass. */
  kram: KramWindows;
  /** The enrolment tock; {@link TOCK_MS} when absent. */
  tockMs?: number;
  /** The observers' pull interval; {@link PULL_MS} when absent. */
  pullMs?: number;
  /** The role's service identity and its gateway peer. */
  internal?: RoleInternal;
}

/** One component's keystore: its Habery, runtime and signing identifier. */
export interface Component {
  hby: Habery;
  runtime: AgentRuntime;
  hab: Hab;
}

/** A tenant's registrar and observer. */
export interface TenantRegistry {
  tenant: string;
  /**
   * `located` is the https location the registrar signed, absent without a source; `introductions`
   * bounds the observers that introduce themselves.
   */
  registrar: Component & { registrar: Registrar; located?: string; introductions: Introductions };
  /** `pulled` is absent when the role has no HTTPS source. */
  observer: Component & { pulled?: PulledObserver };
}

export interface RegistryNetwork {
  /** Loopback base URL of the listener. */
  url: string;
  /** The tenant's registrar and observer, once opened. */
  tenant(name: string): TenantRegistry | undefined;
  /** Each open tenant and whether its observer pulls. */
  health(): { role: "registry"; tenants: Record<string, { observer: ObserverState }> };
}

/** Whether a tenant's observer pulls its registrar, or has no HTTPS source to pull. */
export type ObserverState = "pulling" | "no-https-source";

/** The path the listener serves: a tenant, a component, and the component's own path. */
const PATH = /^\/keri\/registry\/([^/]+)\/(registrar|observer)(\/.*)?$/;

/**
 * Start the registry role: its listener, and the registrar and observer of every tenant,
 * each tenant's opened at start or on the first tock that finds it. Leaving the caller's scope
 * stops the listener, closes every component and zeroes the role key.
 */
export function runRegistryNetwork(
  options: RegistryNetworkOptions,
): Operation<RegistryNetwork> {
  return resource<RegistryNetwork>(function* (provide) {
    const roleKey = options.roleKey.slice();
    const scope: Scope = yield* useScope();
    const tenants = new Map<string, TenantRegistry>();
    if (!options.source) {
      console.warn(
        "registry role: no HTTPS source; each tenant's observer keeps its allowlist but does not pull",
      );
    }
    let stopping = false;

    function* openTenants(): Operation<void> {
      const names = yield* options.reads.tenants();
      for (const name of names) {
        if (tenants.has(name)) continue;
        const key = agencyKey(roleKey, ROLE, name);
        try {
          const registry = yield* useTenantRegistry(name, key, options);
          tenants.set(name, registry);
        } finally {
          key.fill(0);
        }
      }
    }
    // A gateway that does not answer yet leaves the role listening with no tenant: the role asks
    // again soon, and then on each tock.
    let reading = true;
    try {
      yield* openTenants();
    } catch (error) {
      reading = false;
      console.error("registry role: reading the tenants failed", error);
    }
    yield* spawn(function* () {
      while (true) {
        const tock = options.tockMs ?? TOCK_MS;
        yield* sleep(reading ? tock : Math.min(tock, RETRY_MS));
        try {
          yield* openTenants();
          reading = true;
        } catch (error) {
          reading = false;
          console.error("registry role: opening a tenant failed", error);
        }
      }
    });

    const server = Deno.serve(
      { hostname: "127.0.0.1", port: options.port, onListen() {} },
      (request) => {
        const url = new URL(request.url);
        if (url.pathname === "/health") return healthResponse(health(), options.internal);
        if (isInternalPath(url.pathname)) return scope.run(() => serveInternal(request));
        const match = PATH.exec(url.pathname);
        const registry = match && tenants.get(match[1]);
        if (!registry) return new Response("Not Found", { status: 404 });
        if (stopping) return new Response("Service Unavailable", { status: 503 });
        const forwarded = new Request(new URL(match[3] ?? "/", url.origin), request);
        return scope.run(() => serveComponent(registry, match[2], forwarded));
      },
    );
    /** The registry role serves no internal route: a verified request finds none. */
    function* serveInternal(request: Request): Operation<Response> {
      if (!options.internal) return new Response("Not Found", { status: 404 });
      const origin = `http://127.0.0.1:${(server.addr as Deno.NetAddr).port}`;
      const caller = yield* internalGate(options.internal, request, origin);
      return caller instanceof Response ? caller : new Response("Not Found", { status: 404 });
    }
    const health = () => {
      const states: Record<string, { observer: ObserverState }> = {};
      for (const [name, registry] of tenants) {
        states[name] = { observer: registry.observer.pulled ? "pulling" : "no-https-source" };
      }
      return { role: "registry" as const, tenants: states };
    };

    try {
      yield* provide({
        url: `http://127.0.0.1:${(server.addr as Deno.NetAddr).port}`,
        tenant: (name) => tenants.get(name),
        health,
      });
    } finally {
      stopping = true;
      try {
        yield* call(() => server.shutdown());
      } finally {
        roleKey.fill(0);
      }
    }
  });
}

/** Answer one request with the component it names. */
function* serveComponent(
  registry: TenantRegistry,
  component: string,
  request: Request,
): Operation<Response> {
  if (component === "registrar") {
    const own = yield* serveRegistrarIdentity(registry, request);
    if (own) return own;
    return yield* call(() => registry.registrar.registrar.handle(request));
  }
  const observer = registry.observer.pulled?.observer;
  if (!observer) {
    yield* call(async () => await request.body?.cancel());
    return new Response("The observer has no HTTPS source to pull", { status: 503 });
  }
  const read = request.method === "GET" && EVIDENCE.exec(new URL(request.url).pathname);
  if (read) return yield* serveEvidence(registry.observer.hab, observer, read[1]);
  return yield* call(() => observer.handle(request));
}

/** The observer's open read of one registry: `GET {observer}/registries/{regid}`. */
const EVIDENCE = /^\/registries\/([A-Za-z0-9_-]{44})$/;

/**
 * Answer anyone with what the observer holds of the registry `regid`: the issuer's KEL and the
 * registry's TEL, public evidence that carries no opening, so a holder's wallet can learn a
 * revocation no one sent it. The answer is the one a tenant's verifier gets: the role asks its
 * own Observer as the observer's signing identifier, which is always one of its readers
 * ({@link PulledObserver}), so the freshness and completeness rules stay keri-ts's (200 with the
 * evidence and the head it ends at, 404 for a registry the observer does not hold, 503 while its
 * observation is pending or stale).
 */
function* serveEvidence(hab: Hab, observer: Observer, regid: string): Operation<Response> {
  const query = new Request("http://observer.invalid/", observationRequest(hab, regid));
  return yield* call(() => observer.handle(query));
}

/**
 * Open a tenant's registrar and observer in the caller's scope, wire them, and start their
 * enrolment tocks and the observer's pulls.
 */
function useTenantRegistry(
  tenant: string,
  key: Uint8Array,
  options: RegistryNetworkOptions,
): Operation<TenantRegistry> {
  return resource<TenantRegistry>(function* (provide) {
    const directory = `${options.dataDir}/roles/${ROLE}/${tenant}`;
    const registrarParts = yield* useComponent(`${directory}/registrar`, key, "registrar", options);
    const observerParts = yield* useComponent(`${directory}/observer`, key, "observer", options);
    const registrar = new Registrar(
      registrarParts.runtime.protocol,
      registrarParts.runtime.acdc!.store,
      {
        observers: [observerParts.hab.pre],
        fullEvidence: true,
      },
    );
    // The registrar authenticates the observer's pulls from the observer's KEL: public, and handed
    // over here, within the role, at every start.
    yield* settleRuntimeIngress(
      registrarParts.runtime,
      kel(observerParts.hby, observerParts.hab.pre),
    );
    const located = options.source && registrarUrl(options.source, tenant);
    if (located) yield* locateRegistrar(registrarParts, located);
    const pulled = yield* useObserver(tenant, observerParts, options);
    const registry: TenantRegistry = {
      tenant,
      registrar: { ...registrarParts, registrar, located, introductions: new Introductions() },
      observer: { ...observerParts, pulled },
    };
    yield* spawn(() => enrolAgents(registry, options));
    yield* provide(registry);
  });
}

/** A tenant's own registrar's public URL under the role's HTTPS source. */
function registrarUrl(source: ObserverSource, tenant: string): string {
  return `${source.url}/${tenant}/registrar/`;
}

/**
 * The registrar's own signed https location and `controller` end role, which its controller OOBI
 * serves; made again only when the role's source moved.
 */
function* locateRegistrar(parts: Component, url: string): Operation<void> {
  const { hab } = parts;
  if (hab.fetchUrls(hab.pre, "https").https === url) return;
  yield* settleRuntimeIngress(parts.runtime, [
    hab.makeLocScheme(url, hab.pre, "https"),
    hab.makeEndRole(hab.pre, Roles.controller, true),
  ]);
}

/**
 * What the registrar's path serves beside keri-ts's registrar: `GET /aid`, its AID and whether it
 * signed a location, for its own tenant's agents; `GET /oobi/{aid}/controller`, its controller OOBI
 * (its KEL, signed location and `controller` role), once located; and `POST /introductions`, an
 * observer's KEL, which lets that observer pull ({@link introduce}). Undefined for anything else.
 */
function* serveRegistrarIdentity(
  registry: TenantRegistry,
  request: Request,
): Operation<Response | undefined> {
  const { hab, located } = registry.registrar;
  const path = new URL(request.url).pathname;
  if (path === "/aid" && request.method === "GET") {
    return Response.json({ aid: hab.pre, located: !!located });
  }
  if (path === `/oobi/${hab.pre}/controller` && request.method === "GET") {
    if (!located) return new Response("The registrar has no public location", { status: 404 });
    return new Response(hab.replyToOobi(hab.pre, Roles.controller).slice().buffer, {
      headers: { "Content-Type": "application/json+cesr", "Oobi-Aid": hab.pre },
    });
  }
  if (path !== "/introductions" || request.method !== "POST") return undefined;
  try {
    return Response.json({ observer: yield* introduce(registry, request) });
  } catch (error) {
    if (!(error instanceof IntroductionRefused)) throw error;
    yield* call(async () => await request.body?.cancel().catch(() => {}));
    const headers = error.status === 429 ? { "Retry-After": "60" } : undefined;
    return new Response(error.message, { status: error.status, headers });
  }
}

/**
 * Take one introduction: within the minute's bound, a CESR body of at most
 * {@link MAX_INTRODUCTION_BYTES} that is one AID's KEL, ingested into the registrar's keystore
 * through KRAM like any message. Once its key state is held, the AID may pull; the observer
 * introduced longest ago is forgotten past the bound on how many are held. The registrar's own
 * observer is configured at start and never counted.
 */
function* introduce(registry: TenantRegistry, request: Request): Operation<string> {
  const { registrar, introductions, hby, runtime } = registry.registrar;
  if (!isCesrContentType(request.headers.get("content-type"))) {
    throw new IntroductionRefused(415, "Expected CESR");
  }
  introductions.admit(Date.now());
  let bytes: Uint8Array;
  try {
    bytes = yield* boundedBytesOperation(request, MAX_INTRODUCTION_BYTES);
  } catch {
    throw new IntroductionRefused(
      413,
      `An introduction is at most ${MAX_INTRODUCTION_BYTES} bytes`,
    );
  }
  const aid = introducedAid(bytes);
  // The registrar's own observer is configured at start, never introduced or forgotten.
  if (aid === registry.observer.hab.pre) return aid;
  yield* settleRuntimeIngress(runtime, [bytes]);
  if (!hby.db.getKever(aid)) throw new IntroductionRefused(400, "The KEL did not verify");
  registrar.setObserver(aid, true);
  for (const forgotten of introductions.introduce(aid)) registrar.setObserver(forgotten, false);
  return aid;
}

/**
 * A tenant's observer, the one owner of its keri-ts Observer: keri-ts fixes an Observer's sources
 * at construction, so a new source list replaces the Observer and its pull task, and the readers
 * are kept here and handed to each new one. Only the tenant's enrolment tock writes it; requests
 * read {@link observer}, the current one.
 */
class PulledObserver {
  #observer: Observer;
  #pulling: Task<void>;
  readonly #readers = new Set<string>();

  constructor(
    private readonly parts: Component,
    readonly records: ObservationBaser,
    private readonly scope: Scope,
    private readonly source: ObserverSource,
    private readonly intervalMs: number,
    own: string,
  ) {
    this.#observer = this.#build([own]);
    this.#pulling = this.#pull();
  }

  /** The Observer that serves the tenant's verifiers now. */
  get observer(): Observer {
    return this.#observer;
  }

  /** The URLs the Observer pulls, its own registrar's first. */
  get sources(): string[] {
    return this.#observer.sources.map((source) => source.url);
  }

  /** Make the readers exactly `wanted`, on the current Observer. */
  setReaders(wanted: ReadonlySet<string>): void {
    for (const aid of wanted.difference(this.#readers)) this.#observer.setReader(aid, true);
    for (const aid of this.#readers.difference(wanted)) this.#observer.setReader(aid, false);
    this.#readers.clear();
    for (const aid of wanted) this.#readers.add(aid);
  }

  /** Pull exactly `urls`, in order: unchanged, nothing happens; else a new Observer pulls them. */
  *setSources(urls: readonly string[]): Operation<void> {
    const current = this.sources;
    if (current.length === urls.length && current.every((url, i) => url === urls[i])) return;
    const observer = this.#build(urls);
    yield* this.#pulling.halt();
    this.#observer = observer;
    this.#pulling = this.#pull();
  }

  #build(urls: readonly string[]): Observer {
    return new Observer(this.parts.runtime.protocol, this.parts.runtime.acdc!.store, this.records, {
      sources: urls.map((url) => ({ url, ...trustFor(this.source, url) })),
      // The observer itself reads for the role's open evidence route ({@link serveEvidence}).
      readers: [this.parts.hab.pre, ...this.#readers],
    });
  }

  #pull(): Task<void> {
    const observer = this.#observer, hab = this.parts.hab, intervalMs = this.intervalMs;
    return this.scope.run(() => observer.run(hab, { intervalMs }));
  }
}

/** The tenant's observer over its own registrar, pulling on its cadence; none without a source. */
function* useObserver(
  tenant: string,
  parts: Component,
  options: RegistryNetworkOptions,
): Operation<PulledObserver | undefined> {
  if (!options.source) return undefined;
  const records = yield* resource<ObservationBaser>(function* (provide) {
    const baser = yield* createObservationBaser({
      name: "observations",
      headDirPath: `${options.dataDir}/roles/${ROLE}/${tenant}/observer`,
    });
    try {
      yield* provide(baser);
    } finally {
      yield* baser.close();
    }
  });
  return new PulledObserver(
    parts,
    records,
    yield* useScope(),
    options.source,
    options.pullMs ?? PULL_MS,
    registrarUrl(options.source, tenant),
  );
}

/**
 * One component's keystore under `directory`, keyed from the tenant's registry key, with its
 * runtime (KRAM on, not relaying) and its runtime's workers, and its signing identifier `alias`.
 */
function* useComponent(
  directory: string,
  tenantKey: Uint8Array,
  alias: string,
  options: RegistryNetworkOptions,
): Operation<Component> {
  yield* call(() => Deno.mkdir(directory, { recursive: true, mode: 0o700 }));
  const hby = yield* useHabery(directory, keystoreSecrets(tenantKey, ROLE, alias));
  const runtime = yield* resource<AgentRuntime>(function* (provide) {
    const runtime = yield* createAgentRuntime(hby, new FetchHttpClient(), systemClock, {
      kram: kramConfig(options.kram),
    });
    try {
      yield* provide(runtime);
    } finally {
      yield* runtime.close();
    }
  });
  const hab = hby.habByName(alias) ?? hby.makeHab(alias);
  // No component has a mailbox: what it learns, it is sent or pulls itself.
  yield* spawn(() => runAgentRuntime(runtime, { hab, pollMailbox: false }));
  return { hby, runtime, hab };
}

/**
 * The tenant's enrolment, on every tock: one read of its service agents from the gateway, shared
 * by the registrar's publishers and the observer's readers, whose KELs each component learns; and,
 * with a source, one read of the issuers the tenant pinned, which the observer follows
 * ({@link followIssuers}). The observer's readers go to its current Observer, whichever that is.
 */
function* enrolAgents(registry: TenantRegistry, options: RegistryNetworkOptions) {
  const { registrar } = registry.registrar;
  const publishers = new Set<string>();
  const registrarAsked = new Set<string>(), observerAsked = new Set<string>();
  const following = new Following();
  while (true) {
    try {
      const agents = yield* options.reads.serviceAgents(registry.tenant);
      learnAgents(registry.registrar, agents, registry.tenant, options.agentUrl, registrarAsked);
      learnAgents(registry.observer, agents, registry.tenant, options.agentUrl, observerAsked);
      const wanted = new Set(agents.map((agent) => agent.aid));
      for (const aid of wanted.difference(publishers)) registrar.setPublisher(aid, true);
      for (const aid of publishers.difference(wanted)) registrar.setPublisher(aid, false);
      publishers.clear();
      for (const aid of wanted) publishers.add(aid);
      registry.observer.pulled?.setReaders(wanted);
    } catch (error) {
      console.error("registry role: enrolment failed", registry.tenant, error);
    }
    if (registry.observer.pulled && options.source) {
      try {
        const pinned = yield* options.reads.pinnedIssuers(registry.tenant);
        yield* followIssuers(registry, pinned, following, options.source, options);
      } catch (error) {
        console.error("registry role: following pinned issuers failed", registry.tenant, error);
      }
    }
    yield* sleep(options.tockMs ?? TOCK_MS);
  }
}

/** What a tenant's observer remembers between tocks of following its pinned issuers. */
class Following {
  /** The OOBIs it began resolving. */
  readonly asked = new Set<string>();
  /** When it last introduced itself to each foreign registrar, in milliseconds. */
  readonly introduced = new Map<string, number>();
}

/**
 * Follow the issuers the tenant pinned (AID and OOBI, data read on the tock): resolve each OOBI in
 * the observer's own runtime, and pull, beside the tenant's own registrar, the https location
 * that the registrar named by each issuer's accepted `registrar` end role signed. Nothing here
 * builds a URL from a tenant name or asks the gateway where a registrar is: an issuer pinned by an
 * OOBI that carries no `registrar` role adds no source, and an unpinned issuer's registrar stops
 * being pulled. Before it pulls a foreign registrar, and again once its pulls there have gone
 * stale (the registrar restarted and forgot it), the observer introduces itself.
 */
function* followIssuers(
  registry: TenantRegistry,
  pinned: readonly IssuerSource[],
  following: Following,
  source: ObserverSource,
  options: RegistryNetworkOptions,
): Operation<void> {
  const component = registry.observer, pulled = component.pulled!;
  const deps = { oobiery: component.runtime.oobiery, db: component.hby.db };
  for (const { oobi } of pinned) {
    const state = oobiStatus(deps, oobi).state;
    if (state === "resolved" || (following.asked.has(oobi) && state === "pending")) continue;
    beginOobi(deps, oobi);
    following.asked.add(oobi);
  }
  const own = registrarUrl(source, registry.tenant);
  const wanted = [own];
  for (const { aid, oobi } of pinned) {
    if (oobiStatus(deps, oobi).state !== "resolved" || !component.hby.db.getKever(aid)) continue;
    for (const [keys, end] of component.hby.db.ends.getTopItemIter([aid], { topive: true })) {
      const [, role, eid] = keys;
      if (role !== Roles.registrar || !eid || !(end.allowed || end.enabled)) continue;
      const url = component.hab.fetchUrls(eid, "https").https;
      if (url && !wanted.includes(url)) wanted.push(url);
    }
  }
  const pullMs = options.pullMs ?? PULL_MS;
  const staleAfter = Math.max(3 * pullMs, MIN_INTRODUCE_AFTER_MS);
  const now = Date.now();
  for (const url of wanted.slice(1)) {
    const seen = pulled.records.observations.get([url]);
    const fresh = seen && now - Date.parse(seen.completed) < staleAfter;
    const recent = now - (following.introduced.get(url) ?? -Infinity) < staleAfter;
    if (fresh || recent) continue;
    following.introduced.set(url, now);
    yield* introduceObserver(component, url, source);
  }
  for (const url of following.introduced.keys()) {
    if (!wanted.includes(url)) following.introduced.delete(url);
  }
  yield* pulled.setSources(wanted);
}

/**
 * The TLS trust a source URL is pulled with: the role's own CA and certificate name for a URL at
 * its own source's origin, which may be a private CA; the public roots for any other.
 */
function trustFor(source: ObserverSource, url: string): { caFile?: string; certName?: string } {
  if (new URL(url).origin !== new URL(source.url).origin) return {};
  return { caFile: source.caFile, certName: source.certName };
}

/** The least time between two introductions of an observer to one registrar. */
const MIN_INTRODUCE_AFTER_MS = 15_000;
/** How long one introduction may take. */
const INTRODUCE_TIMEOUT_MS = 4000;

/**
 * Post the observer's KEL to a registrar's `introductions`, over HTTPS as any stranger would, with
 * the source's trust. A refusal or a failure is logged; the next stale tock tries again.
 */
function* introduceObserver(
  component: Component,
  url: string,
  trust: ObserverSource,
): Operation<void> {
  const { caFile } = trustFor(trust, url);
  const client = caFile
    ? Deno.createHttpClient({ caCerts: [yield* call(() => Deno.readTextFile(caFile))] })
    : undefined;
  try {
    const body = concatBytes(...kel(component.hby, component.hab.pre));
    const response = yield* call(() =>
      fetch(`${url}introductions`, {
        method: "POST",
        headers: { "Content-Type": "application/cesr" },
        body: body.slice().buffer,
        client,
        signal: AbortSignal.timeout(INTRODUCE_TIMEOUT_MS),
      } as RequestInit)
    );
    yield* call(async () => await response.body?.cancel());
    if (!response.ok) {
      console.error("registry role: introduction refused", url, response.status);
    }
  } catch (error) {
    console.error("registry role: introduction failed", url, errorText(error));
  } finally {
    client?.close();
  }
}

/**
 * Begin resolving, in `component`'s runtime, the controller OOBI of every agent whose KEL it does
 * not hold: an endpoint identifier is non-transferable, so once held its KEL never changes. An
 * OOBI begun before is begun again only once it failed; `asked` is the component's own record.
 */
function learnAgents(
  component: Component,
  agents: readonly ServiceAgentRecord[],
  tenant: string,
  agentUrl: string,
  asked: Set<string>,
): void {
  const deps = { oobiery: component.runtime.oobiery, db: component.hby.db };
  for (const { aid } of agents) {
    if (component.hby.db.getKever(aid)) continue;
    const url = controllerOobi(agentUrl, tenant, aid);
    const inFlight = asked.has(url) && oobiStatus(deps, url).state === "pending";
    if (inFlight) continue;
    beginOobi(deps, url);
    asked.add(url);
  }
}

/** A service agent's controller OOBI under the agent role's public base. */
function controllerOobi(agentUrl: string, tenant: string, aid: string): string {
  return `${agentUrl}/${tenant}/${aid}/oobi/${aid}/controller`;
}
