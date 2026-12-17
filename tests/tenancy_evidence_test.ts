import { strict as assert } from "node:assert";
import { Diger, MtrDex, type Siger, Signer } from "cesr";
import { incept, messagize } from "keri-ts/runtime";
import { PROTOCOL } from "../src/keri/protocol.ts";
import { standardBase64 } from "../src/keri/inception.ts";
import { validateControllerEvidence } from "../src/tenancy/evidence.ts";

function signer(fill: string, transferable = true): Signer {
  return new Signer({
    code: MtrDex.Ed25519_Seed,
    raw: new TextEncoder().encode(fill.repeat(32)),
    transferable,
  });
}

type Options = Parameters<typeof incept>[1];

function signedInception(signers: Signer[], options: Options = {}): Uint8Array {
  const next = signer("n");
  const event = incept(signers.map((s) => s.verfer.qb64), {
    isith: "1",
    ndigs: signers[0].verfer.transferable
      ? [
        new Diger({
          code: MtrDex.Blake3_256,
          raw: Diger.digest(next.verfer.qb64b, MtrDex.Blake3_256),
        }).qb64,
      ]
      : [],
    nsith: signers[0].verfer.transferable ? "1" : "0",
    toad: 0,
    wits: [],
    cnfg: [],
    data: [],
    version: PROTOCOL,
    ...options,
  });
  const sigers = [signers[0].sign(event.raw, { index: 0 }) as Siger];
  return messagize(event, { sigers, gvrsn: PROTOCOL });
}

Deno.test("controller evidence accepts D, E and B prefixed single-key inceptions", () => {
  const transferable = signer("a");
  const cases = [
    { wire: signedInception([transferable]), prefix: "D" },
    { wire: signedInception([transferable], { code: MtrDex.Blake3_256 }), prefix: "E" },
    { wire: signedInception([signer("b", false)]), prefix: "B" },
  ];
  for (const { wire, prefix } of cases) {
    const base64 = standardBase64(wire);
    const evidence = validateControllerEvidence(base64);
    assert.equal(evidence.aid[0], prefix);
    assert.equal(evidence.inceptionBase64, base64);
    if (prefix !== "E") assert.equal(evidence.aid, evidence.key);
  }
});

Deno.test("controller evidence refuses what the host cannot trust as one key", () => {
  const a = signer("a");
  const refuse = (wire: Uint8Array, pattern: RegExp) =>
    assert.throws(() => validateControllerEvidence(standardBase64(wire)), pattern);

  refuse(
    signedInception([a, signer("c")], { isith: "1", code: MtrDex.Blake3_256 }),
    /single-key inception/,
  );
  const witness = signer("w", false).verfer.qb64;
  refuse(
    signedInception([a], { code: MtrDex.Blake3_256, wits: [witness], toad: 1 }),
    /no witnesses/,
  );
  refuse(
    signedInception([a], { code: MtrDex.Blake3_256, delpre: signedPrefix() }),
    /single-key inception/,
  );

  const good = signedInception([a]);
  const forged = good.slice();
  forged[forged.length - 1] = forged[forged.length - 1] === 65 ? 66 : 65;
  refuse(forged, /signature does not match/);
  const trailing = new Uint8Array(good.length + 4);
  trailing.set(good);
  trailing.set(new TextEncoder().encode("AAAA"), good.length);
  refuse(trailing, /no trailing material/);
});

function signedPrefix(): string {
  return incept([signer("d").verfer.qb64], {
    isith: "1",
    ndigs: [],
    nsith: "0",
    code: MtrDex.Blake3_256,
    version: PROTOCOL,
  }).pre!;
}
