import type { CoreError, CoreErrorCode } from "../../core/errors.ts";

const BAD_REQUEST = 400, UNAUTHORIZED = 401, FORBIDDEN = 403, NOT_FOUND = 404, CONFLICT = 409;
const TOO_MANY_REQUESTS = 429, SERVICE_UNAVAILABLE = 503;

/**
 * A refusal a route answers before any use case runs: a request that does not parse, or whose
 * fields do not have the shape the use case takes. `code`, when present, is in the body.
 */
export class HttpError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) {
    super(message);
  }
}

/** Refuse a body whose fields are not exactly `fields`. */
export function exact(body: Record<string, unknown>, fields: readonly string[]) {
  if (Object.keys(body).sort().join(",") !== [...fields].sort().join(",")) {
    throw new HttpError(BAD_REQUEST, "Request fields do not match this operation.");
  }
}

/** The answer to a refusal a route raised itself: its status with `{ message, code? }`. */
export function httpErrorReply(error: HttpError): ErrorReply {
  const { status, message, code } = error;
  return { status, body: code ? { message, code } : { message } };
}

/**
 * The HTTP status of each code the core raises: the one place a core error becomes a status, for
 * every route. A code is answered the same wherever it is raised.
 */
const STATUS: Record<CoreErrorCode, number> = {
  invalid_email: BAD_REQUEST,
  invalid_profile: BAD_REQUEST,
  display_name_taken: CONFLICT,
  signup_grant_refused: CONFLICT,
  operation_conflict: CONFLICT,
  proof_mismatch: CONFLICT,
  proof_expired: CONFLICT,
  account_exists: CONFLICT,
  enrolling: CONFLICT,
  enrollment_failed: CONFLICT,
  edge_taken: CONFLICT,
  invalid_edge: CONFLICT,
  account_not_ready: CONFLICT,
  rotation_open: CONFLICT,
  root_busy: CONFLICT,
  unknown_tenant: NOT_FOUND,
  stale_request: UNAUTHORIZED,
  tenant_suspended: FORBIDDEN,
  rate_limited: TOO_MANY_REQUESTS,
  wrong_signer: FORBIDDEN,
  attempts_exceeded: TOO_MANY_REQUESTS,
  edge_inactive: UNAUTHORIZED,
  not_this_edge: FORBIDDEN,
  not_found: NOT_FOUND,
  not_operator: FORBIDDEN,
  invalid_name: BAD_REQUEST,
  tenant_exists: CONFLICT,
  operator_bound: BAD_REQUEST,
  schema_name_taken: CONFLICT,
  invalid_schema: BAD_REQUEST,
  invalid_oobi: BAD_REQUEST,
  no_account: NOT_FOUND,
  capability_required: FORBIDDEN,
  edge_not_authorized: CONFLICT,
  schema_not_pinned: BAD_REQUEST,
  schema_not_granted: FORBIDDEN,
  no_holder: NOT_FOUND,
  holder_schema_not_pinned: CONFLICT,
  holder_not_root: BAD_REQUEST,
  invalid_credential: BAD_REQUEST,
  not_issued: CONFLICT,
  request_id_taken: CONFLICT,
  operation_id_taken: CONFLICT,
  verify_unavailable: SERVICE_UNAVAILABLE,
  verify_unanswered: SERVICE_UNAVAILABLE,
  billing_signed_out: UNAUTHORIZED,
  billing_unavailable: SERVICE_UNAVAILABLE,
  billing_reads_exceeded: TOO_MANY_REQUESTS,
  webhook_rejected: BAD_REQUEST,
  webhook_unaccepted: SERVICE_UNAVAILABLE,
  // Faults in how a flow uses its Unit of Work: the caller can only try again.
  nested_unit_of_work: SERVICE_UNAVAILABLE,
  unit_of_work_closed: SERVICE_UNAVAILABLE,
};

/** Codes whose documented answer is the message alone (docs/integration.md). */
const MESSAGE_ONLY: ReadonlySet<CoreErrorCode> = new Set([
  "attempts_exceeded",
  "edge_inactive",
  "not_this_edge",
  "not_found",
  "operator_bound",
  "schema_not_pinned",
  "holder_not_root",
  "invalid_credential",
  "not_issued",
  "request_id_taken",
  "verify_unavailable",
  "verify_unanswered",
  "billing_signed_out",
  "billing_unavailable",
  "billing_reads_exceeded",
  "webhook_rejected",
  "webhook_unaccepted",
]);

/** Faults in how a flow used its Unit of Work: answered with the generic message, naming nothing. */
const FAULTS: ReadonlySet<CoreErrorCode> = new Set(["nested_unit_of_work", "unit_of_work_closed"]);

/** The answer to a request the service could not complete; it names nothing internal. */
export const UNAVAILABLE_MESSAGE = "The service could not complete this request. Please try again.";

/** An error answer: its status and `{ message, code? }` body. */
export interface ErrorReply {
  status: number;
  body: { message: string; code?: string };
}

/**
 * The answer to a core error: its code's status with `{ message, code }` (the message alone for a
 * message-only code), or the generic answer when the code is a fault of the service.
 */
export function coreErrorReply(error: CoreError): ErrorReply {
  const status = STATUS[error.code];
  if (FAULTS.has(error.code)) return { status, body: { message: UNAVAILABLE_MESSAGE } };
  if (MESSAGE_ONLY.has(error.code)) return { status, body: { message: error.message } };
  return { status, body: { message: error.message, code: error.code } };
}
