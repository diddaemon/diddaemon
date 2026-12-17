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
import {
  createAgentRuntime,
  FetchHttpClient,
  messagize,
  rotate,
  settleRuntimeIngress,
  systemClock,
} from "keri-ts/runtime";
import { PROTOCOL } from "../src/keri/protocol.ts";
import { kel, keyState } from "../src/kernel/keri.ts";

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

Deno.test("key state includes a recovery rotation that superseded an interaction", async () => {
  await run(function* () {
    const open = function* () {
      const hby = yield* createHabery({
        name: crypto.randomUUID(),
        temp: true,
        skipConfig: true,
        bran: "keyStateBran0123456789",
      });
      yield* ensure(() => hby.close(true));
      return hby;
    };
    const hby = yield* open();
    const hab = hby.makeHab("root", undefined, { version: PROTOCOL });
    const inception = hab.kever!.said;
    hab.interact();
    hab.interact();
    const interactions = kel(hby, hab.pre);
    // Rotate at sequence 1, over both interactions. A peer that saw those first holds four events
    // in the order it saw them, and the rotation is the last though its sequence number is 1.
    const [verfers, digers] = hab.mgr.rotate({ pre: hab.pre, temp: true });
    const keys = verfers.map((verfer) => verfer.qb64);
    const recovery = rotate(hab.pre, keys, inception, {
      sn: 1,
      ndigs: digers.map((diger) => diger.qb64),
      version: PROTOCOL,
    });
    const signed = messagize(recovery, {
      sigers: hab.mgr.sign(recovery.raw, keys, true),
      pipelined: false,
    });
    const peer = yield* open();
    const runtime = yield* createAgentRuntime(peer, new FetchHttpClient(), systemClock, {});
    yield* settleRuntimeIngress(runtime, [...interactions, signed]);
    assert.equal(peer.db.getKever(hab.pre)?.lastEst.d, recovery.said);
    assert.equal(keyState(peer, hab.pre).length, 4);
  });
});
