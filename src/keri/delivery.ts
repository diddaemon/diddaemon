import type { Operation } from "effection";
import { DELIVERY_WAIT_MS, type Poster, type PosterOutcomes } from "keri-ts/runtime";

/**
 * Wait until keri-ts's Poster has handed over the message it was given `outcomes` with. Throws,
 * naming `what`, unless every target took it: also when no outcome came within keri-ts's own limit
 * for one message ({@link DELIVERY_WAIT_MS}). The message is then still queued, so a caller that
 * sends it again may deliver it twice, which every message sent this way allows.
 */
export function* requireSent(
  postman: Poster,
  outcomes: PosterOutcomes,
  what: string,
): Operation<void> {
  const outcome = yield* postman.wait(outcomes, DELIVERY_WAIT_MS);
  if (outcome.kin === "sent") return;
  throw new Error(`${what} ${outcome.kin}: ${outcome.error}`);
}
