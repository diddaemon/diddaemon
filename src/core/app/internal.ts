import { Verfer } from "cesr";
import { call, type Operation } from "effection";
import { type InternalCaller, type InternalPeers, PeerRefused } from "./peers.ts";
import type { Clock } from "../ports/clock.ts";
import type { ReportsFault } from "./role-reports.ts";
import type { IdentityPublication } from "../ports/peer-keys.ts";
import {
  HttpSignatureError,
  type HttpSigner,
  type HttpVerifier,
  readSignatureParameters,
  signHttpRequest,
  verifyHttpRequestAs,
} from "../../signing/http.ts";

/**
 * What a role's listener needs to take the gateway's signed requests: the role's own
 * service identity, which it publishes, and the gateway peer it pins.
 */
export interface RoleInternal {
  identity: IdentityPublication;
  peers: InternalPeers;
}

/** A published identity that also signs: the process's service AID, with its current key. */
export interface SigningIdentity extends IdentityPublication {
  /** Signs with the identifier's current key, so a rotation is followed. */
  readonly signer: HttpSigner;
}

/** The most bytes an internal request's body may have. */
const BODY_LIMIT = 65536;

/** The paths the internal surface owns: the identity publications and everything under it. */
const INTERNAL_PATH = /^\/(?:internal\/|identity$|oobi\/)/;

/** Whether `pathname` belongs to the internal surface, not to a forwarded `/keri/{role}/` prefix. */
export function isInternalPath(pathname: string): boolean {
  return INTERNAL_PATH.test(pathname);
}

/**
 * The peer whose verified signature `request` carries, with its tenant and body. `origin` is the
 * receiver's own configured origin, which the signature must name. The cheap facts come first: a
 * stale `created` or a missing nonce is refused before any key is read, and an AID that is not
 * pinned before anything is resolved. Refuses with an {@link HttpSignatureError} or
 * {@link PeerRefused}; any other error is the store's or the network's, not a refusal.
 */
export function* authenticateInternal(
  peers: InternalPeers,
  request: Request,
  origin: string,
): Operation<InternalCaller> {
  const { created, nonce, keyid } = readSignatureParameters(request.headers);
  peers.checkFresh(created, nonce);
  const peer = yield* peers.peerOf(request.headers.get("signify-resource") ?? "");
  const key = yield* peers.keyFor(peer, keyid);
  const hasBody = request.method === "POST" || request.method === "PUT";
  const verified = yield* call(() =>
    verifyHttpRequestAs(request, new Verfer({ qb64: key }) as HttpVerifier, {
      expectedDestination: origin,
      maxBodyBytes: hasBody ? BODY_LIMIT : 0,
      requiredCoveredHeaders: hasBody ? ["content-type", "diddaemon-tenant"] : ["diddaemon-tenant"],
    })
  );
  peers.remember(peer, created, nonce!);
  return { slot: peer.spec.slot, aid: peer.aid, tenant: verified.tenant!, body: verified.rawBody };
}

/** Whether `error` is a refusal of the request, not a failure of the store or the network. */
export function isRefusal(error: unknown): boolean {
  return error instanceof HttpSignatureError || error instanceof PeerRefused;
}

/** The answer to a refused request (401) or to one the process could not decide (503). */
export function unauthenticated(error: unknown): Response {
  if (isRefusal(error)) {
    return Response.json({ message: "Request signature is missing or invalid." }, { status: 401 });
  }
  console.error("internal authentication failed", error);
  return Response.json({ message: "Service unavailable." }, { status: 503 });
}

/**
 * The gate in front of a role's internal surface. The identity publications (`/identity`,
 * `/oobi/{aid}/controller`) answer as public key state; every path under `/internal/` needs the
 * gateway's signature first: a 401 for one missing, wrong, stale or replayed, whatever the path,
 * and a 503 when the pins cannot be read. `origin` is the role's own configured origin. A verified
 * request is its caller, for the route to answer; any other is the Response that refuses or
 * publishes.
 */
export function* internalGate(
  internal: RoleInternal,
  request: Request,
  origin: string,
): Operation<InternalCaller | Response> {
  const published = yield* internal.identity.serve(request);
  if (published) return published;
  if (!new URL(request.url).pathname.startsWith("/internal/")) {
    return new Response("Not Found", { status: 404 });
  }
  try {
    return yield* authenticateInternal(internal.peers, request, origin);
  } catch (error) {
    return unauthenticated(error);
  }
}

/** `request` signed as this process's identity, with a fresh nonce and the clock's time. */
export function signInternal(
  request: Request,
  identity: { aid: string; signer: HttpSigner },
  tenant: string,
  clock: Clock,
): Promise<Request> {
  return signHttpRequest(request, {
    signer: identity.signer,
    resource: identity.aid,
    tenant,
    maxBodyBytes: BODY_LIMIT,
    created: Math.floor(clock.now().getTime() / 1000),
    nonce: crypto.randomUUID(),
  });
}

/**
 * A role's health answer: its own `body`, with status 503 (and `gateway: "refused"`) while the
 * gateway announces an AID other than the one the role pinned, so a lost or replaced gateway
 * identity is visible to whoever reads the role's health; and with status 503 and the
 * `reportsFault` while the reports it owes the gateway are not going out, so the gateway's
 * `/readyz` fails instead of operations waiting on reports that never arrive.
 */
export function healthResponse(
  body: object,
  internal: RoleInternal | undefined,
  reportsFault?: ReportsFault,
): Response {
  const refused = internal?.peers.state("gateway") === "refused";
  if (!refused && !reportsFault) return Response.json(body);
  const unhealthy = { ...body, ...(refused ? { gateway: "refused" } : {}), ...reportsFault };
  return Response.json(unhealthy, { status: 503 });
}
