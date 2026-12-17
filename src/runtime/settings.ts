import { type PublicUrls, publicUrls, ROLE_NAMES, type RoleName } from "../core/public-urls.ts";
import { type KramWindows, SERVER_KRAM, validateKramWindows } from "../keri/kram.ts";
import type { ObserverSource } from "../roles/registry.ts";
import { roleDatabaseUrlName } from "../roles/config.ts";

/**
 * What the composition roots read from the environment, once at startup, into values: the roles'
 * ports, store URLs and pinned AIDs, the gateway's internal URL, the public URLs and the KRAM
 * windows. Nothing below a root reads `Deno.env`; the roots hand these values down.
 */

const defaultPorts: Record<RoleName, number> = { agent: 8101, custody: 8102, registry: 8100 };

/** Loopback port of a role: DIDDAEMON_<ROLE>_PORT, else its default. */
export function rolePort(role: RoleName): number {
  const name = `DIDDAEMON_${role.toUpperCase()}_PORT`;
  const port = Number(Deno.env.get(name) ?? defaultPorts[role]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Invalid ${name}`);
  return port;
}

/** Every role process's loopback port: one port per role. */
export interface RolePorts {
  agent: number;
  registry: number;
  custody: number;
}

/**
 * The loopback port of every role process, from DIDDAEMON_<ROLE>_PORT. Refuses ports that
 * overlap: two role processes on one port would leave one of them unable to listen, or answering
 * for the other.
 */
export function rolePorts(): RolePorts {
  const ports: RolePorts = {
    agent: rolePort("agent"),
    registry: rolePort("registry"),
    custody: rolePort("custody"),
  };
  const all = [ports.agent, ports.registry, ports.custody];
  if (new Set(all).size !== all.length) {
    throw new Error(
      `Role ports overlap: agent ${ports.agent}, registry ${ports.registry}, ` +
        `custody ${ports.custody} (DIDDAEMON_*_PORT)`,
    );
  }
  return ports;
}

/**
 * The connection URL of a role process's own store, with the login that owns its schema only:
 * DIDDAEMON_<ROLE>_DATABASE_URL. Each role has its own, so no role reaches another's rows.
 */
export function roleDatabaseUrl(role: RoleName): string {
  const name = roleDatabaseUrlName(role);
  const url = Deno.env.get(name);
  if (!url) throw new Error(`${name} is required`);
  return url;
}

const AID_PATTERN = /^[A-Za-z0-9_-]{44}$/;

function configuredAid(name: string): string | undefined {
  const value = Deno.env.get(name);
  if (value === undefined || value === "") return undefined;
  if (!AID_PATTERN.test(value)) throw new Error(`Invalid ${name}`);
  return value;
}

/**
 * The AID an operator pinned for a role process ahead of the first start: DIDDAEMON_<ROLE>_AID.
 * Absent, the first AID the role's OOBI resolves to is pinned.
 */
export function roleAid(role: RoleName): string | undefined {
  return configuredAid(`DIDDAEMON_${role.toUpperCase()}_AID`);
}

/** The AID an operator pinned for the gateway, in DIDDAEMON_GATEWAY_AID; each role reads it. */
export function gatewayAid(): string | undefined {
  return configuredAid("DIDDAEMON_GATEWAY_AID");
}

/**
 * The URL the roles reach the gateway's internal surface at: DIDDAEMON_GATEWAY_INTERNAL_URL, which
 * the gateway's supervisor sets for the role processes it starts. Its origin is what the gateway's
 * signed destination names.
 */
export function gatewayInternalUrl(): string {
  const configured = Deno.env.get("DIDDAEMON_GATEWAY_INTERNAL_URL");
  if (!configured) throw new Error("DIDDAEMON_GATEWAY_INTERNAL_URL is required");
  const url = new URL(configured);
  if (
    !["http:", "https:"].includes(url.protocol) || url.search || url.hash || url.pathname !== "/"
  ) {
    throw new Error("Invalid DIDDAEMON_GATEWAY_INTERNAL_URL");
  }
  return url.origin;
}

/**
 * The public URLs of the deployment under `origin`: a role's DIDDAEMON_<ROLE>_URL when set, else
 * `${origin}/keri/<role>`. The role listener serves its URL's path itself, so a deployment may
 * route it straight to the role's port.
 */
export function publicUrlsFromEnv(origin: string): PublicUrls {
  const configured: Partial<Record<RoleName, string>> = {};
  for (const role of ROLE_NAMES) {
    const name = `DIDDAEMON_${role.toUpperCase()}_URL`;
    const value = Deno.env.get(name);
    if (!value) continue;
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.search || url.hash) {
      throw new Error(`Invalid ${name}`);
    }
    configured[role] = value.replace(/\/+$/, "");
  }
  return publicUrls(origin, configured);
}

/**
 * Where each tenant's observer pulls its registrar: the registry role's public URL
 * (`urls.roles.registry`), which keri-ts's observer accepts only over HTTPS, trusting the CA at
 * DIDDAEMON_REGISTRY_SOURCE_CA (an absolute path) when set and the system's otherwise. Undefined
 * when that URL is not HTTPS (a plain-HTTP development origin): then no observer pulls.
 */
export function observerSourceFromEnv(urls: PublicUrls): ObserverSource | undefined {
  const url = urls.roles.registry;
  if (new URL(url).protocol !== "https:") return undefined;
  const caFile = Deno.env.get("DIDDAEMON_REGISTRY_SOURCE_CA");
  if (caFile !== undefined && !caFile.startsWith("/")) {
    throw new Error("Invalid DIDDAEMON_REGISTRY_SOURCE_CA: an absolute path is required");
  }
  return { url, caFile };
}

const kramSettings: Record<keyof KramWindows, string> = {
  clockDriftMs: "DIDDAEMON_KRAM_CLOCK_DRIFT_MS",
  singleKeyLagMs: "DIDDAEMON_KRAM_SINGLE_KEY_LAG_MS",
  multiKeyLagMs: "DIDDAEMON_KRAM_MULTI_KEY_LAG_MS",
  exchangeLifetimeMs: "DIDDAEMON_KRAM_EXCHANGE_LIFETIME_MS",
  retentionMs: "DIDDAEMON_KRAM_RETENTION_MS",
};

/**
 * The server agents' KRAM windows (src/keri/kram.ts `SERVER_KRAM`), each overridden by its
 * DIDDAEMON_KRAM_*_MS setting, in milliseconds. Every custody and service agent runs KRAM
 * with them. An invalid or inconsistent setting stops the role from starting.
 */
export function kramWindowsFromEnv(): KramWindows {
  const windows = { ...SERVER_KRAM };
  for (const [key, name] of Object.entries(kramSettings) as [keyof KramWindows, string][]) {
    const raw = Deno.env.get(name);
    if (raw === undefined) continue;
    if (!/^\d+$/.test(raw)) throw new Error(`Invalid ${name}`);
    windows[key] = Number(raw);
  }
  try {
    return validateKramWindows(windows);
  } catch (error) {
    throw new Error(`Invalid DIDDAEMON_KRAM_* settings: ${(error as Error).message}`);
  }
}
