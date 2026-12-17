import { strict as assert } from "node:assert";
import { run } from "effection";
import { Diger, type Siger, Signer } from "cesr";
import { createHabery } from "keri-ts/db/lmdb";
import { edgeInception } from "../src/client/edge-evidence.ts";
import { rootInception, rootRotation } from "../src/keri/root.ts";
import { PROTOCOL } from "../src/keri/protocol.ts";

const decoder = new TextDecoder();

function signer(seed: number, transferable: boolean): Signer {
  return new Signer({ code: "A", raw: new Uint8Array(32).fill(seed), transferable });
}

/** The digest a custodian commits to for the transferable key made from `seed`. */
function nextDigest(seed: number): string {
  const code = "E";
  const raw = Diger.digest(signer(seed, true).verfer.qb64b, code);
  return new Diger({ code, raw }).qb64;
}

/** Fixed keys: a non-transferable lead, a custodian's current key and its next-key digest. */
const lead = signer(1, false).verfer.qb64;
const custodian = signer(2, true).verfer.qb64;
const custodianNext = nextDigest(3);
const newLead = signer(4, false).verfer.qb64;
const newCustodian = signer(3, true).verfer.qb64;
const newCustodianNext = nextDigest(5);

const VECTOR = {
  inception: {
    said: "ECBwk11urf6BK--sK2greP_7JYckRPcD2uiw3XxjeREx",
    raw:
      '{"v":"KERICAACAAJSONAAFi.","t":"icp","d":"ECBwk11urf6BK--sK2greP_7JYckRPcD2uiw3XxjeREx","i":"ECBwk11urf6BK--sK2greP_7JYckRPcD2uiw3XxjeREx","s":"0","kt":["1","0"],"k":["BIqI4910CfGV_VLbLTy6XXLKZwm_HZQSG_N0iAG0D29c","DIE5dw6ofRdfVqNUZsNMfszLjYqRtO43ol32D1uPybOU"],"nt":"1","n":["EPFVfkiup3gnZfie_uvzwqom55GaRhNBKiXQhd3JGTGV"],"bt":"0","b":[],"c":[],"a":[]}',
  },
  rotation: {
    said: "EG0puQQnOct0o87i6-LTEzw-_OsZigzaIwtLSmtWZ98G",
    raw:
      '{"v":"KERICAACAAJSONAAGe.","t":"rot","d":"EG0puQQnOct0o87i6-LTEzw-_OsZigzaIwtLSmtWZ98G","i":"ECBwk11urf6BK--sK2greP_7JYckRPcD2uiw3XxjeREx","s":"1","p":"ECBwk11urf6BK--sK2greP_7JYckRPcD2uiw3XxjeREx","kt":["1","0"],"k":["BMqTrBcFGHBx1nuDx_8O_oEI6OxFMFdddyaHkzPb2r58","DO1JKMYo0cLG6ukDOJBZlWEpWSc6XGP5NjbBRhSshzfR"],"nt":"1","n":["EBBsHn8hdlTZ40cJ2Y2gyCTqLrDkCZ59OiXsmsPagQOY"],"bt":"0","br":[],"ba":[],"c":[],"a":[]}',
  },
};

Deno.test("root builders: fixed vectors", () => {
  const icp = rootInception(lead, custodian, custodianNext);
  assert.equal(icp.said, VECTOR.inception.said);
  assert.equal(icp.pre, VECTOR.inception.said);
  assert.equal(decoder.decode(icp.raw), VECTOR.inception.raw);
  assert.equal(icp.pvrsn.major, PROTOCOL.major);

  const rot = rootRotation(icp.pre!, icp.said!, 1, newLead, newCustodian, newCustodianNext);
  assert.equal(rot.said, VECTOR.rotation.said);
  assert.equal(decoder.decode(rot.raw), VECTOR.rotation.raw);
  assert.equal(rot.sn, 1);
});

/**
 * The builders against keri-ts: a Habery holding the lead and the custodian makes the group with
 * `makeGroupHab` and rotates it with `rotateGroupHab`; the builders must give the same events.
 * `leadKind` is the lead's hab: the holder's edge (non-transferable, held, never stored) or a
 * transferable identifier (the service-led account's service signer).
 */
function equalsKeriTs(leadKind: "edge" | "transferable") {
  return () =>
    run(function* () {
      const held = signer(7, false);
      const hby = yield* createHabery({
        name: crypto.randomUUID(),
        temp: true,
        skipConfig: true,
        bran: "rootBuilderBran012345",
        heldSigners: [held],
      });
      try {
        let leadHab;
        if (leadKind === "edge") {
          const event = edgeInception(held.verfer.qb64);
          const sigers = [held.sign(event.raw, { index: 0 }) as Siger];
          leadHab = hby.makeSignedHab("lead", undefined, { serder: event, sigers });
          assert.equal(leadHab.kever!.transferable, false);
        } else {
          leadHab = hby.makeHab("lead");
          assert.equal(leadHab.kever!.transferable, true);
        }
        const custodianHab = hby.makeHab("custodian");
        const smids = [leadHab.pre, custodianHab.pre], rmids = [custodianHab.pre];
        const thresholds = { isith: ["1", "0"], nsith: "1", toad: 0 };

        const made = hby.makeGroupHab("account", leadHab, smids, rmids, undefined, thresholds);
        assert.equal(hby.db.getKever(made.hab.pre)?.said, made.serder.said);
        const built = rootInception(
          leadHab.kever!.verfers[0].qb64,
          custodianHab.kever!.verfers[0].qb64,
          custodianHab.kever!.ndigers[0].qb64,
        );
        assert.equal(built.said, made.serder.said);
        assert.equal(built.pre, made.serder.pre);
        assert.deepEqual(built.raw, made.serder.raw);

        custodianHab.rotate();
        const head = hby.db.getKever(made.hab.pre)!;
        const priorSaid = head.said, sn = head.sn + 1;
        const rotated = hby.rotateGroupHab("account", smids, rmids, {
          isith: thresholds.isith,
          nsith: thresholds.nsith,
        });
        const builtRot = rootRotation(
          made.hab.pre,
          priorSaid,
          sn,
          leadHab.kever!.verfers[0].qb64,
          custodianHab.kever!.verfers[0].qb64,
          custodianHab.kever!.ndigers[0].qb64,
        );
        assert.equal(rotated.serder.sn, 1);
        assert.equal(builtRot.said, rotated.serder.said);
        assert.deepEqual(builtRot.raw, rotated.serder.raw);
      } finally {
        yield* hby.close(true);
      }
    });
}

Deno.test("root builders equal keri-ts, lead a non-transferable edge", equalsKeriTs("edge"));
Deno.test(
  "root builders equal keri-ts, lead a transferable identifier",
  equalsKeriTs("transferable"),
);
