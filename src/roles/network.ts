import { call, type Operation, scoped, sleep, spawn } from "effection";
import type { Agency } from "../agency/agency.ts";
import type { Tenancy } from "../agency/tenancy.ts";
import { retryAt } from "../core/flow/backoff.ts";
import { type Connection, connection } from "../core/flow/connection.ts";
import type { Clock } from "../core/ports/clock.ts";
import type { GatewayReports } from "../core/ports/gateway-reports.ts";
import type { RoleDatabase } from "../core/ports/role-stores.ts";
import { readView } from "../core/ports/unit-of-work.ts";
import { type ReportPulse, runReports } from "../core/app/role-reports.ts";
import { type AccountRef, createsAgent, pruneEnded } from "../core/app/role-intake.ts";

/** How many accounts wait on the feed before an accepting request is held. */
const FEED_CAPACITY = 16;

/** The feed from a role's inbox to its Agency: the accounts that have work, in accept order. */
export const accountFeed = (): Connection<AccountRef> => connection<AccountRef>(FEED_CAPACITY);

/** What a role's network works with. */
export interface RoleNetworkOptions<S> {
  tenancy: Tenancy<S>;
  roleDb: RoleDatabase;
  /** The feed the role's intake puts the account of each request on. */
  feed: Connection<AccountRef>;
  reports: GatewayReports;
  clock: Clock;
  /** The report stage's beat, which the role's `/health` reads. */
  reportPulse?: ReportPulse;
}

/**
 * The role's stages that need no keystore, composed in code: the feeder that opens, in its
 * tenant's Agency, the Agent of each account put on the feed; the feed of every account that has
 * an open inbox item, once at start, which is what reopens exactly the Agents that have work after
 * a restart (only open items: an ended item is a tombstone until it is pruned, a day later); and
 * the report stage that sends what the role owes the gateway, a pending report
 * never opening an Agent. Runs until the caller's scope ends.
 */
export function* runRoleNetwork<S>(options: RoleNetworkOptions<S>): Operation<void> {
  const { tenancy, roleDb, feed, reports, clock, reportPulse: pulse } = options;
  yield* spawn(() => feedAgents(tenancy, feed, clock));
  yield* spawn(() => runReports({ db: roleDb, clock, reports, pulse }));
  yield* spawn(() => feedOpenItems(roleDb, feed));
  yield* spawn(() => pruneEnded(roleDb, clock));
}

/**
 * Open the Agent of each account that arrives on the feed and wake its stages. An opening that
 * fails (the gateway is not answering yet, or the store blips) is never dropped: the account is
 * opened again by a task of its own, after a backoff that grows to its ceiling and has no limit,
 * so it does not hold up the accounts behind it. The failure is logged when it first happens, not
 * on each retry.
 */
function* feedAgents<S>(
  tenancy: Tenancy<S>,
  feed: Connection<AccountRef>,
  clock: Clock,
): Operation<never> {
  const retrying = new Set<string>();
  while (true) {
    const ref = yield* feed.inlet.receive();
    // A retry in progress opens the account and wakes its stages, whatever the request.
    if (retrying.has(ref.account)) continue;
    try {
      yield* openAccount(tenancy, ref);
    } catch (error) {
      console.error("opening the agent of an account with work failed", ref, error);
      retrying.add(ref.account);
      yield* spawn(function* () {
        try {
          yield* reopen(tenancy, ref, clock);
        } finally {
          retrying.delete(ref.account);
        }
      });
    }
  }
}

function* openAccount<S>(tenancy: Tenancy<S>, ref: AccountRef): Operation<void> {
  yield* scoped(function* () {
    const agency: Agency<S> = yield* tenancy.agency(ref.tenant);
    yield* agency.wake(ref.account, ref.creates);
  });
}

/** Open `ref`'s account again after each growing pause, until it opens. */
function* reopen<S>(tenancy: Tenancy<S>, ref: AccountRef, clock: Clock): Operation<void> {
  for (let attempt = 1;; attempt++) {
    const now = clock.now();
    yield* sleep(retryAt(now, attempt).getTime() - now.getTime());
    try {
      yield* openAccount(tenancy, ref);
      return;
    } catch {
      // Logged once, when it first failed; the next pause is longer.
    }
  }
}

/** Put every account with an open inbox item on the feed, in the order of its oldest one. */
function* feedOpenItems(roleDb: RoleDatabase, feed: Connection<AccountRef>): Operation<void> {
  const open = yield* scoped(function* () {
    const q = yield* readView(roleDb);
    return yield* call(() => q.inbox.open());
  });
  const seen = new Set<string>();
  for (const { tenant, account } of open) {
    if (seen.has(account)) continue;
    seen.add(account);
    // The account's agent may not exist yet: a crash can come before its enrollment made it.
    const creates = open.some((item) => item.account === account && createsAgent(item.kind));
    yield* feed.outlet.send({ tenant, account, creates });
  }
}
