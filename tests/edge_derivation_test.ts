import { strict as assert } from "node:assert";
import { Cigar, MtrDex, type Siger, Signer, Verfer } from "cesr";
import { incept, messagize } from "keri-ts/runtime";
import {
  canonicalizeEdgeEmail,
  deriveEdge,
  EDGE_DERIVATION_PROFILE,
  edgePublicSalt,
  validateAccountEmail,
  validateEdgePassword,
} from "../src/client/edge.ts";
import { edgeInception, validateEdgeEvidence } from "../src/client/edge-evidence.ts";
import { PROTOCOL } from "../src/keri/protocol.ts";
import vector from "./fixtures/edge_derivation.json" with { type: "json" };

function hex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function base64Bytes(value: string): Uint8Array {
  return Uint8Array.from(atob(value), (character) => character.charCodeAt(0));
}

Deno.test("edge input validation freezes the V1 normalization and framing policy", () => {
  assert.equal(canonicalizeEdgeEmail(vector.input.email), vector.input.canonicalEmail);
  assert.equal(canonicalizeEdgeEmail(" A.B+tag@Example.COM\t"), "a.b+tag@example.com");
  assert.equal(canonicalizeEdgeEmail("a@@b.com"), "a@@b.com");
  for (const value of ["", "a @example.com", "a\tb@example.com", "a@éxample.com"]) {
    assert.throws(() => canonicalizeEdgeEmail(value));
  }
  assert.equal(validateAccountEmail(vector.input.email), vector.input.canonicalEmail);
  for (const value of ["a@@b.com", "a@example", `${"a".repeat(243)}@example.com`]) {
    assert.throws(() => validateAccountEmail(value));
  }

  assert.equal(validateEdgePassword(vector.input.password), vector.input.normalizedPassword);
  assert.equal(validateEdgePassword("a".repeat(1_024)), "a".repeat(1_024));
  assert.throws(() => validateEdgePassword("a".repeat(14)), /at least 15/);
  assert.throws(() => validateEdgePassword("😀".repeat(257)), /at most 1024/);
  assert.throws(() => validateEdgePassword("valid length text\ud800"), /malformed Unicode/);

  assert.equal(EDGE_DERIVATION_PROFILE.label, "diddaemon/edge-derivation/v2");
  assert.equal(hex(edgePublicSalt(vector.input.tenant, vector.input.email)), vector.publicSaltHex);
  const other = vector.otherTenant;
  assert.equal(hex(edgePublicSalt(other.tenant, vector.input.email)), other.publicSaltHex);
  for (const tenant of ["", "Default", "ab", "-acme", "acme-"]) {
    assert.throws(() => edgePublicSalt(tenant, vector.input.email), /tenant/);
  }
  assert.deepEqual(EDGE_DERIVATION_PROFILE.outer, {
    version: 0x13,
    memoryKiB: 65_536,
    passes: 3,
    lanes: 4,
    bytes: 16,
  });
  assert.equal(EDGE_DERIVATION_PROFILE.currentPath, vector.paths.current);
});

const current = vector.nontransferable;

Deno.test("edge evidence matches the independent KERIpy vector", () => {
  const evidence = validateEdgeEvidence(current.wireBase64);
  assert.equal(evidence.aid, current.aid);
  assert.equal(evidence.key, current.key);
  assert.equal(current.key[0], MtrDex.Ed25519N);
  assert.deepEqual(evidence.inception, base64Bytes(current.wireBase64));
  assert.equal(hex(new Verfer({ qb64: current.key }).raw), vector.rawPublicKeyHex);
  assert.deepEqual(edgeInception(current.key).raw, base64Bytes(current.eventBase64));

  // A transferable-coded key (D, under an E prefix) is not an edge.
  const signer = new Signer({
    code: MtrDex.Ed25519_Seed,
    raw: new TextEncoder().encode("x".repeat(32)),
    transferable: true,
  });
  const transferable = incept([signer.verfer.qb64], {
    isith: "1",
    ndigs: [],
    nsith: "0",
    toad: 0,
    wits: [],
    cnfg: [],
    data: [],
    code: MtrDex.Blake3_256,
    version: PROTOCOL,
  });
  const sigers = [signer.sign(transferable.raw, { index: 0 }) as Siger];
  assert.throws(
    () => validateEdgeEvidence(messagize(transferable, { sigers, gvrsn: PROTOCOL })),
    /Ed25519 B code/,
  );

  assert.throws(() => validateEdgeEvidence(current.eventBase64), /signed KERI JSON inception/);
  assert.throws(() => validateEdgeEvidence(current.wireBase64.slice(0, -1)), /canonical base64/);
  const tampered = base64Bytes(current.wireBase64);
  tampered[tampered.length - 1] = tampered[tampered.length - 1] === 65 ? 66 : 65;
  assert.throws(() => validateEdgeEvidence(tampered), /signature does not match/);
  const trailing = new Uint8Array(tampered.length + 1);
  trailing.set(base64Bytes(current.wireBase64));
  trailing[trailing.length - 1] = 65;
  assert.throws(() => validateEdgeEvidence(trailing), /no trailing material/);
});

Deno.test("browser-safe derivation and inception match Python", async () => {
  const edge = await deriveEdge({
    tenant: vector.input.tenant,
    email: vector.input.email,
    password: vector.input.password,
  });
  assert.equal(edge.evidence.aid, current.aid);
  assert.equal(edge.evidence.inceptionBase64, current.wireBase64);
  assert.equal(hex(edge.signer.raw), vector.currentSeedHex);
  assert.equal(edge.signer.verfer.transferable, false);
  assert.deepEqual(edge.inception.raw, base64Bytes(current.eventBase64));
  assert.equal(edge.sigers.length, 1);
  assert.equal(edge.sigers[0].index, 0);
  const requestBase = new TextEncoder().encode("exact signed HTTP request fixture");
  const cigar = edge.signer.sign(requestBase) as Cigar;
  assert.ok(new Verfer({ qb64: edge.evidence.key }).verify(cigar.raw, requestBase));
  edge.signer.raw.fill(0);
});

Deno.test("the same email and password derive another edge in another tenant", async () => {
  const other = vector.otherTenant;
  const edge = await deriveEdge({
    tenant: other.tenant,
    email: vector.input.email,
    password: vector.input.password,
  });
  assert.equal(edge.evidence.key, other.key);
  assert.notEqual(edge.evidence.aid, current.aid);
  edge.signer.raw.fill(0);
});
