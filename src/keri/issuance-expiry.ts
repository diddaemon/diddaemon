/**
 * What an issuance still waited for when its Grant's exchange deadline passed: the field an issuer
 * reads (`expired_phase`) and the plain words of the operation's reason. keri-ts names the phase it
 * stopped in ({@link ExpiredPhase}); this is the one place that turns it into the API's terms.
 */
import type { ExpiredPhase, IssuancePhase } from "keri-ts/runtime";

/**
 * - `holder_consent`: the holder's consent to the key exchange, on the holder's side
 * - `holder_key_exchange`: the holder's half of the key exchange. Its wallet sends it once the
 *   person accepts the offer, so an offer nobody accepted ends here
 * - `group_approval`: the signatures of the account root's members
 * - `registry_update`: the issuer's own registry update, which it had not made yet
 */
export type ExpiredWait =
  | "holder_consent"
  | "holder_key_exchange"
  | "group_approval"
  | "registry_update";

const WORDS: Readonly<Record<ExpiredWait, string>> = {
  holder_consent: "the holder's consent",
  holder_key_exchange: "the holder's key exchange reply",
  group_approval: "the approval of the group's members",
  registry_update: "the issuer's registry update",
};

const OF_EXPIRED: Readonly<Record<ExpiredPhase, ExpiredWait>> = {
  sign: "group_approval",
  declare: "holder_consent",
  agree: "holder_key_exchange",
  commit: "registry_update",
  confirm: "group_approval",
};

const OF_ACTIVE: Readonly<Record<IssuancePhase, ExpiredWait>> = {
  awaitingGrantSignatures: "group_approval",
  awaitingExchangeConsent: "holder_consent",
  exchangingKeys: "holder_key_exchange",
  peerKeyStatePending: "holder_key_exchange",
  awaitingApproval: "group_approval",
  awaitingAnchor: "registry_update",
  awaitingRoot: "registry_update",
  proving: "registry_update",
  awaitingAdmitConsent: "holder_consent",
};

/** What an issuance in `phase` waits for. */
export const waitOf = (phase: IssuancePhase): ExpiredWait => OF_ACTIVE[phase];

/**
 * What an expired issuance had waited for: the phase keri-ts names, except that it names the key
 * exchange also when a proposal of the group waited for this member's approval, which only `last`,
 * what the issuance waited for at the last look before it expired, tells apart.
 */
export function expiredWait(
  phase: ExpiredPhase | undefined,
  last: ExpiredWait | undefined,
): ExpiredWait | undefined {
  if (last === "group_approval" || phase === undefined) return last;
  return OF_EXPIRED[phase];
}

/** Why an issuance failed once its Grant's exchange deadline passed, and what it waited for. */
export function expiredReason(wait: ExpiredWait | undefined): string {
  const waited = wait === undefined ? "" : ` while it was waiting for ${WORDS[wait]}`;
  return `Issuance expired: the Grant's exchange deadline passed${waited}`;
}
