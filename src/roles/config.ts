import { publicPath, ROLE_NAMES, type RoleName } from "../core/public-urls.ts";

/** The private schema of a role process's own store: `role_agent`, `role_custody`, `role_registry`. */
export function roleSchema(role: RoleName): string {
  return `role_${role}`;
}

/**
 * The environment setting that holds a role process's own store URL, DIDDAEMON_<ROLE>_DATABASE_URL
 * (`roleDatabaseUrl`, src/runtime/settings.ts). Each role has its own, so no role reaches another's
 * rows.
 */
export function roleDatabaseUrlName(role: RoleName): string {
  return `DIDDAEMON_${role.toUpperCase()}_DATABASE_URL`;
}

/** The variables a role child takes from its supervisor by name. */
const ROLE_ENVIRONMENT = new Set([
  // The process and Deno itself: where it runs, where it caches, which CAs and proxies it uses.
  "PATH",
  "HOME",
  "TMPDIR",
  "LANG",
  "TZ",
  "XDG_CACHE_HOME",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  // What a role process reads (`process.ts`, `config.ts`, keri-ts).
  "KERI_LMDB_MAP_SIZE",
  "PUBLIC_ORIGIN",
  "DIDDAEMON_DATA_DIR",
  "DIDDAEMON_SECRET_FILE",
  "DIDDAEMON_ENV",
  "DIDDAEMON_GATEWAY_INTERNAL_URL",
  "DIDDAEMON_GATEWAY_AID",
  "DIDDAEMON_REGISTRY_SOURCE_CA",
  // Every role's port and public URL: each role reaches the others' loopback and public paths.
  ...ROLE_NAMES.flatMap((role) => [
    `DIDDAEMON_${role.toUpperCase()}_PORT`,
    `DIDDAEMON_${role.toUpperCase()}_URL`,
  ]),
]);

/** The prefixes of the variables a role child takes: Deno's, the locale's, KRAM's and the perf run's. */
const ROLE_ENVIRONMENT_PREFIXES = ["DENO_", "LC_", "DIDDAEMON_KRAM_", "DIDDAEMON_PERF_"];

/**
 * The environment of `role`'s child process, an allow-list: the supervisor's variables a role
 * reads, its own store URL and pinned AID, then `extra`. Nothing else crosses: not the gateway's
 * `DATABASE_URL`, not another role's store URL, not the billing, email or Postgres secrets.
 */
export function roleEnvironment(
  role: RoleName,
  parent: Record<string, string>,
  extra: Record<string, string>,
): Record<string, string> {
  const own = [roleDatabaseUrlName(role), `DIDDAEMON_${role.toUpperCase()}_AID`];
  const allowed = ([name]: [string, string]) =>
    ROLE_ENVIRONMENT.has(name) || own.includes(name) ||
    ROLE_ENVIRONMENT_PREFIXES.some((prefix) => name.startsWith(prefix));
  return { ...Object.fromEntries(Object.entries(parent).filter(allowed)), ...extra };
}

/** The directory of a role process's service identity: `{dataDir}/{role}/identity`. */
export function identityDirectory(dataDir: string, role: RoleName): string {
  return `${dataDir}/${role}/identity`;
}

/**
 * Where the agent role's flows reach the registry role: its loopback listener on `port`, at the
 * path it serves itself. A tenant's registrar is `{this}/{tenant}/registrar`.
 */
export function registryLoopbackUrl(port: number): string {
  return `http://127.0.0.1:${port}${publicPath("registry")}`;
}
