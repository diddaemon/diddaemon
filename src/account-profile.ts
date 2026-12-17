/**
 * The member that leads an account's group: an `edge` or a `service`, never custody. The
 * account's profile names it; the member list, the stores and the wallet's client all read it.
 */
export type AccountLead = "edge" | "service";

/**
 * What an account may do with credentials: hold them, issue them, or ask for and verify their
 * presentation.
 */
export type Capability = typeof CAPABILITIES[number];

/** Every capability, in the order the service lists them. */
export const CAPABILITIES = ["hold", "issue", "verify"] as const;

/**
 * Everything the service decides about an account: the member that leads its group, what it may
 * do with credentials, the only pinned schemas (by SAID) it uses (null: every schema its tenant
 * pinned) and the name it shows other participants (null: none).
 */
export interface AccountProfile {
  readonly lead: AccountLead;
  readonly capabilities: readonly Capability[];
  readonly schemas: readonly string[] | null;
  readonly displayName: string | null;
}

/**
 * The capabilities each lead's runtime implements. A profile outside this is refused: an edge-led
 * account holds, a service-led account issues and verifies.
 */
export const SUPPORTED_CAPABILITIES: Readonly<Record<AccountLead, readonly Capability[]>> = {
  edge: ["hold"],
  service: ["issue", "verify"],
};

/**
 * Whether an account with `capabilities` is a participant of its tenant: it issues or verifies,
 * so it shows a display name and is listed in the tenant's directory.
 */
export function isParticipant(capabilities: readonly Capability[]): boolean {
  return capabilities.some((c) => c === "issue" || c === "verify");
}

/** The profile of a self-service signup nothing else names: an edge-led holder. */
export const DEFAULT_SIGNUP_PROFILE: AccountProfile = Object.freeze({
  lead: "edge",
  capabilities: Object.freeze(["hold"] as const),
  schemas: null,
  displayName: null,
});
