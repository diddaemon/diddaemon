import {
  call,
  type Operation,
  resource,
  type Scope,
  scoped,
  suspend,
  type Task,
  useScope,
} from "effection";
import type { GatewayReads } from "../core/ports/gateway-reads.ts";
import type { RoleDatabase } from "../core/ports/role-stores.ts";
import type { KramWindows } from "../keri/kram.ts";
import { type Clock, systemClock } from "../core/ports/clock.ts";
import { ReportsHealth } from "../core/app/role-reports.ts";
import { base64ToBytes, bytesToBase64 } from "../keri/bytes.ts";
import { readView } from "../core/ports/unit-of-work.ts";
import {
  type Agency,
  type AgencyClock,
  type AgentType,
  UnknownAgent,
  useAgency,
} from "./agency.ts";
import type { RegistryUrls } from "../kernel/credentials.ts";
import { errorText } from "../core/error-text.ts";
import { agencyKey } from "./keys.ts";
import { TENANT_NAME } from "../tenancy/name.ts";
import {
  healthResponse,
  internalGate,
  isInternalPath,
  type RoleInternal,
} from "../core/app/internal.ts";
import type { AgencyRole } from "../core/public-urls.ts";
import { DispatchRefused, parseRequest, type RoleIntake } from "../core/app/role-intake.ts";

export interface TenancyOptions<S> {
  type: AgentType<S>;
  /** DIDDAEMON_DATA_DIR; a tenant's keystores are under `<dataDir>/roles/<role>/<tenant>/`. */
  dataDir: string;
  /** `roleKey(vault key, role)`. The Tenancy keeps a copy and zeroes it when it closes. */
  roleKey: Uint8Array;
  /** Public base of the role, e.g. `https://host/keri/custody`; no trailing slash. */
  publicUrl: string;
  /** Loopback listen port; 0 picks a free one. */
  port: number;
  /** The KRAM windows every agent's runtime applies (`kramWindowsFromEnv`). */
  kram: KramWindows;
  /** The clock every operation's deadline is read on; the system's when absent. */
  clock?: Clock;
  /** Time as the idle closer sees it. */
  idleClock?: AgencyClock;
  /**
   * The registry role's base URL, e.g. `http://127.0.0.1:8103/keri/registry`; no trailing slash.
   * A tenant's registrar is `{registry}/{tenant}/registrar`, where its ServiceAgents publish, and
   * its observer `{registry}/{tenant}/observer`, where they read other issuers' registries.
   */
  registry?: string;
  /**
   * The role's service identity and its gateway peer. Without it the listener serves
   * no internal path at all; a role process always has it.
   */
  internal?: RoleInternal;
  /**
   * The role's inbox in front of its Agents (`POST /internal/requests`). Without it the listener
   * answers 404 there; a role process always has it.
   */
  intake?: RoleIntake;
  /** The role's own store: its map of agents, its inbox and the reports it owes the gateway. */
  roleDb: RoleDatabase;
  /** What the role reads of the gateway by signed request: its Agents' schemas and stages. */
  gatewayReads: GatewayReads;
}

/** What a role process gives the Tenancy of its type. */
export type RoleTenancyOptions = Omit<TenancyOptions<never>, "type">;

export interface Tenancy<S> {
  role: AgencyRole;
  /** Loopback base URL of the listener. */
  url: string;
  /**
   * The tenant's Agency in this role: open from start for a tenant the role has agents in, and
   * opened here, once, for any other the gateway's signed request names. A name that is not a
   * tenant name throws {@link UnknownTenant}.
   */
  agency(tenant: string): Operation<Agency<S>>;
  health(): { role: AgencyRole; tenants: number; known: number; open: number };
}

/**
 * The gateway's internal re-check of presented bytes on an account's ServiceAgent,
 * `POST /internal/{tenant}/{account}/verify` with `{presented}` (canonical base64): outside the
 * `/keri/{role}/` prefix the gateway forwards from the internet, and nothing forwards to it. It
 * answers only a request the gateway signed (src/core/app/internal.ts).
 */
const INTERNAL_VERIFY =
  /^\/internal\/([^/]+)\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/verify$/;

/** The gateway's dispatch of a request to this role: `POST /internal/requests`. */
const INTERNAL_REQUESTS = "/internal/requests";

/**
 * Take one dispatched request into the role's inbox. 202 once it is there, and again for a request
 * it already held; 400 for one that is malformed or of a kind this role does not take, and 403 for
 * one whose tenant is not the one the gateway signed.
 */
function* accept(intake: RoleIntake, tenant: string, body: Uint8Array): Operation<Response> {
  try {
    const request = parseRequest(body);
    if (request.tenant !== tenant) {
      return Response.json({ message: "The request names another tenant than its signature." }, {
        status: 403,
      });
    }
    yield* intake.accept(request);
    return Response.json({ operation: request.operation }, { status: 202 });
  } catch (error) {
    if (error instanceof DispatchRefused) {
      return Response.json({ message: error.message }, { status: 400 });
    }
    // The role's own store did not take it. The gateway's delivery holds the request and sends it
    // again; an error that left here would end the role with every Agent it holds open.
    console.error("accepting a dispatched request failed", errorText(error));
    return Response.json({ message: "The role could not take the request." }, { status: 503 });
  }
}

/** Answer one internal re-check: the agent's verdict, 400 for a malformed body, 404 for no agent. */
function* verify<S>(agency: Agency<S>, account: string, body: Uint8Array): Operation<Response> {
  let bytes: Uint8Array;
  try {
    const { presented } = JSON.parse(new TextDecoder().decode(body));
    bytes = base64ToBytes(presented);
    if (typeof presented !== "string" || bytesToBase64(bytes) !== presented) throw new Error();
  } catch {
    return Response.json({ message: "Provide the presented bytes as canonical base64." }, {
      status: 400,
    });
  }
  try {
    return Response.json(yield* agency.verify(account, bytes));
  } catch (error) {
    if (error instanceof UnknownAgent) return new Response("Not Found", { status: 404 });
    console.error("internal verify failed", account, error);
    return new Response("Agent unavailable", { status: 500 });
  }
}

/**
 * A tenant's registrar and observer under the registry role's base URL (src/roles/registry.ts):
 * where its ServiceAgents publish their registries, and where they read other issuers' registries.
 */
export function tenantRegistry(registry: string, tenant: string): RegistryUrls {
  return {
    registrar: `${registry}/${tenant}/registrar`,
    observer: `${registry}/${tenant}/observer`,
  };
}

/** An Agency was asked for under a name that is not a tenant name. */
export class UnknownTenant extends Error {
  override name = "UnknownTenant";
}

interface Slot<S> {
  ready: Promise<Agency<S>>;
  agency?: Agency<S>;
  task?: Task<void>;
}

/**
 * Open one role's Tenancy: the loopback listener and an Agency per tenant, each with its own key,
 * directory and public base `{publicUrl}/{tenant}`. Every tenant is opened at start; a later one
 * when `agency` first names it. Leaving the caller's scope stops the listener, then closes each
 * Agency and zeroes the role key.
 */
export function useTenancy<S>(options: TenancyOptions<S>): Operation<Tenancy<S>> {
  return resource<Tenancy<S>>(function* (provide) {
    const { type, publicUrl } = options;
    const { role } = type;
    const roleKey = options.roleKey.slice();
    const scope: Scope = yield* useScope();
    const slots = new Map<string, Slot<S>>();
    let stopping = false;

    /** Open the tenant's Agency in the Tenancy's scope; resolves once it serves. */
    function open(tenant: string): Slot<S> {
      const ready = Promise.withResolvers<Agency<S>>();
      const slot: Slot<S> = { ready: ready.promise };
      // A failed opening is not cached: the next `agency` call tries again.
      ready.promise.catch(() => slots.delete(tenant));
      slots.set(tenant, slot);
      slot.task = scope.run(function* () {
        const key = agencyKey(roleKey, role, tenant);
        try {
          slot.agency = yield* useAgency({
            type,
            tenant,
            dataDir: options.dataDir,
            agencyKey: key,
            publicUrl: `${publicUrl}/${tenant}`,
            kram: options.kram,
            clock: options.clock,
            idleClock: options.idleClock,
            registry: options.registry ? tenantRegistry(options.registry, tenant) : undefined,
            roleDb: options.roleDb,
            gatewayReads: options.gatewayReads,
          });
        } catch (error) {
          ready.reject(error);
          return;
        } finally {
          key.fill(0);
        }
        ready.resolve(slot.agency);
        yield* suspend();
      });
      return slot;
    }

    // The tenants the role has agents in, from its own map: their paths are served from start.
    // Any other tenant is opened when the gateway's signed dispatch first names it.
    const tenants = yield* scoped(function* () {
      const q = yield* readView(options.roleDb);
      return yield* call(() => q.agents.tenants());
    });
    for (const name of tenants) {
      yield* call(() => open(name).ready);
    }

    const health = () => {
      const agencies = [...slots.values()].flatMap((slot) => slot.agency?.health() ?? []);
      return {
        role,
        tenants: agencies.length,
        known: agencies.reduce((n, health) => n + health.known, 0),
        open: agencies.reduce((n, health) => n + health.open, 0),
      };
    };
    const reportsHealth = new ReportsHealth(options.roleDb, options.clock ?? systemClock);
    // The tenant segment is looked up, never parsed: a name with no Agency here is 404.
    const path = new RegExp(`^/keri/${role}/([^/]+)/([A-Za-z0-9_-]{44})(/.*)?$`);
    const server = Deno.serve(
      { hostname: "127.0.0.1", port: options.port, onListen() {} },
      (request) => {
        const url = new URL(request.url);
        if (url.pathname === "/health") return scope.run(serveHealth);
        if (isInternalPath(url.pathname)) return scope.run(() => serveInternal(request));
        const match = path.exec(url.pathname);
        const agency = match && slots.get(match[1])?.agency;
        if (!agency) return new Response("Not Found", { status: 404 });
        if (stopping) return new Response("Service Unavailable", { status: 503 });
        return agency.serve(request, match[2], match[3] ?? "");
      },
    );

    /** The role's health: its Agencies' counts, unless its peer or its reports are at fault. */
    function* serveHealth(): Operation<Response> {
      const fault = yield* reportsHealth.check();
      return healthResponse(health(), options.internal, fault);
    }

    /** The internal surface: the identity publications and the gateway's signed requests. */
    function* serveInternal(request: Request): Operation<Response> {
      const { internal } = options;
      if (!internal) return new Response("Not Found", { status: 404 });
      const origin = `http://127.0.0.1:${(server.addr as Deno.NetAddr).port}`;
      const caller = yield* internalGate(internal, request, origin);
      if (caller instanceof Response) return caller;
      const { pathname } = new URL(request.url);
      if (request.method !== "POST" || stopping) return new Response("Not Found", { status: 404 });
      if (pathname === INTERNAL_REQUESTS) {
        if (!options.intake) return new Response("Not Found", { status: 404 });
        return yield* accept(options.intake, caller.tenant, caller.body);
      }
      const route = INTERNAL_VERIFY.exec(pathname);
      if (!route) return new Response("Not Found", { status: 404 });
      const [, tenant, account] = route;
      // The gateway signs the tenant it asks about, and the signature covers it.
      const agency = caller.tenant === tenant ? slots.get(tenant)?.agency : undefined;
      if (!agency) return new Response("Not Found", { status: 404 });
      return yield* verify(agency, account, caller.body);
    }

    const tenancy: Tenancy<S> = {
      role,
      url: `http://127.0.0.1:${(server.addr as Deno.NetAddr).port}`,
      *agency(tenant) {
        const slot = slots.get(tenant);
        if (slot) return yield* call(() => slot.ready);
        if (stopping) throw new Error(`The ${role} tenancy is closing`);
        // The role reads no tenant table: a name the gateway signed is the gateway's to vouch for,
        // and only its shape is checked, as it makes a directory.
        if (!TENANT_NAME.test(tenant)) throw new UnknownTenant(`No tenant ${tenant}`);
        return yield* call(() => open(tenant).ready);
      },
      health,
    };

    try {
      yield* provide(tenancy);
    } finally {
      // Stop taking requests and let the ones in flight finish, then close
      // each Agency, which closes its agents.
      stopping = true;
      try {
        yield* call(() => server.shutdown());
        for (const slot of slots.values()) {
          if (slot.task) yield* slot.task.halt();
        }
      } finally {
        roleKey.fill(0);
      }
    }
  });
}
