import { describe } from "@std/testing/bdd";
import { call } from "effection";
import { strict as assert } from "node:assert";
import { contractCases, type MakeDatabase, writeIn } from "./harness.ts";

/** Attempts per minute and key. */
export function rateLimitStoreContract(adapter: string, make: MakeDatabase) {
  describe(`${adapter}: RateLimitStore`, () => {
    const test = contractCases(make);

    test("each hit counts one more attempt of its key in its minute", function* (db) {
      const counts = yield* writeIn(db, (s) =>
        call(async () => [
          await s.rateLimits.hit(5, "a"),
          await s.rateLimits.hit(5, "a"),
          await s.rateLimits.hit(5, "b"),
          await s.rateLimits.hit(6, "a"),
        ]));
      assert.deepEqual(counts, [1, 2, 1, 1]);
      assert.equal(yield* writeIn(db, (s) => call(() => s.rateLimits.hit(5, "a"))), 3);
    });

    test(
      "prune forgets the minutes before the one given and keeps it and the later ones",
      function* (db) {
        const read = yield* writeIn(db, (s) =>
          call(async () => {
            await s.rateLimits.hit(10, "a");
            await s.rateLimits.hit(10, "a");
            await s.rateLimits.hit(10, "b");
            await s.rateLimits.hit(11, "a");
            await s.rateLimits.hit(12, "a");
            const pruned = await s.rateLimits.prune(11);
            return {
              pruned,
              forgotten: await s.rateLimits.hit(10, "a"),
              previous: await s.rateLimits.hit(11, "a"),
              current: await s.rateLimits.hit(12, "a"),
            };
          }));
        assert.deepEqual(read, { pruned: 2, forgotten: 1, previous: 2, current: 2 });
      },
    );
  });
}
