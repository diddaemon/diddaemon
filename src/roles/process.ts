import { call, type Operation, run, scoped, spawn } from "effection";
import postgres from "postgres";
import { PostgresStore } from "../adapters/postgres/migrations.ts";
import { PostgresRoleDatabase } from "../adapters/postgres/role/database.ts";
import { systemClock } from "../core/ports/clock.ts";
import { loadSecrets, roleKey } from "../runtime/secrets.ts";
import { withNodeTermination } from "../runtime/termination.ts";
import { startPerfSampler } from "../runtime/perf.ts";
import { identityDirectory, registryLoopbackUrl, roleSchema } from "./config.ts";
import { type PublicUrls, ROLE_NAMES, type RoleName } from "../core/public-urls.ts";
import {
  gatewayAid,
  gatewayInternalUrl,
  kramWindowsFromEnv,
  observerSourceFromEnv,
  publicUrlsFromEnv,
  roleDatabaseUrl,
  rolePorts,
} from "../runtime/settings.ts";
import { HttpPeerAnnouncements } from "../adapters/http/internal.ts";
import { InternalPeers } from "../core/app/peers.ts";
import { HttpGatewayReads } from "../adapters/http/gateway-reads.ts";
import { HttpGatewayReports } from "../adapters/http/gateway-reports.ts";
import { runServiceAgents } from "./agent.ts";
import { runCustody } from "./custody.ts";
import { useServiceIdentity } from "./identity.ts";
import { keepPeersEstablished } from "./peers.ts";
import { runRegistryNetwork } from "./registry.ts";
import type { GatewayReads } from "../core/ports/gateway-reads.ts";
import type { GatewayReports } from "../core/ports/gateway-reports.ts";
import type { RoleDatabase } from "../core/ports/role-stores.ts";
import type { RoleTenancyOptions } from "../agency/tenancy.ts";
import type { RoleInternal } from "../core/app/internal.ts";
import { RolePins } from "../core/app/role-pins.ts";

/**
 * The connections a role process holds to its own store, sized for the role alone: each Agent's
 * stages open short Units of Work, the report stage one, and the registry role keeps only its pins.
 */
function storeConnections(role: RoleName): number {
  switch (role) {
    case "agent":
    case "custody":
      return 8;
    case "registry":
      return 2;
  }
}

/**
 * What a role process starts with, whatever its role: its own store, `roleDb`, and the signed
 * reports and reads through which it reaches the gateway. It holds no gateway database.
 */
type RoleConfig = RoleTenancyOptions & {
  /** The role's service identity and its gateway peer. */
  internal: RoleInternal;
  /** What the role owes the gateway: its reports, signed with its service AID. */
  reports: GatewayReports;
  /** What the role reads of the gateway, signed with its service AID. */
  gatewayReads: GatewayReads;
  /** The deployment's public URLs, resolved once at startup. */
  urls: PublicUrls;
  /** Where the agent role's flows reach the registry role. */
  registryLoopback: string;
  roleDb: RoleDatabase;
};

/** Start `role` in the caller's scope; what it reports to the perf sampler. */
function* startRole(
  role: RoleName,
  config: RoleConfig,
): Operation<() => Record<string, unknown>> {
  switch (role) {
    case "agent": {
      const tenancy = yield* runServiceAgents({ ...config, registry: config.registryLoopback });
      return tenancy.health;
    }
    case "custody": {
      const tenancy = yield* runCustody(config);
      return tenancy.health;
    }
    case "registry": {
      const network = yield* runRegistryNetwork({
        ...config,
        reads: config.gatewayReads,
        agentUrl: config.urls.roles.agent,
        source: observerSourceFromEnv(config.urls),
      });
      return network.health;
    }
  }
}

/**
 * One KERI role as its own process:
 * `deno run -A --unstable-ffi process.ts <agent|custody|registry>`.
 * The supervisor owns the lifetime pipe on stdin; its EOF means the supervisor is gone.
 */
if (import.meta.main) {
  const role = Deno.args[0] as RoleName;
  if (!ROLE_NAMES.includes(role)) {
    throw new Error("Role must be agent, custody or registry");
  }
  // Every role's port, checked before anything starts: none may overlap.
  const ports = rolePorts();
  await run(() =>
    withNodeTermination(function* (termination) {
      const dataDir = Deno.env.get("DIDDAEMON_DATA_DIR");
      const secretPath = Deno.env.get("DIDDAEMON_SECRET_FILE");
      const origin = Deno.env.get("PUBLIC_ORIGIN");
      if (!dataDir || !secretPath || !origin) {
        throw new Error("Role configuration missing");
      }
      // Everything the role reads from the environment, once, into values.
      const urls = publicUrlsFromEnv(origin);
      const gatewayUrl = gatewayInternalUrl();
      const pinnedGateway = gatewayAid();
      const secrets = yield* call(() => loadSecrets(secretPath));
      // Resolved before any client exists, so a missing setting leaves nothing to close.
      const storeUrl = roleDatabaseUrl(role);
      // The role's own store: its own login, whose search_path is the role's private schema.
      const roleSql = postgres(storeUrl, {
        max: storeConnections(role),
        onnotice: () => {},
        connection: { search_path: roleSchema(role) },
      });
      try {
        yield* spawn(function* () {
          const bytes = new Uint8Array(1);
          try {
            while ((yield* call(() => Deno.stdin.read(bytes))) !== null);
          } catch (error) {
            if (
              !(error instanceof Deno.errors.BadResource ||
                error instanceof Deno.errors.Interrupted)
            ) throw error;
          }
          termination.stop();
        });
        yield* call(() => new PostgresStore(roleSql).migrateRole());
        const roleDb = new PostgresRoleDatabase(roleSql);
        // The scope halts the scan and closes the role before the SQL client ends.
        yield* scoped(function* () {
          const port = ports[role];
          const options = { dataDir, port, publicUrl: urls.roles[role] };
          // The custody and agent processes keep only the key that opens their own agents'
          // keystores.
          const key = roleKey(secrets.vaultKey, role);
          secrets.vaultKey.fill(0);
          try {
            // The role's service AID: it publishes it, and pins the gateway's the same way.
            const identity = yield* useServiceIdentity({
              directory: identityDirectory(dataDir, role),
              key,
              slot: role,
              url: `http://127.0.0.1:${port}`,
            });
            const peers = new InternalPeers({
              specs: [{ slot: "gateway", url: gatewayUrl, aid: pinnedGateway }],
              book: new RolePins(roleDb),
              keys: identity,
              announcements: new HttpPeerAnnouncements(),
              clock: systemClock,
            });
            // The role learns the gateway's AID as the gateway learns each role's, and keeps
            // checking it; until it is pinned the role answers no internal request.
            yield* spawn(() => keepPeersEstablished(peers, ["gateway"]));
            const config: RoleConfig = {
              ...options,
              urls,
              registryLoopback: registryLoopbackUrl(ports.registry),
              roleKey: key,
              roleDb,
              internal: { identity, peers },
              reports: new HttpGatewayReports(gatewayUrl, identity, systemClock),
              gatewayReads: new HttpGatewayReads(gatewayUrl, identity, systemClock),
              kram: kramWindowsFromEnv(),
              clock: systemClock,
            };
            // The agent and custody roles open the Agent of each account with an inbox item, in
            // its tenant's Agency; the registry role runs each tenant's registrar and observer.
            startPerfSampler(role, yield* startRole(role, config));
          } finally {
            key.fill(0);
          }
          console.log(`diddaemon ${role} role listening on ${port}`);
          yield* termination.wait();
        });
      } finally {
        yield* call(async () => await roleSql.end());
        secrets.vaultKey.fill(0);
        Deno.stdin.close();
      }
    })
  );
}
