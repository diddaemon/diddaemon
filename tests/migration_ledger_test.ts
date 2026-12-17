import { afterEach, beforeEach, describe, it } from "@std/testing/bdd";
import { openFixture } from "./fixtures/lifecycle.ts";
import { useTestSchema } from "./fixtures/database.ts";
import { strict as assert } from "node:assert";

import { PostgresStore } from "../src/adapters/postgres/migrations.ts";

/** Explicit test endpoint or database URL; validation below constrains its permitted use. */
const url = Deno.env.get("DIDDAEMON_TEST_DATABASE_URL");
if (!url || !new URL(url).pathname.endsWith("_test")) {
  throw new Error("DIDDAEMON_TEST_DATABASE_URL must name an isolated _test database");
}
/** Supply an empty schema; migration execution and replay are the behavior under test. */
function setUp() {
  return openFixture(function* () {
    const { sql } = yield* useTestSchema("migration_ledger");
    return sql;
  });
}

describe("Migration ledger", () => {
  let environment: Awaited<ReturnType<typeof setUp>> | undefined;
  beforeEach(async () => {
    environment = await setUp();
  });
  afterEach(async () => {
    await environment?.close();
    environment = undefined;
  });

  /** Schema setup is separate from migration behavior. Application, replay and rejection remain visible below so the test can detect unintended state changes. */
  it("named migrations serialize concurrent application, skip exact replay and roll back failures", async () => {
    const sql = environment!.value;

    const store = new PostgresStore(sql);
    const source =
      "CREATE TABLE executed (value integer); INSERT INTO executed VALUES (1); SELECT pg_sleep(0.05);";
    await Promise.all(Array.from({ length: 4 }, () => store.migrate("001_probe.sql", source)));
    assert.equal((await sql`SELECT count(*)::int AS n FROM executed`)[0].n, 1);
    assert.equal((await sql`SELECT count(*)::int AS n FROM applied_migrations`)[0].n, 1);
    await assert.rejects(
      store.migrate("001_probe.sql", source + " INSERT INTO executed VALUES (2);"),
      /checksum/,
    );
    await assert.rejects(
      store.migrate(
        "002_failure.sql",
        "CREATE TABLE rolled_back (id integer); SELECT missing_function();",
      ),
    );
    assert.equal((await sql`SELECT to_regclass('rolled_back') AS name`)[0].name, null);
    assert.equal(
      (await sql`SELECT count(*)::int AS n FROM applied_migrations WHERE name='002_failure.sql'`)[0]
        .n,
      0,
    );
    await store.migrate("002_failure.sql", "CREATE TABLE rolled_back (id integer);");
    await assert.rejects(store.migrate("../unsafe.sql", "SELECT 1"), /name/);
  });
});
