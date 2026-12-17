/**
 * An introduction carries an identifier's KEL only through its latest establishment event: that
 * event fixes the keys its replies and exchanges are verified against, and the interaction events
 * after it change nothing a receiver needs to route answers. A root anchors two interaction events
 * for every credential it issues, so its whole KEL grows with every issuance; the introduction
 * stays the same size until the root rotates.
 */
import { strict as assert } from "node:assert";
import { ensure, run } from "effection";
import { createHabery } from "keri-ts/db/lmdb";
import { keyState } from "../src/kernel/keri.ts";

Deno.test("an identifier's key state ends at its latest establishment event", async () => {
  await run(function* () {
    const hby = yield* createHabery({
      name: crypto.randomUUID(),
      temp: true,
      skipConfig: true,
      bran: "keyStateBran0123456789",
    });
    yield* ensure(() => hby.close(true));
    const hab = hby.makeHab("root");
    for (let i = 0; i < 3; i++) hab.interact();
    assert.equal(keyState(hby, hab.pre).length, 1, "the inception alone before any rotation");
    hab.rotate();
    for (let i = 0; i < 2; i++) hab.interact();
    assert.equal(
      keyState(hby, hab.pre).length,
      5,
      "the inception, three interactions and the rotation; not the two interactions after it",
    );
  });
});
