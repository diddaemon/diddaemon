import { bytesEqual, parseCounter, SerderKERI, Siger, smell, Verfer } from "cesr";
import { messagize } from "keri-ts/runtime";
import { isProtocolEvent, PROTOCOL } from "./protocol.ts";

/** A verified single-signature KERI 2.0 inception and the exact wire it arrived as. */
export type SignedInception = Readonly<{
  event: SerderKERI;
  key: string;
  verfer: Verfer;
  wire: Uint8Array;
  wireBase64: string;
}>;

export function standardBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function decodeStandardBase64(value: string): Uint8Array {
  if (
    value.length === 0 || value.length % 4 !== 0 ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)
  ) {
    throw new Error("inception evidence must be canonical base64");
  }
  const binary = atob(value);
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  if (standardBase64(bytes) !== value) {
    throw new Error("inception evidence must be canonical base64");
  }
  return bytes;
}

/**
 * Parse and verify one signed inception wire, given as bytes or canonical base64: a KERI 2.0
 * JSON `icp` whose SAID checks, with one current key under threshold 1, followed by exactly one
 * index-zero controller signature by that key and no trailing event or attachment material.
 * Each caller applies its own profile to the event on top of this.
 */
export function parseSignedInception(input: Uint8Array | string): SignedInception {
  const wire = typeof input === "string" ? decodeStandardBase64(input) : input.slice();
  const { smellage } = smell(wire);
  if (smellage.proto !== "KERI" || smellage.kind !== "JSON" || smellage.size >= wire.length) {
    throw new Error("evidence must contain one signed KERI JSON inception");
  }
  const event = new SerderKERI({ raw: wire.slice(0, smellage.size) });
  if (
    !isProtocolEvent(event) || event.ilk !== "icp" || event.sn !== 0 ||
    event.keys.length !== 1 || event.tholder?.num !== 1n
  ) {
    throw new Error("evidence must be a KERI 2.0 single-key inception");
  }

  const attachments = wire.slice(smellage.size);
  const counter = parseCounter(attachments, PROTOCOL, "txt");
  if (counter.name !== "ControllerIdxSigs") {
    throw new Error("inception must have exactly one controller signature");
  }
  const siger = new Siger({ qb64b: attachments.slice(counter.fullSize) });
  // A v2 counter counts quadlets, so require the exact canonical one-signature encoding.
  if (
    siger.index !== 0 || siger.ondex !== 0 ||
    counter.fullSize + siger.fullSize !== attachments.length ||
    !bytesEqual(messagize(event, { sigers: [siger], gvrsn: PROTOCOL }), wire)
  ) {
    throw new Error("inception must have one index-zero signature and no trailing material");
  }
  const key = event.keys[0];
  const verfer = new Verfer({ qb64: key });
  if (!verfer.verify(siger.raw, event.raw)) {
    throw new Error("inception signature does not match its current key");
  }
  return Object.freeze({ event, key, verfer, wire, wireBase64: standardBase64(wire) });
}
