import type { Schemer } from "keri-ts/runtime";
import type {
  CountedMetric,
  PinnedIssuer,
  RecipientGrant,
  SignupGrant,
  Tenant,
  TenantPatch,
  TenantSchema,
  TenantStore,
} from "../../../src/core/ports/tenants.ts";
import { parseSchema } from "../../../src/keri/schemas.ts";
import type { ControllerEvidence } from "../../../src/tenancy/evidence.ts";
import { TENANT_NAME } from "../../../src/tenancy/name.ts";
import { key, type MemoryState, type SchemaRecord } from "./state.ts";

export class MemoryTenantStore implements TenantStore {
  constructor(private readonly state: MemoryState) {}

  get(name: string): Promise<Tenant | undefined> {
    if (!TENANT_NAME.test(name)) return Promise.resolve(undefined);
    return Promise.resolve(this.state.tenants.get(name));
  }

  list(): Promise<Tenant[]> {
    const tenants = [...this.state.tenants.values()];
    return Promise.resolve(tenants.sort((a, b) => a.name < b.name ? -1 : 1));
  }

  count(): Promise<number> {
    return Promise.resolve(this.state.tenants.size);
  }

  ensureDefault(operator?: ControllerEvidence): Promise<void> {
    const existing = this.state.tenants.get("default");
    this.state.tenants.set("default", {
      name: "default",
      title: existing?.title ?? "diddaemon",
      status: existing?.status ?? "active",
      requests_per_minute: existing?.requests_per_minute ?? 1_000_000,
      created_at: existing?.created_at ?? new Date(),
      aid: operator?.aid ?? null,
      signer_key: operator?.key ?? null,
      inception: operator?.inceptionBase64 ?? null,
    });
    return Promise.resolve();
  }

  register(input: {
    name: string;
    title: string;
    evidence: ControllerEvidence;
  }): Promise<{ tenant: Tenant; created: boolean } | undefined> {
    const { name, title, evidence } = input;
    const existing = this.state.tenants.get(name);
    if (existing) {
      const same = existing.aid === evidence.aid;
      return Promise.resolve(same ? { tenant: existing, created: false } : undefined);
    }
    const tenant: Tenant = {
      name,
      title,
      aid: evidence.aid,
      signer_key: evidence.key,
      inception: evidence.inceptionBase64,
      status: "active",
      requests_per_minute: 1_000_000,
      created_at: new Date(),
    };
    this.state.tenants.set(name, tenant);
    return Promise.resolve({ tenant, created: true });
  }

  update(name: string, patch: TenantPatch): Promise<Tenant | undefined> {
    const existing = this.state.tenants.get(name);
    if (!existing) return Promise.resolve(undefined);
    const { evidence, ...columns } = patch;
    const updated: Tenant = { ...existing, ...columns };
    if (evidence) {
      updated.aid = evidence.aid;
      updated.signer_key = evidence.key;
      updated.inception = evidence.inceptionBase64;
    }
    this.state.tenants.set(name, updated);
    return Promise.resolve(updated);
  }

  pin(
    tenant: string,
    name: string,
    schemer: Schemer,
  ): Promise<{ schema: TenantSchema; created: boolean } | undefined> {
    const said = schemer.said!;
    const schema = { said, name, schemer };
    const ofTenant = this.state.schemas.filter((s) => s.tenant === tenant);
    const clash = ofTenant.find((s) => s.said === said || s.name === name);
    if (!clash) {
      this.state.schemas.push({ tenant, said, name, raw: schemer.raw.slice() });
      return Promise.resolve({ schema, created: true });
    }
    const same = clash.said === said && clash.name === name;
    return Promise.resolve(same ? { schema, created: false } : undefined);
  }

  schemas(tenant: string): Promise<TenantSchema[]> {
    const pinned = this.state.schemas.filter((s) => s.tenant === tenant);
    return Promise.resolve(pinned.map(schemaOf));
  }

  schema(tenant: string, said: string): Promise<TenantSchema | undefined> {
    const found = this.state.schemas.find((s) => s.tenant === tenant && s.said === said);
    return Promise.resolve(found && schemaOf(found));
  }

  pinned(tenant: string, saids: readonly string[]): Promise<string[]> {
    const pinned = this.state.schemas.filter((s) => s.tenant === tenant && saids.includes(s.said));
    return Promise.resolve(pinned.map((s) => s.said));
  }

  signupGrant(tenant: string, email: string): Promise<SignupGrant | undefined> {
    const found = this.state.grants.get(key(tenant, email));
    return Promise.resolve(found && grantOf(found));
  }

  signupGrants(tenant: string): Promise<SignupGrant[]> {
    const grants = [...this.state.grants.values()].filter((g) => g.tenant === tenant);
    grants.sort((a, b) => a.email < b.email ? -1 : 1);
    return Promise.resolve(grants.map(grantOf));
  }

  putSignupGrant(tenant: string, grant: SignupGrant): Promise<SignupGrant> {
    if (!this.state.tenants.has(tenant)) {
      return Promise.reject(new Error(`No tenant ${tenant} for a signup grant`));
    }
    this.state.grants.set(key(tenant, grant.email), { ...grantOf(grant), tenant });
    return Promise.resolve(grantOf(grant));
  }

  deleteSignupGrant(tenant: string, email: string): Promise<boolean> {
    return Promise.resolve(this.state.grants.delete(key(tenant, email)));
  }

  recipientGrant(tenant: string, issuerAid: string): Promise<RecipientGrant | undefined> {
    const found = this.state.recipientGrants.get(key(tenant, issuerAid));
    return Promise.resolve(found && recipientGrantOf(found));
  }

  recipientGrants(tenant: string): Promise<RecipientGrant[]> {
    const grants = [...this.state.recipientGrants.values()].filter((g) => g.tenant === tenant);
    grants.sort((a, b) => a.issuerAid < b.issuerAid ? -1 : 1);
    return Promise.resolve(grants.map(recipientGrantOf));
  }

  putRecipientGrant(tenant: string, issuerAid: string): Promise<RecipientGrant> {
    if (!this.state.tenants.has(tenant)) {
      return Promise.reject(new Error(`No tenant ${tenant} for a recipient grant`));
    }
    const at = key(tenant, issuerAid);
    const grant = this.state.recipientGrants.get(at) ??
      { tenant, issuerAid, grantedAt: new Date() };
    this.state.recipientGrants.set(at, grant);
    return Promise.resolve(recipientGrantOf(grant));
  }

  deleteRecipientGrant(tenant: string, issuerAid: string): Promise<boolean> {
    return Promise.resolve(this.state.recipientGrants.delete(key(tenant, issuerAid)));
  }

  pinnedIssuers(tenant: string): Promise<PinnedIssuer[]> {
    const pinned = this.state.pinnedIssuers.filter((p) => p.tenant === tenant);
    return Promise.resolve(pinned.map(pinnedIssuerOf));
  }

  pinIssuer(
    tenant: string,
    issuer: { aid: string; name: string; oobi: string },
  ): Promise<PinnedIssuer> {
    if (!this.state.tenants.has(tenant)) {
      return Promise.reject(new Error(`No tenant ${tenant} for a pinned issuer`));
    }
    const at = this.state.pinnedIssuers.findIndex((p) =>
      p.tenant === tenant && p.aid === issuer.aid
    );
    const pinnedAt = at < 0 ? new Date() : this.state.pinnedIssuers[at].pinnedAt;
    const pinned = { tenant, ...issuer, pinnedAt };
    if (at < 0) this.state.pinnedIssuers.push(pinned);
    else this.state.pinnedIssuers[at] = pinned;
    return Promise.resolve(pinnedIssuerOf(pinned));
  }

  unpinIssuer(tenant: string, aid: string): Promise<boolean> {
    const before = this.state.pinnedIssuers.length;
    this.state.pinnedIssuers = this.state.pinnedIssuers.filter((p) =>
      p.tenant !== tenant || p.aid !== aid
    );
    return Promise.resolve(this.state.pinnedIssuers.length < before);
  }

  addUsage(tenant: string, day: string, metric: CountedMetric, count: number): Promise<void> {
    const at = key(tenant, day, metric);
    this.state.usage.set(at, (this.state.usage.get(at) ?? 0) + count);
    return Promise.resolve();
  }
}

function schemaOf(record: SchemaRecord): TenantSchema {
  return { said: record.said, name: record.name, schemer: parseSchema(record.raw) };
}

function grantOf(grant: SignupGrant): SignupGrant {
  return {
    email: grant.email,
    lead: grant.lead,
    capabilities: [...grant.capabilities],
    schemas: grant.schemas && [...grant.schemas],
    displayName: grant.displayName,
  };
}

function recipientGrantOf(grant: RecipientGrant): RecipientGrant {
  return { issuerAid: grant.issuerAid, grantedAt: new Date(grant.grantedAt) };
}

function pinnedIssuerOf(pinned: PinnedIssuer): PinnedIssuer {
  return {
    aid: pinned.aid,
    name: pinned.name,
    oobi: pinned.oobi,
    pinnedAt: new Date(pinned.pinnedAt),
  };
}
