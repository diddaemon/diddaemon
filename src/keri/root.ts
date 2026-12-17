import type { SerderKERI } from "cesr";
import { incept, rotate } from "keri-ts/runtime";
import { PROTOCOL } from "./protocol.ts";

/** An account root's key list: the lead signs first and alone meets the threshold. */
const SIGNING_THRESHOLD = ["1", "0"];
/** Only the custodian's next key is committed, and it alone satisfies the next threshold. */
const NEXT_THRESHOLD = "1";

/** Self-addressing (Blake3-256) prefix, as keri-ts group identifiers are. */
const DIGEST_PREFIX_CODE = "E";

/**
 * The only inception an account root may have: signing members `[lead, custodian]` with
 * thresholds `["1","0"]`, next-key commitment `[custodianNext]` at threshold `"1"`, no witnesses,
 * no configuration, no data, and a digest prefix. All arguments are qb64.
 *
 * It is the event keri-ts's `makeGroupHab` makes for the same members and thresholds, so the
 * client and custody compute the same SAID without exchanging a proposal.
 */
export function rootInception(
  leadKey: string,
  custodianKey: string,
  custodianNext: string,
): SerderKERI {
  return incept([leadKey, custodianKey], {
    isith: SIGNING_THRESHOLD,
    ndigs: [custodianNext],
    nsith: NEXT_THRESHOLD,
    toad: 0,
    wits: [],
    cnfg: [],
    data: [],
    code: DIGEST_PREFIX_CODE,
    version: PROTOCOL,
  });
}

/**
 * The only rotation an account root may have: the same shape as {@link rootInception}, with no
 * witness change and no data. `root` is the prefix, `priorSaid` the SAID of the event before it,
 * and `sn` the new event's sequence number (at least 1). Keys and digests are qb64. It is the
 * event keri-ts's `rotateGroupHab` makes once the members have rotated.
 */
export function rootRotation(
  root: string,
  priorSaid: string,
  sn: number,
  leadKey: string,
  custodianKey: string,
  custodianNext: string,
): SerderKERI {
  return rotate(root, [leadKey, custodianKey], priorSaid, {
    sn,
    isith: SIGNING_THRESHOLD,
    ndigs: [custodianNext],
    nsith: NEXT_THRESHOLD,
    toad: 0,
    wits: [],
    cuts: [],
    adds: [],
    data: [],
    version: PROTOCOL,
  });
}
