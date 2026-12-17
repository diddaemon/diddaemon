import type { Operation } from "effection";
import type { AccountProfile, Capability } from "../../account-profile.ts";
import { validateEdgeEvidence } from "../../client/edge-evidence.ts";
import type { Caller } from "../../core/app/authenticator.ts";
import { publicState } from "../../core/app/operations.ts";
import type { Services } from "../../core/app/services.ts";
import {
  type AccountOperation,
  deleteRecipientGrant,
  deleteSignupGrant,
  enrollAccount,
  grantRecipient,
  grantSignup,
  listPinnedIssuers,
  listRecipientGrants,
  listSchemas,
  listSignupGrants,
  listTenants,
  managedOperation,
  manageTenant,
  pinIssuer,
  pinSchema,
  readAccountGrant,
  readPinnedIssuer,
  readRecipientGrant,
  readTenant,
  refuseOperatorRebinding,
  registerTenant,
  replaceAccountGrant,
  requireOperator,
  requireOwnTenant,
  rotateAccount,
  type SchemaPin,
  tenantUsage,
  unpinIssuer,
  updateTenant,
} from "../../core/app/tenancy.ts";
import { accountEmail } from "../../core/email.ts";
import { InvalidEmail, TenancyRefused } from "../../core/errors.ts";
import { isSaid, isUuid } from "../../core/ids.ts";
import type { TenantPatch } from "../../core/ports/tenants.ts";
import { type ControllerEvidence, validateControllerEvidence } from "../../tenancy/evidence.ts";
import { OPERATOR_TENANT, TENANT_NAME } from "../../tenancy/name.ts";
import { exact, HttpError } from "./errors.ts";
import type { Reply } from "./reply.ts";
import type { TenancyUseCase } from "./routes.ts";

/**
 * One request to the Tenancy API. The gate has verified that a manager signed it and that the
 * caller's tenant, the header's, is active; the operator is the manager of the operator tenant.
 */
export interface TenancyRequest {
  services: Services;
  query: URLSearchParams;
  body: Record<string, unknown>;
  caller: Caller;
  /** The route's path parameters: the tenant's name first. */
  params: string[];
}

const PATCH_FIELDS = ["title", "status", "requests_per_minute", "inception"];
const PERIOD = /^\d{4}-(0[1-9]|1[0-2])$/;
const SCHEMA_NAME = /^[A-Za-z0-9_.-]{1,64}$/;
const OPERATION_FIELDS = ["email", "edge", "operation_id"];

const notFound = () => new HttpError(404, "Not found.");
const ok = (body: unknown): Reply => ({ status: 200, body });

/**
 * The operator routes and a manager's routes of its tenant: parsing, field shapes and the JSON
 * each answers. Each refusal is the use case's (src/core/app/tenancy.ts), whose admission steps
 * run before a body is read; a method a resource does not list is refused by the same admission,
 * then not found.
 */
export function* tenancyRoute(useCase: TenancyUseCase, request: TenancyRequest): Operation<Reply> {
  const { services, body, caller } = request;
  const [name, segment, operation] = request.params;
  switch (useCase) {
    // The operator lists and registers tenants.
    case "listTenants":
      requireOperator(caller);
      return ok({ tenants: yield* listTenants(services, caller) });
    case "registerTenant": {
      requireOperator(caller);
      exact(body, ["name", "title", "inception"]);
      if (!isRegistrableName(body.name)) {
        throw new HttpError(
          400,
          "Choose a tenant name of 3 to 32 lowercase characters.",
          "invalid_name",
        );
      }
      const registration = {
        name: body.name,
        title: title(body.title),
        evidence: evidence(body.inception),
      };
      const registered = yield* registerTenant(services, caller, registration);
      return { status: registered.created ? 201 : 200, body: registered.tenant };
    }
    case "unlistedTenants":
      requireOperator(caller);
      throw notFound();

    // A manager starts and reads its own tenant's enrollments and rotations.
    case "enrollAccount": {
      requireOwnTenant(caller, name, "accounts");
      const profile = profileFields(body, { lead: true, also: OPERATION_FIELDS });
      const enrollment = { ...operationFields(body), profile };
      yield* enrollAccount(services, caller, name, enrollment);
      return started(name, "enroll", enrollment.operationId);
    }
    case "rotateAccount": {
      requireOwnTenant(caller, name, "rotations");
      exact(body, OPERATION_FIELDS);
      const rotation = operationFields(body);
      yield* rotateAccount(services, caller, name, rotation);
      return started(name, "rotate", rotation.operationId);
    }
    case "managedOperation": {
      const collection = operationCollection(segment);
      requireOwnTenant(caller, name, collection);
      const kind = collection === "accounts" ? "enroll" : "rotate";
      return ok(yield* managedOperation(services, caller, name, kind, operation));
    }
    case "unlistedOperations":
      requireOwnTenant(caller, name, operationCollection(segment));
      throw notFound();

    // A manager pins and lists its own tenant's schemas; the operator any tenant's.
    case "listSchemas": {
      const managed = yield* manageTenant(services, caller, name);
      return ok({ schemas: yield* listSchemas(services, managed) });
    }
    case "pinSchema": {
      const managed = yield* manageTenant(services, caller, name);
      const pinned = yield* pinSchema(services, managed, schemaPin(body));
      return { status: pinned.created ? 201 : 200, body: pinned.schema };
    }

    // A manager grants within its own tenant; the operator within any.
    case "listSignupGrants": {
      const managed = yield* manageTenant(services, caller, name);
      return ok({ grants: yield* listSignupGrants(services, managed) });
    }
    case "grantSignup": {
      const { managed, email } = yield* managedGrant(request);
      const profile = profileFields(body, { lead: true });
      return ok(yield* grantSignup(services, managed, email, profile));
    }
    case "deleteSignupGrant": {
      const { managed, email } = yield* managedGrant(request);
      return ok({ email, deleted: yield* deleteSignupGrant(services, managed, email) });
    }

    // As signup grants: a manager within its own tenant, the operator within any.
    case "readAccountGrant": {
      const { managed, email } = yield* managedGrant(request);
      return ok(yield* readAccountGrant(services, managed, email));
    }
    case "replaceAccountGrant": {
      const { managed, email } = yield* managedGrant(request);
      if ("lead" in body) {
        throw new HttpError(400, "An account's lead is fixed at its enrollment.", "lead_fixed");
      }
      const grant = profileFields(body, { lead: false });
      return ok(yield* replaceAccountGrant(services, managed, email, grant));
    }
    case "unlistedSignupGrant":
    case "unlistedAccountGrant":
      yield* managedGrant(request);
      throw notFound();

    // A manager lets issuers find its tenant's holders by email; the operator in any tenant.
    case "listRecipientGrants": {
      const managed = yield* manageTenant(services, caller, name);
      return ok({ grants: yield* listRecipientGrants(services, managed) });
    }
    case "readRecipientGrant": {
      const { managed, aid } = yield* managedIssuer(request);
      return ok(yield* readRecipientGrant(services, managed, aid));
    }
    case "grantRecipient": {
      const { managed, aid } = yield* managedIssuer(request);
      exact(body, []);
      return ok(yield* grantRecipient(services, managed, aid));
    }
    case "deleteRecipientGrant": {
      const { managed, aid } = yield* managedIssuer(request);
      return ok({ issuer_aid: aid, deleted: yield* deleteRecipientGrant(services, managed, aid) });
    }

    // A manager pins the issuers its tenant's relying parties trust; the operator in any tenant.
    case "listPinnedIssuers": {
      const managed = yield* manageTenant(services, caller, name);
      return ok({ issuers: yield* listPinnedIssuers(services, managed) });
    }
    case "readPinnedIssuer": {
      const { managed, aid } = yield* managedIssuer(request);
      return ok(yield* readPinnedIssuer(services, managed, aid));
    }
    case "pinIssuer": {
      const { managed, aid } = yield* managedIssuer(request);
      return ok(yield* pinIssuer(services, managed, issuerPin(aid, body)));
    }
    case "unpinIssuer": {
      const { managed, aid } = yield* managedIssuer(request);
      return ok({ aid, deleted: yield* unpinIssuer(services, managed, aid) });
    }
    case "unlistedRecipientGrant":
    case "unlistedPinnedIssuer":
      yield* managedIssuer(request);
      throw notFound();
    case "unlistedRecipientGrants":
    case "unlistedPinnedIssuers":
      yield* manageTenant(services, caller, name);
      throw notFound();

    // A manager reads its own tenant and its usage; the operator any tenant's, and updates them.
    case "readTenant": {
      const managed = yield* manageTenant(services, caller, name);
      return ok(readTenant(services, managed));
    }
    case "tenantUsage": {
      const managed = yield* manageTenant(services, caller, name);
      const period = request.query.get("period");
      if (!period || !PERIOD.test(period)) throw new HttpError(400, "Name a period as YYYY-MM.");
      return ok(yield* tenantUsage(services, managed, period));
    }
    case "updateTenant": {
      const managed = yield* manageTenant(services, caller, name);
      requireOperator(caller);
      const fields = Object.keys(body);
      if (fields.length === 0 || fields.some((field) => !PATCH_FIELDS.includes(field))) {
        throw new HttpError(400, "Request fields do not match this operation.");
      }
      refuseOperatorRebinding(name, { status: "status" in body, binding: "inception" in body });
      return ok(yield* updateTenant(services, managed, tenantPatch(body)));
    }
    case "unlistedSchemas":
    case "unlistedSignupGrants":
    case "unlistedTenant":
      yield* manageTenant(services, caller, name);
      throw notFound();

    case "unlistedTenancyPath":
      throw notFound();
  }
}

/** A tenant name the operator may register: a valid name other than the operator's own. */
function isRegistrableName(name: unknown): name is string {
  if (typeof name !== "string" || !TENANT_NAME.test(name)) return false;
  return name !== OPERATOR_TENANT;
}

/** The collection an operation route names; its pattern admits only these two. */
function operationCollection(segment: string): "accounts" | "rotations" {
  return segment === "accounts" ? "accounts" : "rotations";
}

/** A grant route's tenant, managed by the caller, and its email segment, decoded and checked. */
function* managedGrant(request: TenancyRequest) {
  const [name, segment] = request.params;
  const managed = yield* manageTenant(request.services, request.caller, name);
  return { managed, email: grantEmail(segment) };
}

/**
 * An issuer route's tenant, managed by the caller, and its AID segment, checked: an issuer is
 * named by its root AID.
 */
function* managedIssuer(request: TenancyRequest) {
  const [name, segment] = request.params;
  const managed = yield* manageTenant(request.services, request.caller, name);
  if (!isSaid(segment)) throw new HttpError(400, "Name the issuer by its root AID.");
  return { managed, aid: segment };
}

/** The longest pinned issuer's name and OOBI a manager may give. */
const MAX_ISSUER_NAME = 200;
const MAX_OOBI = 2048;

/**
 * A pin's body, exactly `{ name, oobi }`: a name of 1 to 200 characters, and an http or https
 * OOBI of `aid` itself, `{base}/oobi/{aid}` with an optional role and endpoint after it.
 */
function issuerPin(aid: string, body: Record<string, unknown>) {
  exact(body, ["name", "oobi"]);
  const { name, oobi } = body;
  if (typeof name !== "string" || !name.trim() || name.length > MAX_ISSUER_NAME) {
    throw new HttpError(400, "Name the issuer in 1 to 200 characters.");
  }
  const url = typeof oobi === "string" && oobi.length <= MAX_OOBI ? httpUrl(oobi) : undefined;
  const segments = url?.pathname.split("/") ?? [];
  const at = segments.lastIndexOf("oobi");
  if (!url || at < 0 || segments[at + 1] !== aid || segments.length > at + 4) {
    throw new TenancyRefused("invalid_oobi");
  }
  return { aid, name, oobi: url.href };
}

/** The answer to a started enrollment or rotation, with where its manager polls it. */
function started(tenant: string, kind: "enroll" | "rotate", id: string): Reply {
  const collection = kind === "enroll" ? "accounts" : "rotations";
  return {
    status: 202,
    body: {
      operation_id: id,
      state: publicState(kind, "open"),
      status_url: `/v1/tenants/${tenant}/${collection}/${id}`,
    },
  };
}

/** The patch a tenant update's fields state, each checked for shape. */
function tenantPatch(body: Record<string, unknown>): TenantPatch {
  const patch: TenantPatch = {};
  if ("title" in body) patch.title = title(body.title);
  if ("status" in body) {
    if (body.status !== "active" && body.status !== "suspended") {
      throw new HttpError(400, "A status is active or suspended.");
    }
    patch.status = body.status;
  }
  if ("requests_per_minute" in body) {
    const limit = body.requests_per_minute;
    if (!isRequestLimit(limit)) {
      throw new HttpError(400, "A request limit is a positive whole number.");
    }
    patch.requests_per_minute = limit;
  }
  if ("inception" in body) patch.evidence = evidence(body.inception);
  return patch;
}

/** A per-minute request limit: a whole number from 1 to the largest 32-bit signed integer. */
function isRequestLimit(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 1 && (value as number) <= 2 ** 31 - 1;
}

/**
 * The schema a pin names, given exactly `{ name, oobi }` (an http or https data OOBI whose last
 * path segment is the SAID) or `{ name, schema }` (the JSON object).
 */
function schemaPin(body: Record<string, unknown>): SchemaPin {
  exact(body, ["name", "oobi" in body ? "oobi" : "schema"]);
  if (typeof body.name !== "string" || !SCHEMA_NAME.test(body.name)) {
    throw new HttpError(400, "Name the schema in 1 to 64 letters, digits, . _ or -.");
  }
  const invalid = (message: string) => new HttpError(400, message, "invalid_schema");
  if ("oobi" in body) {
    const oobi = httpUrl(body.oobi);
    if (!oobi) throw invalid("Give the schema's OOBI as an http or https URL.");
    return { name: body.name, source: { oobi } };
  }
  if (!body.schema || typeof body.schema !== "object" || Array.isArray(body.schema)) {
    throw invalid("Give the schema as a JSON object.");
  }
  return {
    name: body.name,
    source: { raw: new TextEncoder().encode(JSON.stringify(body.schema)) },
  };
}

/** `value` as an http or https URL, or undefined. */
function httpUrl(value: unknown): URL | undefined {
  let url: URL;
  try {
    url = new URL(String(value));
  } catch {
    return undefined;
  }
  const web = url.protocol === "http:" || url.protocol === "https:";
  return web ? url : undefined;
}

/** The `email`, `edge` and `operation_id` fields of an enrollment or a rotation, checked. */
function operationFields(body: Record<string, unknown>): AccountOperation {
  const email = accountEmail(body.email);
  if (!isUuid(body.operation_id)) {
    throw new HttpError(400, "A valid operation reference is required.");
  }
  try {
    if (typeof body.edge !== "string") throw new Error();
    return { email, operationId: body.operation_id, edge: validateEdgeEvidence(body.edge) };
  } catch {
    throw new HttpError(400, "Provide one canonical signed edge inception.");
  }
}

function title(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 200) {
    throw new HttpError(400, "A title is 1 to 200 characters.");
  }
  return value;
}

function evidence(value: unknown): ControllerEvidence {
  try {
    if (typeof value !== "string") throw new Error();
    return validateControllerEvidence(value);
  } catch {
    throw new HttpError(400, "Provide the AID's signed inception.", "invalid_inception");
  }
}

/** The grant route's email segment, percent-decoded and checked. */
function grantEmail(segment: string): string {
  let decoded;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    throw new InvalidEmail();
  }
  return accountEmail(decoded);
}

const isCapability = (value: unknown): value is Capability =>
  value === "hold" || value === "issue" || value === "verify";

/** A schema restriction in shape: absent, null, or a list of SAIDs. */
const isSchemaList = (value: unknown) =>
  value === null || (Array.isArray(value) && value.every(isSaid));

/**
 * A profile's fields, `{ lead?, capabilities, display_name?, schemas? }` beside exactly the `also`
 * fields, checked for shape; whether the tenant may store it is `checkTenantProfile`'s to check.
 * Without `lead` (an account grant) the profile's lead is the account's.
 */
function profileFields(
  body: Record<string, unknown>,
  options: { lead: true; also?: readonly string[] },
): AccountProfile;
function profileFields(
  body: Record<string, unknown>,
  options: { lead: false; also?: readonly string[] },
): Omit<AccountProfile, "lead">;
function profileFields(
  body: Record<string, unknown>,
  { lead: withLead, also = [] }: { lead: boolean; also?: readonly string[] },
): AccountProfile | Omit<AccountProfile, "lead"> {
  const optional = ["display_name", "schemas"].filter((field) => field in body);
  exact(body, [...also, ...(withLead ? ["lead"] : []), "capabilities", ...optional]);
  const { lead, capabilities, display_name, schemas } = body;
  if (withLead && lead !== "edge" && lead !== "service") {
    throw new HttpError(400, "A lead is edge or service.", "invalid_profile");
  }
  if (!Array.isArray(capabilities) || !capabilities.every(isCapability)) {
    throw new HttpError(400, "Capabilities are hold, issue and verify.", "invalid_profile");
  }
  if ("display_name" in body && typeof display_name !== "string" && display_name !== null) {
    throw new HttpError(400, "A display name is a string.", "invalid_profile");
  }
  if ("schemas" in body && !isSchemaList(schemas)) {
    throw new HttpError(400, "Name schemas by their SAIDs.", "invalid_profile");
  }
  const grant = {
    capabilities,
    displayName: (display_name as string | null | undefined) ?? null,
    schemas: (schemas as string[] | null | undefined) ?? null,
  };
  return withLead ? { lead: lead as AccountProfile["lead"], ...grant } : grant;
}
