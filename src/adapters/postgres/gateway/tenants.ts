import type { Schemer } from "keri-ts/runtime";
import type { Capability } from "../../../account-profile.ts";
import type { ControllerEvidence } from "../../../tenancy/evidence.ts";
import type {
  CountedMetric,
  PinnedIssuer,
  RecipientGrant,
  SignupGrant,
  Tenant,
  TenantPatch,
  TenantSchema,
  TenantStore,
} from "../../../core/ports/tenants.ts";
import { parseSchema } from "../../../keri/schemas.ts";
import { TENANT_NAME } from "../../../tenancy/name.ts";
import type { AccountLead } from "../../../account-profile.ts";
import type { Queryable } from "../queryable.ts";

interface SchemaRow {
  said: string;
  name: string;
  raw: Uint8Array;
}

interface GrantRow {
  email: string;
  lead: AccountLead;
  capabilities: Capability[];
  schemas: string[] | null;
  display_name: string | null;
}

/**
 * The tenants, tenant_schemas, signup_grants, recipient_grants, pinned_issuers and tenant_usage
 * tables.
 */
export class PostgresTenantStore implements TenantStore {
  constructor(private readonly sql: Queryable) {}

  async get(name: string): Promise<Tenant | undefined> {
    if (!TENANT_NAME.test(name)) return undefined;
    const [row] = await this.sql<Tenant[]>`SELECT * FROM tenants WHERE name=${name}`;
    return row;
  }

  async list(): Promise<Tenant[]> {
    return await this.sql<Tenant[]>`SELECT * FROM tenants ORDER BY name`;
  }

  async count(): Promise<number> {
    const [row] = await this.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM tenants`;
    return row.n;
  }

  async ensureDefault(operator?: ControllerEvidence): Promise<void> {
    await this.sql`INSERT INTO tenants(name,title,aid,signer_key,inception)
      VALUES('default','diddaemon',
        ${operator?.aid ?? null},${operator?.key ?? null},${operator?.inceptionBase64 ?? null})
      ON CONFLICT(name) DO UPDATE SET aid=EXCLUDED.aid,
        signer_key=EXCLUDED.signer_key, inception=EXCLUDED.inception`;
  }

  async register(input: {
    name: string;
    title: string;
    evidence: ControllerEvidence;
  }): Promise<{ tenant: Tenant; created: boolean } | undefined> {
    const { name, title, evidence } = input;
    const [created] = await this.sql<Tenant[]>`INSERT INTO tenants(name,title,aid,signer_key,
        inception)
      VALUES(${name},${title},${evidence.aid},${evidence.key},${evidence.inceptionBase64})
      ON CONFLICT(name) DO NOTHING RETURNING *`;
    if (created) return { tenant: created, created: true };
    const existing = await this.get(name);
    return existing?.aid === evidence.aid ? { tenant: existing, created: false } : undefined;
  }

  async update(name: string, patch: TenantPatch): Promise<Tenant | undefined> {
    const { evidence, ...columns } = patch;
    const values: Record<string, unknown> = { ...columns };
    if (evidence) {
      values.aid = evidence.aid;
      values.signer_key = evidence.key;
      values.inception = evidence.inceptionBase64;
    }
    const [row] = await this.sql<Tenant[]>`UPDATE tenants SET ${this.sql(values as never)}
      WHERE name=${name} RETURNING *`;
    return row;
  }

  async pin(
    tenant: string,
    name: string,
    schemer: Schemer,
  ): Promise<{ schema: TenantSchema; created: boolean } | undefined> {
    const [created] = await this.sql`INSERT INTO tenant_schemas(tenant,said,name,raw)
      VALUES(${tenant},${schemer.said!},${name},${schemer.raw}) ON CONFLICT DO NOTHING
      RETURNING said`;
    const schema = { said: schemer.said!, name, schemer };
    if (created) return { schema, created: true };
    const [existing] = await this.sql`SELECT 1 FROM tenant_schemas
      WHERE tenant=${tenant} AND said=${schemer.said!} AND name=${name}`;
    return existing ? { schema, created: false } : undefined;
  }

  async schemas(tenant: string): Promise<TenantSchema[]> {
    const rows = await this.sql<SchemaRow[]>`SELECT said, name, raw FROM tenant_schemas
      WHERE tenant=${tenant} ORDER BY pinned_at, name`;
    return rows.map(schemaOf);
  }

  async schema(tenant: string, said: string): Promise<TenantSchema | undefined> {
    const [found] = await this.sql<SchemaRow[]>`SELECT said, name, raw FROM tenant_schemas
      WHERE tenant=${tenant} AND said=${said}`;
    return found && schemaOf(found);
  }

  async pinned(tenant: string, saids: readonly string[]): Promise<string[]> {
    const rows = await this.sql<{ said: string }[]>`SELECT said FROM tenant_schemas
      WHERE tenant=${tenant} AND said = ANY(${saids as string[]})`;
    return rows.map((row) => row.said);
  }

  async signupGrant(tenant: string, email: string): Promise<SignupGrant | undefined> {
    const [found] = await this.sql<GrantRow[]>`SELECT email, lead, capabilities, schemas,
      display_name FROM signup_grants WHERE tenant=${tenant} AND email=${email}`;
    return found && grantOf(found);
  }

  async signupGrants(tenant: string): Promise<SignupGrant[]> {
    const rows = await this.sql<GrantRow[]>`SELECT email, lead, capabilities, schemas,
      display_name FROM signup_grants WHERE tenant=${tenant} ORDER BY email`;
    return rows.map(grantOf);
  }

  async putSignupGrant(tenant: string, grant: SignupGrant): Promise<SignupGrant> {
    const { email, lead, capabilities, schemas, displayName } = grant;
    const [row] = await this.sql<GrantRow[]>`INSERT INTO signup_grants(tenant, email, lead,
        capabilities, schemas, display_name)
      VALUES(${tenant}, ${email}, ${lead}, ${capabilities as Capability[]},
        ${schemas as string[] | null}, ${displayName})
      ON CONFLICT(tenant, email) DO UPDATE SET lead=EXCLUDED.lead,
        capabilities=EXCLUDED.capabilities, schemas=EXCLUDED.schemas,
        display_name=EXCLUDED.display_name
      RETURNING email, lead, capabilities, schemas, display_name`;
    return grantOf(row);
  }

  async deleteSignupGrant(tenant: string, email: string): Promise<boolean> {
    const deleted = await this.sql`DELETE FROM signup_grants
      WHERE tenant=${tenant} AND email=${email} RETURNING email`;
    return deleted.length > 0;
  }

  async recipientGrant(tenant: string, issuerAid: string): Promise<RecipientGrant | undefined> {
    const [row] = await this.sql<RecipientGrant[]>`SELECT issuer_aid AS "issuerAid",
      granted_at AS "grantedAt" FROM recipient_grants
      WHERE tenant=${tenant} AND issuer_aid=${issuerAid}`;
    return row;
  }

  async recipientGrants(tenant: string): Promise<RecipientGrant[]> {
    return [
      ...await this.sql<RecipientGrant[]>`SELECT issuer_aid AS "issuerAid",
        granted_at AS "grantedAt" FROM recipient_grants WHERE tenant=${tenant}
        ORDER BY issuer_aid`,
    ];
  }

  async putRecipientGrant(tenant: string, issuerAid: string): Promise<RecipientGrant> {
    await this.sql`INSERT INTO recipient_grants(tenant, issuer_aid)
      VALUES(${tenant}, ${issuerAid}) ON CONFLICT DO NOTHING`;
    return (await this.recipientGrant(tenant, issuerAid))!;
  }

  async deleteRecipientGrant(tenant: string, issuerAid: string): Promise<boolean> {
    const deleted = await this.sql`DELETE FROM recipient_grants
      WHERE tenant=${tenant} AND issuer_aid=${issuerAid} RETURNING issuer_aid`;
    return deleted.length > 0;
  }

  async pinnedIssuers(tenant: string): Promise<PinnedIssuer[]> {
    return [
      ...await this.sql<PinnedIssuer[]>`SELECT aid, name, oobi, pinned_at AS "pinnedAt"
        FROM pinned_issuers WHERE tenant=${tenant} ORDER BY pinned_at, aid`,
    ];
  }

  async pinIssuer(
    tenant: string,
    issuer: { aid: string; name: string; oobi: string },
  ): Promise<PinnedIssuer> {
    const { aid, name, oobi } = issuer;
    const [row] = await this.sql<PinnedIssuer[]>`INSERT INTO pinned_issuers(tenant, aid, name, oobi)
      VALUES(${tenant}, ${aid}, ${name}, ${oobi})
      ON CONFLICT(tenant, aid) DO UPDATE SET name=EXCLUDED.name, oobi=EXCLUDED.oobi
      RETURNING aid, name, oobi, pinned_at AS "pinnedAt"`;
    return row;
  }

  async unpinIssuer(tenant: string, aid: string): Promise<boolean> {
    const deleted = await this.sql`DELETE FROM pinned_issuers
      WHERE tenant=${tenant} AND aid=${aid} RETURNING aid`;
    return deleted.length > 0;
  }

  async addUsage(
    tenant: string,
    day: string,
    metric: CountedMetric,
    count: number,
  ): Promise<void> {
    await this.sql`INSERT INTO tenant_usage(tenant, day, metric, count)
      VALUES(${tenant}, ${day}::date, ${metric}, ${count})
      ON CONFLICT(tenant, day, metric) DO UPDATE SET count = tenant_usage.count + EXCLUDED.count`;
  }
}

function schemaOf(found: SchemaRow): TenantSchema {
  return { said: found.said, name: found.name, schemer: parseSchema(new Uint8Array(found.raw)) };
}

function grantOf(row: GrantRow): SignupGrant {
  return {
    email: row.email,
    lead: row.lead,
    capabilities: row.capabilities,
    schemas: row.schemas,
    displayName: row.display_name,
  };
}
