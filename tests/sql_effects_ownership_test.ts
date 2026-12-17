import { afterEach, beforeEach, describe, it } from "@std/testing/bdd";
import { openFixture } from "./fixtures/lifecycle.ts";
import { useTempDirectory } from "./fixtures/directory.ts";
import { useTestSchema } from "./fixtures/database.ts";
import { strict as assert } from "node:assert";

import { action, call, run } from "effection";
import { Baser } from "keri-ts/db";
import { createBaser } from "keri-ts/db/lmdb";
import { joined, withOwnership } from "../src/core/effects.ts";
describe("With an isolated SQL environment", () => {
  /** Acquire the environment for one case. The matching afterEach closes its owner, including failed setup. */
  function setUp() {
    return openFixture(function* () {
      const directory = yield* useTempDirectory("nested-sql-owner-");
      const { sql, connect, schema } = yield* useTestSchema("sql_effects_ownership", 3);
      return { directory, sql, connect, schema };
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

  // A stopped caller must not leave owned work running. The scenario exposes the lifetime boundary and checks the resulting state before dependencies are released.
  it("nested SQL ownership joins undelivered native acquisition and held close before either lease release", async () => {
    const { directory, sql } = environment!.value;

    const url = Deno.env.get("DIDDAEMON_TEST_DATABASE_URL");
    assert.ok(url && new URL(url).pathname.endsWith("_test"));

    const key = "nested-owner-" + crypto.randomUUID();
    let lease: Awaited<ReturnType<typeof sql.reserve>> | undefined;
    const entered = Promise.withResolvers<void>(),
      closing = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    let captured: Baser | undefined, innerReleased = false, outerReleased = false, settled = false;
    const reopen = Baser.prototype.reopen, close = Baser.prototype.close;
    Baser.prototype.reopen = function* (options) {
      const result = yield* reopen.call(this, options);
      captured = this;
      entered.resolve();
      yield* action<void>(() => () => {});
      return result;
    };
    Baser.prototype.close = function* (...args) {
      closing.resolve();
      yield* call(() => release.promise);
      const [cleanup] = yield* joined(() => lease!`SELECT 1 AS live`);
      assert.equal(cleanup.live, 1, "owned cleanup may finish SQL before admission closes");
      return yield* close.apply(this, args);
    };
    const task = run(() =>
      withOwnership(() =>
        withOwnership(function* () {
          lease = yield* joined(() => sql.reserve());
          yield* joined(() => lease!`SELECT pg_advisory_lock(hashtextextended(${key},0))`);
          yield* call(() => createBaser({ name: "public", headDirPath: directory, temp: false }));
        }, async () => {
          assert.equal(captured!.opened, false);
          await lease!`SELECT pg_advisory_unlock_all()`;
          lease!.release();
          innerReleased = true;
        }), () => {
        assert.equal(innerReleased, true);
        outerReleased = true;
        return Promise.resolve();
      })
    );
    void task.catch(() => {});
    let halted: Promise<void> | undefined;
    try {
      await entered.promise;
      halted = Promise.resolve(task.halt()).then(() => {
        settled = true;
      });
      await closing.promise;
      assert.equal(captured!.opened, true);
      assert.equal(innerReleased, false);
      assert.equal(outerReleased, false);
      assert.equal(settled, false);
      const [probe] = await sql`SELECT pg_try_advisory_lock(hashtextextended(${key},0)) locked`;
      assert.equal(probe.locked, false);
      release.resolve();
      await halted;
      assert.equal(captured!.opened, false);
      assert.equal(innerReleased, true);
      assert.equal(outerReleased, true);
    } finally {
      release.resolve();
      await (halted ?? Promise.resolve(task.halt()));
      Baser.prototype.reopen = reopen;
      Baser.prototype.close = close;
    }
  });
});

/** Keep the inputs and observable outcomes together: the actions below establish the behavior named by this test, including its negative cases. */
Deno.test("SQL owned work errors remain catchable by the original caller", async () => {
  const releases: string[] = [];
  await run(function* () {
    let caught = false;
    try {
      yield* withOwnership(() =>
        withOwnership(function* () {
          yield* call(() => Promise.resolve());
          throw new Error("expected work failure");
        }, () => {
          releases.push("inner");
          return Promise.resolve();
        }), () => {
        releases.push("outer");
        return Promise.resolve();
      });
    } catch (error) {
      assert.equal((error as Error).message, "expected work failure");
      caught = true;
    }
    assert.equal(caught, true);
    assert.deepEqual(releases, ["inner", "outer"]);
    yield* call(() => Promise.resolve());
  });
});
