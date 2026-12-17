import type { AccountProfile } from "../../../src/account-profile.ts";
import type {
  Account,
  AccountStore,
  EdgeStanding,
  EnrolledEmail,
  KeyHolder,
  PublicEdge,
} from "../../../src/core/ports/accounts.ts";
import { RegistrationRejected } from "../../../src/core/errors.ts";
import type { AccountRow, EdgeRecord, MemoryState } from "./state.ts";
import type { AccountLead } from "../../../src/account-profile.ts";
import type { StoredMember } from "../../../src/kernel/members.ts";

/** What a foreign key of the baseline schema refuses; its unique keys raise typed core errors. */
class Violation extends Error {
  override name = "Violation";
}

/**
 * The account aggregate over the memory engine's tables. A single writer excludes every guard, so
 * the locks are no-ops; the unique indexes of the baseline schema are checked by hand.
 */
export class MemoryAccountStore implements AccountStore {
  constructor(private readonly state: MemoryState) {}

  byId(account: string): Promise<Account | undefined> {
    return Promise.resolve(this.#joined(account));
  }

  byEmail(tenant: string, email: string): Promise<Account | undefined> {
    const found = [...this.state.profiles].find(([, p]) =>
      p.tenant === tenant && p.email === email
    );
    return Promise.resolve(found && this.#joined(found[0]));
  }

  edge(edgeAid: string): Promise<EdgeStanding | undefined> {
    const edge = this.#edge(edgeAid);
    const account = edge && this.#joined(edge.account_id);
    if (!edge || !account) return Promise.resolve(undefined);
    const { removal_head: _removed, agent_authorized: _authorized, ...fields } = edge;
    const usable = edge.status === "active" && account.status === "ready";
    return Promise.resolve({
      association: { ...fields, tenant: account.tenant },
      account: usable ? { ...account, edge_aid: edge.edge_aid } : undefined,
    });
  }

  keyRevoked(fingerprint: string): Promise<boolean> {
    return Promise.resolve(
      this.state.edges.some((e) => e.key_fingerprint === fingerprint && e.status === "revoked"),
    );
  }

  lead(account: string): Promise<AccountLead | undefined> {
    return Promise.resolve(this.state.accounts.get(account)?.lead);
  }

  head(account: string): Promise<string | null> {
    return Promise.resolve(this.state.accounts.get(account)?.head ?? null);
  }

  members(account: string): Promise<StoredMember[]> {
    return Promise.resolve((this.state.members.get(account) ?? []).map((m) => ({ ...m })));
  }

  unauthorizedEdges(account: string): Promise<string[]> {
    return Promise.resolve(
      this.state.edges
        .filter((e) => e.account_id === account && e.status !== "revoked" && !e.agent_authorized)
        .map((e) => e.edge_aid),
    );
  }

  /** A single writer already excludes every other profile write. */
  lockDisplayNames(_tenant: string): Promise<void> {
    return Promise.resolve();
  }

  participantShows(tenant: string, displayName: string, exceptEmail: string): Promise<boolean> {
    const shown = displayName.trim().toLowerCase();
    const taken = [...this.state.profiles].some(([id, p]) =>
      p.tenant === tenant && p.email !== exceptEmail &&
      this.#account(id).capabilities.some((c) => c === "issue" || c === "verify") &&
      p.display_name?.trim().toLowerCase() === shown
    );
    return Promise.resolve(taken);
  }

  enrollmentOf(tenant: string, email: string): Promise<EnrolledEmail | undefined> {
    return this.lockEmail(tenant, email);
  }

  lockEmail(tenant: string, email: string): Promise<EnrolledEmail | undefined> {
    const found = [...this.state.profiles].find(([, p]) =>
      p.tenant === tenant && p.email === email
    );
    if (!found) return Promise.resolve(undefined);
    const enroll = this.state.operations.find((i) =>
      i.account_id === found[0] && i.kind === "enroll"
    );
    return Promise.resolve({ account: found[0], enrollment: enroll?.status ?? null });
  }

  releaseEnrollment(account: string): Promise<void> {
    this.state.edges = this.state.edges.filter((e) =>
      !(e.account_id === account && e.status === "pending")
    );
    this.state.profiles.delete(account);
    return Promise.resolve();
  }

  keyHolder(fingerprint: string): Promise<KeyHolder | undefined> {
    const held = this.state.edges.find((e) => e.key_fingerprint === fingerprint);
    return Promise.resolve(held && { account: held.account_id, status: held.status });
  }

  create(input: {
    id: string;
    tenant: string;
    email: string;
    profile: AccountProfile;
    edge: PublicEdge;
  }): Promise<void> {
    const { id, tenant, email, profile, edge } = input;
    if (this.#holds(tenant, email)) throw new RegistrationRejected("account_exists");
    this.#guardEdge(edge);
    this.state.profiles.set(id, { tenant, email, display_name: profile.displayName });
    this.state.accounts.set(id, {
      account_id: id,
      tenant,
      status: "pending",
      lead: profile.lead,
      capabilities: [...profile.capabilities],
      schemas: profile.schemas && [...profile.schemas],
      aid: null,
      head: null,
    });
    this.#addPending(id, edge);
    return Promise.resolve();
  }

  lockForRotation(account: string): Promise<string | undefined> {
    return Promise.resolve(this.state.accounts.get(account)?.status);
  }

  pendEdge(account: string, edge: PublicEdge): Promise<void> {
    this.state.edges = this.state.edges.filter((e) =>
      !(e.account_id === account && e.status === "pending" && e.edge_aid !== edge.aid)
    );
    const known = this.state.edges.some((e) => e.key_fingerprint === edge.keyFingerprint);
    if (!known) this.#addPending(account, edge);
    return Promise.resolve();
  }

  lockGrant(
    tenant: string,
    email: string,
  ): Promise<{ account: string; lead: AccountLead } | undefined> {
    const found = [...this.state.profiles].find(([, p]) =>
      p.tenant === tenant && p.email === email
    );
    return Promise.resolve(found && { account: found[0], lead: this.#account(found[0]).lead });
  }

  replaceGrant(account: string, profile: AccountProfile): Promise<void> {
    this.state.accounts.set(account, {
      ...this.#account(account),
      capabilities: [...profile.capabilities],
      schemas: profile.schemas && [...profile.schemas],
    });
    const held = this.state.profiles.get(account);
    if (held) this.state.profiles.set(account, { ...held, display_name: profile.displayName });
    return Promise.resolve();
  }

  assignRoot(account: string, root: string, members: StoredMember[]): Promise<void> {
    this.state.accounts.set(account, { ...this.#account(account), aid: root });
    this.state.members.set(account, members.map((m) => ({ ...m })));
    return Promise.resolve();
  }

  introduceCustodian(account: string, introduction: string): Promise<void> {
    for (const member of this.state.members.get(account) ?? []) {
      if (member.role === "custodian") member.introduction = introduction;
    }
    return Promise.resolve();
  }

  activate(account: string, head: string, edgeAid: string): Promise<void> {
    this.state.accounts.set(account, { ...this.#account(account), status: "ready", head });
    for (const e of this.state.edges) {
      if (e.account_id === account && e.edge_aid === edgeAid) {
        e.status = "active";
        e.activation_head = head;
      }
    }
    return Promise.resolve();
  }

  rotateEdge(account: string, head: string, edgeAid: string): Promise<void> {
    this.state.accounts.set(account, { ...this.#account(account), head });
    for (const e of this.state.edges) {
      if (e.account_id !== account) continue;
      if (e.status === "active" && e.edge_aid !== edgeAid) {
        e.status = "revoked";
        e.removal_head = head;
      }
    }
    for (const e of this.state.edges) {
      if (e.account_id === account && e.edge_aid === edgeAid) {
        e.status = "active";
        e.activation_head = head;
      }
    }
    for (const member of this.state.members.get(account) ?? []) {
      if (member.role === "edge") member.aid = edgeAid;
    }
    return Promise.resolve();
  }

  recordAgentAuthorized(account: string, edges: readonly string[]): Promise<string[]> {
    const recorded: string[] = [];
    for (const e of this.state.edges) {
      const ours = e.account_id === account && e.status !== "revoked" && !e.agent_authorized;
      if (!ours || !edges.includes(e.edge_aid)) continue;
      e.agent_authorized = true;
      recorded.push(e.edge_aid);
    }
    return Promise.resolve(recorded);
  }

  #edge(edgeAid: string): EdgeRecord | undefined {
    return this.state.edges.find((e) => e.edge_aid === edgeAid);
  }

  /** The account with its profile, as the join of the two tables reads it. */
  #joined(id: string): Account | undefined {
    const account = this.state.accounts.get(id), profile = this.state.profiles.get(id);
    if (!account || !profile) return undefined;
    return { ...account, email: profile.email, display_name: profile.display_name };
  }

  #account(id: string): AccountRow {
    const held = this.state.accounts.get(id);
    if (!held) throw new Violation(`No account ${id}`);
    return held;
  }

  /** Whether a profile of the tenant holds the email. */
  #holds(tenant: string, email: string): boolean {
    return [...this.state.profiles.values()].some((p) => p.tenant === tenant && p.email === email);
  }

  /** The edge key and AID are unique across the host. */
  #guardEdge(edge: PublicEdge) {
    const taken = this.state.edges.some((e) =>
      e.edge_aid === edge.aid || e.key_fingerprint === edge.keyFingerprint
    );
    if (taken) throw new RegistrationRejected("edge_taken");
  }

  #addPending(account: string, edge: PublicEdge) {
    this.state.edges.push({
      edge_aid: edge.aid,
      account_id: account,
      public_key: edge.key,
      key_fingerprint: edge.keyFingerprint,
      inception: edge.inceptionBase64,
      status: "pending",
      activation_head: null,
      removal_head: null,
      agent_authorized: false,
    });
  }
}
