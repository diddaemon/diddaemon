import { strict as assert } from "node:assert";
import { credentialFields, parseSchema } from "../src/keri/schemas.ts";
import { address } from "./helpers/schemas.ts";

Deno.test("schema bytes parse to their SAID and attribute fields, or not at all", () => {
  const parsed = parseSchema(address.raw);
  assert.equal(parsed.said, address.said);
  assert.deepEqual(credentialFields(parsed), [
    "name",
    "mailingAddress.streetAddress",
    "mailingAddress.addressLocality",
    "mailingAddress.addressRegion",
    "mailingAddress.postalCode",
    "memberSince",
  ]);
  const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
  // Edited after SAIDifying, or with no ACDC attribute section.
  assert.throws(() => parseSchema(encode({ ...address.sed, title: "Edited" })));
  assert.throws(() => parseSchema(encode({ $id: "", type: "object" })));
  assert.throws(() => parseSchema(new TextEncoder().encode("not json")));
});
