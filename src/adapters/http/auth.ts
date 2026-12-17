import type { Operation } from "effection";
import { validateEdgeEvidence } from "../../client/edge-evidence.ts";
import { readAccount, readPairing } from "../../core/app/account.ts";
import {
  changePassword,
  confirmRecovery,
  requestRecovery,
  requestSignup,
  verifyEmail,
} from "../../core/app/auth.ts";
import type { Caller } from "../../core/app/authenticator.ts";
import type { Services } from "../../core/app/services.ts";
import { accountEmail } from "../../core/email.ts";
import { isUuid } from "../../core/ids.ts";
import type { PublicEdge } from "../../core/ports/accounts.ts";
import { exact, HttpError } from "./errors.ts";
import type { Reply } from "./reply.ts";
import type { AuthUseCase } from "./routes.ts";

/** One request to an auth or account route, from a caller the gate admitted. */
export interface AuthRequest {
  services: Services;
  body: Record<string, unknown>;
  caller: Caller;
  /** The route's path parameters. */
  params: string[];
  /** Whether the host captures email for tests, which accepts example.test addresses only. */
  capturing: boolean;
}

function operationId(value: unknown): string {
  if (!isUuid(value)) {
    throw new HttpError(400, "A valid operation reference is required.");
  }
  return value;
}

function token(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(value)) {
    throw new HttpError(400, "This email link is invalid or expired.");
  }
  return value;
}

/** One bounded, canonical signed edge inception. */
export function edge(value: unknown): PublicEdge {
  if (typeof value !== "string" || value.length > 21848) {
    throw new HttpError(400, "Provide one bounded signed edge inception.");
  }
  try {
    const e = validateEdgeEvidence(value);
    return {
      aid: e.aid,
      key: e.key,
      keyFingerprint: e.keyFingerprint,
      inceptionBase64: e.inceptionBase64,
    };
  } catch {
    throw new HttpError(400, "Provide one canonical signed edge inception.");
  }
}

/**
 * The sign-up and recovery routes, the pairing read and an edge's own account routes: parsing,
 * field shapes and the JSON each answers (src/core/app/auth.ts and account.ts hold the use cases).
 */
export function* authRoute(useCase: AuthUseCase, request: AuthRequest): Operation<Reply> {
  const { services, body, caller } = request;
  switch (useCase) {
    case "requestSignup": {
      exact(body, ["email", "edge", "operation_id"]);
      const email = accountEmail(body.email), id = operationId(body.operation_id);
      if (request.capturing && !email.endsWith("@example.test")) {
        throw new HttpError(403, "Local email capture accepts example.test addresses only.");
      }
      yield* requestSignup(services, caller, { email, operationId: id });
      const status_url = `/v1/operations/${id}`;
      return { body: { operation_id: id, state: "email_requested", status_url }, status: 202 };
    }
    case "verifyEmail": {
      exact(body, ["token", "edge", "operation_id"]);
      const id = operationId(body.operation_id);
      yield* verifyEmail(services, caller, { token: token(body.token), operationId: id });
      const status_url = `/v1/operations/${id}`;
      return { body: { operation_id: id, state: "enrolling", status_url }, status: 202 };
    }
    case "requestRecovery": {
      exact(body, ["email", "edge", "operation_id"]);
      const email = accountEmail(body.email), id = operationId(body.operation_id);
      yield* requestRecovery(services, caller, { email, operationId: id });
      return { body: { operation_id: id, state: "email_requested" }, status: 202 };
    }
    case "confirmRecovery": {
      exact(body, ["token", "edge", "operation_id"]);
      const id = operationId(body.operation_id);
      yield* confirmRecovery(services, caller, { token: token(body.token), operationId: id });
      return { body: { operation_id: id, state: "rotating" }, status: 202 };
    }
    case "readPairing":
      return { body: yield* readPairing(services, caller, request.params[0]) };
    case "changePassword": {
      exact(body, ["edge", "operation_id"]);
      const next = edge(body.edge), id = operationId(body.operation_id);
      yield* changePassword(services, caller, { edge: next, operationId: id });
      return { body: { operation_id: id, state: "rotating" }, status: 202 };
    }
    case "readAccount":
      return { body: readAccount(caller) };
    case "unlistedProposed":
      throw new HttpError(404, "Not found.");
  }
}
