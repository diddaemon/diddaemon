/**
 * The caller's side of the Tenancy API: what a relying party's server
 * and the operator run to sign `/v1/tenants*` requests with their KERI AID and read the answers:
 * tenants, schemas, signup and account grants, enrollments and rotations, recipient grants and
 * pinned issuers.
 * Its runtime import graph is `cesr` and `src/signing/http.ts`, nothing Deno-only or browser-only,
 * so it runs as is under Deno and Node 24 (type stripping).
 */
import { Counter, type SerderKERI, type Siger, Vrsn_2_0 } from "cesr";
import { type HttpSigner, signHttpRequest } from "../signing/http.ts";
import { CAPABILITIES, type Capability, SUPPORTED_CAPABILITIES } from "../account-profile.ts";
import type { AccountLead } from "../account-profile.ts";

/** The signed API's request body bound; the gateway refuses a larger one. */
const MAX_BODY_BYTES = 16384;

/** A signer acting in one tenant: its AID and the key it signs `/v1` requests with. */
export interface TenantClient {
  readonly origin: string;
  readonly tenant: string;
  readonly aid: string;
  readonly signer: HttpSigner;
}

/** What `habSigner` reads of a keri-ts Hab: structural, so this module imports no keri-ts. */
export interface SigningHab {
  readonly pre: string;
  readonly kever: { readonly serder: SerderKERI } | null;
  sign(ser: Uint8Array, indexed: true): Siger[];
  sign(ser: Uint8Array, indexed?: false): { readonly qb64: string }[];
}

export type { AccountLead, Capability };
export { CAPABILITIES, SUPPORTED_CAPABILITIES };

/**
 * The profile a tenant's manager grants a self-service sign-up of `email` in advance: copied onto
 * the account its email proof creates, and not consumed. `schemas`, the only pinned schema SAIDs
 * the account may use (null: every schema the tenant pinned); `display_name`, the name it shows
 * other participants, required when it issues or verifies.
 */
export interface SignupGrant {
  email: string;
  lead: AccountLead;
  capabilities: Capability[];
  schemas: string[] | null;
  display_name: string | null;
}

/**
 * An account's grant, as its tenant's manager reads and replaces it: its `lead`, fixed at
 * enrollment, and its `capabilities`, `schemas` and `display_name` as for a {@link SignupGrant}.
 */
export type AccountGrant = SignupGrant;

/** What a profile a manager states may hold beside its lead: as for a {@link SignupGrant}. */
export interface Grant {
  capabilities: Capability[];
  display_name?: string | null;
  schemas?: string[] | null;
}

/** A schema a tenant pinned, and the data OOBI the tenant serves its bytes at. */
export interface PinnedSchema {
  said: string;
  name: string;
  title: string;
  /** The attribute fields a form asks for: dot paths of string leaves. */
  fields: string[];
  oobi: string;
}

/** A tenant's grant to an issuer, by its root AID, to find the tenant's holders by email. */
export interface RecipientGrant {
  issuer_aid: string;
  granted_at: string;
}

/**
 * An issuer a tenant's relying parties trust: its root AID, the name the tenant's directory shows,
 * and the OOBI the tenant's observer resolves to find the registrar the issuer's signed
 * `registrar` end role names.
 */
export interface PinnedIssuer {
  aid: string;
  name: string;
  oobi: string;
  pinned_at: string;
}

/** A tenant as its manager and the operator see it. */
export interface TenantView {
  name: string;
  title: string;
  aid: string;
  status: "active" | "suspended";
  requests_per_minute: number;
  agency: { custody: string; agent: string };
  created_at: string;
}

export interface TenantPatch {
  title?: string;
  status?: "active" | "suspended";
  requests_per_minute?: number;
  /** The AID's signed inception, base64 CESR: re-binds the tenant to that AID. */
  inception?: string;
}

export interface TenantUsage {
  tenant: string;
  period: string;
  usage: Record<
    "requests" | "enroll" | "rotate" | "issue" | "revoke" | "request" | "verify",
    number
  >;
  /** Ready accounts by lead. */
  accounts: { edge: number; service: number };
  agents: { custody: number; agent: number };
}

export interface EnrollmentStarted {
  operation_id: string;
  state: "enrolling";
  status_url: string;
}

/**
 * Where a manager's enrollment stands. `awaiting_edge`: a service-led account is ready, but its
 * edge has not yet named the account's agent its mailbox, so it can do no credential work
 * until the edge does (`authorizeAgent`, or `completeEnrollment` when it signs in).
 */
export interface EnrollmentView {
  operation_id: string;
  state: "enrolling" | "awaiting_edge" | "done" | "failed";
  step: string | null;
  reason?: string | null;
  account: { id: string; email: string | null; aid: string | null };
  edge: {
    aid: string;
    status?: "pending" | "active" | "revoked";
    /** A service-led account's: whether this edge has named the account's agent its mailbox. */
    agent_authorized?: boolean;
  };
}

export interface RotationStarted {
  operation_id: string;
  state: "rotating";
  status_url: string;
}

/** Where a manager's rotation stands; `awaiting_edge` as in {@link EnrollmentView}, for the new edge. */
export interface RotationView {
  operation_id: string;
  state: "rotating" | "awaiting_edge" | "done" | "failed";
  step: string | null;
  reason?: string | null;
  account: { id: string; email: string; aid: string | null };
  edge: {
    aid: string;
    status?: "pending" | "active" | "revoked";
    /** A service-led account's: whether this edge has named the account's agent its mailbox. */
    agent_authorized?: boolean;
  };
}

/** A refused Tenancy request: its status and the API's `{ message, code? }`. */
export class TenancyError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = "TenancyError";
    this.status = status;
    this.code = code;
  }
}

export function tenantClient(
  options: { origin: string; tenant: string; aid: string; signer: HttpSigner },
): TenantClient {
  return Object.freeze({ ...options, origin: new URL(options.origin).origin });
}

/** A keri-ts Hab as a request signer: its AID and its current key, signing unindexed. */
export function habSigner(hab: SigningHab): { aid: string; signer: HttpSigner } {
  const verfer = { qb64: currentKey(hab) };
  return { aid: hab.pre, signer: { verfer, sign: (ser) => hab.sign(ser, false)[0] } };
}

/**
 * The Hab's signed inception, base64 CESR, as `registerTenant` and a re-bind take it. The host
 * trusts this inception's key and does not follow rotations, so a rotated AID is refused here:
 * the operator re-binds a tenant whose key changed.
 */
export function habInception(hab: SigningHab): string {
  const serder = hab.kever?.serder;
  if (!serder || serder.ilk !== "icp" || serder.sn !== 0) {
    throw new Error("A tenant AID is bound by its inception; this one has rotated");
  }
  const [siger] = hab.sign(serder.raw, true);
  const signatures = Counter.enclose({
    qb64: siger.qb64b,
    code: "ControllerIdxSigs",
    version: Vrsn_2_0,
  });
  const wire = new Uint8Array(serder.raw.length + signatures.length);
  wire.set(serder.raw);
  wire.set(signatures, serder.raw.length);
  let binary = "";
  for (const byte of wire) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** Operator: register a tenant bound to the AID whose signed inception `inception` is. */
export async function registerTenant(
  operator: TenantClient,
  tenant: { name: string; title: string; inception: string },
): Promise<TenantView> {
  const { name, title, inception } = tenant;
  return await send(operator, "/v1/tenants", { name, title, inception });
}

/** Operator: change a tenant's title, status, limit or bound AID. */
export async function updateTenant(
  operator: TenantClient,
  name: string,
  patch: TenantPatch,
): Promise<TenantView> {
  return await send(operator, `/v1/tenants/${name}`, patch);
}

/** Operator: every tenant. */
export async function listTenants(operator: TenantClient): Promise<TenantView[]> {
  return (await send<{ tenants: TenantView[] }>(operator, "/v1/tenants")).tenants;
}

/** The caller's own tenant, or, for the operator, any tenant. */
export async function readTenant(client: TenantClient, name = client.tenant): Promise<TenantView> {
  return await send(client, `/v1/tenants/${name}`);
}

/** A month (`YYYY-MM`) of the caller's tenant's usage, or, for the operator, any tenant's. */
export async function readUsage(
  client: TenantClient,
  period: string,
  name = client.tenant,
): Promise<TenantUsage> {
  return await send(client, `/v1/tenants/${name}/usage?period=${encodeURIComponent(period)}`);
}

/**
 * Pin a credential schema in the caller's tenant (or, for the operator, any tenant) under `name`,
 * given by its data OOBI (`.../{said}`, fetched once) or inline as its SAIDified JSON object. The
 * same schema and name again answers the same.
 */
export async function pinSchema(
  client: TenantClient,
  schema: { name: string; oobi: string } | { name: string; schema: object },
  name = client.tenant,
): Promise<PinnedSchema> {
  return await send(client, `/v1/tenants/${name}/schemas`, schema);
}

/** The schemas the caller's tenant (or, for the operator, any tenant) pinned. */
export async function listSchemas(
  client: TenantClient,
  name = client.tenant,
): Promise<PinnedSchema[]> {
  return (await send<{ schemas: PinnedSchema[] }>(client, `/v1/tenants/${name}/schemas`)).schemas;
}

/** The signup grants of the caller's tenant (or, for the operator, any tenant), by email. */
export async function listSignupGrants(
  client: TenantClient,
  name = client.tenant,
): Promise<SignupGrant[]> {
  return (await send<{ grants: SignupGrant[] }>(client, `/v1/tenants/${name}/signup-grants`))
    .grants;
}

/**
 * Grant a profile to self-service sign-ups of `email` in the caller's tenant (or, for the
 * operator, any tenant), replacing any grant the email had. A profile the service cannot run (a
 * capability the lead does not support, no display name for an issuer or verifier, a schema the
 * tenant has not pinned) is a `TenancyError` with status 400 and code `invalid_profile`.
 */
export async function putSignupGrant(
  client: TenantClient,
  email: string,
  grant: Grant & { lead: AccountLead },
  name = client.tenant,
): Promise<SignupGrant> {
  return await send(client, grantPath(name, email), grant, "PUT");
}

/** Remove the signup grant of `email`; whether there was one. */
export async function deleteSignupGrant(
  client: TenantClient,
  email: string,
  name = client.tenant,
): Promise<boolean> {
  const answer = await send<{ deleted: boolean }>(
    client,
    grantPath(name, email),
    undefined,
    "DELETE",
  );
  return answer.deleted;
}

function grantPath(tenant: string, email: string, kind = "signup-grants"): string {
  return `/v1/tenants/${tenant}/${kind}/${encodeURIComponent(email)}`;
}

/** The recipient grants of the caller's tenant (or, for the operator, any tenant), by issuer AID. */
export async function listRecipientGrants(
  client: TenantClient,
  name = client.tenant,
): Promise<RecipientGrant[]> {
  return (await send<{ grants: RecipientGrant[] }>(client, `/v1/tenants/${name}/recipient-grants`))
    .grants;
}

/**
 * The caller's tenant's (or, for the operator, any tenant's) recipient grant to the issuer root
 * `issuerAid`; none is a `TenancyError` with status 404.
 */
export async function readRecipientGrant(
  client: TenantClient,
  issuerAid: string,
  name = client.tenant,
): Promise<RecipientGrant> {
  return await send(client, `/v1/tenants/${name}/recipient-grants/${issuerAid}`);
}

/**
 * Let the issuer whose root AID is `issuerAid`, of any tenant or deployment, discover the holders
 * of the caller's tenant (or, for the operator, any tenant) by email, with `{ tenant, email }`.
 * Issuing to a holder's OOBI needs no grant. A grant it has already is answered as it is. Without
 * a grant the issuer's discovery answers as an unknown email does.
 */
export async function grantRecipient(
  client: TenantClient,
  issuerAid: string,
  name = client.tenant,
): Promise<RecipientGrant> {
  return await send(client, `/v1/tenants/${name}/recipient-grants/${issuerAid}`, {}, "PUT");
}

/** Remove the recipient grant to `issuerAid`; whether there was one. */
export async function deleteRecipientGrant(
  client: TenantClient,
  issuerAid: string,
  name = client.tenant,
): Promise<boolean> {
  const path = `/v1/tenants/${name}/recipient-grants/${issuerAid}`;
  return (await send<{ deleted: boolean }>(client, path, undefined, "DELETE")).deleted;
}

/** The issuers the caller's tenant (or, for the operator, any tenant) pinned, in pin order. */
export async function listPinnedIssuers(
  client: TenantClient,
  name = client.tenant,
): Promise<PinnedIssuer[]> {
  return (await send<{ issuers: PinnedIssuer[] }>(client, `/v1/tenants/${name}/issuers`)).issuers;
}

/** The issuer `aid` the tenant pinned; none is a `TenancyError` with status 404. */
export async function readPinnedIssuer(
  client: TenantClient,
  aid: string,
  name = client.tenant,
): Promise<PinnedIssuer> {
  return await send(client, `/v1/tenants/${name}/issuers/${aid}`);
}

/**
 * Pin the issuer `aid` in the caller's tenant (or, for the operator, any tenant) under `name`,
 * resolved from `oobi`: the issuer root's OOBI that carries every end role it published,
 * `{agent URL}/oobi/{aid}` (a diddaemon directory's `registry_oobi`), not its agent OOBI. Its
 * credentials then verify in the tenant, and the tenant's directory lists it under `issuers`.
 * Pinning it again replaces its name and OOBI. An OOBI that is not an http or https URL of `aid`
 * is a `TenancyError` with status 400 and code `invalid_oobi`.
 */
export async function pinIssuer(
  client: TenantClient,
  issuer: { aid: string; name: string; oobi: string },
  tenant = client.tenant,
): Promise<PinnedIssuer> {
  const { aid, name, oobi } = issuer;
  return await send(client, `/v1/tenants/${tenant}/issuers/${aid}`, { name, oobi }, "PUT");
}

/**
 * Remove the pin of the issuer `aid`; whether there was one. Its credentials read `unavailable`
 * to the tenant's verifiers once the tenant's observer stops pulling its registrar.
 */
export async function unpinIssuer(
  client: TenantClient,
  aid: string,
  name = client.tenant,
): Promise<boolean> {
  const path = `/v1/tenants/${name}/issuers/${aid}`;
  return (await send<{ deleted: boolean }>(client, path, undefined, "DELETE")).deleted;
}

/**
 * The grant of the account of `email` in the caller's tenant (or, for the operator, any tenant):
 * its lead, capabilities, schemas and display name. No such account is a `TenancyError` with
 * status 404 and code `no_account`.
 */
export async function readAccountGrant(
  client: TenantClient,
  email: string,
  name = client.tenant,
): Promise<AccountGrant> {
  return await send(client, grantPath(name, email, "account-grants"));
}

/**
 * Replace the capabilities, schema restriction and display name of the account of `email` in the
 * caller's tenant (or, for the operator, any tenant); its lead never changes. Its next request is
 * authorized by the new grant; credentials it already issued keep their state. Refusals are
 * `TenancyError`s: 404 `no_account`; 400 `invalid_profile` as for {@link putSignupGrant}; 409
 * `display_name_taken` when another participant of the tenant shows the display name.
 */
export async function putAccountGrant(
  client: TenantClient,
  email: string,
  grant: Grant,
  name = client.tenant,
): Promise<AccountGrant> {
  return await send(client, grantPath(name, email, "account-grants"), grant, "PUT");
}

/**
 * Enroll a new account of the tenant for `email`, with no email proof: the manager's signature
 * vouches for it. `lead`, `capabilities` and the optional `display_name` and `schemas` are its
 * profile, refused as for {@link putSignupGrant} and {@link putAccountGrant}; signup grants are
 * not read. `edge` is the account's first signing key, given as a signed inception
 * (base64 CESR); `deriveEdge` makes one from the tenant's name, the email and a password.
 * `operationId` is the caller's UUID: the same operation and edge again answers the same. A
 * refusal with code `account_exists` (the email has an account; rotate it), `enrolling` (another
 * enrollment of the email is under way), `edge_taken` or `enrollment_failed` (this operation
 * failed; retry with a new one) is a `TenancyError` with status 409.
 */
export async function enrollAccount(
  client: TenantClient,
  enrollment: Grant & { email: string; edge: string; operationId: string; lead: AccountLead },
): Promise<EnrollmentStarted> {
  const { operationId, ...rest } = enrollment;
  return await send(client, `/v1/tenants/${client.tenant}/accounts`, {
    ...rest,
    operation_id: operationId,
  });
}

/** Where an enrollment the caller started stands. */
export async function readEnrollment(
  client: TenantClient,
  operationId: string,
): Promise<EnrollmentView> {
  return await send(client, `/v1/tenants/${client.tenant}/accounts/${operationId}`);
}

/**
 * R2: rotate the root of the tenant's account `email` to the new edge whose signed inception,
 * base64 CESR, is `edge`. `operationId` is the caller's UUID: the same operation and edge again
 * answers the same, so a retry after a lost answer is safe.
 */
export async function startRotation(
  client: TenantClient,
  rotation: { email: string; edge: string; operationId: string },
): Promise<RotationStarted> {
  const { email, edge, operationId } = rotation;
  return await send(client, `/v1/tenants/${client.tenant}/rotations`, {
    email,
    edge,
    operation_id: operationId,
  });
}

/** R4: where a rotation the caller started stands. */
export async function readRotation(
  client: TenantClient,
  operationId: string,
): Promise<RotationView> {
  return await send(client, `/v1/tenants/${client.tenant}/rotations/${operationId}`);
}

/**
 * One signed request: a body makes it a JSON POST, or the JSON `method` given; without a body it
 * is a GET, or the `method` given. A refusal throws `TenancyError`.
 */
async function send<T>(
  client: TenantClient,
  path: string,
  body?: unknown,
  method?: "PUT" | "DELETE",
): Promise<T> {
  const request = await signHttpRequest(
    new Request(
      client.origin + path,
      body === undefined ? { method: method ?? "GET" } : {
        method: method ?? "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      },
    ),
    {
      signer: client.signer,
      resource: client.aid,
      tenant: client.tenant,
      maxBodyBytes: MAX_BODY_BYTES,
    },
  );
  const response = await fetch(request);
  const answer = await response.json();
  if (!response.ok) throw new TenancyError(response.status, answer.message, answer.code);
  return answer as T;
}

function currentKey(hab: SigningHab): string {
  const serder = hab.kever?.serder;
  if (!serder || serder.verfers.length !== 1) {
    throw new Error("A tenant AID signs with exactly one current key");
  }
  return serder.verfers[0].qb64;
}
