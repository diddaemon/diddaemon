/** The probe that attributes an open Unit of Work to the code that asked for it. */
import { strict as assert } from "node:assert";
import { run, scoped } from "effection";
import { commit, readView, unitOfWork } from "../src/core/ports/unit-of-work.ts";
import { MemoryRoleDatabase } from "./support/memory/database.ts";
import { WatchedDatabase } from "./support/watched.ts";

Deno.test("openFrom counts the Units of Work and views a path asked for, and only those", async () => {
  await run(function* () {
    const db = new WatchedDatabase(new MemoryRoleDatabase());
    yield* scoped(function* () {
      const s = yield* unitOfWork(db);
      // Asked for by this file, and by no stage.
      assert.equal(db.open, 1);
      assert.equal(db.openFrom("tests/watched_test.ts"), 1);
      assert.equal(db.openFrom("src/kernel/stages/"), 0);
      yield* commit(s);
    });
    yield* scoped(function* () {
      yield* readView(db);
      assert.equal(db.openFrom("tests/watched_test.ts"), 1);
    });
    assert.deepEqual([db.open, db.openFrom("tests/watched_test.ts")], [0, 0]);
  });
});
