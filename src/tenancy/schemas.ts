import type { TenantSchema } from "../core/ports/tenants.ts";
import { credentialFields } from "../keri/schemas.ts";

/**
 * What the manager and the directory see of a pinned schema: its title, the attribute fields a
 * form asks for, and the tenant's data OOBI that serves its bytes.
 */
export function schemaView(origin: string, tenant: string, schema: TenantSchema) {
  return {
    said: schema.said,
    name: schema.name,
    title: schema.schemer.sed.title as string,
    fields: credentialFields(schema.schemer),
    oobi: schemaOobi(origin, tenant, schema.said),
  };
}

/** The unsigned route serving a pinned schema's bytes: a data OOBI, its last segment the SAID. */
export function schemaOobi(origin: string, tenant: string, said: string): string {
  return `${origin}/v1/tenants/${tenant}/oobi/${said}`;
}
