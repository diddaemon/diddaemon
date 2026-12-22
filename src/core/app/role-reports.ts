import { call, type Operation, scoped, sleep } from "effection";
import { canonical } from "../canonical.ts";
import { retryAt } from "../flow/backoff.ts";
import type { Clock } from "../ports/clock.ts";
import {
  type FactBody,
  GatewayNotReady,
  GatewayRefused,
  type GatewayReports,
  isFact,
  type ReportAnswer,
  type ReportBody,
} from "../ports/gateway-reports.ts";
import type { NewReport, StoredReport } from "../ports/reports.ts";
import type { RoleDatabase, RoleStores } from "../ports/role-stores.ts";
import { commit, readView, unitOfWork } from "../ports/unit-of-work.ts";

/** What a role's report stage works with. */
export interface ReportServices {
  db: RoleDatabase;
  clock: Clock;
  reports: GatewayReports;
  /** Where {@link runReports} notes each pass it finishes, for the role's health. */
  pulse?: ReportPulse;
}

/** When a role's report stage last finished a pass, or started; unset while it is not running. */
export interface ReportPulse {
  beat?: Date;
}

/**
 * How long the report stage may go without finishing a pass before it counts as stalled. A pass
 * runs every 250 ms and each send gives up after 5 s, so a minute of silence is not a slow pass.
 */
export const REPORTS_STALLED_MS = 60_000;

/** True when the report stage runs but has not finished a pass for {@link REPORTS_STALLED_MS}. */
export function reportsStalled(pulse: ReportPulse | undefined, now: Date): boolean {
  const beat = pulse?.beat;
  return beat !== undefined && now.getTime() - beat.getTime() > REPORTS_STALLED_MS;
}

/** Send one stored report to the route its body belongs to: a fact, or an operation's report. */
function sendReport(reports: GatewayReports, report: StoredReport): Operation<ReportAnswer> {
  const { subject, seq, account } = report;
  const body = report.body as ReportBody | FactBody;
  if (isFact(body)) return reports.sendFact({ account, body });
  return reports.send({ operation: subject, seq, body });
}

/**
 * One pass of the role's report stage: send each pending report, lowest `seq` first. A 2xx marks
 * its `seq` sent and, for a terminal report or one the gateway answered `ended`, deletes the row.
 * A failure keeps the row with a later `not_before`. Returns how many the gateway answered. No
 * Unit of Work is open while a send is in flight.
 */
export function* sendPending(services: ReportServices): Operation<number> {
  const { db, clock, reports } = services;
  const pending = yield* scoped(function* () {
    const q = yield* readView(db);
    return yield* call(() => q.reports.pending(clock.now()));
  });
  let answered = 0;
  // After one failure the gateway is not answering: the rest back off without a send, so a hung
  // gateway costs one timeout a pass, not one per report.
  let down: string | undefined;
  // Each account's rows go in order: once one of its rows has not been taken, the later ones wait
  // for the next pass, after its backoff (the store holds them back as well).
  const waiting = new Set<string>();
  for (const report of pending) {
    const { subject, seq } = report;
    if (waiting.has(report.account)) continue;
    let answer: ReportAnswer | undefined, failure = down, refused = false;
    const sends = down === undefined;
    if (sends) {
      try {
        answer = yield* sendReport(reports, report);
      } catch (error) {
        const message = (error instanceof Error ? error.message : String(error)).slice(0, 1000);
        // A report the gateway refuses for good is that row's own failure: the gateway is up, so
        // the next row is sent, and this one is dropped rather than sent again and again.
        refused = error instanceof GatewayRefused;
        failure = message;
        // A fact that must wait for another is that row's own backoff, not the gateway's.
        if (!refused && !(error instanceof GatewayNotReady)) down = message;
      }
    }
    if (refused) {
      console.error(`report ${seq} of ${subject} refused by the gateway and dropped: ${failure}`);
      yield* scoped(function* () {
        const s = yield* unitOfWork(db);
        yield* call(() => s.reports.acknowledge(subject, seq));
        yield* commit(s);
      });
      continue;
    }
    yield* scoped(function* () {
      const s = yield* unitOfWork(db);
      if (answer === undefined) {
        yield* call(() =>
          s.reports.failed(subject, seq, retryAt(clock.now(), report.attempts + 1))
        );
      } else {
        yield* call(() => s.reports.sent(subject, seq));
        // The role's map notes an authorization only once the gateway has answered it.
        const fact = report.body as { type?: unknown };
        if (fact.type === "authorized") yield* call(() => s.agents.authorized(report.account));
        if (report.terminal || answer === "ended") {
          yield* call(() => s.reports.acknowledge(subject, seq));
        }
        // The gateway says the operation is over: the role drops its work with the report. An
        // enrollment it ended before this role finished has failed, and its agent is abandoned;
        // one this role finished stays, though the other role's report ended it first.
        if (answer === "ended") {
          const item = yield* call(() => s.inbox.get(subject));
          const body = report.body as { type?: unknown; status?: unknown };
          const finished = report.terminal && body.type === "outcome" && body.status === "done";
          if (item?.kind === "enroll" && !finished) {
            yield* call(() => s.agents.abandon(item.account));
          }
          yield* call(() => s.inbox.end(subject, clock.now()));
        }
      }
      yield* commit(s);
    });
    // A row held back by the gateway alone (not down) keeps its account's later rows behind it.
    if (answer === undefined && down === undefined) waiting.add(report.account);
    if (answer !== undefined) answered++;
    else if (sends) {
      console.error(`report ${seq} of ${subject} failed: ${failure}`);
    }
    if (answer === "stale" && report.terminal) {
      // The gateway holds a higher `seq` for this operation than the role's terminal report: a
      // role schema rebuilt under live operations restarts its sequence below it. The report is
      // dropped, and so is its outcome, so say so.
      console.error(
        `terminal report ${seq} of operation ${subject} was answered stale and dropped: the ` +
          `gateway holds a higher seq (was the role schema rebuilt with operations open?)`,
      );
    }
  }
  return answered;
}

/**
 * Write `report` as its subject's newest unless the subject's row already holds that state: a
 * stage reports only when the operation's whole state differs from the last report it wrote.
 * `now` is the writer's clock, and dates the row. True when a row was written.
 */
export function* putIfChanged(
  stores: RoleStores,
  report: NewReport,
  now: Date,
): Operation<boolean> {
  const held = yield* call(() => stores.reports.get(report.subject));
  const same = held && canonical(held.body) === canonical(report.body) &&
    held.terminal === report.terminal;
  if (same) return false;
  return (yield* call(() => stores.reports.put(report, now))).written;
}

/**
 * A role's report stage: a pass every `tockMs`, for as long as the caller's scope lives. Each
 * finished pass, failed or not, beats `services.pulse`: a pass that never settles sends nothing
 * and logs nothing, so the role's health is where it shows.
 */
export function* runReports(services: ReportServices, tockMs = 250): Operation<never> {
  const { pulse, clock } = services;
  if (pulse) pulse.beat = clock.now();
  while (true) {
    try {
      yield* sendPending(services);
    } catch (error) {
      console.error("report pass failed", error instanceof Error ? error.message : error);
    }
    if (pulse) pulse.beat = clock.now();
    yield* sleep(tockMs);
  }
}
