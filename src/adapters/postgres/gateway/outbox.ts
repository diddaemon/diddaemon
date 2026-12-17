import type {
  LeasedNotice,
  LeaseTerms,
  OutboxStore,
  SealedNotice,
} from "../../../core/ports/outbox.ts";
import type { Queryable } from "../queryable.ts";

/** The email_outbox table. A delivery's writes match its lease, so a lapsed one writes nothing. */
export class PostgresOutboxStore implements OutboxStore {
  constructor(private readonly sql: Queryable) {}

  async record(notice: SealedNotice): Promise<void> {
    await this.sql`INSERT INTO email_outbox ${this.sql(notice)}`;
  }

  async recordOnce(notice: SealedNotice): Promise<void> {
    await this.sql`INSERT INTO email_outbox ${
      this.sql(notice)
    } ON CONFLICT(proof_digest) DO NOTHING`;
  }

  async expireLapsed(now: number): Promise<void> {
    await this.sql`UPDATE email_outbox
      SET state='expired',envelope=NULL,lease_id=NULL,lease_until=NULL
      WHERE state IN ('queued','sending') AND expires_at<=${now}`;
  }

  async failExhausted(now: number, maxAttempts: number): Promise<void> {
    await this.sql`UPDATE email_outbox SET state='failed',envelope=NULL,
      last_error='provider-unavailable',lease_id=NULL,lease_until=NULL
      WHERE state='sending' AND attempts>=${maxAttempts} AND lease_until<=${now}`;
  }

  async lease(terms: LeaseTerms): Promise<LeasedNotice | undefined> {
    const { lease, now, until, liveUntil, maxAttempts } = terms;
    const [notice] = await this.sql<LeasedNotice[]>`UPDATE email_outbox e
      SET state='sending',attempts=attempts+1,lease_id=${lease},lease_until=${until}
      WHERE e.id=(SELECT id FROM email_outbox WHERE expires_at>${liveUntil}
        AND attempts<${maxAttempts}
        AND ((state='queued' AND available_at<=${now}) OR (state='sending' AND lease_until<=${now}))
        ORDER BY available_at FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING e.*`;
    return notice;
  }

  async owed(id: string, lease: string, liveUntil: number): Promise<boolean> {
    const [row] = await this
      .sql`SELECT e.id FROM email_outbox e LEFT JOIN accounts a USING(account_id)
      WHERE e.id=${id} AND e.lease_id=${lease} AND e.expires_at>${liveUntil}
      AND ((e.kind='registration' AND EXISTS(SELECT 1 FROM signup_requests r
        WHERE r.id=e.registration_id AND r.token_digest=e.proof_digest AND r.used_operation IS NULL
          AND r.expires_at>${liveUntil}
          AND NOT EXISTS(SELECT 1 FROM profiles p WHERE p.tenant=r.tenant AND p.email=r.email
            AND NOT EXISTS(SELECT 1 FROM operations o WHERE o.account_id=p.account_id
              AND o.kind='enroll' AND o.status='failed'))))
        OR (e.kind='recovery' AND a.status='ready' AND EXISTS(SELECT 1 FROM recovery_proofs p
          WHERE p.digest=e.proof_digest AND p.rotation IS NULL))
        OR (e.kind IN ('password-change','manager-rotation') AND a.status='ready'))`;
    return !!row;
  }

  async expire(id: string, lease: string): Promise<void> {
    await this.sql`UPDATE email_outbox
      SET state='expired',envelope=NULL,lease_id=NULL,lease_until=NULL
      WHERE id=${id} AND lease_id=${lease}`;
  }

  async failInvalid(id: string, lease: string): Promise<void> {
    await this.sql`UPDATE email_outbox SET state='failed',last_error='invalid-envelope',
      envelope=NULL,lease_id=NULL,lease_until=NULL
      WHERE id=${id} AND lease_id=${lease}`;
  }

  async retry(id: string, lease: string, availableAt: number): Promise<void> {
    await this.sql`UPDATE email_outbox SET state='queued',last_error='provider-unavailable',
      available_at=${availableAt},lease_id=NULL,lease_until=NULL
      WHERE id=${id} AND lease_id=${lease}`;
  }

  async giveUp(id: string, lease: string, availableAt: number): Promise<void> {
    await this.sql`UPDATE email_outbox SET state='failed',envelope=NULL,
      last_error='provider-unavailable',available_at=${availableAt},lease_id=NULL,lease_until=NULL
      WHERE id=${id} AND lease_id=${lease}`;
  }

  async accept(id: string, lease: string): Promise<void> {
    await this.sql`UPDATE email_outbox
      SET state='accepted',envelope=NULL,lease_id=NULL,lease_until=NULL,last_error=NULL
      WHERE id=${id} AND lease_id=${lease}`;
  }
}
