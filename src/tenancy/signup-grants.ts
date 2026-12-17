import { type AccountProfile, DEFAULT_SIGNUP_PROFILE } from "../account-profile.ts";
import type { SignupGrant, TenantReads } from "../core/ports/tenants.ts";
import { checkTenantProfile } from "./profiles.ts";
import type { Stores } from "../core/ports/gateway-stores.ts";

/**
 * Grant `profile` to self-service sign-ups of `email` in `tenant`, replacing any grant it had.
 * Throws `ProfileRefused` when the tenant may not store it ({@link checkTenantProfile}).
 *
 * A grant is read only when a sign-up's email proof creates the account ({@link signupProfile}),
 * and copied onto it; it is never consumed, so a released and repeated sign-up gets the same
 * profile. After that the account's own row is the authority.
 */
export async function putSignupGrant(
  stores: Pick<Stores, "tenants" | "accounts">,
  tenant: string,
  email: string,
  profile: AccountProfile,
): Promise<SignupGrant> {
  const checked = await checkTenantProfile(stores, tenant, email, profile);
  return await stores.tenants.putSignupGrant(tenant, { ...checked, email });
}

/**
 * The profile a new account of `email` in `tenant` enrolls with: its tenant's signup grant for
 * the email, or else the default. Read in the Unit of Work that creates the account, so a grant
 * changed after the sign-up was requested takes effect.
 */
export async function signupProfile(
  tenants: TenantReads,
  tenant: string,
  email: string,
): Promise<AccountProfile> {
  return (await tenants.signupGrant(tenant, email)) ?? DEFAULT_SIGNUP_PROFILE;
}
