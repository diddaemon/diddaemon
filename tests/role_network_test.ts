/**
 * A role's keystore-free stages: the feed that opens the Agent of each account with work,
 * the restart feed from the inbox, and the report stage. A fake Tenancy records which Agents it was
 * asked to open; nothing here touches a keystore.
 */
import { strict as assert } from "node:assert";
import { call, run, scoped, sleep, withResolvers } from "effection";
import type { Tenancy } from "../src/agency/tenancy.ts";
import type { GatewayReports, SentReport } from "../src/core/ports/gateway-reports.ts";
import { accountFeed, runRoleNetwork } from "../src/roles/network.ts";
import { writeIn } from "./ports/harness.ts";
import { MemoryRoleDatabase } from "./support/memory/database.ts";
import { steppedClock } from "./support/watched.ts";
import { RoleIntake } from "../src/core/app/role-intake.ts";

const [A, B, C] = [
  "aaaaaaaa-0000-4000-8000-000000000001",
  "bbbbbbbb-0000-4000-8000-000000000002",
  "cccccccc-0000-4000-8000-000000000003",
];

const DEADLINE = new Date("2030-01-01T01:00:00.000Z");

const item = (account: string) => ({
  operation: crypto.randomUUID(),
  kind: "issue" as const,
  account,
  tenant: "default",
  payload: {},
  deadline: DEADLINE,
});

Deno.test("a restart opens the Agent of each account with an open item once, and a new request opens its account's", async () => {
  await run(function* () {
    const roleDb = new MemoryRoleDatabase();
    // A has two open items, B one, and a fourth item has ended: its account has no work.
    const ended = item(C);
    yield* writeIn(roleDb, (s) =>
      call(async () => {
        for (const held of [item(A), item(B), item(A), ended]) await s.inbox.accept(held);
        await s.inbox.end(ended.operation, new Date());
      }));

    const opened: string[] = [];
    const reached = new Map<number, ReturnType<typeof withResolvers<void>>>();
    const reachedCount = (n: number) => {
      const signal = reached.get(n) ?? withResolvers<void>();
      reached.set(n, signal);
      if (opened.length >= n) signal.resolve();
      return signal.operation;
    };
    const tenancy = {
      // deno-lint-ignore require-yield
      *agency(tenant: string) {
        assert.equal(tenant, "default");
        return {
          // deno-lint-ignore require-yield
          *wake(account: string) {
            opened.push(account);
            reached.get(opened.length)?.resolve();
          },
        };
      },
    } as unknown as Tenancy<never>;
    const sent: SentReport[] = [];
    const delivered = withResolvers<void>();
    const reports: GatewayReports = {
      // deno-lint-ignore require-yield
      *send(report) {
        sent.push(report);
        delivered.resolve();
        return "applied";
      },
      // deno-lint-ignore require-yield
      *sendFact() {
        throw new Error("This role reports no fact here.");
      },
    };
    const feed = accountFeed();
    const intake = new RoleIntake({ role: "agent", db: roleDb, feed: feed.outlet });

    yield* scoped(function* () {
      yield* runRoleNetwork({ tenancy, roleDb, feed, reports, clock: steppedClock() });
      yield* reachedCount(2);
      assert.deepEqual(opened, [A, B], "in the order of each account's oldest item");

      yield* intake.accept({ ...item(C), deadline: DEADLINE.toISOString() });
      yield* reachedCount(3);
      assert.deepEqual(opened, [A, B, C]);

      // A report the role owes is sent by the stage, and never opens an Agent.
      const subject = crypto.randomUUID();
      yield* writeIn(roleDb, (s) =>
        call(() =>
          s.reports.put({
            subject,
            account: A,
            body: { type: "progress", tenant: "default", step: "registry" },
            terminal: false,
          }, steppedClock().now())
        ));
      yield* delivered.operation;
      assert.deepEqual(sent.map((report) => report.operation), [subject]);
      assert.equal(opened.length, 3);
    });
  });
});

Deno.test("an opening that fails while the gateway is unreachable is retried with no limit, and the item gets its Agent once it is up", async () => {
  await run(function* () {
    const roleDb = new MemoryRoleDatabase();
    yield* writeIn(roleDb, (s) =>
      call(async () => {
        await s.inbox.accept(item(A));
        await s.inbox.accept(item(B));
      }));
    let reachable = false;
    let refused = 0;
    const opened: string[] = [];
    const tenancy = {
      // deno-lint-ignore require-yield
      *agency(_tenant: string) {
        return {
          // deno-lint-ignore require-yield
          *wake(account: string) {
            if (!reachable) {
              refused++;
              throw new Error("The gateway did not answer");
            }
            opened.push(account);
          },
        };
      },
    } as unknown as Tenancy<never>;
    const reports: GatewayReports = {
      // deno-lint-ignore require-yield
      *send() {
        return "applied";
      },
      // deno-lint-ignore require-yield
      *sendFact() {
        return "applied";
      },
    };
    const feed = accountFeed();
    const logged = console.error;
    console.error = () => {};
    try {
      yield* scoped(function* () {
        yield* runRoleNetwork({ tenancy, roleDb, feed, reports, clock: steppedClock() });
        // Each account has failed and been asked for again: the role does not give up on either.
        yield* untilCount(() => refused >= 4);
        assert.deepEqual(opened, []);
        reachable = true;
        yield* untilCount(() => opened.length === 2);
        assert.deepEqual([...opened].sort(), [A, B]);
      });
    } finally {
      console.error = logged;
    }
  });
});

function* untilCount(done: () => boolean) {
  for (const start = Date.now(); !done();) {
    if (Date.now() - start > 20_000) throw new Error("timed out");
    yield* sleep(20);
  }
}
