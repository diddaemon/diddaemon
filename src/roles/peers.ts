import { type Operation, sleep } from "effection";
import type { InternalPeers } from "../core/app/peers.ts";

/** How soon a peer that is not yet pinned is tried again. */
const RETRY_MS = 1_000;
/** The longest wait between attempts while attempts fail. */
const BACKOFF_MS = 30_000;
/** How often pinned peers are checked to still announce the AID pinned. */
const RECHECK_MS = 30_000;

/**
 * Establish `slots` of `peers` (resolve and pin each), then keep checking them, for as long as
 * the caller's scope lives. One failing attempt is logged and retried with a growing wait, never
 * fatal; a refusal is logged once, at error level, when the slot first reads refused. A peer that
 * is pinned is checked again every {@link RECHECK_MS}, so a replaced identity shows up as a refusal
 * (`/readyz` on the gateway, the role's `/health`) and not only as refused requests.
 */
export function* keepPeersEstablished(
  peers: InternalPeers,
  slots: readonly string[],
): Operation<never> {
  const reported = new Set<string>();
  let wait = RETRY_MS;
  while (true) {
    let failed = false;
    for (const slot of slots) {
      try {
        yield* peers.establish(slot);
      } catch (error) {
        failed = true;
        console.error(`establishing the ${slot} identity failed`, error);
      }
      const refusal = peers.refusal(slot);
      if (refusal === undefined) reported.delete(slot);
      else if (!reported.has(slot)) {
        reported.add(slot);
        console.error(`${refusal}: refused, and not replaced`);
      }
    }
    if (failed) wait = Math.min(wait * 2, BACKOFF_MS);
    else wait = peers.ready() ? RECHECK_MS : RETRY_MS;
    yield* sleep(wait);
  }
}
