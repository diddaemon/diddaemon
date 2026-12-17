/**
 * The errors the core raises on purpose. Each carries a stable `code` from {@link CoreErrorCode};
 * a driving adapter maps the code to its own answer (an HTTP status, a message reply) and never
 * reads the message to decide. Anything else that escapes the core is a fault.
 */

/** Why an enrollment, by sign-up or by a tenant's manager, was refused. */
export type RegistrationCode =
  | "operation_conflict"
  | "proof_mismatch"
  | "proof_expired"
  | "account_exists"
  | "enrolling"
  | "enrollment_failed"
  | "edge_taken";

/** Why a recovery email proof opened no rotation. */
export type RecoveryCode = "proof_mismatch" | "proof_expired";

/** Why a rotation of an account's root was not opened. */
export type RotationCode =
  | "invalid_edge"
  | "account_not_ready"
  | "operation_conflict"
  | "rotation_open"
  | "root_busy"
  | "edge_taken";

/** Why a tenant may not store an account profile. */
/**
 * `signup_grant_refused`: a self-service sign-up's own grant, set by its tenant's manager, is one
 * the tenant can no longer store. The client did nothing wrong, so it is a conflict, not a bad
 * request.
 */
export type ProfileCode = "invalid_profile" | "display_name_taken" | "signup_grant_refused";

/** A fault in how a flow uses its Unit of Work. */
export type UnitOfWorkCode = "nested_unit_of_work" | "unit_of_work_closed";

/**
 * Why the `Authenticator` or admission refused a caller the transport had verified, or why a use
 * case refused the signer it was given.
 */
export type CallerCode =
  | "unknown_tenant"
  | "stale_request"
  | "tenant_suspended"
  | "rate_limited"
  | "wrong_signer"
  | "attempts_exceeded"
  | "edge_inactive"
  | "not_this_edge";

/** Why a tenant's manager, or the operator, was refused a Tenancy API use case. */
export type TenancyCode =
  | "not_operator"
  | "invalid_name"
  | "tenant_exists"
  | "operator_bound"
  | "schema_name_taken"
  | "invalid_schema"
  | "invalid_oobi"
  | "no_account";

/** Why an account was refused a credential use case. */
export type CredentialCode =
  | "capability_required"
  | "edge_not_authorized"
  | "schema_not_pinned"
  | "schema_not_granted"
  | "no_holder"
  | "holder_schema_not_pinned"
  | "holder_not_root"
  | "invalid_credential"
  | "not_issued"
  | "request_id_taken"
  | "operation_id_taken"
  | "verify_unavailable"
  | "verify_unanswered";

/** Why a billing use case was refused. */
export type BillingCode =
  | "billing_signed_out"
  | "billing_unavailable"
  | "billing_reads_exceeded"
  | "webhook_rejected"
  | "webhook_unaccepted";

/** Every code the core raises. */
export type CoreErrorCode =
  | RegistrationCode
  | RecoveryCode
  | RotationCode
  | ProfileCode
  | UnitOfWorkCode
  | CallerCode
  | TenancyCode
  | CredentialCode
  | BillingCode
  | "invalid_email"
  | "not_found";

/** An error the core raises on purpose, with a stable `code`. */
export class CoreError extends Error {
  constructor(readonly code: CoreErrorCode, message: string) {
    super(message);
  }
}

/**
 * A Unit of Work opened while another is open in the same scope. Each scope holds at most one, so
 * every write of a use case commits or rolls back together and nothing takes a second connection.
 */
export class NestedUnitOfWork extends CoreError {
  override name = "NestedUnitOfWork";
  constructor() {
    super("nested_unit_of_work", "A Unit of Work is already open in this flow.");
  }
}

/** A store reached after its Unit of Work committed or its scope ended. */
export class UnitOfWorkClosed extends CoreError {
  override name = "UnitOfWorkClosed";
  constructor() {
    super("unit_of_work_closed", "This Unit of Work has committed or ended.");
  }
}

/** An address that is not an account's email (`validateAccountEmail`, src/client/email.ts). */
export class InvalidEmail extends CoreError {
  override name = "InvalidEmail";
  constructor() {
    super("invalid_email", "Enter a valid email address.");
  }
}

const OPERATION_CONFLICT = "This operation reference belongs to another request.";
const EDGE_TAKEN = "This key is already enrolled or permanently revoked.";

const REGISTRATION_MESSAGES: Record<RegistrationCode, string> = {
  operation_conflict: OPERATION_CONFLICT,
  proof_mismatch: "This operation no longer matches the account or email proof.",
  proof_expired: "This email link has expired.",
  account_exists: "This email already has an account.",
  enrolling: "This email's account is still enrolling.",
  enrollment_failed:
    "An earlier sign-up for this email could not be completed. Contact support to reset it.",
  edge_taken: EDGE_TAKEN + " Use different credentials.",
};

/** A refused enrollment. A database's uniqueness violation of an enrollment is one too. */
export class RegistrationRejected extends CoreError {
  override name = "RegistrationRejected";
  constructor(
    override readonly code: RegistrationCode,
    message: string = REGISTRATION_MESSAGES[code],
  ) {
    super(code, message);
  }
}

const RECOVERY_MESSAGES: Record<RecoveryCode, string> = {
  proof_mismatch: "This email link does not match this request.",
  proof_expired: "This email link has expired.",
};

/** A recovery email proof that does not open a rotation. */
export class RecoveryRejected extends CoreError {
  override name = "RecoveryRejected";
  constructor(override readonly code: RecoveryCode) {
    super(code, RECOVERY_MESSAGES[code]);
  }
}

const ROTATION_MESSAGES: Record<RotationCode, string> = {
  invalid_edge: "Provide one canonical signed edge inception.",
  account_not_ready: "The account is not ready.",
  operation_conflict: OPERATION_CONFLICT,
  rotation_open: "A rotation of this account is already open.",
  root_busy: "This account has an issuance or revocation open. Try again when it ends.",
  edge_taken: EDGE_TAKEN,
};

/** Why a rotation was not opened. A database's uniqueness violation of the new edge is one too. */
export class RotationRefused extends CoreError {
  override name = "RotationRefused";
  constructor(override readonly code: RotationCode) {
    super(code, ROTATION_MESSAGES[code]);
  }
}

/**
 * A profile the tenant may not store: `invalid_profile` for one the service cannot run, or
 * `display_name_taken` when another participant of the tenant shows its display name.
 */
export class ProfileRefused extends CoreError {
  override name = "ProfileRefused";
  constructor(message: string, override readonly code: ProfileCode = "invalid_profile") {
    super(code, message);
  }
}

const CALLER_MESSAGES: Record<CallerCode, string> = {
  unknown_tenant: "Unknown tenant.",
  stale_request: "This management request is stale.",
  tenant_suspended: "This tenant is suspended.",
  rate_limited: "Too many requests. Please wait.",
  wrong_signer: "This route takes another signer.",
  attempts_exceeded: "Too many attempts. Please wait a minute.",
  edge_inactive: "Unlock an active edge to continue.",
  not_this_edge: "Sign as this edge.",
};

/** A caller refused after its signature verified, or a signer a use case does not take. */
export class CallerRefused extends CoreError {
  override name = "CallerRefused";
  constructor(
    override readonly code: Exclude<CallerCode, "rate_limited">,
    message: string = CALLER_MESSAGES[code],
  ) {
    super(code, message);
  }
}

/** A signer or tenant past its per-minute admission; it may try again in `retryAfter` seconds. */
export class RateLimited extends CoreError {
  override name = "RateLimited";
  override readonly code = "rate_limited";
  constructor(readonly retryAfter: number) {
    super("rate_limited", CALLER_MESSAGES.rate_limited);
  }
}

/** What a use case looked for by its id does not exist, or is not the caller's to see. */
export class NotFound extends CoreError {
  override name = "NotFound";
  override readonly code = "not_found";
  constructor(message: string) {
    super("not_found", message);
  }
}

const TENANCY_MESSAGES: Record<TenancyCode, string> = {
  not_operator: "Only the operator may do this.",
  invalid_name: "Choose a tenant name of 3 to 32 lowercase characters.",
  tenant_exists: "This tenant name is bound to another AID.",
  operator_bound: "The environment binds the default tenant.",
  schema_name_taken:
    "This tenant pinned this name to another schema, or this schema under another name.",
  invalid_schema: "This is not a credential schema this tenant can pin.",
  invalid_oobi: "Give the issuer's OOBI as an http or https URL of its AID: {base}/oobi/{aid}.",
  no_account: "This tenant has no account with that email.",
};

/** A Tenancy API use case refused to its manager or the operator. */
export class TenancyRefused extends CoreError {
  override name = "TenancyRefused";
  constructor(override readonly code: TenancyCode, message: string = TENANCY_MESSAGES[code]) {
    super(code, message);
  }
}

const CREDENTIAL_MESSAGES: Record<CredentialCode, string> = {
  capability_required: "This account does not have this capability.",
  edge_not_authorized: "The account's edge has not authorized the service agent as its mailbox. " +
    "Authorize it as the edge (authorizeAgent, or completeEnrollment when signing in), then retry.",
  schema_not_pinned: "Use a schema this tenant pinned.",
  schema_not_granted: "This account may not use this schema.",
  no_holder: "No ready holder account matches the recipient.",
  holder_schema_not_pinned:
    "The recipient's tenant has not pinned this schema, so its wallets do not take it.",
  holder_not_root: "Name the holder by its root AID.",
  invalid_credential: "The credential does not match its schema.",
  not_issued: "Only an issued credential can be revoked.",
  request_id_taken: "This request_id is already used.",
  operation_id_taken: "This operation_id is already used by another operation.",
  verify_unavailable: "The verification is not available here.",
  verify_unanswered: "The verification did not finish.",
};

/** A credential use case refused to the account. */
export class CredentialRefused extends CoreError {
  override name = "CredentialRefused";
  constructor(override readonly code: CredentialCode, message: string = CREDENTIAL_MESSAGES[code]) {
    super(code, message);
  }
}

const BILLING_MESSAGES: Record<BillingCode, string> = {
  billing_signed_out: "Please sign in to continue.",
  billing_unavailable: "Billing is not available yet.",
  billing_reads_exceeded: "Please wait before trying again.",
  webhook_rejected: "Billing webhook was not accepted.",
  webhook_unaccepted: "Billing webhook was not accepted.",
};

/** A billing use case refused. */
export class BillingRefused extends CoreError {
  override name = "BillingRefused";
  constructor(override readonly code: BillingCode) {
    super(code, BILLING_MESSAGES[code]);
  }
}
