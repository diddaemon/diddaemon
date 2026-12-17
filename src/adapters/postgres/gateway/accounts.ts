import type { Capability } from "../../../account-profile.ts";
import type { AccountProfile } from "../../../account-profile.ts";
import type {
  Account,
  AccountStore,
  EdgeAssociation,
  EdgeStanding,
  EnrolledEmail,
  KeyHolder,
  PublicEdge,
} from "../../../core/ports/accounts.ts";
import type { OperationStatus } from "../../../kernel/operations.ts";
import { violatedUnique } from "../unique.ts";
import {
  type RegistrationCode,
  RegistrationRejected,
  RotationRefused,
} from "../../../core/errors.ts";
import type { AccountLead } from "../../../account-profile.ts";
import type { Queryable } from "../queryable.ts";
import type { StoredMember } from "../../../kernel/members.ts";

/** The unique keys of an edge association: its AID and its key, each unique on the host. */
const EDGE_UNIQUES: ReadonlySet<string> = new Set([
  "edge_associations_pkey",
  "edge_associations_key_fingerprint_key",
]);

/** The enrollment each unique key of a new account refuses when another enrollment took it. */
const ENROLLMENT_UNIQUES: Readonly<Record<string, RegistrationCode>> = {
  profiles_tenant_email_key: "account_exists",
  edge_associations_pkey: "edge_taken",
  edge_associations_key_fingerprint_key: "edge_taken",
};

/** The account aggregate's tables: accounts, profiles, edge_associations, account_members. */
export class PostgresAccountStore implements AccountStore {
  constructor(private readonly sql: Queryable) {}

  async byId(account: string): Promise<Account | undefined> {
    const [row] = await this.sql<Account[]>`SELECT a.*,p.email,p.display_name FROM accounts a
      JOIN profiles p USING(account_id) WHERE a.account_id=${account}`;
    return row && { ...row };
  }

  async byEmail(tenant: string, email: string): Promise<Account | undefined> {
    const [row] = await this.sql<Account[]>`SELECT a.*,p.email,p.display_name FROM accounts a
      JOIN profiles p USING(account_id) WHERE p.tenant=${tenant} AND p.email=${email}`;
    return row && { ...row };
  }

  async edge(edgeAid: string): Promise<EdgeStanding | undefined> {
    const [row] = await this.sql<(EdgeAssociation & { account: Account | null })[]>`
      SELECT e.*,a.tenant,
        CASE WHEN e.status='active' AND a.status='ready' THEN
          (SELECT to_jsonb(r) FROM (SELECT a.*,p.email,p.display_name,e.edge_aid) r)
        END AS account
      FROM edge_associations e JOIN accounts a USING(account_id)
        JOIN profiles p USING(account_id)
      WHERE e.edge_aid=${edgeAid}`;
    if (!row) return undefined;
    const { account, ...association } = row;
    return { association, account: account ?? undefined };
  }

  async keyRevoked(fingerprint: string): Promise<boolean> {
    const [row] = await this.sql`SELECT 1 FROM edge_associations
      WHERE key_fingerprint=${fingerprint} AND status='revoked'`;
    return !!row;
  }

  async lead(account: string): Promise<AccountLead | undefined> {
    const [row] = await this.sql<{ lead: AccountLead }[]>`SELECT lead FROM accounts
      WHERE account_id=${account}`;
    return row?.lead;
  }

  async head(account: string): Promise<string | null> {
    const [row] = await this.sql<{ head: string | null }[]>`SELECT head FROM accounts
      WHERE account_id=${account}`;
    return row?.head ?? null;
  }

  async members(account: string): Promise<StoredMember[]> {
    const rows = await this.sql<StoredMember[]>`SELECT role, aid, introduction
      FROM account_members WHERE account_id=${account} ORDER BY position`;
    return rows.map(({ role, aid, introduction }) => ({ role, aid, introduction }));
  }

  async unauthorizedEdges(account: string): Promise<string[]> {
    const rows = await this.sql<{ edge_aid: string }[]>`SELECT edge_aid FROM edge_associations
      WHERE account_id=${account} AND status<>'revoked' AND agent_authorized_at IS NULL`;
    return rows.map((row) => row.edge_aid);
  }

  async lockDisplayNames(tenant: string): Promise<void> {
    await this.sql`SELECT pg_advisory_xact_lock(hashtext(${`display-names:${tenant}`}))`;
  }

  async participantShows(
    tenant: string,
    displayName: string,
    exceptEmail: string,
  ): Promise<boolean> {
    const [taken] = await this.sql`SELECT 1 FROM accounts a JOIN profiles p USING(account_id)
      WHERE p.tenant=${tenant} AND p.email<>${exceptEmail}
        AND a.capabilities && ARRAY['issue','verify']
        AND lower(btrim(p.display_name))=lower(btrim(${displayName}))`;
    return !!taken;
  }

  async enrollmentOf(tenant: string, email: string): Promise<EnrolledEmail | undefined> {
    const [taken] = await this.sql<{ account_id: string; status: OperationStatus | null }[]>`
      SELECT p.account_id, i.status FROM profiles p
      LEFT JOIN operations i ON i.account_id=p.account_id AND i.kind='enroll'
      WHERE p.tenant=${tenant} AND p.email=${email}`;
    return taken && { account: taken.account_id, enrollment: taken.status };
  }

  async lockEmail(tenant: string, email: string): Promise<EnrolledEmail | undefined> {
    const [taken] = await this.sql<{ account_id: string; status: OperationStatus | null }[]>`
      SELECT p.account_id, i.status FROM profiles p
      LEFT JOIN operations i ON i.account_id=p.account_id AND i.kind='enroll'
      WHERE p.tenant=${tenant} AND p.email=${email} FOR UPDATE OF p`;
    return taken && { account: taken.account_id, enrollment: taken.status };
  }

  async releaseEnrollment(account: string): Promise<void> {
    await this.sql`DELETE FROM edge_associations
      WHERE account_id=${account} AND status='pending'`;
    await this.sql`DELETE FROM profiles WHERE account_id=${account}`;
  }

  async keyHolder(fingerprint: string): Promise<KeyHolder | undefined> {
    const [row] = await this.sql<{ account_id: string; status: KeyHolder["status"] }[]>`
      SELECT account_id, status FROM edge_associations WHERE key_fingerprint=${fingerprint}`;
    return row && { account: row.account_id, status: row.status };
  }

  async create(input: {
    id: string;
    tenant: string;
    email: string;
    profile: AccountProfile;
    edge: PublicEdge;
  }): Promise<void> {
    const { id, tenant, email, profile, edge } = input;
    const { lead, capabilities, schemas, displayName } = profile;
    try {
      await this.sql`INSERT INTO accounts(account_id,lead,capabilities,schemas,tenant)
        VALUES(${id},${lead},${capabilities as string[]},${schemas as string[] | null},
          ${tenant})`;
      await this.sql`INSERT INTO profiles(account_id,tenant,email,display_name)
        VALUES(${id},${tenant},${email},${displayName})`;
      await this.sql`INSERT INTO edge_associations(edge_aid,account_id,public_key,
        key_fingerprint,inception,status) VALUES(${edge.aid},${id},${edge.key},
        ${edge.keyFingerprint},${edge.inceptionBase64},'pending')`;
    } catch (error) {
      const code = ENROLLMENT_UNIQUES[violatedUnique(error) ?? ""];
      if (code) throw new RegistrationRejected(code);
      throw error;
    }
  }

  async lockForRotation(account: string): Promise<string | undefined> {
    const [row] = await this.sql<{ status: string }[]>`SELECT status
      FROM accounts WHERE account_id=${account} FOR UPDATE`;
    return row?.status;
  }

  async pendEdge(account: string, edge: PublicEdge): Promise<void> {
    await this.sql`DELETE FROM edge_associations
      WHERE account_id=${account} AND status='pending' AND edge_aid<>${edge.aid}`;
    const [known] = await this.sql`SELECT 1 FROM edge_associations
      WHERE key_fingerprint=${edge.keyFingerprint}`;
    if (known) return;
    try {
      await this.sql`INSERT INTO edge_associations(edge_aid,account_id,public_key,
        key_fingerprint,inception,status) VALUES(${edge.aid},${account},${edge.key},
        ${edge.keyFingerprint},${edge.inceptionBase64},'pending')`;
    } catch (error) {
      if (EDGE_UNIQUES.has(violatedUnique(error) ?? "")) throw new RotationRefused("edge_taken");
      throw error;
    }
  }

  async lockGrant(
    tenant: string,
    email: string,
  ): Promise<{ account: string; lead: AccountLead } | undefined> {
    const [row] = await this.sql<{ account_id: string; lead: AccountLead }[]>`
      SELECT a.account_id, a.lead FROM accounts a JOIN profiles p USING(account_id)
      WHERE p.tenant=${tenant} AND p.email=${email} FOR UPDATE OF a`;
    return row && { account: row.account_id, lead: row.lead };
  }

  async replaceGrant(account: string, profile: AccountProfile): Promise<void> {
    await this.sql`UPDATE accounts SET capabilities=${profile.capabilities as Capability[]},
      schemas=${profile.schemas as string[] | null} WHERE account_id=${account}`;
    await this.sql`UPDATE profiles SET display_name=${profile.displayName}
      WHERE account_id=${account}`;
  }

  async assignRoot(account: string, root: string, members: StoredMember[]): Promise<void> {
    await this.sql`UPDATE accounts SET aid=${root} WHERE account_id=${account}`;
    await this.sql`DELETE FROM account_members WHERE account_id=${account}`;
    const rows = members.map((m, position) => ({
      account_id: account,
      position,
      role: m.role,
      aid: m.aid,
      introduction: m.introduction,
    }));
    await this.sql`INSERT INTO account_members ${this.sql(rows)}`;
  }

  async introduceCustodian(account: string, introduction: string): Promise<void> {
    await this.sql`UPDATE account_members SET introduction=${introduction}
      WHERE account_id=${account} AND role='custodian'`;
  }

  async activate(account: string, head: string, edgeAid: string): Promise<void> {
    await this.sql`UPDATE accounts SET status='ready', head=${head}
      WHERE account_id=${account}`;
    await this.sql`UPDATE edge_associations SET status='active', activation_head=${head}
      WHERE account_id=${account} AND edge_aid=${edgeAid}`;
  }

  async rotateEdge(account: string, head: string, edgeAid: string): Promise<void> {
    await this.sql`UPDATE accounts SET head=${head} WHERE account_id=${account}`;
    await this.sql`UPDATE edge_associations SET status='revoked', removal_head=${head}
      WHERE account_id=${account} AND status='active' AND edge_aid<>${edgeAid}`;
    await this.sql`UPDATE edge_associations SET status='active', activation_head=${head}
      WHERE account_id=${account} AND edge_aid=${edgeAid}`;
    await this.sql`UPDATE account_members SET aid=${edgeAid}
      WHERE account_id=${account} AND role='edge'`;
    // The revoked edge's pending billing portals end with it, in this same Unit of Work.
    await this.sql`UPDATE billing_portals SET state='expired',envelope=NULL
      WHERE account_id=${account} AND state IN ('queued','ready')`;
  }

  async recordAgentAuthorized(account: string, edges: readonly string[]): Promise<string[]> {
    if (edges.length === 0) return [];
    const rows = await this.sql<{ edge_aid: string }[]>`UPDATE edge_associations
      SET agent_authorized_at=now()
      WHERE account_id=${account} AND status<>'revoked' AND edge_aid IN ${this.sql([...edges])}
        AND agent_authorized_at IS NULL
      RETURNING edge_aid`;
    return rows.map((row) => row.edge_aid);
  }
}
