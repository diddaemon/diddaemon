/**
 * What a role reads of the gateway about its tenants: the tenants that exist, a tenant's
 * service agents, the schemas it pinned and the issuers it pinned. Each is a signed read of the gateway's own rows,
 * answered to the one role that has a use for it and about the one tenant its signature names;
 * no role reads a gateway table.
 */
import { call, type Operation, scoped } from "effection";
import { ALL_TENANTS, type IssuerSource, type ServiceAgentRecord } from "../ports/gateway-reads.ts";
import { readView } from "../ports/unit-of-work.ts";
import type { GatewayDatabase } from "../ports/gateway-stores.ts";
import { type ReportCaller, ReportRefused } from "./reports.ts";

/** Refuse a caller that is not `slots`, or whose signed tenant is not `tenant`. */
function admit(caller: ReportCaller, slots: readonly string[], tenant: string): void {
  if (!slots.includes(caller.slot)) {
    throw new ReportRefused("forbidden", `${caller.slot} does not read this.`);
  }
  if (caller.tenant !== tenant) {
    throw new ReportRefused("forbidden", "The read names another tenant than its signature.");
  }
}

/** The names of every tenant, for the registry role, whose signature names {@link ALL_TENANTS}. */
export function* readTenants(
  services: { db: GatewayDatabase },
  caller: ReportCaller,
): Operation<string[]> {
  admit(caller, ["registry"], ALL_TENANTS);
  return yield* scoped(function* () {
    const q = yield* readView(services.db);
    return (yield* call(() => q.tenants.list())).map((tenant) => tenant.name);
  });
}

/** The service agents of `tenant`'s accounts, for the registry role. */
export function* readServiceAgents(
  services: { db: GatewayDatabase },
  caller: ReportCaller,
  tenant: string,
): Operation<ServiceAgentRecord[]> {
  admit(caller, ["registry"], tenant);
  return yield* scoped(function* () {
    const q = yield* readView(services.db);
    return yield* call(() => q.agents.ofTenant("agent", tenant));
  });
}

/** The issuers `tenant` pinned, by AID and OOBI, for the registry role's observer. */
export function* readPinnedIssuers(
  services: { db: GatewayDatabase },
  caller: ReportCaller,
  tenant: string,
): Operation<IssuerSource[]> {
  admit(caller, ["registry"], tenant);
  return yield* scoped(function* () {
    const q = yield* readView(services.db);
    const pinned = yield* call(() => q.tenants.pinnedIssuers(tenant));
    return pinned.map(({ aid, oobi }) => ({ aid, oobi }));
  });
}

/** The raw bytes of each schema `tenant` pinned, for the agent and custody roles. */
export function* readSchemas(
  services: { db: GatewayDatabase },
  caller: ReportCaller,
  tenant: string,
): Operation<Uint8Array[]> {
  admit(caller, ["agent", "custody"], tenant);
  return yield* scoped(function* () {
    const q = yield* readView(services.db);
    return (yield* call(() => q.tenants.schemas(tenant))).map((schema) => schema.schemer.raw);
  });
}
