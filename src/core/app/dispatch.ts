/**
 * Dispatch: the gateway hands a role its requests, and the role takes them into its inbox.
 *
 * The gateway's side is a stage over its `deliveries` outbox: it reads what is due in a view,
 * sends it with no Unit of Work open, and only afterwards opens one to delete the row the role
 * accepted or to move a failed one behind the due ones. A row is never dropped by a failure, so a
 * role that is down leaves its requests where they are. The role's side, {@link RoleIntake}, puts
 * a request in its inbox in one Unit of Work and, before it answers, puts the account on the feed
 * to the Agency, which opens exactly the Agents that have work.
 *
 * Both sides are idempotent by operation id: the in-memory nonce cache that guards the signed
 * route forgets on a restart, so a request replayed within its window is accepted again and is
 * one inbox item, not two.
 */
import { all, call, type Operation, scoped, sleep, spawn } from "effection";
import { errorText } from "../error-text.ts";
import { retryAt } from "../flow/backoff.ts";
import type { Clock } from "../ports/clock.ts";
import type { Delivery } from "../ports/deliveries.ts";
import { type DispatchRequest, type RoleDispatch, RoleRefused } from "../ports/role-dispatch.ts";
import { commit, readView, unitOfWork } from "../ports/unit-of-work.ts";
import type { GatewayDatabase } from "../ports/gateway-stores.ts";

/** How many due deliveries one pass of the sender reads. */
const BATCH = 32;

/** What the gateway's delivery stage works with. */
export interface DispatchServices {
  db: GatewayDatabase;
  clock: Clock;
  dispatch: RoleDispatch;
}

/** The request a delivery carries. */
export const requestOf = (delivery: Delivery): DispatchRequest => delivery.body as DispatchRequest;

/** `error` as the text a delivery keeps. */
/** How many targets one pass sends to at once. */
const FAN_OUT = 8;

/** The due rows read in a view that is closed before any send, grouped by target, oldest first. */
function* dueByTarget(services: DispatchServices, busy: ReadonlySet<string>) {
  const { db, clock } = services;
  const due = yield* scoped(function* () {
    const q = yield* readView(db);
    return yield* call(() => q.deliveries.due(clock.now(), BATCH));
  });
  const groups = new Map<string, Delivery[]>();
  for (const delivery of due) {
    const key = delivery.role;
    if (busy.has(key)) continue;
    groups.set(key, [...(groups.get(key) ?? []), delivery]);
  }
  return groups;
}

/**
 * Send one target's due rows in order, one at a time. A row the role accepted is deleted; one that
 * failed keeps its row with the error and a later `not_before`. A transport error or a 5xx means
 * the role is down, so every row after it is kept the same way, without a send: a target that does
 * not answer costs one timeout, not one per row. A 4xx (`RoleRefused`) is that row's own refusal:
 * the later rows are still sent. Returns how
 * many the role accepted. No Unit of Work is open while a send is in flight: each outcome is
 * written in a Unit of Work opened after its send returned.
 */
function* sendTarget(services: DispatchServices, rows: readonly Delivery[]): Operation<number> {
  const { db, clock, dispatch } = services;
  let accepted = 0;
  let down: string | undefined;
  for (const delivery of rows) {
    const { operation, role } = delivery;
    let failure = down;
    if (down === undefined) {
      try {
        yield* dispatch.send(role, requestOf(delivery));
      } catch (error) {
        failure = errorText(error);
        if (!(error instanceof RoleRefused)) down = failure;
        console.error(`dispatch of ${operation} to ${role} failed: ${failure}`);
      }
    }
    yield* scoped(function* () {
      const s = yield* unitOfWork(db);
      if (failure === undefined) {
        yield* call(() => s.deliveries.delivered(operation, role));
      } else {
        const next = retryAt(clock.now(), delivery.attempts + 1);
        yield* call(() => s.deliveries.failed(operation, role, failure, next));
      }
      yield* commit(s);
    });
    if (failure === undefined) accepted++;
  }
  return accepted;
}

/**
 * One pass of the sender: the deliveries due now, grouped by target. Targets are sent to
 * concurrently, {@link FAN_OUT} at a time, each target's rows one at a time. Returns how many
 * the roles accepted.
 */
export function* sendDue(services: DispatchServices): Operation<number> {
  const groups = [...(yield* dueByTarget(services, new Set())).values()];
  let accepted = 0;
  for (let from = 0; from < groups.length; from += FAN_OUT) {
    const wave = groups.slice(from, from + FAN_OUT);
    const counts = yield* all(wave.map((rows) => sendTarget(services, rows)));
    accepted += counts.reduce((sum, count) => sum + count, 0);
  }
  return accepted;
}

/**
 * The gateway's delivery stage, for as long as the caller's scope lives. Each tock it starts a
 * child task for every target that has due rows and none in flight, at most {@link FAN_OUT} at a
 * time, so a role that hangs holds only its own task, never a healthy role's deliveries.
 */
export function* runDeliveries(services: DispatchServices, tockMs = 250): Operation<never> {
  const busy = new Set<string>();
  while (true) {
    try {
      const groups = yield* dueByTarget(services, busy);
      for (const [key, rows] of groups) {
        if (busy.size >= FAN_OUT) break;
        busy.add(key);
        yield* spawn(function* () {
          try {
            yield* sendTarget(services, rows);
          } catch (error) {
            console.error("dispatch failed", errorText(error));
          } finally {
            busy.delete(key);
          }
        });
      }
    } catch (error) {
      console.error("dispatch pass failed", errorText(error));
    }
    yield* sleep(tockMs);
  }
}
