import { type SerderKERI, Vrsn_2_0 } from "cesr";

/** The one KERI protocol version diddaemon authors, accepts and replays. */
export const PROTOCOL = Vrsn_2_0;
const PROTOCOL_VERSION_PREFIX = "KERICAACAAJSON";

/**
 * True only for a KERI 2.0 JSON event. keri-ts 2.0.0 Kevery and KERIpy v2-spec both accept a
 * v1 event appended to a v2 KEL, so diddaemon enforces version continuity itself.
 */
export function isProtocolEvent(event: SerderKERI): boolean {
  const v = event.ked?.v;
  return event.proto === "KERI" && event.kind === "JSON" && event.pvrsn?.major === 2 &&
    event.pvrsn.minor === 0 && typeof v === "string" && v.startsWith(PROTOCOL_VERSION_PREFIX);
}

export function assertProtocolEvent(event: SerderKERI, message = "KERI 2.0 JSON event required") {
  if (!isProtocolEvent(event)) throw new Error(message);
}
