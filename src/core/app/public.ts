import { call, type Operation, scoped } from "effection";
import type { Capability } from "../../account-profile.ts";
import type { KramWindows } from "../../keri/kram.ts";
import { agentOobi, rootOobi } from "../public-urls.ts";
import { schemaView } from "../../tenancy/schemas.ts";
import { CallerRefused } from "../errors.ts";
import type { RoleHealth } from "../ports/role-health.ts";
import { readView } from "../ports/unit-of-work.ts";
import type { GatewayDatabase } from "../ports/gateway-stores.ts";
import type { Services } from "./services.ts";

/**
 * A participant of a tenant's directory, with its root's agent OOBI under its own agent, and, for
 * a participant that issues, its root OOBI carrying every end role (`registry_oobi`), which a
 * relying party in another tenant pins.
 */
export interface Participant {
  aid: string;
  name: string;
  capabilities: Capability[];
  oobi: string;
  registry_oobi?: string;
}

/** An issuer the tenant pinned, which its wallets learn from the directory. */
export interface DirectoryIssuer {
  aid: string;
  name: string;
  oobi: string;
}

/** A tenant's public directory. */
export interface Directory {
  participants: Participant[];
  schemas: ReturnType<typeof schemaView>[];
  issuers: DirectoryIssuer[];
  /**
   * The tenant's observer: `GET {observer}/registries/{registry}` answers anyone with the
   * issuer's KEL and the registry's TEL as the observer holds them.
   */
  observer: string;
}

/**
 * The public directory of a tenant a wallet reads: its participants, each ready account of the
 * tenant that issues or verifies, with its display name, capabilities and root OOBI, served by
 * the account's own agent at `{agent URL}/oobi/{root}/agent/{agent AID}` (and, when it issues, its
 * root OOBI `{agent URL}/oobi/{root}` as `registry_oobi`); the schemas the tenant pinned with their
 * attribute fields (dot paths of string leaves) and the tenant's data OOBI serving each; and the
 * issuers the tenant pinned, by AID, name and OOBI; and the tenant's observer, where a wallet reads
 * the registries of the credentials it holds. Refuses an unknown tenant. Unsigned.
 */
export function* readDirectory(
  services: Pick<Services, "db" | "urls">,
  tenantName: string,
): Operation<Directory> {
  const found = yield* scoped(function* () {
    const q = yield* readView(services.db);
    const tenant = yield* call(() => q.tenants.get(tenantName));
    if (!tenant) return undefined;
    const schemas = yield* call(() => q.tenants.schemas(tenant.name));
    const participants = yield* call(() => q.directory.participants(tenant.name));
    const issuers = yield* call(() => q.tenants.pinnedIssuers(tenant.name));
    return { tenant, schemas, participants, issuers };
  });
  if (!found) throw new CallerRefused("unknown_tenant");
  const { urls } = services, tenant = found.tenant.name;
  return {
    participants: found.participants.map((entry) => ({
      aid: entry.aid,
      name: entry.displayName,
      capabilities: entry.capabilities,
      oobi: agentOobi(urls, tenant, entry.aid, entry.agentAid),
      ...(entry.capabilities.includes("issue")
        ? { registry_oobi: rootOobi(urls, tenant, entry.aid, entry.agentAid) }
        : {}),
    })),
    schemas: found.schemas.map((schema) => schemaView(urls.origin, tenant, schema)),
    issuers: found.issuers.map(({ aid, name, oobi }) => ({ aid, name, oobi })),
    observer: `${urls.roles.registry}/${tenant}/observer`,
  };
}

/**
 * The raw bytes of the schema `said` the tenant pinned, which its data OOBI serves; undefined when
 * the tenant pinned none by that SAID. Unsigned.
 */
export function* schemaBytes(
  services: Pick<Services, "db">,
  tenantName: string,
  said: string,
): Operation<Uint8Array | undefined> {
  const schema = yield* scoped(function* () {
    const q = yield* readView(services.db);
    return yield* call(() => q.tenants.schema(tenantName, said));
  });
  return schema?.schemer.raw;
}

/** The public configuration a browser wallet reads. */
export interface PublicConfig {
  /** How long the server agents hold a KRAM exchange open, in milliseconds. */
  exchangeLifetimeMs: number;
}

/**
 * The configuration browser wallets follow: the server agents' KRAM exchange lifetime, which
 * every wallet holds exchanges open for. Undefined on a host that runs no KERI roles. Unsigned.
 */
export function readConfig(kram: KramWindows | undefined): PublicConfig | undefined {
  if (!kram) return undefined;
  return { exchangeLifetimeMs: kram.exchangeLifetimeMs };
}

/** `ok`, or `starting` while a KERI role does not serve yet. */
export type Health = "ok" | "starting";

/**
 * Whether the host serves: the storage engine opens a read view (a failure throws), and, when
 * `roles` is given, every KERI role answers healthy. Unsigned.
 */
export function* health(db: GatewayDatabase, roles?: RoleHealth): Operation<Health> {
  yield* scoped(function* () {
    yield* readView(db);
  });
  if (roles && !(yield* call(() => roles.serving()))) return "starting";
  return "ok";
}
