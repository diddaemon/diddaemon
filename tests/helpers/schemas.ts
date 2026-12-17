/**
 * Credential schemas the tests pin. diddaemon knows none: a tenant pins each by SAID, here the
 * fixtures for `default`.
 */
import { Schemer } from "keri-ts/runtime";

/** An ACDC v2 `acm` credential schema (`t`, `rd`, a full attribute section with its own `d`). */
export function acdcSchema(
  title: string,
  attributes: Record<string, unknown>,
  required: string[],
): Schemer {
  return new Schemer({
    sed: {
      $id: "",
      $schema: "https://json-schema.org/draft/2020-12/schema",
      title,
      version: "2.0.0",
      type: "object",
      required: ["v", "t", "d", "i", "rd", "s", "a"],
      properties: {
        v: { type: "string" },
        t: { type: "string", const: "acm" },
        d: { type: "string" },
        u: { type: "string" },
        i: { type: "string" },
        rd: { type: "string" },
        s: { type: "string" },
        a: {
          oneOf: [
            { type: "string" },
            {
              type: "object",
              properties: {
                d: { type: "string" },
                i: { type: "string" },
                dt: { type: "string" },
                ...attributes,
              },
              required: ["d", "i", "dt", ...required],
              additionalProperties: false,
            },
          ],
        },
      },
      additionalProperties: false,
    },
  });
}

/** An address credential: a name and an address. */
export const address = acdcSchema(
  "Address Credential (test)",
  {
    name: { type: "string" },
    mailingAddress: {
      type: "object",
      properties: {
        streetAddress: { type: "string" },
        addressLocality: { type: "string" },
        addressRegion: { type: "string", const: "EX" },
        postalCode: { type: "string" },
      },
      required: ["streetAddress", "addressLocality", "addressRegion", "postalCode"],
      additionalProperties: false,
    },
    memberSince: { type: "string" },
  },
  ["name", "mailingAddress"],
);

export const ADDRESS = address.said!;

/** Address attributes that verify. */
export const ADDRESS_ATTRIBUTES = {
  name: "Alex Holder",
  mailingAddress: {
    streetAddress: "123 Main St",
    addressLocality: "Springfield",
    addressRegion: "EX",
    postalCode: "00101",
  },
};

/** A membership credential, which tests pin after service-led accounts are open. */
export const membership = acdcSchema(
  "Membership Credential (test)",
  { memberName: { type: "string" }, level: { type: "string" } },
  ["memberName"],
);

/** An identity credential: a legal name, a birth date and any home address. */
export const identity = acdcSchema(
  "Identity Credential (test)",
  {
    givenName: { type: "string" },
    familyName: { type: "string" },
    dateOfBirth: { type: "string" },
    homeAddress: {
      type: "object",
      properties: {
        streetAddress: { type: "string" },
        addressLocality: { type: "string" },
        addressRegion: { type: "string" },
        postalCode: { type: "string" },
      },
      required: ["streetAddress", "addressLocality", "addressRegion", "postalCode"],
      additionalProperties: false,
    },
  },
  ["givenName", "familyName", "dateOfBirth", "homeAddress"],
);
