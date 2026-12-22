/**
 * A role's report stage on a real connection pool. A pass that is waiting for a connection when
 * one of the pool's connections closes must still get one: connections close whenever the pool
 * recycles them at the end of their lifetime, and a pass that never settles stops the stage for
 * good with nothing logged.
 */
import { strict as assert } from "node:assert";
import { describe, it } from "@std/testing/bdd";
import { call, type Operation, race, run, scoped, sleep } from "effection";
import type postgres from "postgres";
import { PostgresStore } from "../src/adapters/postgres/migrations.ts";
import { PostgresRoleDatabase } from "../src/adapters/postgres/role/database.ts";
import { sendPending } from "../src/core/app/role-reports.ts";
import { systemClock } from "../src/core/ports/clock.ts";
import type { GatewayReports, ReportAnswer } from "../src/core/ports/gateway-reports.ts";
import { commit, readView, unitOfWork } from "../src/core/ports/unit-of-work.ts";
import { useTestDatabase } from "./fixtures/database.ts";

const ACCOUNT = "aaaaaaaa-0000-4000-8000-000000000001";
const OPERATION = "bbbbbbbb-0000-4000-8000-000000000001";
/** Far longer than a pass takes; reached only when the pass never settles. */
const NEVER_SETTLED_MS = 10_000;

/** A gateway that takes every report. */
const gateway: GatewayReports = {
  // deno-lint-ignore require-yield
  *send(): Operation<ReportAnswer> {
    return "applied";
  },
  // deno-lint-ignore require-yield
  *sendFact(): Operation<ReportAnswer> {
    return "applied";
  },
};

/** Resolves once `sql` has been asked for a connection, which is when the asker is queued. */
function nextReserve(sql: postgres.Sql): Promise<void> {
  const asked = Promise.withResolvers<void>();
  const reserve = sql.reserve;
  sql.reserve = () => {
    sql.reserve = reserve;
    const reserving = reserve();
    asked.resolve();
    return reserving;
  };
  return asked.promise;
}

function* failAfter(ms: number, message: string): Operation<never> {
  yield* sleep(ms);
  throw new Error(message);
}

describe("A role's report stage on a connection pool", () => {
  it("sends its report when the pool's connection closes while the pass waits for one", async () => {
    await run(function* () {
      // One connection, so the pass has to wait while another Unit of Work holds it.
      const { sql, connect } = yield* useTestDatabase("report_pool", 1);
      yield* call(() => new PostgresStore(sql).migrateRole());
      const db = new PostgresRoleDatabase(sql);
      const body = { type: "progress", tenant: "default" };
      yield* scoped(function* () {
        const s = yield* unitOfWork(db);
        yield* call(() =>
          s.reports.put(
            { subject: OPERATION, account: ACCOUNT, body, terminal: false },
            systemClock.now(),
          )
        );
        yield* commit(s);
      });

      const holder = yield* call(() => sql.reserve());
      const [{ pid }] = yield* call(() =>
        holder<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`
      );
      const queued = nextReserve(sql);
      // A task of its own, not a child of this scope: a pass that never settles could not be
      // halted either, and the test must fail instead of hanging with it.
      const pass = run(() => sendPending({ db, clock: systemClock, reports: gateway }));
      yield* call(() => queued);

      // The connection closes under its holder, as a recycled or dropped connection does.
      const admin = connect({ max: 1 });
      yield* call(() => admin`SELECT pg_terminate_backend(${pid})`);

      const answered = yield* race([
        call(() => pass),
        failAfter(NEVER_SETTLED_MS, "the report pass never settled after its pool reconnected"),
      ]);
      assert.equal(answered, 1);
      const sent = yield* scoped(function* () {
        const q = yield* readView(db);
        return yield* call(() => q.reports.get(OPERATION));
      });
      assert.equal(sent?.sentSeq, sent?.seq);
    });
  });
});
