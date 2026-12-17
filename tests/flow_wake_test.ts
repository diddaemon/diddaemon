import { strict as assert } from "node:assert";
import { run, sleep, spawn } from "effection";
import { Wake } from "../src/core/flow/wake.ts";

Deno.test("a wake raised while nobody waits is one wake, never makes its producer wait, and lowers once taken", async () => {
  await run(function* () {
    const wake = new Wake();
    // Any number of raises, with nobody waiting, return at once and are one.
    for (let n = 0; n < 5; n++) wake.raise();
    yield* wake.wait();

    // A waiter is released by a raise made after it began to wait, and only once.
    let released = 0;
    const waiter = yield* spawn(function* () {
      yield* wake.wait();
      released++;
      yield* wake.wait();
      released++;
    });
    yield* sleep(0);
    assert.equal(released, 0);
    wake.raise();
    yield* sleep(0);
    assert.equal(released, 1);
    // Raised twice while its consumer is busy elsewhere, it is one wake.
    const busy = new Wake();
    busy.raise();
    busy.raise();
    yield* busy.wait();
    wake.raise();
    yield* waiter;
    assert.equal(released, 2);
  });
});
