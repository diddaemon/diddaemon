import { type AccountProfile, isParticipant, SUPPORTED_CAPABILITIES } from "../account-profile.ts";
import { ProfileRefused } from "../core/errors.ts";
import type { Account } from "../core/ports/accounts.ts";
import type { Stores } from "../core/ports/gateway-stores.ts";

/**
 * Return `profile` when its lead supports each of its capabilities, none repeats, its display name
 * is absent or not blank, and it has one when it issues or verifies; throw {@link ProfileRefused}
 * otherwise.
 */
export function checkProfile(profile: AccountProfile): AccountProfile {
  const { lead, capabilities, displayName } = profile;
  const unsupported = capabilities.filter((c) => !SUPPORTED_CAPABILITIES[lead].includes(c));
  if (unsupported.length > 0) {
    throw new ProfileRefused(`A ${lead}-led account cannot ${unsupported.join(" or ")}.`);
  }
  if (new Set(capabilities).size !== capabilities.length) {
    throw new ProfileRefused("Name each capability once.");
  }
  if (displayName !== null && !displayName.trim()) {
    throw new ProfileRefused("A display name is not blank.");
  }
  if (displayName === null && isParticipant(capabilities)) {
    throw new ProfileRefused("An account that issues or verifies needs a display name.");
  }
  return profile;
}

/** An account's profile, as its own row records it. */
export function profileOf(
  account: Pick<Account, "lead" | "capabilities" | "schemas" | "display_name">,
): AccountProfile {
  return {
    lead: account.lead,
    capabilities: account.capabilities,
    schemas: account.schemas,
    displayName: account.display_name,
  };
}

/**
 * Return `profile` when `tenant` may store it, for an account or a signup grant of `email`; throw
 * {@link ProfileRefused} otherwise. This is the one place that decides it, for a manager's
 * enrollment, a self-service sign-up's account, a signup grant and an account grant alike:
 *
 * - the service can run it ({@link checkProfile});
 * - each schema it names is one the tenant pinned;
 * - when it issues or verifies, no other account of the tenant that issues or verifies shows the
 *   same display name, compared trimmed and case-insensitively (code `display_name_taken`), so one
 *   participant cannot pass for another in the tenant's directory.
 *
 * Called inside the Unit of Work that writes the profile, which this guards against a concurrent
 * write of the same tenant's names until it ends.
 */
export async function checkTenantProfile(
  stores: Pick<Stores, "tenants" | "accounts">,
  tenant: string,
  email: string,
  profile: AccountProfile,
): Promise<AccountProfile> {
  const { capabilities, schemas, displayName } = checkProfile(profile);
  if (schemas) {
    const pinned = await stores.tenants.pinned(tenant, schemas);
    const unpinned = schemas.filter((said) => !pinned.includes(said));
    if (unpinned.length > 0) {
      throw new ProfileRefused(`This tenant has not pinned ${unpinned.join(", ")}.`);
    }
  }
  if (displayName !== null && isParticipant(capabilities)) {
    await stores.accounts.lockDisplayNames(tenant);
    if (await stores.accounts.participantShows(tenant, displayName, email)) {
      throw new ProfileRefused(
        "Another participant of this tenant shows this display name.",
        "display_name_taken",
      );
    }
  }
  return profile;
}

/**
 * Replace the capabilities, schema restriction and display name of the account of `email` in
 * `tenant`, keeping its lead, which never changes; its new profile, or undefined when the tenant
 * has no account of the email. Throws `ProfileRefused` when the tenant may not store the result
 * ({@link checkTenantProfile}). The account's next request is authorized by it. The account row is
 * held until the Unit of Work ends.
 */
export async function replaceGrant(
  stores: Stores,
  tenant: string,
  email: string,
  grant: Omit<AccountProfile, "lead">,
): Promise<AccountProfile | undefined> {
  const account = await stores.accounts.lockGrant(tenant, email);
  if (!account) return undefined;
  const profile = await checkTenantProfile(stores, tenant, email, { ...grant, lead: account.lead });
  await stores.accounts.replaceGrant(account.account, profile);
  return profile;
}
