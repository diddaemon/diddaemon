import { type Habery, pinSchemaBytes, Schemer } from "keri-ts/runtime";

/**
 * Credential schemas are their issuers', not diddaemon's: a tenant pins each by SAID
 * (src/tenancy/schemas.ts), every agent of the tenant pins the tenant's set, and the tenant serves
 * each as a data OOBI. What lives here is generic: parsing schema bytes and pinning them in a
 * keystore.
 */

/**
 * Parse SAIDified JSON Schema bytes the issuer route can check: an ACDC whose attribute section
 * (`a`) is a `oneOf` of its SAID and an object of properties. Throws for anything else.
 */
export function parseSchema(raw: Uint8Array): Schemer {
  const schemer = new Schemer({ raw });
  credentialFields(schemer);
  return schemer;
}

/** The dot paths of the schema's attribute string leaves, without the `d`, `i` and `dt` set. */
export function credentialFields(schemer: Schemer): string[] {
  const attributes = (schemer.sed.properties as {
    a: { oneOf: [unknown, { properties: Record<string, unknown> }] };
  }).a.oneOf[1].properties;
  if (!attributes || typeof attributes !== "object") {
    throw new Error("The schema has no attribute properties");
  }
  return fields(attributes).filter((field) => !["d", "i", "dt"].includes(field));
}

/** The dot paths of a JSON Schema object's string leaves. */
function fields(properties: object, prefix = ""): string[] {
  return Object.entries(properties).flatMap(([key, value]) =>
    value.type === "object" ? fields(value.properties, `${prefix}${key}.`) : [`${prefix}${key}`]
  );
}

/**
 * Pin each of `schemers` that `hby` does not hold yet, so nothing issued, shown or held escrows on
 * a missing schema, and the store's protocol handler serves each at
 * `{agent URL}/{agent AID}/oobi/{said}`.
 */
export function pinSchemers(hby: Habery, schemers: readonly Schemer[]): void {
  for (const schemer of schemers) {
    if (!hby.db.schema.get(schemer.said!)) pinSchemaBytes(hby, schemer.raw);
  }
}
