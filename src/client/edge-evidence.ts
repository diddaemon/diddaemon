import { bytesEqual, encodeB64, MtrDex, type SerderKERI } from "cesr";
import { sha256 } from "@noble/hashes/sha2.js";
import { incept } from "keri-ts/runtime";
import { parseSignedInception } from "../keri/inception.ts";
import { PROTOCOL } from "../keri/protocol.ts";

export type EdgePublicEvidence = Readonly<{
  aid: string;
  key: string;
  keyFingerprint: string;
  inception: Uint8Array;
  inceptionBase64: string;
}>;

/**
 * The one inception an edge with current key `key` may have: one non-transferable (B) Ed25519
 * key, so a basic prefix that can never rotate, and no next key. As a group member the edge reads
 * its group's mailbox with a cigar-signed poll that the account's agent checks against the
 * group's current keys.
 */
export function edgeInception(key: string): SerderKERI {
  return incept([key], {
    isith: "1",
    ndigs: [],
    nsith: "0",
    toad: 0,
    wits: [],
    cnfg: [],
    data: [],
    version: PROTOCOL,
  });
}

/**
 * Validate the complete, signed inception wire used as public client-edge evidence.
 *
 * The accepted KERI 2.0 profile is exact: the {@link edgeInception} of one non-transferable
 * (B) Ed25519 key, with exactly one index-zero controller signature and no trailing event or
 * attachment material.
 */
export function validateEdgeEvidence(input: Uint8Array | string): EdgePublicEvidence {
  const { event, key, verfer, wire, wireBase64 } = parseSignedInception(input);
  if (key[0] !== MtrDex.Ed25519N) {
    throw new Error("edge inception key must use the Ed25519 B code");
  }
  if (!bytesEqual(edgeInception(key).raw, event.raw)) {
    throw new Error("edge inception is not the canonical KERI 2.0 profile");
  }
  return Object.freeze({
    aid: event.pre!,
    key,
    keyFingerprint: encodeB64(sha256(verfer.raw)),
    inception: wire,
    inceptionBase64: wireBase64,
  });
}
