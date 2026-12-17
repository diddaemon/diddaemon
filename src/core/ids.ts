/**
 * The identifier patterns every driving adapter and use case checks a value against: one home
 * for each, so a route and the core cannot disagree about what an identifier is.
 */

/**
 * An operation reference: a UUID in its canonical 8-4-4-4-12 hex form. Case-insensitive, as the
 * sign-up, tenancy and billing routes accept it; see {@link isLowercaseUuid} for the routes that
 * take only the lowercase form PostgreSQL writes.
 */
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whether `value` is a UUID ({@link UUID}), in either case. */
export const isUuid = (value: unknown): value is string =>
  typeof value === "string" && UUID.test(value);

/**
 * Whether `value` is a UUID written in lowercase: the form the service hands out for the
 * operations it opens, which the credential routes and the agent's account ids take.
 */
export const isLowercaseUuid = (value: unknown): value is string =>
  isUuid(value) && value === value.toLowerCase();

/** A self-addressing identifier or a non-transferable or transferable AID: 44 base64url characters. */
export const SAID = /^[A-Za-z0-9_-]{44}$/;

/** Whether `value` is a SAID or an AID in qb64 ({@link SAID}). */
export const isSaid = (value: unknown): value is string =>
  typeof value === "string" && SAID.test(value);
