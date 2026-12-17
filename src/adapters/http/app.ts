import { Verfer } from "cesr";
import { call, type Operation } from "effection";
import {
  type Accepts,
  activeAccount,
  Authenticator,
  type Caller,
  type KeyClaim,
} from "../../core/app/authenticator.ts";
import type { Services } from "../../core/app/services.ts";
import { CoreError, RateLimited } from "../../core/errors.ts";
import type { PublicEdge } from "../../core/ports/accounts.ts";
import type { BillingPort } from "../../core/ports/billing.ts";
import type { Clock } from "../../core/ports/clock.ts";
import type { EmailMessage } from "../../core/ports/mailer.ts";
import type { RoleHealth } from "../../core/ports/role-health.ts";
import type { SchemaFetcher } from "../../core/ports/schema-fetcher.ts";
import type { GatewayDatabase } from "../../core/ports/gateway-stores.ts";
import type { KramWindows } from "../../keri/kram.ts";
import {
  HttpSignatureError,
  type HttpVerifier,
  RequestBodyTooLarge,
  verifyHttpRequest,
} from "../../signing/http.ts";
import type { PublicUrls } from "../../core/public-urls.ts";
import { TENANT_NAME } from "../../tenancy/name.ts";
import { HttpAgentVerifier } from "./agent-verifier.ts";
import { answerInternal, type GatewayInternal } from "./internal.ts";
import { authRoute, edge } from "./auth.ts";
import { billingRoute } from "./billing.ts";
import { apiCors } from "./cors.ts";
import { credentialRoute } from "./credentials.ts";
import { coreErrorReply, HttpError, httpErrorReply, UNAVAILABLE_MESSAGE } from "./errors.ts";
import { KeriForwarder, type KeriForwarding } from "./keri-forward.ts";
import { publicRoute } from "./public.ts";
import { jsonReply, type Reply } from "./reply.ts";
import { allowedMethods, DEFAULT_SIGNER, findRoute, type RouteMatch } from "./routes.ts";
import { HttpSchemaFetcher } from "./schema-fetcher.ts";
import { securityHeaders } from "./security.ts";
import { isStaticRequest, serveStatic } from "./static.ts";
import { tenancyRoute } from "./tenancy.ts";

export interface AppOptions {
  /** The origin and each role's public URL, resolved once at startup. */
  urls: PublicUrls;
  /** The storage engine; each use case opens its own Units of Work on it. */
  db: GatewayDatabase;
  /** The clock every logic time comes from: limits, freshness, deadlines and expiries. */
  clock: Clock;
  billing?: BillingPort;
  emails: Services["emails"];
  /** Where a pinned schema's OOBI is fetched; over HTTP unless given. */
  schemas?: SchemaFetcher;
  testCapture?: EmailMessage[];
  staticDirectory?: string;
  /** The KERI role processes `/readyz` waits for; without it, ready once storage answers. */
  roles?: RoleHealth;
  /** Loopback KERI role ingress forwarded under /keri/agent, /keri/custody and /keri/registry. */
  roleUrls?: KeriForwarding["roleUrls"];
  /**
   * The server agents' KRAM windows (`kramWindowsFromEnv`). `/v1/config` publishes their exchange
   * lifetime, which every browser wallet holds exchanges open for; required with `roleUrls`.
   */
  kram?: KramWindows;
  /**
   * The gateway's service identity and the role peers it pins. Without it the
   * gateway serves no internal path and has no way to sign a call to a role, so `verify` is
   * unavailable.
   */
  internal?: GatewayInternal;
  /** Browser origins other than the public origin that may call `/v1` and the forwarded prefixes. */
  allowedOrigins?: ReadonlySet<string>;
}

const decoder = new TextDecoder("utf-8", { fatal: true });
/** The most bytes a signed request's body may have; a request without a body has none. */
const BODY_LIMIT = 16384;
/** The methods whose signed requests carry a JSON body. */
const WITH_BODY: ReadonlySet<string> = new Set(["POST", "PUT"]);

function object(raw: Uint8Array): Record<string, unknown> {
  try {
    const value = JSON.parse(decoder.decode(raw));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
    return value;
  } catch {
    throw new HttpError(400, "Provide one bounded JSON object.");
  }
}

/** The edge a signed body proposes, or undefined when the body carries none in shape. */
function proposedEdge(raw: Uint8Array): PublicEdge | undefined {
  try {
    return edge(object(raw).edge);
  } catch {
    return undefined;
  }
}

/** A request's media type, without parameters, lowercased. */
function mediaType(request: Request): string | undefined {
  return request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
}

/** A billing start's reference: the body's `operation_id`, else the Idempotency-Key header. */
function billingReference(operationId: unknown, request: Request): string | undefined {
  if (typeof operationId === "string") return operationId;
  return request.headers.get("idempotency-key") ?? undefined;
}

/** What a signed request resolved to once the gate admitted it. */
interface Admitted {
  caller: Caller;
  body: Record<string, unknown>;
  /** The signer its route takes. */
  accepts: Accepts;
}

export function createApp(
  options: AppOptions,
): (request: Request, peer?: string) => Operation<Response> {
  const { origin } = options.urls;
  const configured = new URL(origin);
  if (configured.origin !== origin || configured.username || configured.password) {
    throw new Error("canonical public HTTP origin required");
  }
  if (options.testCapture && !["localhost", "127.0.0.1", "[::1]"].includes(configured.hostname)) {
    throw new Error("Email capture is permitted only for explicit loopback test origins");
  }
  if (options.roleUrls && !options.kram) {
    throw new Error("Role URLs require the agents' KRAM windows");
  }
  const { emails, db, clock } = options;
  const agentRole = options.roleUrls?.agent;
  const services: Services = {
    db,
    clock,
    urls: options.urls,
    emails,
    schemas: options.schemas ?? new HttpSchemaFetcher(),
    verifier: agentRole && options.internal
      ? new HttpAgentVerifier(agentRole, options.internal.identity, clock)
      : undefined,
  };
  const authenticator = new Authenticator(db, clock);
  const forwarder = options.roleUrls && new KeriForwarder({
    origin,
    roleUrls: options.roleUrls,
    allowedOrigins: options.allowedOrigins ?? new Set(),
  });

  /**
   * The gate every signed request passes. The tenant is named in a covered header; there is no
   * implicit default. This adapter verifies proof of possession over its own framing; the
   * Authenticator decides the rest. The key is resolved in two phases so no connection is held
   * while the body is read: the claim is decided from the request alone, and the account checks
   * run in one short read view after the signature verified. Either refusal is the same 401.
   */
  function* admit(request: Request, accepts: Accepts): Operation<Admitted> {
    const named = request.headers.get("diddaemon-tenant");
    if (named === null || !TENANT_NAME.test(named)) {
      throw new HttpError(400, "Name the tenant in DIDDaemon-Tenant.", "tenant_required");
    }
    const tenant = yield* authenticator.tenant(named);
    const withBody = WITH_BODY.has(request.method);
    let claim: KeyClaim | null | undefined;
    const verified = yield* call(() =>
      verifyHttpRequest(request, {
        expectedDestination: origin,
        maxBodyBytes: withBody ? BODY_LIMIT : 0,
        requiredCoveredHeaders: withBody
          ? ["content-type", "diddaemon-tenant"]
          : ["diddaemon-tenant"],
        // deno-lint-ignore require-await
        resolveVerifier: async (resource, keyid, raw) => {
          claim = authenticator.claim(tenant, {
            signerAid: resource,
            keyId: keyid,
            proposedEdge: accepts === "proposed" ? proposedEdge(raw) : undefined,
            accepts,
          });
          return claim ? new Verfer({ qb64: keyid }) as HttpVerifier : null;
        },
      })
    );
    const caller = yield* authenticator.authenticate(tenant, claim!, verified.created);
    if (!caller) throw new HttpSignatureError("HTTP signature key is not authorized");
    if (withBody && mediaType(request) !== "application/json") {
      throw new HttpError(415, "Use application/json.");
    }
    const body = withBody ? object(verified.rawBody) : {};
    yield* authenticator.admit(caller, accepts);
    return { caller, body, accepts };
  }

  /**
   * The answer to an admitted request: its route's use case, called by the route's family. An
   * edge-signed request, listed or not, answers only an edge with an active account.
   */
  function* signedRoute(
    request: Request,
    url: URL,
    match: RouteMatch | undefined,
    { caller, body, accepts }: Admitted,
  ): Operation<Reply | Response> {
    const account = accepts === "edge" ? activeAccount(caller) : undefined;
    if (!match) throw new HttpError(404, "Not found.");
    const { route, params } = match;
    switch (route.family) {
      case "tenancy":
        return yield* tenancyRoute(route.useCase, {
          services,
          query: url.searchParams,
          body,
          caller,
          params,
        });
      case "auth":
        return yield* authRoute(route.useCase, {
          services,
          body,
          caller,
          params,
          capturing: options.testCapture !== undefined,
        });
      case "credentials":
        return yield* credentialRoute(route.useCase, { services, body, caller, params });
      case "billing": {
        const { operation_id, ...rest } = body;
        const billing = yield* billingRoute({
          method: request.method,
          path: url.pathname,
          account,
          port: options.billing,
          operationId: billingReference(operation_id, request),
          body: rest,
          admission: services,
        });
        if (!billing) throw new HttpError(404, "Not found.");
        return billing;
      }
      case "public":
        // Unsigned routes are answered before the gate.
        throw new HttpError(404, "Not found.");
    }
  }

  return function* handle(request) {
    const headers = securityHeaders();
    const json = (value: unknown, status = 200) => jsonReply(headers, value, status);
    try {
      const url = new URL(request.url), path = url.pathname;
      if (forwarder) {
        const forwarded = yield* forwarder.forward(request);
        if (forwarded) return forwarded;
      }
      if (options.internal) {
        const internal = yield* answerInternal(options.internal, request, services);
        if (internal) return internal;
      }
      const cors = apiCors(request, path, origin, options.allowedOrigins, headers);
      if (cors) return cors;
      const match = findRoute(request.method, path);
      if (match?.route.family === "public") {
        return yield* publicRoute(match.route.useCase, {
          request,
          url,
          params: match.params,
          services,
          headers,
          billing: options.billing,
          testCapture: options.testCapture,
          roles: options.roles,
          kram: options.roleUrls && options.kram,
        });
      }
      if (!allowedMethods(path).includes(request.method)) {
        return json({ message: "Not found." }, 404);
      }
      if (isStaticRequest(request.method, path)) {
        return yield* serveStatic(request, path, options.staticDirectory ?? "web/dist", headers);
      }
      const admitted = yield* admit(request, match?.route.signer ?? DEFAULT_SIGNER);
      const reply = yield* signedRoute(request, url, match, admitted);
      if (reply instanceof Response) return reply;
      return json(reply.body, reply.status);
    } catch (error) {
      if (error instanceof RequestBodyTooLarge) {
        return json({ message: "The request body is too large." }, 413);
      }
      if (error instanceof HttpSignatureError) {
        return json({ message: "Request signature is missing or invalid." }, 401);
      }
      if (error instanceof CoreError) {
        if (error instanceof RateLimited) {
          headers.set("retry-after", String(error.retryAfter));
        }
        const { status, body } = coreErrorReply(error);
        return json(body, status);
      }
      if (error instanceof HttpError) {
        const { status, body } = httpErrorReply(error);
        return json(body, status);
      }
      if (options.testCapture) console.error("test-service-unavailable", "other");
      return json({ message: UNAVAILABLE_MESSAGE }, 503);
    }
  };
}
