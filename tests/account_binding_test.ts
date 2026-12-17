import { afterEach, beforeEach, describe, it } from "@std/testing/bdd";
import { strict as assert } from "node:assert";
import { joined } from "../src/core/effects.ts";
import { initializeTestSchema } from "./fixtures/schema.ts";
import { useTestSchema } from "./fixtures/database.ts";
import { openFixture } from "./fixtures/lifecycle.ts";

/** The counters B5 dropped: nothing wrote them, yet email envelopes and billing gates read them. */
const DROPPED = ["generation", "auth_epoch", "email_version"];

const url = Deno.env.get("DIDDAEMON_TEST_DATABASE_URL");
if (!url || !new URL(url).pathname.endsWith("_test")) {
  throw new Error("isolated test database required");
}

describe("account counters nothing writes", () => {
  function setUp() {
    return openFixture(function* () {
      const { sql } = yield* useTestSchema("account_binding", 4);
      yield* joined(() => initializeTestSchema(sql));
      return { sql };
    });
  }
  let environment: Awaited<ReturnType<typeof setUp>> | undefined;
  beforeEach(async () => {
    environment = await setUp();
  });
  afterEach(async () => {
    await environment?.close();
    environment = undefined;
  });

  it("no table keeps generation, auth_epoch or email_version", async () => {
    const { sql } = environment!.value;
    const found = await sql<{ table_name: string; column_name: string }[]>`
      SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = current_schema() AND column_name = ANY(${DROPPED})
      ORDER BY table_name, column_name`;
    assert.deepEqual(found.map((c) => `${c.table_name}.${c.column_name}`), []);
  });
});
