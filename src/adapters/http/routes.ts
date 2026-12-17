import type { Accepts } from "../../core/app/authenticator.ts";
import type { CredentialUseCase } from "../../core/app/credentials.ts";

/**
 * The signer a route takes: the Authenticator's `Accepts`, or `none` for an unsigned route, which
 * is answered before the signed gate.
 */
export type RouteSigner = Accepts | "none";

/** A route's method; `ANY` matches every method. */
type RouteMethod = "GET" | "POST" | "PUT" | "DELETE" | "ANY";

interface RouteOf<F extends string, U extends string, S extends RouteSigner = Accepts> {
  /** The adapter module that answers the route. */
  family: F;
  method: RouteMethod;
  /** The whole path; its capture groups are the route's parameters. */
  pattern: RegExp;
  useCase: U;
  signer: S;
}

/**
 * Each family's `unlisted*` use cases answer a method the family does not list on a resource it
 * has: the resource's own admission runs, as for a listed method, and then it is not found.
 */
export type PublicUseCase =
  | "health"
  | "readiness"
  | "testEmails"
  | "billingWebhook"
  | "readConfig"
  | "readDirectory"
  | "schemaBytes"
  | "signupOperationStatus";
export type AuthUseCase =
  | "requestSignup"
  | "verifyEmail"
  | "requestRecovery"
  | "confirmRecovery"
  | "unlistedProposed"
  | "readPairing"
  | "changePassword"
  | "readAccount";
export type CredentialRouteUseCase = CredentialUseCase | "unlistedIssuer" | "unlistedVerifier";
export type BillingUseCase = "readBilling" | "startCheckout" | "startPortal" | "unlistedBilling";
export type TenancyUseCase =
  | "listTenants"
  | "registerTenant"
  | "unlistedTenants"
  | "enrollAccount"
  | "rotateAccount"
  | "managedOperation"
  | "unlistedOperations"
  | "listSchemas"
  | "pinSchema"
  | "unlistedSchemas"
  | "listSignupGrants"
  | "unlistedSignupGrants"
  | "grantSignup"
  | "deleteSignupGrant"
  | "unlistedSignupGrant"
  | "readAccountGrant"
  | "replaceAccountGrant"
  | "unlistedAccountGrant"
  | "listRecipientGrants"
  | "unlistedRecipientGrants"
  | "readRecipientGrant"
  | "grantRecipient"
  | "deleteRecipientGrant"
  | "unlistedRecipientGrant"
  | "listPinnedIssuers"
  | "unlistedPinnedIssuers"
  | "readPinnedIssuer"
  | "pinIssuer"
  | "unpinIssuer"
  | "unlistedPinnedIssuer"
  | "readTenant"
  | "updateTenant"
  | "tenantUsage"
  | "unlistedTenant"
  | "unlistedTenancyPath";

export type Route =
  | RouteOf<"public", PublicUseCase, "none">
  | RouteOf<"auth", AuthUseCase>
  | RouteOf<"credentials", CredentialRouteUseCase>
  | RouteOf<"billing", BillingUseCase>
  | RouteOf<"tenancy", TenancyUseCase>;

const OPERATION_ID = "([0-9a-f-]{36})";
const SEGMENT = "([^/]+)";
const TENANT = `^/v1/tenants/${SEGMENT}`;
const path = (source: string) => new RegExp(`${source}$`);

/** The unsigned routes, answered before the signed gate. Health answers every method. */
const PUBLIC: readonly Route[] = [
  { family: "public", method: "ANY", pattern: /^\/healthz$/, useCase: "health", signer: "none" },
  { family: "public", method: "ANY", pattern: /^\/readyz$/, useCase: "readiness", signer: "none" },
  {
    family: "public",
    method: "GET",
    pattern: /^\/__test\/emails$/,
    useCase: "testEmails",
    signer: "none",
  },
  {
    family: "public",
    method: "POST",
    pattern: /^\/v1\/billing\/webhook$/,
    useCase: "billingWebhook",
    signer: "none",
  },
  {
    family: "public",
    method: "GET",
    pattern: /^\/v1\/config$/,
    useCase: "readConfig",
    signer: "none",
  },
  {
    family: "public",
    method: "GET",
    pattern: path(`${TENANT}/directory`),
    useCase: "readDirectory",
    signer: "none",
  },
  {
    // A schema the tenant pinned, as a data OOBI: its raw bytes, unsigned.
    family: "public",
    method: "GET",
    pattern: path(`${TENANT}/oobi/([A-Za-z0-9_-]{44})`),
    useCase: "schemaBytes",
    signer: "none",
  },
  {
    family: "public",
    method: "GET",
    pattern: path(`^/v1/operations/${OPERATION_ID}`),
    useCase: "signupOperationStatus",
    signer: "none",
  },
];

/**
 * The sign-up and recovery routes, signed by the edge the body proposes; the pairing read, signed
 * by its own edge even while pending; and an active edge's own account routes.
 */
const AUTH: readonly Route[] = [
  {
    family: "auth",
    method: "POST",
    pattern: /^\/v1\/auth\/signup$/,
    useCase: "requestSignup",
    signer: "proposed",
  },
  {
    family: "auth",
    method: "POST",
    pattern: /^\/v1\/auth\/verify-email$/,
    useCase: "verifyEmail",
    signer: "proposed",
  },
  {
    family: "auth",
    method: "POST",
    pattern: /^\/v1\/auth\/recovery$/,
    useCase: "requestRecovery",
    signer: "proposed",
  },
  {
    family: "auth",
    method: "POST",
    pattern: /^\/v1\/auth\/recovery\/confirm$/,
    useCase: "confirmRecovery",
    signer: "proposed",
  },
  {
    family: "auth",
    method: "ANY",
    pattern: /^\/v1\/auth\/(?:signup|verify-email|recovery|recovery\/confirm)$/,
    useCase: "unlistedProposed",
    signer: "proposed",
  },
  {
    family: "auth",
    method: "GET",
    pattern: /^\/v1\/edges\/([A-Za-z0-9_-]{44})\/pairing$/,
    useCase: "readPairing",
    signer: "edge-or-pending",
  },
  {
    family: "auth",
    method: "POST",
    pattern: /^\/v1\/auth\/password$/,
    useCase: "changePassword",
    signer: "edge",
  },
  {
    family: "auth",
    method: "GET",
    pattern: /^\/v1\/account$/,
    useCase: "readAccount",
    signer: "edge",
  },
];

/** A service-led account's issuer and verifier routes. */
const CREDENTIALS: readonly Route[] = [
  {
    family: "credentials",
    method: "POST",
    pattern: /^\/v1\/issuer\/credentials$/,
    useCase: "issue",
    signer: "edge",
  },
  {
    family: "credentials",
    method: "GET",
    pattern: /^\/v1\/issuer\/credentials$/,
    useCase: "listIssued",
    signer: "edge",
  },
  {
    family: "credentials",
    method: "POST",
    pattern: path(`^/v1/issuer/credentials/${OPERATION_ID}/revoke`),
    useCase: "revoke",
    signer: "edge",
  },
  {
    family: "credentials",
    method: "GET",
    pattern: path(`^/v1/credential-operations/${OPERATION_ID}`),
    useCase: "credentialOperation",
    signer: "edge",
  },
  {
    family: "credentials",
    method: "POST",
    pattern: /^\/v1\/issuer\/recipients\/discover$/,
    useCase: "discoverRecipient",
    signer: "edge",
  },
  {
    family: "credentials",
    method: "POST",
    pattern: /^\/v1\/verifier\/requests$/,
    useCase: "requestPresentation",
    signer: "edge",
  },
  {
    family: "credentials",
    method: "GET",
    pattern: /^\/v1\/verifier\/requests\/([A-Za-z0-9_.:-]{1,128})$/,
    useCase: "readRequest",
    signer: "edge",
  },
  {
    family: "credentials",
    method: "POST",
    pattern: /^\/v1\/verifier\/verify$/,
    useCase: "verify",
    signer: "edge",
  },
  {
    family: "credentials",
    method: "ANY",
    pattern: /^\/v1\/(?:issuer|credential-operations)\//,
    useCase: "unlistedIssuer",
    signer: "edge",
  },
  {
    family: "credentials",
    method: "ANY",
    pattern: /^\/v1\/verifier\//,
    useCase: "unlistedVerifier",
    signer: "edge",
  },
];

/** An account's billing view, and the hosted checkout and portal it starts. */
const BILLING: readonly Route[] = [
  {
    family: "billing",
    method: "GET",
    pattern: /^\/v1\/billing$/,
    useCase: "readBilling",
    signer: "edge",
  },
  {
    family: "billing",
    method: "POST",
    pattern: /^\/v1\/billing\/checkout$/,
    useCase: "startCheckout",
    signer: "edge",
  },
  {
    family: "billing",
    method: "POST",
    pattern: /^\/v1\/billing\/portal$/,
    useCase: "startPortal",
    signer: "edge",
  },
  {
    family: "billing",
    method: "ANY",
    pattern: /^\/v1\/billing(?:\/checkout|\/portal)?$/,
    useCase: "unlistedBilling",
    signer: "edge",
  },
];

/** The Tenancy API, signed by a tenant's manager; the operator is the operator tenant's. */
const TENANCY: readonly Route[] = [
  tenancy("GET", /^\/v1\/tenants$/, "listTenants"),
  tenancy("POST", /^\/v1\/tenants$/, "registerTenant"),
  tenancy("ANY", /^\/v1\/tenants$/, "unlistedTenants"),
  tenancy("POST", path(`${TENANT}/(accounts)`), "enrollAccount"),
  tenancy("POST", path(`${TENANT}/(rotations)`), "rotateAccount"),
  tenancy("GET", path(`${TENANT}/(accounts|rotations)/${SEGMENT}`), "managedOperation"),
  tenancy("ANY", path(`${TENANT}/(accounts|rotations)(?:/[^/]+)?`), "unlistedOperations"),
  tenancy("GET", path(`${TENANT}/schemas`), "listSchemas"),
  tenancy("POST", path(`${TENANT}/schemas`), "pinSchema"),
  tenancy("ANY", path(`${TENANT}/schemas`), "unlistedSchemas"),
  tenancy("GET", path(`${TENANT}/signup-grants`), "listSignupGrants"),
  tenancy("ANY", path(`${TENANT}/signup-grants`), "unlistedSignupGrants"),
  tenancy("PUT", path(`${TENANT}/signup-grants/${SEGMENT}`), "grantSignup"),
  tenancy("DELETE", path(`${TENANT}/signup-grants/${SEGMENT}`), "deleteSignupGrant"),
  tenancy("ANY", path(`${TENANT}/signup-grants/${SEGMENT}`), "unlistedSignupGrant"),
  tenancy("GET", path(`${TENANT}/account-grants/${SEGMENT}`), "readAccountGrant"),
  tenancy("PUT", path(`${TENANT}/account-grants/${SEGMENT}`), "replaceAccountGrant"),
  tenancy("ANY", path(`${TENANT}/account-grants/${SEGMENT}`), "unlistedAccountGrant"),
  tenancy("GET", path(`${TENANT}/recipient-grants`), "listRecipientGrants"),
  tenancy("ANY", path(`${TENANT}/recipient-grants`), "unlistedRecipientGrants"),
  tenancy("GET", path(`${TENANT}/recipient-grants/${SEGMENT}`), "readRecipientGrant"),
  tenancy("PUT", path(`${TENANT}/recipient-grants/${SEGMENT}`), "grantRecipient"),
  tenancy("DELETE", path(`${TENANT}/recipient-grants/${SEGMENT}`), "deleteRecipientGrant"),
  tenancy("ANY", path(`${TENANT}/recipient-grants/${SEGMENT}`), "unlistedRecipientGrant"),
  tenancy("GET", path(`${TENANT}/issuers`), "listPinnedIssuers"),
  tenancy("ANY", path(`${TENANT}/issuers`), "unlistedPinnedIssuers"),
  tenancy("GET", path(`${TENANT}/issuers/${SEGMENT}`), "readPinnedIssuer"),
  tenancy("PUT", path(`${TENANT}/issuers/${SEGMENT}`), "pinIssuer"),
  tenancy("DELETE", path(`${TENANT}/issuers/${SEGMENT}`), "unpinIssuer"),
  tenancy("ANY", path(`${TENANT}/issuers/${SEGMENT}`), "unlistedPinnedIssuer"),
  tenancy("GET", path(TENANT), "readTenant"),
  tenancy("POST", path(TENANT), "updateTenant"),
  tenancy("GET", path(`${TENANT}/usage`), "tenantUsage"),
  tenancy("ANY", path(`${TENANT}(?:/usage)?`), "unlistedTenant"),
  tenancy("ANY", /^\/v1\/tenants(?:\/|$)/, "unlistedTenancyPath"),
];

/** A Tenancy API route: every one is signed by a manager. */
function tenancy(method: RouteMethod, pattern: RegExp, useCase: TenancyUseCase): Route {
  return { family: "tenancy", method, pattern, useCase, signer: "manager" };
}

/** Every route diddaemon answers, outside its pages and the forwarded KERI prefixes. */
export const ROUTES: readonly Route[] = [
  ...PUBLIC,
  ...AUTH,
  ...CREDENTIALS,
  ...BILLING,
  ...TENANCY,
];

/** A route a request matched, with the parameters its path names. */
export interface RouteMatch {
  route: Route;
  params: string[];
}

/** The first route whose method and pattern match the request; undefined when none does. */
export function findRoute(method: string, path: string): RouteMatch | undefined {
  for (const route of ROUTES) {
    if (route.method !== "ANY" && route.method !== method) continue;
    const match = route.pattern.exec(path);
    if (match) return { route, params: match.slice(1) };
  }
  return undefined;
}

/** The signer a signed request whose path no route lists takes: an active edge. */
export const DEFAULT_SIGNER: Accepts = "edge";

/** Whether `path` is the signed API's. */
export const isApiPath = (path: string) => path.startsWith("/v1/");

/** Whether `path` is under the forwarded KERI prefixes. */
const isKeriPath = (path: string) => path.startsWith("/keri/");

/** Whether `path` is the Tenancy API's. */
const isTenancyPath = (path: string) => path === "/v1/tenants" || path.startsWith("/v1/tenants/");

/** The Tenancy API's methods; it also replaces and deletes grants. */
const TENANCY_METHODS: readonly string[] = ["GET", "POST", "PUT", "DELETE"];
/** The rest of the signed API's methods, and the KERI prefixes'. */
const API_METHODS: readonly string[] = ["GET", "POST"];
/** Pages and assets also answer HEAD. */
const PAGE_METHODS: readonly string[] = ["GET", "HEAD", "POST"];

/** The methods a path answers at all; any other is not found. */
export function allowedMethods(path: string): readonly string[] {
  if (isTenancyPath(path)) return TENANCY_METHODS;
  if (isApiPath(path) || isKeriPath(path)) return API_METHODS;
  return PAGE_METHODS;
}
