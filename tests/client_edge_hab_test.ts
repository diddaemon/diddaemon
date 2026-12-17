import { strict as assert } from "node:assert";
import { call, run } from "effection";
import { createHabery } from "keri-ts/db/lmdb";
import { deriveEdge } from "../src/client/edge.ts";
import { adoptEdge, edgeAlias } from "../src/client/session.ts";
import vector from "./fixtures/edge_derivation.json" with { type: "json" };

Deno.test("the edge hab is the derived edge, signs only while held and is never stored", async () => {
  await run(function* () {
    // Not `temp`: a temp keeper stretches salty keys with weaker test parameters, which would
    // derive another key than the browser's persistent wallet.
    const dir = yield* call(() => Deno.makeTempDir({ prefix: "diddaemon-edge-hab-" }));
    const name = crypto.randomUUID();
    const open = (held: boolean) =>
      createHabery({
        name,
        headDirPath: dir,
        skipConfig: true,
        bran: "edgeHabTestBran012345",
        ...(held ? { heldSigners: [edge.signer] } : {}),
      });
    const edge = yield* call(() =>
      deriveEdge({
        tenant: vector.input.tenant,
        email: vector.input.email,
        password: vector.input.password,
      })
    );
    const pub = edge.signer.verfer.qb64;
    try {
      let hby = yield* open(true);
      adoptEdge(hby, edge);
      let hab = hby.habByName(edgeAlias(edge.evidence.aid))!;
      assert.equal(hab.pre, vector.nontransferable.aid);
      assert.equal(hab.kever!.serder.said, edge.inception.said);
      assert.equal(hab.kever!.transferable, false);
      assert.ok(hab.canSign());
      // Adopting again (a reopened wallet) keeps the one hab.
      adoptEdge(hby, edge);
      assert.equal([...hby.habs.keys()].length, 1);
      assert.equal(hby.ks.pris.get(pub) ?? null, null, "the keystore holds the edge key");
      yield* hby.close();

      // Reopened without the signer, the edge cannot sign; held at the open, it can again.
      hby = yield* open(false);
      assert.equal(hby.habByName(edgeAlias(edge.evidence.aid))!.canSign(), false);
      yield* hby.close();
      hby = yield* open(true);
      hab = hby.habByName(edgeAlias(edge.evidence.aid))!;
      assert.ok(hab.canSign());
      assert.equal(hby.ks.pris.get(pub) ?? null, null, "the keystore holds the edge key");
      yield* hby.close(true);
    } finally {
      edge.signer.raw.fill(0);
      yield* call(() => Deno.remove(dir, { recursive: true }));
    }
  });
});
