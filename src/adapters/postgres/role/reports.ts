import type {
  NewReport,
  ReportStore,
  StoredReport,
  UnsentReports,
} from "../../../core/ports/reports.ts";
import type { Queryable } from "../queryable.ts";

interface ReportRow {
  subject: string;
  account_id: string;
  seq: string;
  body: unknown;
  terminal: boolean;
  sent_seq: string;
  attempts: number;
  not_before: Date | null;
  written_at: Date;
}

function report(row: ReportRow): StoredReport {
  return {
    subject: row.subject,
    account: row.account_id,
    seq: Number(row.seq),
    body: row.body,
    terminal: row.terminal,
    sentSeq: Number(row.sent_seq),
    attempts: row.attempts,
    notBefore: row.not_before,
    writtenAt: row.written_at,
  };
}

/** The role schema's reports table. */
export class PostgresReportStore implements ReportStore {
  constructor(private readonly sql: Queryable) {}

  async put(r: NewReport, writtenAt: Date): Promise<{ seq: number; written: boolean }> {
    const [row] = await this.sql<{ seq: string }[]>`
      INSERT INTO reports(subject, account_id, body, terminal, written_at)
      VALUES(${r.subject}, ${r.account}, ${this.sql.json(r.body as never)}, ${r.terminal},
        ${writtenAt})
      ON CONFLICT (subject) DO UPDATE SET account_id = excluded.account_id,
        body = excluded.body, terminal = excluded.terminal, seq = nextval('report_seq'),
        attempts = 0, not_before = NULL,
        written_at = CASE WHEN reports.seq > reports.sent_seq THEN reports.written_at
          ELSE excluded.written_at END
        WHERE NOT reports.terminal
      RETURNING seq`;
    if (row) return { seq: Number(row.seq), written: true };
    const [held] = await this.sql<{ seq: string }[]>`SELECT seq FROM reports
      WHERE subject = ${r.subject}`;
    return { seq: Number(held.seq), written: false };
  }

  async get(subject: string): Promise<StoredReport | undefined> {
    const [row] = await this.sql<ReportRow[]>`SELECT * FROM reports WHERE subject = ${subject}`;
    return row && report(row);
  }

  async pending(now: Date): Promise<StoredReport[]> {
    // An account's rows go in order: none is due while an earlier unsent row of the account waits
    // out its backoff.
    const rows = await this.sql<ReportRow[]>`SELECT r.* FROM reports r WHERE r.seq > r.sent_seq
      AND (r.not_before IS NULL OR r.not_before <= ${now})
      AND NOT EXISTS (SELECT 1 FROM reports h WHERE h.account_id = r.account_id
        AND h.seq < r.seq AND h.seq > h.sent_seq AND h.not_before > ${now})
      ORDER BY r.seq`;
    return rows.map(report);
  }

  async unsent(): Promise<UnsentReports | undefined> {
    const [row] = await this.sql<{ subject: string; written_at: Date; count: number }[]>`
      SELECT subject, written_at, count(*) OVER ()::int AS count FROM reports
      WHERE seq > sent_seq ORDER BY written_at, seq LIMIT 1`;
    return row && {
      count: row.count,
      oldest: { subject: row.subject, writtenAt: row.written_at },
    };
  }

  async sent(subject: string, seq: number): Promise<void> {
    await this.sql`UPDATE reports SET sent_seq = least(seq, greatest(sent_seq, ${seq}))
      WHERE subject = ${subject}`;
  }

  async failed(subject: string, seq: number, notBefore: Date): Promise<boolean> {
    const rows = await this.sql`UPDATE reports SET attempts = attempts + 1,
      not_before = ${notBefore} WHERE subject = ${subject} AND seq = ${seq} RETURNING seq`;
    return rows.length === 1;
  }

  async acknowledge(subject: string, seq: number): Promise<boolean> {
    const rows = await this.sql`DELETE FROM reports WHERE subject = ${subject} AND seq = ${seq}
      RETURNING seq`;
    return rows.length === 1;
  }
}
