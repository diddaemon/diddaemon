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
 */
import {
  healthResponse,
  internalGate,
  isInternalPath,
  type RoleInternal,
} from "../core/app/internal.ts";
import { createObservationBaser, type ObservationBaser, Observer } from "@keri-ts/observer";
import { Registrar } from "@keri-ts/registrar";
import { call, type Operation, resource, type Scope, sleep, spawn, useScope } from "effection";
import {
  type AgentRuntime,
  beginOobi,
  createAgentRuntime,
  FetchHttpClient,
  type Hab,
  type Habery,
  oobiStatus,
  runAgentRuntime,
  settleRuntimeIngress,
  systemClock,
} from "keri-ts/runtime";
import type { GatewayReads, ServiceAgentRecord } from "../core/ports/gateway-reads.ts";
import { agencyKey, keystoreSecrets } from "../agency/keys.ts";
import { useHabery } from "../agency/keystore.ts";
import { kramConfig, type KramWindows } from "../keri/kram.ts";
import { kel } from "../kernel/keri.ts";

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
  registrar: Component & { registrar: Registrar };
  /** `observer` is absent when the role has no HTTPS source. */
  observer: Component & { observer?: Observer };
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
        states[name] = { observer: registry.observer.observer ? "pulling" : "no-https-source" };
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
    return yield* call(() => registry.registrar.registrar.handle(request));
  }
  const observer = registry.observer.observer;
  if (!observer) {
    yield* call(async () => await request.body?.cancel());
    return new Response("The observer has no HTTPS source to pull", { status: 503 });
  }
  return yield* call(() => observer.handle(request));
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
    const observer = yield* useObserver(tenant, observerParts, options);
    const registry: TenantRegistry = {
      tenant,
      registrar: { ...registrarParts, registrar },
      observer: { ...observerParts, observer },
    };
    yield* spawn(() => enrolAgents(registry, options));
    yield* provide(registry);
  });
}

/** The tenant's observer over its source, pulling on its cadence; undefined without a source. */
function* useObserver(
  tenant: string,
  parts: Component,
  options: RegistryNetworkOptions,
): Operation<Observer | undefined> {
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
  const { url, caFile, certName } = options.source;
  const observer = new Observer(parts.runtime.protocol, parts.runtime.acdc!.store, records, {
    sources: [{ url: `${url}/${tenant}/registrar/`, caFile, certName }],
    readers: [],
  });
  yield* spawn(() => observer.run(parts.hab, { intervalMs: options.pullMs ?? PULL_MS }));
  return observer;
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
  yield* spawn(() => runAgentRuntime(runtime, { hab }));
  return { hby, runtime, hab };
}

/**
 * The tenant's enrolment, on every tock: one read of its service agents from the gateway, shared
 * by the registrar's publishers and the observer's readers, whose KELs each component learns.
 */
function* enrolAgents(registry: TenantRegistry, options: RegistryNetworkOptions) {
  const { registrar } = registry.registrar;
  const { observer } = registry.observer;
  const publishers = new Set<string>(), readers = new Set<string>();
  const registrarAsked = new Set<string>(), observerAsked = new Set<string>();
  while (true) {
    try {
      const agents = yield* options.reads.serviceAgents(registry.tenant);
      learnAgents(registry.registrar, agents, registry.tenant, options.agentUrl, registrarAsked);
      learnAgents(registry.observer, agents, registry.tenant, options.agentUrl, observerAsked);
      const wanted = new Set(agents.map((agent) => agent.aid));
      for (const aid of wanted.difference(publishers)) registrar.setPublisher(aid, true);
      for (const aid of publishers.difference(wanted)) registrar.setPublisher(aid, false);
      for (const aid of wanted.difference(readers)) observer?.setReader(aid, true);
      for (const aid of readers.difference(wanted)) observer?.setReader(aid, false);
      for (const enrolled of [publishers, readers]) {
        enrolled.clear();
        for (const aid of wanted) enrolled.add(aid);
      }
    } catch (error) {
      console.error("registry role: enrolment failed", registry.tenant, error);
    }
    yield* sleep(options.tockMs ?? TOCK_MS);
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
