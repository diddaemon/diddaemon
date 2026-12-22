/**
 * What the enrollment stages of both roles share: one inbox item in flight, the way a
 * role's database is tried again while it is down, and how an item is reported and ended. Every
 * write here is a Unit of Work opened after the keystore was read and the send was made, and
 * ends an item in the same one that writes its terminal report.
 */
import { call, type Operation, scoped, sleep } from "effection";
import type { Clock } from "../../core/ports/clock.ts";
import type { ReportBody } from "../../core/ports/gateway-reports.ts";
import type { InboxItem } from "../../core/ports/inbox.ts";
import type { RoleDatabase } from "../../core/ports/role-stores.ts";
import { commit, readView, unitOfWork } from "../../core/ports/unit-of-work.ts";
import { PermanentError } from "../operations.ts";
import { putIfChanged } from "../../core/app/role-reports.ts";
import { errorText } from "../../core/error-text.ts";
import { canonical } from "../../core/canonical.ts";

/** How many items one connection holds before its sender waits. */
export const CAPACITY = 8;
/** The pause between two looks at evidence a stage waits on. */
export const POLL_MS = 250;

/** The longest pause between two tries of a role-database call that failed. */
const STORE_RETRY_MAX_MS = 5000;
/** How long a role-database call fails before it is reported as a failure that does not pass. */
const STORE_ALARM_MS = 60_000;

/** How long one call of the role's database has been failing, and whether that was said. */
export interface Down {
  since: number;
  reported: boolean;
}

/** A call's failure tracker, started when it first fails or is first tried. */
export const startDown = (): Down => ({ since: Date.now(), reported: false });

/**
 * Pause after the role's database failed `tries` times in a row, so the stage tries again: a
 * transient failure of the store must not end the stages of the account, whose keri-ts operations
 * in flight would be lost with its Agent. The wait doubles up to {@link STORE_RETRY_MAX_MS}.
 */
export function* storeDown(
  who: string,
  what: string,
  error: unknown,
  tries: number,
  down: Down,
): Operation<void> {
  console.error(`the role's database failed ${what} (try ${tries})`, errorText(error));
  if (!down.reported && Date.now() - down.since >= STORE_ALARM_MS) {
    down.reported = true;
    console.error(`the role's database has failed ${what} for ${who} for over a minute`);
  }
  yield* sleep(Math.min(100 * 2 ** (tries - 1), STORE_RETRY_MAX_MS));
}

/** What the stages of one Agent work with, whatever its role. */
export interface ItemNet {
  /** The role's own store: its inbox and its reports. */
  db: RoleDatabase;
  /** The clock deadlines are read on. */
  clock: Clock;
  /** The operations of this Agent that are in flight, so none is taken in twice. */
  inFlight: Set<string>;
}

/** One inbox item in flight in its account's Agent. Nothing here is durable. */
export interface Item {
  item: InboxItem;
  /** The latest step a stage was in, shown by the status reads; no code branches on it. */
  step: string | null;
  /** Why the latest step is waiting, until it is not. */
  lastError: string | null;
  /** The report this run last wrote for the item, so a poll that changes nothing writes nothing. */
  reported?: string;
  /**
   * Whether the keystore holds what makes the item past failing: the role has signed for the root,
   * so it must finish rather than give up at its deadline. Read from the keystore, never from
   * memory alone, so a restart finds it.
   */
  committed?: boolean;
  /** When this run last read the inbox to see whether the item is still open. */
  checkedAt?: number;
}

/** How a step ended: it passed the item on, or it waits for evidence and runs again. */
export type Step = "next" | "wait";

const whoOf = (work: Item) => `account ${work.item.account}, item ${work.item.operation}`;

/**
 * Run `body`, a role-database call, until it succeeds: a failure waits ({@link storeDown}) and
 * tries again, so no stage ends because the store blipped.
 */
export function* retrying<T>(
  work: Item,
  what: string,
  body: () => Operation<T>,
): Operation<T> {
  const down = startDown();
  for (let tries = 1;; tries++) {
    try {
      return yield* body();
    } catch (error) {
      yield* storeDown(whoOf(work), what, error, tries, down);
    }
  }
}

/** The account's open inbox items, oldest first; the read is tried again while the store is down. */
export function* openItems(db: RoleDatabase, account: string): Operation<InboxItem[]> {
  const down = startDown();
  for (let tries = 1;; tries++) {
    try {
      return yield* scoped(function* () {
        const q = yield* readView(db);
        return yield* call(() => q.inbox.openFor(account));
      });
    } catch (error) {
      yield* storeDown(`account ${account}`, "reading the inbox", error, tries, down);
    }
  }
}

/** How long a poll may rely on the last look at the inbox. */
const RECHECK_MS = 1000;

/**
 * Whether the item is still open in the inbox: the gateway's `ended` answer ends it there. The
 * inbox is read at most once per {@link RECHECK_MS} for an item that keeps waiting: one primary-key
 * read in a read-only transaction.
 */
export function* stillOpen(net: ItemNet, work: Item): Operation<boolean> {
  const now = Date.now();
  if (work.checkedAt !== undefined && now - work.checkedAt < RECHECK_MS) return true;
  const open = yield* readOpen(net, work);
  work.checkedAt = open ? now : undefined;
  return open;
}

function* readOpen(net: ItemNet, work: Item): Operation<boolean> {
  return yield* retrying(work, "reading the inbox", () =>
    scoped(function* () {
      const q = yield* readView(net.db);
      const held = yield* call(() => q.inbox.get(work.item.operation));
      return held !== undefined && held.endedAt === null;
    }));
}

/**
 * Whether the gateway has taken the item's latest report (a 2xx answer) and the item is still
 * open, read together so an `ended` answer, which ends the item in the same Unit of Work that marks
 * the report sent, is never mistaken for acceptance.
 */
export function* reportAccepted(net: ItemNet, work: Item): Operation<boolean> {
  const { operation } = work.item;
  return yield* retrying(work, "reading the report", () =>
    scoped(function* () {
      const q = yield* readView(net.db);
      const report = yield* call(() => q.reports.get(operation));
      const held = yield* call(() => q.inbox.get(operation));
      const open = held !== undefined && held.endedAt === null;
      return open && report !== undefined && report.sentSeq >= report.seq;
    }));
}

/**
 * Write the item's whole state as its report, unless the last report written says the same, in the
 * role's own Unit of Work and after the keystore was read. A poll that finds the state it last
 * reported opens no Unit of Work at all.
 */
export function* reportItem(net: ItemNet, work: Item, body: ReportBody): Operation<void> {
  const { operation, account } = work.item;
  const state = canonical(body);
  if (work.reported === state) return;
  yield* retrying(work, "writing a report", () =>
    scoped(function* () {
      const s = yield* unitOfWork(net.db);
      yield* putIfChanged(
        s,
        { subject: operation, account, body, terminal: false },
        net.clock.now(),
      );
      yield* commit(s);
    }));
  work.reported = state;
}

/**
 * End the item: its terminal report and the end of its inbox item in one Unit of Work. The first
 * terminal report written wins, so a report written twice after a crash is one.
 */
export function* endItem(net: ItemNet, work: Item, body: ReportBody): Operation<void> {
  const { operation, account } = work.item;
  yield* retrying(work, "ending an item", () =>
    scoped(function* () {
      const s = yield* unitOfWork(net.db);
      yield* call(() => s.inbox.end(operation, net.clock.now()));
      // A failed enrollment's agent is not reconciled for an authorization that will not come.
      const failed = body.type === "outcome" && body.status === "failed";
      if (failed && work.item.kind === "enroll") yield* call(() => s.agents.abandon(account));
      yield* putIfChanged(
        s,
        { subject: operation, account, body, terminal: true },
        net.clock.now(),
      );
      yield* commit(s);
    }));
  net.inFlight.delete(operation);
}

/** End the item `failed` with `reason`, in the step it was at. */
export function* failItem(net: ItemNet, work: Item, reason: string): Operation<"gone"> {
  const { tenant, kind, operation } = work.item;
  const step = work.step === null ? {} : { step: work.step };
  yield* endItem(net, work, { type: "outcome", tenant, status: "failed", reason, ...step });
  console.error(`kernel ${kind} ${operation} failed: ${reason}`);
  return "gone";
}

/**
 * Run one step of `work` under the failure policy: an item the gateway ended is dropped, one past
 * its deadline on this role's clock fails, a `PermanentError` fails it at once, and any other
 * throw is kept as its last error and the item waits. `gone` is an item that ended (or was
 * dropped) and goes no further.
 */
export function* attemptItem(
  net: ItemNet,
  work: Item & { deadline: Date },
  step: Operation<Step>,
): Operation<Step | "gone"> {
  const { operation } = work.item;
  if (!(yield* stillOpen(net, work))) {
    net.inFlight.delete(operation);
    return "gone";
  }
  const lapsed = () => !work.committed && net.clock.now() >= work.deadline;
  const gaveUp = () => `Gave up: the deadline ${work.deadline.toISOString()} passed`;
  if (lapsed()) return yield* failItem(net, work, gaveUp());
  try {
    const result = yield* step;
    if (result === "next") work.lastError = null;
    return result;
  } catch (error) {
    const message = errorText(error);
    if (error instanceof PermanentError) return yield* failItem(net, work, message);
    if (lapsed()) return yield* failItem(net, work, `${gaveUp()}: ${message}`);
    console.error(`kernel ${work.item.kind} stage threw`, operation, message);
    work.lastError = message;
    return "wait";
  }
}
