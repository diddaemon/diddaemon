/**
 * The Tenancy API's use cases: the operator's tenants, and a manager's view, usage, schemas,
 * signup grants, account grants, recipient grants and pinned issuers of its tenant, and the
 * enrollments and rotations it starts and reads. Each takes the manager's `Caller` (or a {@link ManagedTenant} it was admitted to) and
 * plain data, opens at most one Unit of Work, and throws only `CoreError`s.
 *
 * A driving adapter calls the admission steps ({@link requireOperator}, {@link requireOwnTenant},
 * {@link manageTenant}, {@link refuseOperatorRebinding}) before it reads a request's fields, so a
 * refused caller is refused before its fields are judged. The use cases check them again: none
 * relies on its adapter having done so.
 */
import { call, type Operation, scoped } from "effection";
import type { Schemer } from "keri-ts/runtime";
import { type AccountProfile } from "../../account-profile.ts";
import { parseSchema } from "../../keri/schemas.ts";
import { PROOF_LIFETIME_MS } from "../../recovery/proof.ts";
import { Recoveries } from "../../recovery/recoveries.ts";
import { openEnrollment } from "../../registration/registrations.ts";
import type { PublicUrls } from "../public-urls.ts";
import type { ControllerEvidence } from "../../tenancy/evidence.ts";
import { OPERATOR_TENANT } from "../../tenancy/name.ts";
import { replaceGrant } from "../../tenancy/profiles.ts";
import { schemaView } from "../../tenancy/schemas.ts";
import { putSignupGrant } from "../../tenancy/signup-grants.ts";
import type { UsageMetric } from "../../tenancy/usage.ts";
import { CallerRefused, NotFound, RegistrationRejected, TenancyRefused } from "../errors.ts";
import { isUuid } from "../ids.ts";
import type { PublicEdge } from "../ports/accounts.ts";
import type { PinnedIssuer, RecipientGrant, Tenant, TenantPatch } from "../ports/tenants.ts";
import { commit, readView, unitOfWork } from "../ports/unit-of-work.ts";
import type { GatewayDatabase } from "../ports/gateway-stores.ts";
import { type Caller, type ManagerCaller, signedAs } from "./authenticator.ts";
import { type ManagedOperationView, managedOperationView } from "./operations.ts";
import type { Services } from "./services.ts";
import type { AccountLead } from "../../account-profile.ts";
import { profileOf } from "../../tenancy/profiles.ts";
import type { AgencyRole } from "../public-urls.ts";

/** What a tenant's manager and the operator see of a tenant. */
export interface TenantView {
  name: string;
  title: string;
  aid: string | null;
  status: Tenant["status"];
  requests_per_minute: number;
  agency: { custody: string; agent: string };
  created_at: Date;
}

/** What a manager and the operator see of a signup grant or of an account's grant. */
export interface GrantView {
  email: string;
  lead: AccountLead;
  capabilities: AccountProfile["capabilities"];
  schemas: AccountProfile["schemas"];
  display_name: string | null;
}

/** A month of a tenant's counters, with its ready accounts and its agents counted now. */
export interface UsageView {
  tenant: string;
  period: string;
  usage: Record<UsageMetric, number>;
  accounts: Record<AccountLead, number>;
  agents: Record<AgencyRole, number>;
}

/** A pinned schema as its tenant's manager reads it. */
export type SchemaView = ReturnType<typeof schemaView>;

/** A tenant a manager may act on: its own, or, for the operator, any. */
export interface ManagedTenant {
  manager: ManagerCaller;
  tenant: Tenant;
}

/** Whether `manager` is the operator: the manager of the operator's tenant. */
export function isOperator(manager: ManagerCaller): boolean {
  return manager.tenant.name === OPERATOR_TENANT;
}

/** `caller` as the operator; refuses any other manager with `not_operator`. */
export function requireOperator(caller: Caller): ManagerCaller {
  const manager = signedAs(caller, "manager");
  if (!isOperator(manager)) throw new TenancyRefused("not_operator");
  return manager;
}

/**
 * `caller` as the manager of the tenant `name`: only a tenant's own manager starts and reads its
 * enrollments and rotations (`collection`), so even the operator is refused another's.
 */
export function requireOwnTenant(
  caller: Caller,
  name: string,
  collection: "accounts" | "rotations",
): ManagerCaller {
  const manager = signedAs(caller, "manager");
  if (name !== manager.tenant.name) {
    throw new CallerRefused(
      "wrong_signer",
      `A manager starts and reads its own tenant's ${collection}.`,
    );
  }
  return manager;
}

/**
 * Admit `caller` to the tenant `name`: a manager names its own tenant, only the operator another.
 * Refuses an unknown tenant.
 */
export function* manageTenant(
  services: Pick<Services, "db">,
  caller: Caller,
  name: string,
): Operation<ManagedTenant> {
  const manager = signedAs(caller, "manager");
  if (name !== manager.tenant.name) requireOperator(manager);
  return { manager, tenant: yield* tenantNamed(services.db, name) };
}

/**
 * Refuse a change of the operator's tenant's status or binding: the environment binds them at
 * start. `changes` says which the request changes.
 */
export function refuseOperatorRebinding(
  name: string,
  changes: { status: boolean; binding: boolean },
): void {
  const rebinds = changes.status || changes.binding;
  if (name === OPERATOR_TENANT && rebinds) throw new TenancyRefused("operator_bound");
}

/** Every tenant, for the operator. */
export function* listTenants(
  services: Pick<Services, "db" | "urls">,
  caller: Caller,
): Operation<TenantView[]> {
  requireOperator(caller);
  const tenants = yield* scoped(function* () {
    const q = yield* readView(services.db);
    return yield* call(() => q.tenants.list());
  });
  return tenants.map((tenant) => tenantView(services.urls, tenant));
}

/** A tenant to register: its name, its title and the signed inception of the AID it binds. */
export interface TenantRegistration {
  name: string;
  title: string;
  evidence: ControllerEvidence;
}

/**
 * The operator registers a tenant bound to an AID. The same name and AID again answers the tenant
 * as it is, not `created`; a name bound to another AID is refused, and so is the operator's own.
 */
export function* registerTenant(
  services: Pick<Services, "db" | "urls">,
  caller: Caller,
  registration: TenantRegistration,
): Operation<{ created: boolean; tenant: TenantView }> {
  requireOperator(caller);
  if (registration.name === OPERATOR_TENANT) throw new TenancyRefused("invalid_name");
  const registered = yield* scoped(function* () {
    const s = yield* unitOfWork(services.db);
    const registered = yield* call(() => s.tenants.register(registration));
    yield* commit(s);
    return registered;
  });
  if (!registered) throw new TenancyRefused("tenant_exists");
  return { created: registered.created, tenant: tenantView(services.urls, registered.tenant) };
}

/** The tenant a manager was admitted to. */
export function readTenant(services: Pick<Services, "urls">, managed: ManagedTenant): TenantView {
  return tenantView(services.urls, managed.tenant);
}

/**
 * The operator changes a tenant's title, status, request limit or binding. The operator's own
 * tenant keeps the status and binding the environment gives it.
 */
export function* updateTenant(
  services: Pick<Services, "db" | "urls">,
  managed: ManagedTenant,
  patch: TenantPatch,
): Operation<TenantView> {
  requireOperator(managed.manager);
  const name = managed.tenant.name;
  refuseOperatorRebinding(name, {
    status: patch.status !== undefined,
    binding: patch.evidence !== undefined,
  });
  const updated = yield* scoped(function* () {
    const s = yield* unitOfWork(services.db);
    const updated = yield* call(() => s.tenants.update(name, patch));
    yield* commit(s);
    return updated;
  });
  return tenantView(services.urls, updated!);
}

/** A month (`YYYY-MM`, UTC) of the tenant's counters, with its ready accounts and its agents now. */
export function* tenantUsage(
  services: Pick<Services, "db">,
  managed: ManagedTenant,
  period: string,
): Operation<UsageView> {
  const tenant = managed.tenant.name;
  return yield* scoped(function* () {
    const q = yield* readView(services.db);
    const usage = yield* call(() => q.usage.month(tenant, period));
    const accounts = yield* call(() => q.usage.readyAccounts(tenant));
    const agents = yield* call(() => q.usage.agents(tenant));
    return { tenant, period, usage, accounts, agents };
  });
}

/** The schemas the tenant pinned, each with its attribute fields and data OOBI. */
export function* listSchemas(
  services: Pick<Services, "db" | "urls">,
  managed: ManagedTenant,
): Operation<SchemaView[]> {
  const name = managed.tenant.name;
  const pinned = yield* scoped(function* () {
    const q = yield* readView(services.db);
    return yield* call(() => q.tenants.schemas(name));
  });
  return pinned.map((schema) => schemaView(services.urls.origin, name, schema));
}

/**
 * A schema to pin under `name`: by its data OOBI, whose last path segment is its SAID and which
 * is fetched once, or by its raw JSON bytes.
 */
export interface SchemaPin {
  name: string;
  source: { oobi: URL } | { raw: Uint8Array };
}

/**
 * Pin a credential schema in the tenant. Its computed SAID must be the OOBI's. The schema is
 * fetched before the Unit of Work opens, so no transaction waits on the network. The same SAID
 * and name again answers it as it is, not `created`; the name pinned to another schema, or the
 * schema under another name, is refused.
 */
export function* pinSchema(
  services: Pick<Services, "db" | "urls" | "schemas">,
  managed: ManagedTenant,
  pin: SchemaPin,
): Operation<{ created: boolean; schema: SchemaView }> {
  const schemer = yield* call(() => schemaToPin(services.schemas, pin.source));
  const tenant = managed.tenant.name;
  const pinned = yield* scoped(function* () {
    const s = yield* unitOfWork(services.db);
    const pinned = yield* call(() => s.tenants.pin(tenant, pin.name, schemer));
    yield* commit(s);
    return pinned;
  });
  if (!pinned) throw new TenancyRefused("schema_name_taken");
  return {
    created: pinned.created,
    schema: schemaView(services.urls.origin, tenant, pinned.schema),
  };
}

/** The schema a pin names, fetched by its OOBI or parsed from its bytes, and checked. */
async function schemaToPin(
  fetcher: Services["schemas"],
  source: SchemaPin["source"],
): Promise<Schemer> {
  const invalid = (message: string) => new TenancyRefused("invalid_schema", message);
  let raw: Uint8Array, expected: string | undefined;
  if ("oobi" in source) {
    expected = source.oobi.pathname.split("/").filter(Boolean).at(-1);
    raw = await fetcher.fetch(source.oobi).catch((error: Error) => {
      throw invalid(`The schema's OOBI did not answer its bytes: ${error.message}`);
    });
  } else {
    raw = source.raw;
  }
  let schemer;
  try {
    schemer = parseSchema(raw);
  } catch (error) {
    // A JSON parser's message quotes the bytes it was given; what an OOBI answered is not echoed.
    const why = error instanceof SyntaxError ? "it is not JSON" : (error as Error).message;
    throw invalid(`This is not a SAIDified credential schema: ${why}`);
  }
  if (expected !== undefined && schemer.said !== expected) {
    throw invalid(`The schema's SAID is ${schemer.said}, not the OOBI's ${expected}.`);
  }
  return schemer;
}

/** The tenant's signup grants. */
export function* listSignupGrants(
  services: Pick<Services, "db">,
  managed: ManagedTenant,
): Operation<GrantView[]> {
  const name = managed.tenant.name;
  const listed = yield* scoped(function* () {
    const q = yield* readView(services.db);
    return yield* call(() => q.tenants.signupGrants(name));
  });
  return listed.map((grant) => grantView(grant.email, grant));
}

/**
 * Grant `profile` to self-service sign-ups of `email` in the tenant, replacing any grant it had.
 * Refused when the tenant may not store it (`checkTenantProfile`).
 */
export function* grantSignup(
  services: Pick<Services, "db">,
  managed: ManagedTenant,
  email: string,
  profile: AccountProfile,
): Operation<GrantView> {
  const name = managed.tenant.name;
  const granted = yield* scoped(function* () {
    const s = yield* unitOfWork(services.db);
    const granted = yield* call(() => putSignupGrant(s, name, email, profile));
    yield* commit(s);
    return granted;
  });
  return grantView(email, granted);
}

/** Remove the tenant's signup grant for `email`; whether there was one. */
export function* deleteSignupGrant(
  services: Pick<Services, "db">,
  managed: ManagedTenant,
  email: string,
): Operation<boolean> {
  const name = managed.tenant.name;
  return yield* scoped(function* () {
    const s = yield* unitOfWork(services.db);
    const deleted = yield* call(() => s.tenants.deleteSignupGrant(name, email));
    yield* commit(s);
    return deleted;
  });
}

/** The grant of the tenant's account of `email`; refused when the tenant has none. */
export function* readAccountGrant(
  services: Pick<Services, "db">,
  managed: ManagedTenant,
  email: string,
): Operation<GrantView> {
  const name = managed.tenant.name;
  const account = yield* scoped(function* () {
    const q = yield* readView(services.db);
    return yield* call(() => q.accounts.byEmail(name, email));
  });
  if (!account) throw new TenancyRefused("no_account");
  return grantView(email, profileOf(account));
}

/**
 * Replace the capabilities, schema restriction and display name of the tenant's account of
 * `email`, keeping its lead, which its enrollment fixed. Refused when the tenant has no such
 * account or may not store the result.
 */
export function* replaceAccountGrant(
  services: Pick<Services, "db">,
  managed: ManagedTenant,
  email: string,
  grant: Omit<AccountProfile, "lead">,
): Operation<GrantView> {
  const name = managed.tenant.name;
  const replaced = yield* scoped(function* () {
    const s = yield* unitOfWork(services.db);
    const replaced = yield* call(() => replaceGrant(s, name, email, grant));
    if (!replaced) throw new TenancyRefused("no_account");
    yield* commit(s);
    return replaced;
  });
  return grantView(email, replaced);
}

/** What a manager and the operator see of a recipient grant. */
export interface RecipientGrantView {
  issuer_aid: string;
  granted_at: Date;
}

/** The tenant's recipient grants, by issuer AID. */
export function* listRecipientGrants(
  services: Pick<Services, "db">,
  managed: ManagedTenant,
): Operation<RecipientGrantView[]> {
  const name = managed.tenant.name;
  const grants = yield* scoped(function* () {
    const q = yield* readView(services.db);
    return yield* call(() => q.tenants.recipientGrants(name));
  });
  return grants.map(recipientGrantView);
}

/** The tenant's recipient grant to `issuerAid`; not found when it has none. */
export function* readRecipientGrant(
  services: Pick<Services, "db">,
  managed: ManagedTenant,
  issuerAid: string,
): Operation<RecipientGrantView> {
  const name = managed.tenant.name;
  const grant = yield* scoped(function* () {
    const q = yield* readView(services.db);
    return yield* call(() => q.tenants.recipientGrant(name, issuerAid));
  });
  if (!grant) throw new NotFound("This tenant has no recipient grant to that issuer.");
  return recipientGrantView(grant);
}

/**
 * Let the issuer whose root AID is `issuerAid`, in this tenant or another, or in another
 * deployment, discover the tenant's holders by email (`POST /v1/issuer/recipients/discover` with
 * `{tenant, email}`). Issuing to a holder's OOBI needs no grant. A grant it has already is
 * answered as it is.
 */
export function* grantRecipient(
  services: Pick<Services, "db">,
  managed: ManagedTenant,
  issuerAid: string,
): Operation<RecipientGrantView> {
  const name = managed.tenant.name;
  const granted = yield* scoped(function* () {
    const s = yield* unitOfWork(services.db);
    const granted = yield* call(() => s.tenants.putRecipientGrant(name, issuerAid));
    yield* commit(s);
    return granted;
  });
  return recipientGrantView(granted);
}

/** Remove the tenant's recipient grant to `issuerAid`; whether there was one. */
export function* deleteRecipientGrant(
  services: Pick<Services, "db">,
  managed: ManagedTenant,
  issuerAid: string,
): Operation<boolean> {
  const name = managed.tenant.name;
  return yield* scoped(function* () {
    const s = yield* unitOfWork(services.db);
    const deleted = yield* call(() => s.tenants.deleteRecipientGrant(name, issuerAid));
    yield* commit(s);
    return deleted;
  });
}

/** What a manager and the operator see of a pinned issuer. */
export interface PinnedIssuerView {
  aid: string;
  name: string;
  oobi: string;
  pinned_at: Date;
}

/** The issuers the tenant pinned, in the order it pinned them. */
export function* listPinnedIssuers(
  services: Pick<Services, "db">,
  managed: ManagedTenant,
): Operation<PinnedIssuerView[]> {
  const name = managed.tenant.name;
  const pinned = yield* scoped(function* () {
    const q = yield* readView(services.db);
    return yield* call(() => q.tenants.pinnedIssuers(name));
  });
  return pinned.map(pinnedIssuerView);
}

/** The issuer `aid` the tenant pinned; not found when it pinned none by that AID. */
export function* readPinnedIssuer(
  services: Pick<Services, "db">,
  managed: ManagedTenant,
  aid: string,
): Operation<PinnedIssuerView> {
  const name = managed.tenant.name;
  const pinned = yield* scoped(function* () {
    const q = yield* readView(services.db);
    return (yield* call(() => q.tenants.pinnedIssuers(name))).find((p) => p.aid === aid);
  });
  if (!pinned) throw new NotFound("This tenant pinned no issuer by that AID.");
  return pinnedIssuerView(pinned);
}

/**
 * Pin the issuer `aid` in the tenant under the name its directory shows, resolved from `oobi`:
 * an OOBI of that AID that carries its end roles, so the tenant's observer finds the registrar
 * its signed `registrar` role names. Pinning it again replaces its name and OOBI.
 */
export function* pinIssuer(
  services: Pick<Services, "db">,
  managed: ManagedTenant,
  issuer: { aid: string; name: string; oobi: string },
): Operation<PinnedIssuerView> {
  const name = managed.tenant.name;
  const pinned = yield* scoped(function* () {
    const s = yield* unitOfWork(services.db);
    const pinned = yield* call(() => s.tenants.pinIssuer(name, issuer));
    yield* commit(s);
    return pinned;
  });
  return pinnedIssuerView(pinned);
}

/**
 * Remove the tenant's pin of the issuer `aid`; whether there was one. The tenant's observer stops
 * pulling the issuer's registrar on its next tock, and its credentials read `unavailable` to the
 * tenant's verifiers from then on.
 */
export function* unpinIssuer(
  services: Pick<Services, "db">,
  managed: ManagedTenant,
  aid: string,
): Operation<boolean> {
  const name = managed.tenant.name;
  return yield* scoped(function* () {
    const s = yield* unitOfWork(services.db);
    const removed = yield* call(() => s.tenants.unpinIssuer(name, aid));
    yield* commit(s);
    return removed;
  });
}

function recipientGrantView(grant: RecipientGrant): RecipientGrantView {
  return { issuer_aid: grant.issuerAid, granted_at: grant.grantedAt };
}

function pinnedIssuerView(pinned: PinnedIssuer): PinnedIssuerView {
  return { aid: pinned.aid, name: pinned.name, oobi: pinned.oobi, pinned_at: pinned.pinnedAt };
}

/** A manager's operation on an account of its tenant: the email, the new edge and its id. */
export interface AccountOperation {
  email: string;
  edge: PublicEdge;
  operationId: string;
}

/**
 * A manager's enrollment of a new account of its tenant, with no email proof: the manager's
 * signature is the proof. `profile` is the account's, which the tenant must be able to store
 * (`checkTenantProfile`); signup grants are not read. `edge` is its first signing key. The enroll
 * operation is due by a proof's lifetime; the same operation and edge again answers
 * the same. An earlier enrollment of the email that failed is released, so a retry may enroll it.
 */
export function* enrollAccount(
  services: Pick<Services, "db" | "clock">,
  caller: Caller,
  tenantName: string,
  enrollment: AccountOperation & { profile: AccountProfile },
): Operation<void> {
  const manager = requireOwnTenant(caller, tenantName, "accounts");
  const tenant = manager.tenant.name;
  const { email, edge, operationId: id, profile } = enrollment;
  const deadline = new Date(services.clock.now().getTime() + PROOF_LIFETIME_MS);
  yield* scoped(function* () {
    const s = yield* unitOfWork(services.db);
    const prior = yield* call(() => s.operations.get(id));
    if (prior) {
      const reused = new RegistrationRejected("operation_conflict");
      const payload = prior.payload as { edge_aid?: string };
      const sameRequest = prior.kind === "enroll" && prior.tenant === tenant &&
        payload.edge_aid === edge.aid;
      if (!sameRequest) throw reused;
      // A failed enrollment a later one released has no profile, so no email to compare.
      if (prior.status === "failed") {
        throw new RegistrationRejected(
          "enrollment_failed",
          "This enrollment failed. Start a new operation to enroll the email again.",
        );
      }
      const owner = yield* call(() => s.accounts.byEmail(tenant, email));
      if (owner?.account_id !== prior.account_id) throw reused;
      return;
    }
    yield* call(() => openEnrollment(s, { tenant, email, profile, edge, id, deadline }));
    yield* commit(s);
  });
}

/**
 * R2: rotate the root of the tenant's ready account of `email` to the new edge, under the
 * manager's operation. The manager's signature is the proof, lasting as long as any proof; the
 * account's owner is told in the same Unit of Work, once per operation. The same operation and
 * edge again answers the same, whatever the rotation's state. Refused when the tenant has no
 * ready account of the email.
 */
export function* rotateAccount(
  services: Pick<Services, "db" | "clock" | "emails">,
  caller: Caller,
  tenantName: string,
  rotation: AccountOperation,
): Operation<void> {
  const manager = requireOwnTenant(caller, tenantName, "rotations");
  const { email, edge, operationId } = rotation;
  const recoveries = new Recoveries(services.emails, services.clock);
  const opened = yield* scoped(function* () {
    const s = yield* unitOfWork(services.db);
    const opened = yield* call(() =>
      recoveries.startManagerRotation(s, manager.tenant, email, edge, operationId)
    );
    yield* commit(s);
    return opened;
  });
  if (!opened) throw new TenancyRefused("no_account");
}

/** What a manager's operation is: an enrollment of an account, or a rotation of its root. */
export type ManagedKind = "enroll" | "rotate";

const NOT_FOUND_MESSAGES: Record<ManagedKind, string> = {
  enroll: "Enrollment not found.",
  rotate: "Rotation not found.",
};

/**
 * R4, and its enrollment twin: an enrollment or a rotation of an account of the manager's own
 * tenant, by its operation id ({@link managedOperationView}).
 */
export function* managedOperation(
  services: Pick<Services, "db">,
  caller: Caller,
  tenantName: string,
  kind: ManagedKind,
  operationId: string,
): Operation<ManagedOperationView> {
  const collection = kind === "enroll" ? "accounts" : "rotations";
  const tenant = requireOwnTenant(caller, tenantName, collection).tenant.name;
  const notFound = new NotFound(NOT_FOUND_MESSAGES[kind]);
  if (!isUuid(operationId)) throw notFound;
  const operation = yield* scoped(function* () {
    const q = yield* readView(services.db);
    return yield* call(() => q.operations.managed(tenant, kind, operationId));
  });
  if (!operation) throw notFound;
  return managedOperationView(kind, operationId, operation);
}

/** The tenant, read in a view of its own; refuses an unknown one. */
function* tenantNamed(db: GatewayDatabase, name: string): Operation<Tenant> {
  const tenant = yield* scoped(function* () {
    const q = yield* readView(db);
    return yield* call(() => q.tenants.get(name));
  });
  if (!tenant) throw new CallerRefused("unknown_tenant");
  return tenant;
}

function tenantView(urls: PublicUrls, tenant: Tenant): TenantView {
  return {
    name: tenant.name,
    title: tenant.title,
    aid: tenant.aid,
    status: tenant.status,
    requests_per_minute: tenant.requests_per_minute,
    agency: {
      custody: `${urls.roles.custody}/${tenant.name}`,
      agent: `${urls.roles.agent}/${tenant.name}`,
    },
    created_at: tenant.created_at,
  };
}

function grantView(email: string, profile: AccountProfile): GrantView {
  return {
    email,
    lead: profile.lead,
    capabilities: profile.capabilities,
    schemas: profile.schemas,
    display_name: profile.displayName,
  };
}
