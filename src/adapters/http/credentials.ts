import type { Operation } from "effection";
import type { Caller } from "../../core/app/authenticator.ts";
import {
  admitCredentialWork,
  credentialOperation,
  issue,
  listIssued,
  readRequest,
  type Recipient,
  requestPresentation,
  revoke,
  usableSchema,
  verify,
} from "../../core/app/credentials.ts";
import type { Services } from "../../core/app/services.ts";
import { accountEmail } from "../../core/email.ts";
import { isLowercaseUuid, isSaid, isUuid } from "../../core/ids.ts";
import { base64ToBytes, bytesToBase64 } from "../../keri/bytes.ts";
import { exact, HttpError } from "./errors.ts";
import type { Reply } from "./reply.ts";
import type { CredentialRouteUseCase } from "./routes.ts";

/** One request to a credential route, from an active edge the gate admitted. */
export interface CredentialRequest {
  services: Services;
  body: Record<string, unknown>;
  caller: Caller;
  /** The route's path parameters. */
  params: string[];
}

const REQUEST_ID = /^[A-Za-z0-9_.:-]{1,128}$/;

/**
 * The issuer and verifier routes of a service-led account: parsing, field shapes and the JSON each
 * answers (src/core/app/credentials.ts holds the use cases). The caller is admitted to the use case
 * before its body is read. A path of these routes that names no use case is admitted as reading
 * the account's own work on its side, then not found.
 */
export function* credentialRoute(
  useCase: CredentialRouteUseCase,
  request: CredentialRequest,
): Operation<Reply> {
  const { services, body, caller } = request;
  const [id = ""] = request.params;
  switch (useCase) {
    case "issue": {
      const actor = yield* admitCredentialWork(services, caller, "issue");
      const optional = "operation_id" in body ? ["operation_id"] : [];
      exact(body, ["schema", "recipient", "attributes", ...optional]);
      const schema = yield* usableSchema(services, actor, body.schema);
      const attributes = credentialAttributes(body.attributes);
      const recipient = recipientOf(body.recipient);
      if ("operation_id" in body && !isUuid(body.operation_id)) {
        throw new HttpError(400, "A valid operation reference is required.");
      }
      const operationId = (body.operation_id as string | undefined)?.toLowerCase();
      const issuance = { schema, recipient, attributes, operationId };
      return { body: withStatusUrl(yield* issue(services, actor, issuance)), status: 202 };
    }
    case "listIssued": {
      const actor = yield* admitCredentialWork(services, caller, "listIssued");
      const credentials = yield* listIssued(services, actor);
      return { body: { credentials: credentials.map(withStatusUrl) } };
    }
    case "revoke": {
      const actor = yield* admitCredentialWork(services, caller, "revoke");
      if (!isLowercaseUuid(id)) throw notFound();
      exact(body, []);
      return { body: withStatusUrl(yield* revoke(services, actor, id)), status: 202 };
    }
    case "credentialOperation": {
      const actor = yield* admitCredentialWork(services, caller, "credentialOperation");
      if (!isLowercaseUuid(id)) throw notFound();
      return { body: withStatusUrl(yield* credentialOperation(services, actor, id)) };
    }
    case "requestPresentation": {
      const actor = yield* admitCredentialWork(services, caller, "requestPresentation");
      exact(body, ["schema", "holder", "request_id"]);
      const schema = yield* usableSchema(services, actor, body.schema);
      if (typeof body.request_id !== "string" || !REQUEST_ID.test(body.request_id)) {
        throw new HttpError(400, "Provide a request_id of up to 128 URL-safe characters.");
      }
      if (!isSaid(body.holder)) throw new HttpError(400, "Name the holder by its root AID.");
      const ask = { schema, holder: body.holder, requestId: body.request_id };
      const requested = yield* requestPresentation(services, actor, ask);
      const status_url = `/v1/verifier/requests/${requested.request_id}`;
      return { body: { ...requested, status_url }, status: 202 };
    }
    case "readRequest": {
      const actor = yield* admitCredentialWork(services, caller, "readRequest");
      return { body: yield* readRequest(services, actor, id) };
    }
    case "verify": {
      const actor = yield* admitCredentialWork(services, caller, "verify");
      exact(body, ["presented"]);
      const presented = body.presented;
      if (typeof presented !== "string" || !canonicalBase64(presented)) {
        throw new HttpError(400, "Provide the presented bytes as canonical base64.");
      }
      return { body: yield* verify(services, actor, presented) };
    }
    case "unlistedIssuer":
      yield* admitCredentialWork(services, caller, "listIssued");
      throw notFound();
    case "unlistedVerifier":
      yield* admitCredentialWork(services, caller, "readRequest");
      throw notFound();
  }
}

const notFound = () => new HttpError(404, "Not found.");

/** A credential operation's view with the URL its caller polls it at. */
function withStatusUrl<V extends { operation_id: string }>(view: V) {
  return { ...view, status_url: `/v1/credential-operations/${view.operation_id}` };
}

/** A credential's own attributes: an object without the `d`, `i` and `dt` the service sets. */
function credentialAttributes(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(400, "Provide the credential attributes as an object.");
  }
  if (["d", "i", "dt"].some((k) => k in value)) {
    throw new HttpError(400, "The service sets d, i and dt.");
  }
  return value as Record<string, unknown>;
}

/**
 * A recipient, exactly one of `{email}` (an account of the caller's tenant), `{aid}` (its root or
 * an edge AID) and `{tenant, email}` (an account of another tenant, which must grant the caller).
 */
function recipientOf(value: unknown): Recipient {
  const invalid = () =>
    new HttpError(400, "Name the recipient as {email}, {aid} or {tenant, email}.");
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  const fields = value as Record<string, unknown>;
  const keys = Object.keys(fields).sort().join(",");
  const text = (field: unknown, max: number) => typeof field === "string" && field.length <= max;
  if (keys === "aid" && isSaid(fields.aid)) return { aid: fields.aid };
  if (keys === "email" && text(fields.email, 320)) return { email: accountEmail(fields.email) };
  if (keys === "email,tenant" && text(fields.email, 320) && text(fields.tenant, 64)) {
    return { tenant: fields.tenant as string, email: accountEmail(fields.email) };
  }
  throw invalid();
}

function canonicalBase64(value: string): boolean {
  try {
    return value.length > 0 && bytesToBase64(base64ToBytes(value)) === value;
  } catch {
    return false;
  }
}
