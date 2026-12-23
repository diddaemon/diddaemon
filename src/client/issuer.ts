/**
 * The issuer's side of diddaemon on a server: an organization's service-led account signs its
 * issuer routes with the edge derived from its tenant, email and password, and issues, lists and
 * revokes credentials (docs/integration.md section 4). Its runtime import graph is the edge
 * derivation, request signing, cesr-ts, keri-ts's event building and effection: no browser global
 * and no `node:` module, so it runs under Node 24, Deno and Bun and bundles for any of them.
 *
 * ```ts
 * const issuer = yield* createIssuerClient({ origin, tenant: "state", email, password });
 * const { oobi } = yield* issuer.discover({ tenant: "residents", email: "alex@example.test" });
 * const issued = yield* issuer.issue({
 *   schema, attributes, operationId: crypto.randomUUID(), recipient: { oobi },
 * });
 * yield* issuer.revoke(issued.operationId);
 * ```
 */
import { call, type Operation, sleep } from "effection";
import type { Signer } from "cesr";
import { deriveEdge } from "./edge.ts";
import { signHttpRequest } from "../signing/http.ts";
import type { ExpiredWait } from "../keri/issuance-expiry.ts";

/** The signed API's request body bound; the gateway refuses a larger one. */
const MAX_BODY_BYTES = 16_384;
/** How often {@link IssuerClient.revoke} reads its revocation while it is pending. */
const REVOKE_POLL_MS = 1000;

/**
 * Who a credential goes to: a holder root by any OOBI of it, from any host, or by an AID the
 * organization's agent already resolved or this host serves. No tenant or grant is involved: an
 * issuer may issue to any identifier whose OOBI it has. An AID the agent cannot learn ends the
 * issuance failed, asking for the holder's OOBI.
 */
export type Recipient = { oobi: string } | { aid: string };

/** A holder found by email ({@link IssuerClient.discover}): its root AID and that root's OOBI. */
export interface Discovered {
  aid: string;
  oobi: string;
}

/** The state of an issuance, or of an issued credential once a revocation of it exists. */
export type IssuedState = "pending" | "issued" | "failed" | "revoking" | "revoked";

/** What an issuance whose offer ran out of time still waited for. */
export type { ExpiredWait };

/** An issuance as the issuer reads it. */
export interface IssueResult {
  /** The issuance's id: the caller's `operationId`. */
  operationId: string;
  state: IssuedState;
  /** Why it failed, when `state` is `failed`; else null. */
  reason: string | null;
  /** What it still waited for when its offer expired; null when it did not expire. */
  expiredPhase: ExpiredWait | null;
  schema: string;
  /** The holder's root AID. */
  holder: string;
  attributes: Record<string, unknown>;
  /** The credential's SAID and its registry, once the agent made them; else null. */
  said: string | null;
  registry: string | null;
}

/** A credential the issuer issued, as `GET /v1/issuer/credentials` lists it. */
export interface IssuerCredential extends IssueResult {
  /** The id of its revocation, once one exists; else null. */
  revocation: string | null;
  issuedAt: string;
}

/** A refused or failed call: the HTTP status and the service's `code`, or the client's own. */
export class DiddaemonError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "DiddaemonError";
    this.status = status;
    this.code = code;
  }
}

export interface IssuerClient {
  /** The organization's root AID. */
  readonly aid: string;
  /**
   * Find the root and OOBI of the holder with `email`, in the issuer's own tenant or in `tenant`,
   * which must have granted the issuer's root AID (a recipient grant). Without the grant the
   * answer is the one an unknown email gets: `DiddaemonError` 404 `no_holder`. Discovery is only a
   * way to find an OOBI: issuing to it needs no grant.
   */
  discover(by: { email: string; tenant?: string }): Operation<Discovered>;
  /**
   * Issue a credential of the pinned `schema` with `attributes` to `recipient`. `operationId` is
   * the caller's UUID: the same id again answers the same issuance, so a retry after a lost
   * answer issues once. The issuance is pending until the holder accepts the offer.
   */
  issue(input: {
    schema: string;
    recipient: Recipient;
    attributes: Record<string, unknown>;
    operationId: string;
  }): Operation<IssueResult>;
  /** Every credential the organization issued, oldest first. */
  list(): Operation<IssuerCredential[]>;
  /**
   * Revoke the credential the issuance `operationId` made, and return once its revocation is
   * done. A revocation that ends failed throws `DiddaemonError` with code `revocation_failed`.
   */
  revoke(operationId: string): Operation<void>;
}

/**
 * Sign in as an organization's service-led account: derive its edge from the tenant, email and
 * password (Argon2id, about a second), and read the account with it. The password is not
 * retained; the client keeps the derived signing key in memory. A tenant, email or password the
 * edge derivation refuses (a password under 15 characters) is `DiddaemonError` 400
 * `invalid_login`, a wrong password 401, an account that is not ready yet 409 `account_not_ready`. A service-led
 * account that its tenant's manager enrolled must have authorized its agent once, as its edge,
 * before it issues (`authorizeAgent`); until then `issue` answers 409 `edge_not_authorized`.
 */
export function* createIssuerClient(options: {
  origin: string;
  tenant: string;
  email: string;
  password: string;
}): Operation<IssuerClient> {
  const origin = new URL(options.origin).origin, { tenant } = options;
  let edge;
  try {
    edge = yield* call(() => deriveEdge(options));
  } catch (error) {
    throw new DiddaemonError(400, "invalid_login", (error as Error).message);
  }
  const caller: Caller = { origin, tenant, signer: edge.signer, edge: edge.evidence.aid };
  const account = yield* send<AccountAnswer>(caller, "/v1/account");
  const aid = account.identity.aid;
  if (!aid || account.identity.status !== "ready") {
    throw new DiddaemonError(409, "account_not_ready", "The account is not ready yet.");
  }
  return new SignedIssuer(aid, caller);
}

/**
 * The issuer client over one signed caller. Its calls are properties, each the operation of a
 * function below.
 */
class SignedIssuer implements IssuerClient {
  readonly aid: string;
  readonly #caller: Caller;
  constructor(aid: string, caller: Caller) {
    this.aid = aid;
    this.#caller = caller;
  }

  readonly discover: IssuerClient["discover"] = (by) =>
    send<Discovered>(this.#caller, "/v1/issuer/recipients/discover", by);
  readonly issue: IssuerClient["issue"] = (input) => issueAs(this.#caller, input);
  readonly list: IssuerClient["list"] = () => listAs(this.#caller);
  readonly revoke: IssuerClient["revoke"] = (operationId) => revokeAs(this.#caller, operationId);
}

function* issueAs(
  caller: Caller,
  input: Parameters<IssuerClient["issue"]>[0],
): Operation<IssueResult> {
  const { schema, recipient, attributes, operationId } = input;
  const body = { schema, recipient, attributes, operation_id: operationId };
  return issueResult(yield* send<OperationAnswer>(caller, "/v1/issuer/credentials", body));
}

function* listAs(caller: Caller): Operation<IssuerCredential[]> {
  const listed = yield* send<{ credentials: ListedAnswer[] }>(caller, "/v1/issuer/credentials");
  return listed.credentials.map((credential) => ({
    ...issueResult(credential),
    revocation: credential.revocation,
    issuedAt: credential.issued_at,
  }));
}

/** Start the revocation of the issuance `operationId`, and read it until it is done. */
function* revokeAs(caller: Caller, operationId: string): Operation<void> {
  const path = `/v1/issuer/credentials/${encodeURIComponent(operationId)}/revoke`;
  let revocation = yield* send<OperationAnswer>(caller, path, {});
  while (revocation.state === "pending") {
    yield* sleep(REVOKE_POLL_MS);
    revocation = yield* send<OperationAnswer>(caller, revocation.status_url);
  }
  if (revocation.state !== "revoked") {
    const reason = revocation.reason ?? "The revocation failed";
    throw new DiddaemonError(409, "revocation_failed", reason);
  }
}

/** Where a signed call goes and what signs it. */
interface Caller {
  origin: string;
  tenant: string;
  signer: Signer;
  edge: string;
}

/** `GET /v1/account`, as far as the client reads it. */
interface AccountAnswer {
  identity: { aid: string | null; status: string };
}

/** An issuance or a revocation as the API answers it. */
interface OperationAnswer {
  operation_id: string;
  kind: "issue" | "revoke";
  state: string;
  reason?: string | null;
  expired_phase?: ExpiredWait | null;
  status_url: string;
  credential?: {
    schema: string;
    holder: string;
    attributes: Record<string, unknown>;
    said: string | null;
    registry: string | null;
  };
}

/** A listed credential as the API answers it. */
interface ListedAnswer extends OperationAnswer {
  revocation: string | null;
  issued_at: string;
}

function issueResult(answer: OperationAnswer): IssueResult {
  const credential = answer.credential!;
  return {
    operationId: answer.operation_id,
    state: answer.state as IssuedState,
    reason: answer.reason ?? null,
    expiredPhase: answer.expired_phase ?? null,
    schema: credential.schema,
    holder: credential.holder,
    attributes: credential.attributes,
    said: credential.said,
    registry: credential.registry,
  };
}

/**
 * One signed JSON call: a POST when `body` is given, else a GET. A non-2xx answer throws
 * {@link DiddaemonError} with the service's code; an unreachable service, status 0 and code
 * `unreachable`.
 */
function* send<T>(caller: Caller, path: string, body?: unknown): Operation<T> {
  const request = new Request(
    new URL(path, caller.origin),
    body === undefined ? { method: "GET" } : {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    },
  );
  const signed = yield* call(() =>
    signHttpRequest(request, {
      signer: caller.signer,
      resource: caller.edge,
      tenant: caller.tenant,
      maxBodyBytes: MAX_BODY_BYTES,
    })
  );
  let response: Response;
  try {
    response = yield* call(() => fetch(signed));
  } catch (error) {
    throw new DiddaemonError(0, "unreachable", `diddaemon is unreachable: ${String(error)}`);
  }
  const answer = yield* call(() => response.json().catch(() => ({})));
  if (!response.ok) {
    const { message, code } = answer as { message?: string; code?: string };
    throw new DiddaemonError(response.status, code ?? "refused", message ?? "Request refused");
  }
  return answer as T;
}
