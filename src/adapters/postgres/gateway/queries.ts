import type {
  CredentialOperation,
  CredentialQuery,
  DirectoryEntry,
  DirectoryQuery,
  ManagedOperation,
  OperationQuery,
  Pairing,
  PairingQuery,
  PresentationRequest,
  RecipientAccount,
  SignupOperation,
  UsageQuery,
} from "../../../core/ports/queries.ts";
import type { OperationStatus } from "../../../kernel/operations.ts";
import type { IssuedCredential } from "../../../core/ports/queries.ts";
import { USAGE_METRICS, type UsageMetric } from "../../../tenancy/usage.ts";
import { PostgresOperationReads } from "./operations.ts";
import type { AccountLead } from "../../../account-profile.ts";
import type { Queryable } from "../queryable.ts";
import type { AgencyRole } from "../../../core/public-urls.ts";

export class PostgresDirectoryQuery implements DirectoryQuery {
  constructor(private readonly sql: Queryable) {}

  async participants(tenant: string): Promise<DirectoryEntry[]> {
    const rows = await this.sql<DirectoryEntry[]>`
      SELECT a.aid, a.capabilities, p.display_name AS "displayName", r.agent_aid AS "agentAid"
      FROM accounts a JOIN profiles p USING(account_id)
      JOIN operations i ON i.account_id=a.account_id AND i.kind='enroll'
      JOIN role_agents r ON r.account_id=a.account_id AND r.role='agent'
      WHERE a.tenant=${tenant} AND a.capabilities && ARRAY['issue','verify']
        AND a.status='ready' AND i.status='done' ORDER BY a.aid`;
    return rows.map((row) => ({ ...row }));
  }
}

export class PostgresPairingQuery implements PairingQuery {
  constructor(private readonly sql: Queryable) {}

  async ofEdge(edgeAid: string): Promise<Pairing | undefined> {
    const [account] = await this.sql`SELECT a.account_id, a.tenant, a.lead, a.capabilities,
        a.status, a.aid, i.status AS enrollment_status, i.step, i.outcome, i.reason
      FROM edge_associations e JOIN accounts a USING(account_id)
      JOIN operations i ON i.account_id=a.account_id AND i.kind='enroll'
      WHERE e.edge_aid=${edgeAid}`;
    if (!account) return undefined;
    const [rotation] = await this.sql`SELECT status, step, outcome, reason FROM operations
      WHERE account_id=${account.account_id} AND kind='rotate' ORDER BY created_at DESC LIMIT 1`;
    const members = await this.sql`SELECT role, aid, introduction FROM account_members
      WHERE account_id=${account.account_id} ORDER BY position`;
    const agents = await this.sql<{ role: AgencyRole; agent_aid: string }[]>`
      SELECT role, agent_aid FROM role_agents WHERE account_id=${account.account_id}`;
    return {
      account: {
        id: account.account_id,
        tenant: account.tenant,
        lead: account.lead,
        capabilities: account.capabilities,
        status: account.status,
        aid: account.aid,
      },
      enrollment: {
        status: account.enrollment_status,
        step: account.step,
        outcome: account.outcome,
        reason: account.reason,
      },
      rotation: rotation
        ? {
          status: rotation.status,
          step: rotation.step,
          outcome: rotation.outcome,
          reason: rotation.reason,
        }
        : null,
      members: members.map((m) => ({ role: m.role, aid: m.aid, introduction: m.introduction })),
      agents: Object.fromEntries(agents.map((row) => [row.role, row.agent_aid])),
    };
  }
}

export class PostgresOperationQuery extends PostgresOperationReads implements OperationQuery {
  async signup(operationId: string): Promise<SignupOperation | undefined> {
    const [row] = await this.sql<SignupOperation[]>`SELECT r.account_id AS "accountId",
        i.status, i.step, a.lead, i.reason
      FROM signup_requests r LEFT JOIN operations i
        ON i.account_id=r.account_id AND i.kind='enroll'
        LEFT JOIN accounts a ON a.account_id=r.account_id
      WHERE r.operation_id=${operationId}`;
    return row && { ...row };
  }

  async managed(
    tenant: string,
    kind: "enroll" | "rotate",
    id: string,
  ): Promise<ManagedOperation | undefined> {
    const [row] = await this.sql<ManagedOperation[]>`SELECT i.status, i.step, i.reason,
        a.account_id AS "accountId", a.aid, a.lead, p.email,
        i.payload->>'edge_aid' AS "edgeAid", e.status AS "edgeStatus",
        e.agent_authorized_at IS NOT NULL AS "agentAuthorized"
      FROM operations i JOIN accounts a USING(account_id) LEFT JOIN profiles p USING(account_id)
        LEFT JOIN edge_associations e
          ON e.edge_aid=i.payload->>'edge_aid' AND e.account_id=i.account_id
      WHERE i.id=${id} AND i.kind=${kind} AND a.tenant=${tenant}`;
    return row && { ...row };
  }
}

export class PostgresUsageQuery implements UsageQuery {
  constructor(private readonly sql: Queryable) {}

  async month(tenant: string, period: string): Promise<Record<UsageMetric, number>> {
    const rows = await this.sql<{ metric: string; total: string }[]>`
      SELECT metric, sum(count) AS total FROM tenant_usage WHERE tenant=${tenant}
        AND day >= to_date(${period}, 'YYYY-MM')
        AND day < to_date(${period}, 'YYYY-MM') + interval '1 month'
        GROUP BY metric
      UNION ALL
      SELECT i.kind, count(*) FROM operations i JOIN accounts a USING(account_id)
        WHERE a.tenant=${tenant}
        AND (i.created_at AT TIME ZONE 'UTC') >= to_date(${period}, 'YYYY-MM')
        AND (i.created_at AT TIME ZONE 'UTC') < to_date(${period}, 'YYYY-MM') + interval '1 month'
        GROUP BY i.kind`;
    const usage = Object.fromEntries(USAGE_METRICS.map((m) => [m, 0])) as Record<
      UsageMetric,
      number
    >;
    for (const row of rows) usage[row.metric as UsageMetric] = Number(row.total);
    return usage;
  }

  async readyAccounts(tenant: string): Promise<Record<AccountLead, number>> {
    const rows = await this.sql<{ lead: AccountLead; n: number }[]>`SELECT lead,
      count(*)::int AS n FROM accounts WHERE tenant=${tenant} AND status='ready' GROUP BY lead`;
    const counts: Record<AccountLead, number> = { edge: 0, service: 0 };
    for (const row of rows) counts[row.lead] = row.n;
    return counts;
  }

  async agents(tenant: string): Promise<Record<AgencyRole, number>> {
    const rows = await this.sql<{ role: AgencyRole; n: number }[]>`SELECT r.role,
      count(*)::int AS n FROM role_agents r JOIN accounts a USING(account_id)
      WHERE a.tenant=${tenant} GROUP BY r.role`;
    const counts: Record<AgencyRole, number> = { custody: 0, agent: 0 };
    for (const row of rows) counts[row.role] = row.n;
    return counts;
  }
}

export class PostgresCredentialQuery implements CredentialQuery {
  constructor(private readonly sql: Queryable) {}

  async agentAuthorized(account: string): Promise<boolean> {
    const [edge] = await this.sql<{ agent_authorized_at: Date | null }[]>`
      SELECT agent_authorized_at FROM edge_associations
      WHERE account_id=${account} AND status='active'`;
    return !!edge?.agent_authorized_at;
  }

  async recipient(
    tenant: string,
    by: { email: string } | { aid: string },
  ): Promise<RecipientAccount | undefined> {
    const [row] = "email" in by
      ? await this.sql<RecipientAccount[]>`SELECT a.aid, a.status, a.capabilities
        FROM accounts a JOIN profiles p USING(account_id)
        WHERE p.tenant=${tenant} AND p.email=${by.email}`
      : await this.sql<RecipientAccount[]>`SELECT a.aid, a.status, a.capabilities
        FROM accounts a WHERE a.tenant=${tenant} AND (a.aid=${by.aid}
        OR a.account_id=(SELECT account_id FROM edge_associations WHERE edge_aid=${by.aid}))`;
    return row && { aid: row.aid, status: row.status, capabilities: row.capabilities };
  }

  async operation(account: string, id: string): Promise<CredentialOperation | undefined> {
    const [row] = await this.sql<CredentialOperation[]>`SELECT ${this.columns()}
      FROM operations WHERE id=${id} AND kind IN ('issue','revoke') AND account_id=${account}`;
    return row && { ...row };
  }

  async revocationOf(issue: string): Promise<CredentialOperation | undefined> {
    const [row] = await this.sql<CredentialOperation[]>`SELECT ${this.columns()}
      FROM operations WHERE kind='revoke' AND payload->>'issue'=${issue}`;
    return row && { ...row };
  }

  async issued(account: string): Promise<IssuedCredential[]> {
    const rows = await this.sql<
      (IssuedCredential["issue"] & {
        revocation: string | null;
        revocation_status: OperationStatus | null;
        revocation_reason: string | null;
      })[]
    >`SELECT i.id, i.kind, i.status, i.payload, i.step, i.outcome, i.reason, i.created_at,
        r.id AS revocation, r.status AS revocation_status, r.reason AS revocation_reason
      FROM operations i
      LEFT JOIN operations r ON r.kind='revoke' AND r.payload->>'issue'=i.id::text
      WHERE i.kind='issue' AND i.account_id=${account} ORDER BY i.created_at`;
    return rows.map(({ revocation, revocation_status, revocation_reason, ...issue }) => ({
      issue,
      revocation: revocation
        ? { id: revocation, status: revocation_status!, reason: revocation_reason }
        : null,
    }));
  }

  async request(account: string, requestId: string): Promise<PresentationRequest | undefined> {
    const [row] = await this.sql`SELECT i.status AS operation_status, i.payload, i.step, i.outcome,
        i.reason AS failure, v.status, v.reason, v.credential_state, v.credential, v.issuer,
        v.schema, v.attributes, v.grant_said, v.presented
      FROM operations i
      LEFT JOIN verifier_results v ON v.account_id=i.account_id
        AND v.request_id=i.payload->>'request_id'
      WHERE i.kind='request' AND i.account_id=${account}
        AND i.payload->>'request_id'=${requestId}`;
    if (!row) return undefined;
    return {
      status: row.operation_status,
      payload: row.payload,
      step: row.step,
      outcome: row.outcome,
      reason: row.failure,
      verdict: row.status
        ? {
          status: row.status,
          reason: row.reason,
          credentialState: row.credential_state,
          credential: row.credential,
          issuer: row.issuer,
          schema: row.schema,
          attributes: row.attributes,
          grant: row.grant_said,
          presented: row.presented,
        }
        : null,
    };
  }

  /** The columns of an issuance or a revocation its account reads. */
  private columns() {
    return this.sql`id, kind, status, payload, step, outcome, reason, created_at`;
  }
}
