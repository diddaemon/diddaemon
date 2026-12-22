/** What a stage reports about one subject. */
export interface NewReport {
  /** An operation id, or an account fact such as `account/<id>/agent`. */
  subject: string;
  account: string;
  /** What the gateway applies: its type, step, error, deadline and outcome. */
  body: unknown;
  /**
   * True for the report that ends the subject: an operation's outcome or failure. The first
   * terminal report written for a subject is the one the gateway gets: nothing replaces it.
   */
  terminal: boolean;
}

/** A report as the role keeps it. */
export interface StoredReport extends NewReport {
  /**
   * Rises with every report the store writes, so a subject's newer report has a higher one. The
   * gateway applies a report only above the highest `seq` it applied for that operation and role:
   * its high-water mark is per operation, never per role, because `seq` is not a commit-order
   * cursor across subjects.
   */
  seq: number;
  /** The highest `seq` of this subject the gateway has answered 2xx; 0 for none. */
  sentSeq: number;
  /** Failed sends of this `seq`. */
  attempts: number;
  /** The earliest the next send may start, or null for now. */
  notBefore: Date | null;
  /** When the writer's clock said this `seq` was written. */
  writtenAt: Date;
}

/** The reports a role still owes the gateway, whatever their backoff. */
export interface UnsentReports {
  count: number;
  /** The subject of the one written longest ago, and when that was. */
  oldest: { subject: string; writtenAt: Date };
}

/** What reads see of a role's reports. */
export interface ReportReads {
  get(subject: string): Promise<StoredReport | undefined>;
  /**
   * The reports not yet sent whose backoff has passed at `now`, lowest `seq` first, except those
   * of an account that has an earlier unsent report still in backoff: an account's reports are
   * sent in order.
   */
  pending(now: Date): Promise<StoredReport[]>;
  /** The reports not yet sent, or undefined when the role owes none. */
  unsent(): Promise<UnsentReports | undefined>;
}

/**
 * A role's durable outgoing reports, one row per subject. A newer report replaces the older (a terminal one is never replaced), and
 * a row stays until the gateway acknowledges the final one, so a report written and not sent is
 * sent after a restart.
 */
export interface ReportStore extends ReportReads {
  /**
   * Write `report` as its subject's newest, replacing the older, and the `seq` the subject's row
   * has afterwards. A subject whose row holds a terminal report keeps it: a later report of any
   * kind is not written (`written` is false, `seq` is the terminal one's), so a late progress
   * report cannot destroy an outcome that is not yet sent, and the first terminal report wins.
   * A new row is dated `writtenAt`, and so is a replaced one whose older report was sent. A row
   * replaced while its older report is still unsent keeps its date, so the date says how long the
   * subject has owed the gateway a report however often the report changes. A kept terminal row
   * keeps its date.
   */
  put(report: NewReport, writtenAt: Date): Promise<{ seq: number; written: boolean }>;
  /** Record that the gateway answered 2xx for `seq`; never lowers `sentSeq`. */
  sent(subject: string, seq: number): Promise<void>;
  /**
   * Record a failed send of `seq`: one more attempt, and no new send before `notBefore`. False,
   * writing nothing, when the subject's report is no longer that `seq`.
   */
  failed(subject: string, seq: number, notBefore: Date): Promise<boolean>;
  /**
   * Delete the subject's row once the gateway acknowledged its final report `seq`. False, writing
   * nothing, when a newer report has replaced it.
   */
  acknowledge(subject: string, seq: number): Promise<boolean>;
}
