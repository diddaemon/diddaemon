import type { Schemer } from "keri-ts/runtime";
import type { AccountProfile } from "../../account-profile.ts";
import type { ControllerEvidence } from "../../tenancy/evidence.ts";

export interface Tenant {
  name: string;
  title: string;
  /** The bound AID, its signing key and the signed inception that bound it; null for an unbound `default`. */
  aid: string | null;
  signer_key: string | null;
  inception: string | null;
  status: "active" | "suspended";
  requests_per_minute: number;
  created_at: Date;
}

/** What the operator may change on a tenant; `evidence` re-binds its AID. */
export interface TenantPatch {
  title?: string;
  status?: Tenant["status"];
  requests_per_minute?: number;
  evidence?: ControllerEvidence;
}

/** A schema a tenant pinned, as its manager, the directory and the issuer route read it. */
export interface TenantSchema {
  said: string;
  name: string;
  schemer: Schemer;
}

/** The profile a tenant's manager grants a self-service sign-up of `email` in advance. */
export interface SignupGrant extends AccountProfile {
  readonly email: string;
}

/** A tenant's grant to an issuer, by its root AID, to discover the tenant's holders by email. */
export interface RecipientGrant {
  readonly issuerAid: string;
  readonly grantedAt: Date;
}

/** An issuer a tenant's relying parties trust: its root AID, its name and the OOBI it resolves. */
export interface PinnedIssuer {
  readonly aid: string;
  readonly name: string;
  readonly oobi: string;
  readonly pinnedAt: Date;
}

/**
 * What a tenant's reads see: the tenant rows, the schemas each pinned, its signup grants, its
 * recipient grants and the issuers it pinned.
 */
export interface TenantReads {
  /** The tenant, or undefined for an unknown or malformed name. */
  get(name: string): Promise<Tenant | undefined>;
  list(): Promise<Tenant[]>;
  count(): Promise<number>;
  /** The tenant's schemas in the order they were pinned. */
  schemas(tenant: string): Promise<TenantSchema[]>;
  /** One schema the tenant pinned, or undefined. */
  schema(tenant: string, said: string): Promise<TenantSchema | undefined>;
  /** Those of `saids` the tenant pinned. */
  pinned(tenant: string, saids: readonly string[]): Promise<string[]>;
  /** The grant for `email` in `tenant`, or undefined. */
  signupGrant(tenant: string, email: string): Promise<SignupGrant | undefined>;
  /** The tenant's grants by email. */
  signupGrants(tenant: string): Promise<SignupGrant[]>;
  /** The tenant's grant to the issuer root `issuerAid`, or undefined. */
  recipientGrant(tenant: string, issuerAid: string): Promise<RecipientGrant | undefined>;
  /** The tenant's recipient grants, by issuer AID. */
  recipientGrants(tenant: string): Promise<RecipientGrant[]>;
  /** The issuers the tenant pinned, in the order it pinned them. */
  pinnedIssuers(tenant: string): Promise<PinnedIssuer[]>;
}

/**
 * The tenants, their pinned schemas, their signup and recipient grants, the issuers they pinned and
 * their request counts.
 */
export interface TenantStore extends TenantReads {
  /** Make `default` exist and be bound to the operator's AID, or to none without one. */
  ensureDefault(operator?: ControllerEvidence): Promise<void>;
  /**
   * Register a tenant bound to the evidence's AID. The same name and AID again answers the
   * tenant as it is, not created; the name bound to another AID answers undefined.
   */
  register(input: {
    name: string;
    title: string;
    evidence: ControllerEvidence;
  }): Promise<{ tenant: Tenant; created: boolean } | undefined>;
  /** Apply a non-empty patch; undefined for an unknown tenant. */
  update(name: string, patch: TenantPatch): Promise<Tenant | undefined>;
  /**
   * Pin `schemer` in `tenant` under `name`. The same SAID and name again answers it as it is, not
   * created; the name pinned to another SAID, or the SAID under another name, answers undefined.
   */
  pin(
    tenant: string,
    name: string,
    schemer: Schemer,
  ): Promise<{ schema: TenantSchema; created: boolean } | undefined>;
  /** Store `grant` for its email in `tenant`, replacing any grant it had. */
  putSignupGrant(tenant: string, grant: SignupGrant): Promise<SignupGrant>;
  /** Remove the grant for `email` in `tenant`; whether there was one. */
  deleteSignupGrant(tenant: string, email: string): Promise<boolean>;
  /**
   * Let the issuer root `issuerAid` find the tenant's holders by email. A grant it has already is
   * kept as it is, with the time it was first granted.
   */
  putRecipientGrant(tenant: string, issuerAid: string): Promise<RecipientGrant>;
  /** Remove the tenant's grant to `issuerAid`; whether there was one. */
  deleteRecipientGrant(tenant: string, issuerAid: string): Promise<boolean>;
  /**
   * Pin the issuer `aid` in the tenant under `name`, resolved from `oobi`. Pinning it again
   * replaces its name and OOBI and keeps the time it was first pinned.
   */
  pinIssuer(
    tenant: string,
    issuer: { aid: string; name: string; oobi: string },
  ): Promise<PinnedIssuer>;
  /** Remove the tenant's pin of the issuer `aid`; whether there was one. */
  unpinIssuer(tenant: string, aid: string): Promise<boolean>;
  /**
   * Add `count` to the tenant's total of `metric` for the UTC day `day` (`YYYY-MM-DD`): admitted
   * requests, or re-checks of presented bytes. The other metrics are the operations themselves.
   */
  addUsage(tenant: string, day: string, metric: CountedMetric, count: number): Promise<void>;
}

/** The usage metrics counted as they happen, not read from the operations. */
export type CountedMetric = "requests" | "verify";
