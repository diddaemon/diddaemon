/**
 * The KERI role processes: the service agents, custody, and the registry role that holds each
 * tenant's registrar and observer (src/roles/registry.ts).
 */
export type RoleName = "agent" | "custody" | "registry";

/** The role processes that run an Agency; also the path segment after `/keri/`. */
export type AgencyRole = Exclude<RoleName, "registry">;

/** Every role, in the order the supervisor starts them. */
export const ROLE_NAMES: readonly RoleName[] = ["agent", "custody", "registry"];

/**
 * The URLs the deployment is reached at, as values a composition root resolves once at startup:
 * the public origin and the public URL of each role. OOBI and agent URLs are KERI data, so the
 * core builds them from this value and reads no environment.
 */
export interface PublicUrls {
  readonly origin: string;
  /** Each role's public URL, without a trailing slash. */
  readonly roles: Readonly<Record<RoleName, string>>;
}

/** Path under which the main app forwards a role, unchanged, when no direct route is configured. */
export function publicPath(role: RoleName): `/keri/${string}` {
  return `/keri/${role}`;
}

/**
 * The public URLs under `origin`. A role in `configured` is served at its own URL, which a
 * deployment may route straight to the role's port; every other role at `${origin}/keri/<role>`.
 */
export function publicUrls(
  origin: string,
  configured: Readonly<Partial<Record<RoleName, string>>> = {},
): PublicUrls {
  const fallback = (role: RoleName) => configured[role] ?? `${origin}${publicPath(role)}`;
  return {
    origin,
    roles: {
      agent: fallback("agent"),
      custody: fallback("custody"),
      registry: fallback("registry"),
    },
  };
}

/** An agent's public URL, the location its endpoint identifier advertises. */
export function agentUrl(urls: PublicUrls, role: RoleName, tenant: string, aid: string): string {
  return `${urls.roles[role]}/${tenant}/${aid}`;
}

/**
 * An agent's own OOBI: its endpoint identifier's KEL, location and `controller` end role, served by
 * that agent at `{agent URL}/oobi/{agent AID}/controller`.
 */
export function controllerOobi(
  urls: PublicUrls,
  role: RoleName,
  tenant: string,
  aid: string,
): string {
  return `${agentUrl(urls, role, tenant, aid)}/oobi/${aid}/controller`;
}

/**
 * A service-led account's public OOBI: its root and the root's `agent` end role naming its agent
 * identifier, served by that agent at `{agent URL}/oobi/{root}/agent/{agent AID}`.
 */
export function agentOobi(urls: PublicUrls, tenant: string, root: string, agent: string): string {
  return `${agentUrl(urls, "agent", tenant, agent)}/oobi/${root}/agent/${agent}`;
}

/**
 * A service-led account root's own OOBI, carrying every end role it published (`agent`,
 * `registrar`) with each endpoint's location, served by its agent at `{agent URL}/oobi/{root}`.
 * A relying party pins an issuer by this OOBI: its observer finds there the registrar the root's
 * signed `registrar` role names, which the agent OOBI does not carry.
 */
export function rootOobi(urls: PublicUrls, tenant: string, root: string, agent: string): string {
  return `${agentUrl(urls, "agent", tenant, agent)}/oobi/${root}`;
}

/**
 * An edge-led account's public OOBI: its root and the root's `mailbox` end role naming its CustodyAgent,
 * served by that agent at `{agent URL}/oobi/{root}/mailbox/{agent AID}`.
 */
export function mailboxOobi(urls: PublicUrls, tenant: string, root: string, agent: string): string {
  return `${agentUrl(urls, "custody", tenant, agent)}/oobi/${root}/mailbox/${agent}`;
}
