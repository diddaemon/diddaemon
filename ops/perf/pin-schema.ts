/**
 * Pin the test address schema (tests/helpers/schemas.ts) in the `default` tenant of the database
 * `DATABASE_URL` names, as the load driver issues it. ops/perf/ramp.sh runs it once the server is
 * ready, which has created the tenant.
 */
import { call, run } from "effection";
import { commit, unitOfWork } from "../../src/core/ports/unit-of-work.ts";
import postgres from "postgres";
import { PostgresDatabase } from "../../src/adapters/postgres/gateway/database.ts";
import { address } from "../../tests/helpers/schemas.ts";

const sql = postgres(Deno.env.get("DATABASE_URL")!, { max: 1 });
try {
  const pinned = await run(function* () {
    const s = yield* unitOfWork(new PostgresDatabase(sql));
    const outcome = yield* call(() => s.tenants.pin("default", "address", address));
    yield* commit(s);
    return outcome;
  });
  if (!pinned) throw new Error("the default tenant already pins another schema as `address`");
  console.log(`pinned address ${pinned.schema.said}`);
} finally {
  await sql.end();
}
