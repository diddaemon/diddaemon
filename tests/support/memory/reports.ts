import type { NewReport, ReportStore, StoredReport } from "../../../src/core/ports/reports.ts";
import type { RoleMemoryState } from "./state.ts";

/** The reports over the memory engine's state. */
export class MemoryReportStore implements ReportStore {
  constructor(private readonly state: RoleMemoryState) {}

  put(report: NewReport): Promise<{ seq: number; written: boolean }> {
    const previous = this.state.reports.get(report.subject);
    if (previous?.terminal) return Promise.resolve({ seq: previous.seq, written: false });
    const seq = ++this.state.reportSeq;
    this.state.reports.set(report.subject, {
      ...report,
      seq,
      sentSeq: previous?.sentSeq ?? 0,
      attempts: 0,
      notBefore: null,
    });
    return Promise.resolve({ seq, written: true });
  }

  get(subject: string): Promise<StoredReport | undefined> {
    return Promise.resolve(this.state.reports.get(subject));
  }

  pending(now: Date): Promise<StoredReport[]> {
    const unsent = [...this.state.reports.values()].filter((report) => report.seq > report.sentSeq);
    const waiting = (report: StoredReport) => !!report.notBefore && report.notBefore > now;
    const due = unsent.filter((report) =>
      !waiting(report) &&
      !unsent.some((earlier) =>
        earlier.account === report.account && earlier.seq < report.seq && waiting(earlier)
      )
    );
    return Promise.resolve(due.sort((a, b) => a.seq - b.seq));
  }

  sent(subject: string, seq: number): Promise<void> {
    const report = this.state.reports.get(subject);
    if (report) report.sentSeq = Math.min(report.seq, Math.max(report.sentSeq, seq));
    return Promise.resolve();
  }

  failed(subject: string, seq: number, notBefore: Date): Promise<boolean> {
    const report = this.state.reports.get(subject);
    if (report?.seq !== seq) return Promise.resolve(false);
    report.attempts += 1;
    report.notBefore = notBefore;
    return Promise.resolve(true);
  }

  acknowledge(subject: string, seq: number): Promise<boolean> {
    if (this.state.reports.get(subject)?.seq !== seq) return Promise.resolve(false);
    this.state.reports.delete(subject);
    return Promise.resolve(true);
  }
}
