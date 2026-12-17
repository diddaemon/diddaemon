import { PROTOCOL } from "../../src/keri/protocol.ts";
import { messagize } from "keri-ts/runtime";
import { type Siger, Signer } from "cesr";
import { edgeInception } from "../../src/client/edge-evidence.ts";

/** A random non-transferable edge with its signed inception wire. */
export function testEdge() {
  const signer = new Signer({
    code: "A",
    raw: crypto.getRandomValues(new Uint8Array(32)),
    transferable: false,
  });
  const event = edgeInception(signer.verfer.qb64);
  return {
    signer,
    wire: messagize(event, {
      sigers: [signer.sign(event.raw, { index: 0 }) as Siger],
      gvrsn: PROTOCOL,
    }),
  };
}
