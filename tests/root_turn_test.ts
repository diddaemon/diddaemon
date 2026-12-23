/** The turn to sign for an account's root (src/kernel/stages/root-turn.ts): one stage at a time. */
import { strict as assert } from "node:assert";
import { run, sleep, spawn, withResolvers } from "effection";
import { inTurn, rootTurn } from "../src/kernel/stages/root-turn.ts";

Deno.test("a second stage signs only once the first has stored its event, also when that throws", async () => {
  await run(function* () {
    const turn = yield* rootTurn(), stored = withResolvers<void>(), seen: string[] = [];
    const first = yield* spawn(function* () {
      try {
        yield* inTurn(turn, function* () {
          seen.push("first signs");
          yield* stored.operation;
          throw new Error("refused");
        });
      } catch {
        seen.push("first ends");
      }
    });
    const second = yield* spawn(() =>
      inTurn(turn, function* () {
        seen.push("second signs");
      })
    );
    yield* sleep(0);
    assert.deepEqual(seen, ["first signs"]);
    stored.resolve();
    yield* first;
    yield* second;
    assert.equal(seen[0], "first signs");
    assert.ok(seen.includes("second signs"));
  });
});
