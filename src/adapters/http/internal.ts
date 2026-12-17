import { call, type Operation } from "effection";
import { authenticateInternal, unauthenticated } from "../../core/app/internal.ts";
import {
  applyFact,
  applyReport,
  parseFact,
  parseReport,
  readRoot,
  readRotation,
  ReportRefused,
} from "../../core/app/reports.ts";
import {
  readPinnedIssuers,
  readSchemas,
  readServiceAgents,
  readTenants,
} from "../../core/app/tenant-reads.ts";
import { bytesToBase64 } from "../../keri/bytes.ts";
import { type InternalCaller, InternalPeers } from "../../core/app/peers.ts";
import type { SigningIdentity } from "../../core/app/internal.ts";
import type { PeerAnnouncements } from "../../core/ports/peer-keys.ts";
import type { GatewayDatabase } from "../../core/ports/gateway-stores.ts";

/**
 * What the gateway answers on its internal surface: its own service identity, which
 * it publishes, and the role peers whose signed requests it takes.
 */
export interface GatewayInternal {
  identity: SigningIdentity;
  peers: InternalPeers;
  /** The origin roles reach the gateway at; a signature must name it. */
  origin: string;
}

/** A role's report on an operation. */
const OPERATION_REPORT = /^\/internal\/operations\/([^/]+)\/report$/;

/** A role's fact about an account. */
const ACCOUNT_FACTS = /^\/internal\/accounts\/([^/]+)\/facts$/;

/** A role's read of the root custody reported for an enrollment. */
const OPERATION_ROOT = /^\/internal\/operations\/([^/]+)\/root$/;

/** An agent's read of what the gateway holds of a rotation. */
const OPERATION_ROTATION = /^\/internal\/operations\/([^/]+)\/rotation$/;

/** The registry role's read of the tenants. */
const TENANTS = "/internal/tenants";

/** A role's read of one tenant's service agents, or of the schemas or the issuers it pinned. */
const TENANT_READ = /^\/internal\/tenants\/([^/]+)\/(agents|schemas|issuers)$/;

/** The status of each way the report use case refuses a report. */
const REFUSAL_STATUS = {
  malformed: 400,
  unknown: 404,
  forbidden: 403,
  conflict: 409,
  premature: 425,
} as const;

/**
 * The gateway's answer to `/oobi/{aid}/controller`, `/identity` and everything under
 * `/internal/`; undefined for any other path. The first two are public key state. Anything under
 * `/internal/` needs a role's signature before any route is looked for, so an unsigned, wrongly
 * signed, stale or replayed request is a 401 whatever its path. A request that verifies reaches
 * `POST /internal/operations/{id}/report`, `POST /internal/accounts/{id}/facts` or
 * `GET /internal/operations/{id}/root` or `.../rotation`; any other path is a 404.
 */
export function* answerInternal(
  internal: GatewayInternal,
  request: Request,
  services: { db: GatewayDatabase },
): Operation<Response | undefined> {
  const published = yield* internal.identity.serve(request);
  if (published) return published;
  const { pathname } = new URL(request.url);
  if (!pathname.startsWith("/internal/")) return undefined;
  let caller: InternalCaller;
  try {
    caller = yield* authenticateInternal(internal.peers, request, internal.origin);
  } catch (error) {
    return unauthenticated(error);
  }
  if (pathname === TENANTS && request.method === "GET") {
    return yield* tenantRead(() => readTenants(services, caller));
  }
  const tenantPath = TENANT_READ.exec(pathname);
  if (tenantPath && request.method === "GET") {
    const [, tenant, what] = tenantPath;
    if (what === "agents") {
      return yield* tenantRead(() => readServiceAgents(services, caller, tenant));
    }
    if (what === "issuers") {
      return yield* tenantRead(() => readPinnedIssuers(services, caller, tenant));
    }
    return yield* tenantRead(function* () {
      return (yield* readSchemas(services, caller, tenant)).map(bytesToBase64);
    });
  }
  const report = OPERATION_REPORT.exec(pathname);
  if (report && request.method === "POST") return yield* reportRoute(services, caller, report[1]);
  const fact = ACCOUNT_FACTS.exec(pathname);
  if (fact && request.method === "POST") return yield* factRoute(services, caller, fact[1]);
  const root = OPERATION_ROOT.exec(pathname);
  if (root && request.method === "GET") return yield* rootRoute(services, caller, root[1]);
  const rotation = OPERATION_ROTATION.exec(pathname);
  if (rotation && request.method === "GET") {
    return yield* rotationRoute(services, caller, rotation[1]);
  }
  return Response.json({ message: "Not found." }, { status: 404 });
}

/** Answer a verified role's read of tenant data, as JSON, or the status of its refusal. */
function* tenantRead(read: () => Operation<unknown>): Operation<Response> {
  try {
    return Response.json(yield* read());
  } catch (error) {
    if (!(error instanceof ReportRefused)) throw error;
    return Response.json({ message: error.message }, { status: REFUSAL_STATUS[error.refusal] });
  }
}

/** Apply the report a verified role sent for `operation`, and answer how it was taken. */
function* reportRoute(
  services: { db: GatewayDatabase },
  caller: InternalCaller,
  operation: string,
): Operation<Response> {
  try {
    const report = parseReport(caller.body);
    const answer = yield* applyReport(services, caller, operation, report);
    return Response.json({ answer });
  } catch (error) {
    if (!(error instanceof ReportRefused)) throw error;
    const status = REFUSAL_STATUS[error.refusal];
    return Response.json({ message: error.message }, { status });
  }
}

/** Record the fact a verified role reported about `account`, and answer how it was taken. */
function* factRoute(
  services: { db: GatewayDatabase },
  caller: InternalCaller,
  account: string,
): Operation<Response> {
  try {
    const answer = yield* applyFact(services, caller, account, parseFact(caller.body));
    return Response.json({ answer });
  } catch (error) {
    if (!(error instanceof ReportRefused)) throw error;
    return Response.json({ message: error.message }, { status: REFUSAL_STATUS[error.refusal] });
  }
}

/** Answer a role's read of an enrollment's root: 404 while custody has reported none. */
function* rootRoute(
  services: { db: GatewayDatabase },
  caller: InternalCaller,
  operation: string,
): Operation<Response> {
  try {
    const root = yield* readRoot(services, caller, operation);
    if (!root) return Response.json({ message: "No root reported." }, { status: 404 });
    return Response.json(root);
  } catch (error) {
    if (!(error instanceof ReportRefused)) throw error;
    return Response.json({ message: error.message }, { status: REFUSAL_STATUS[error.refusal] });
  }
}

/** Answer an agent's read of its rotation: the gateway's view of it, ended or not. */
function* rotationRoute(
  services: { db: GatewayDatabase },
  caller: InternalCaller,
  operation: string,
): Operation<Response> {
  try {
    return Response.json(yield* readRotation(services, caller, operation));
  } catch (error) {
    if (!(error instanceof ReportRefused)) throw error;
    return Response.json({ message: error.message }, { status: REFUSAL_STATUS[error.refusal] });
  }
}

/** Asks a role for the AID it announces at `{url}/identity`. */
export class HttpPeerAnnouncements implements PeerAnnouncements {
  *announced(url: string): Operation<string | undefined> {
    try {
      const response = yield* call(() =>
        fetch(`${url}/identity`, { signal: AbortSignal.timeout(2000) })
      );
      if (!response.ok) {
        yield* call(async () => await response.body?.cancel());
        return undefined;
      }
      const { aid } = yield* call(() => response.json());
      return typeof aid === "string" ? aid : undefined;
    } catch {
      return undefined;
    }
  }
}
