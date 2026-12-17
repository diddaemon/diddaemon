import type { AccountProfile, Capability } from "../../account-profile.ts";
import type { StoredMember } from "../../kernel/members.ts";
import type { AccountLead } from "../../account-profile.ts";

/** An edge's public evidence, as the account aggregate stores it. */
export interface PublicEdge {
  aid: string;
  key: string;
  keyFingerprint: string;
  inceptionBase64: string;
}

/** An account row with its profile: its own lead, capabilities, schemas and display name. */
export interface Account {
  account_id: string;
  /** The tenant the account belongs to, for life. */
  tenant: string;
  email: string;
  status: string;
  lead: AccountLead;
  capabilities: Capability[];
  schemas: string[] | null;
  display_name: string | null;
  aid: string | null;
  head: string | null;
  edge_aid?: string;
}

/** One edge's association with an account. */
export interface EdgeAssociation {
  edge_aid: string;
  account_id: string;
  public_key: string;
  key_fingerprint: string;
  inception: string;
  status: "pending" | "active" | "revoked";
  activation_head: string | null;
  /** The tenant of the edge's account. */
  tenant: string;
}

/** An account of an email, and its enrollment's state, as an enrollment finds it. */
export interface EnrolledEmail {
  account: string;
  /**
   * The enrollment's status (`OperationStatus`, src/kernel/operations.ts, named here as literals so the
   * browser bundle that reads account profiles does not import the kernel); null when it has none.
   */
  enrollment: "open" | "done" | "failed" | null;
}

/**
 * An edge's association, with its account's tenant, and, while the edge is active and its account
 * ready, that account with the edge.
 */
export interface EdgeStanding {
  association: EdgeAssociation;
  account: Account | undefined;
}

/** Who holds an edge key, and how. */
export interface KeyHolder {
  account: string;
  status: EdgeAssociation["status"];
}

/** What reads see of the account aggregate. */
export interface AccountReads {
  /** The account `account`, with its profile. */
  byId(account: string): Promise<Account | undefined>;
  /** The account of `email` in `tenant`, with its profile. */
  byEmail(tenant: string, email: string): Promise<Account | undefined>;
  /** The account of `email` in `tenant` and its enrollment's state, without holding it. */
  enrollmentOf(tenant: string, email: string): Promise<EnrolledEmail | undefined>;
  /** An edge's association and the account it stands for, in one read. */
  edge(edgeAid: string): Promise<EdgeStanding | undefined>;
  /** Whether the key with `fingerprint` was an edge and was revoked. */
  keyRevoked(fingerprint: string): Promise<boolean>;
  /** An account's lead. */
  lead(account: string): Promise<AccountLead | undefined>;
  /** The root's last establishment event the account recorded. */
  head(account: string): Promise<string | null>;
  /** The root's members in key order. */
  members(account: string): Promise<StoredMember[]>;
  /** The account's edges, not revoked, not yet recorded as authorizing its agent. */
  unauthorizedEdges(account: string): Promise<string[]>;
}

/**
 * The account aggregate: accounts, their profiles, edge associations and members. Every write of
 * an account goes through it, inside the Unit of Work of the use case that makes it.
 */
export interface AccountStore extends AccountReads {
  /**
   * Hold the tenant's participant display names until this Unit of Work ends, so a concurrent
   * profile write of the same tenant cannot take a name this one checked as free.
   */
  lockDisplayNames(tenant: string): Promise<void>;
  /**
   * Whether an account of `tenant` other than `email`'s that issues or verifies shows
   * `displayName`, compared trimmed and case-insensitively.
   */
  participantShows(tenant: string, displayName: string, exceptEmail: string): Promise<boolean>;

  /** The account of `email` in `tenant` and its enrollment's state, held until the end. */
  lockEmail(tenant: string, email: string): Promise<EnrolledEmail | undefined>;
  /** Delete a failed enrollment's profile and pending edge association: the email is free. */
  releaseEnrollment(account: string): Promise<void>;
  /** Who holds the edge key with `fingerprint`, if anyone. */
  keyHolder(fingerprint: string): Promise<KeyHolder | undefined>;
  /** Create a pending account with its profile and pending edge association. */
  create(input: {
    id: string;
    tenant: string;
    email: string;
    profile: AccountProfile;
    edge: PublicEdge;
  }): Promise<void>;

  /** The account's status, held against other rotations and billing until the end. */
  lockForRotation(account: string): Promise<string | undefined>;
  /**
   * Make `edge` the account's one pending edge: drop any other pending one, and add it unless
   * its key is already the account's pending edge.
   */
  pendEdge(account: string, edge: PublicEdge): Promise<void>;

  /** The account of `email` in `tenant` and its lead, held until the end. */
  lockGrant(
    tenant: string,
    email: string,
  ): Promise<{ account: string; lead: AccountLead } | undefined>;
  /** Replace the account's capabilities, schema restriction and display name. */
  replaceGrant(account: string, profile: AccountProfile): Promise<void>;

  /** Record the root an enrollment computed and its members in key order. */
  assignRoot(account: string, root: string, members: StoredMember[]): Promise<void>;
  /** Replace the custodian member's introduction. */
  introduceCustodian(account: string, introduction: string): Promise<void>;
  /** Mark the account ready at `head` with `edgeAid` its active edge. */
  activate(account: string, head: string, edgeAid: string): Promise<void>;
  /**
   * Move the account's root to `head` with `edgeAid` its edge: revoke the other active edges with
   * `head` as their removal head, and activate the new one. This is the only place an edge is
   * revoked: it also expires the account's queued and ready billing portals, in the same Unit of
   * Work, so a portal started by a revoked edge is never published afterwards. A Stripe URL
   * already handed out cannot be recalled and stays valid at Stripe until it lapses.
   */
  rotateEdge(account: string, head: string, edgeAid: string): Promise<void>;
  /**
   * Record that each of `edges` that is one of the account's edges, not revoked, authorized its
   * account's agent; the edges it newly recorded. Another account's edge, or one already
   * recorded, writes nothing.
   */
  recordAgentAuthorized(account: string, edges: readonly string[]): Promise<string[]>;
}
