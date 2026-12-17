/** Apply only the fixed V1 email-to-KDF canonicalization profile. */
export function canonicalizeEdgeEmail(email: string): string {
  if (typeof email !== "string") throw new TypeError("email must be a string");
  const canonical = email.replace(/^[\t ]+|[\t ]+$/g, "").toLowerCase();
  if (
    canonical.length === 0 || [...canonical].some((character) => {
      const code = character.charCodeAt(0);
      return code > 0x7f || code <= 0x20 || code === 0x7f;
    })
  ) {
    throw new Error("email must be nonempty ASCII without internal whitespace or controls");
  }
  return canonical;
}

/** Apply the application's existing contact-address syntax and size policy. */
export function validateAccountEmail(email: string): string {
  const canonical = canonicalizeEdgeEmail(email);
  if (canonical.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(canonical)) {
    throw new Error("email must be a valid contact address of at most 254 characters");
  }
  return canonical;
}
