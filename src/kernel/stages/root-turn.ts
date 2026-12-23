/**
 * The turn to sign for an account's root. Two stages of one Agent author events in the root's KEL
 * at the same time: `rootWrites` anchors a registry's inception or a revocation, and `exchanges`
 * approves the registry update of an issuance the holder answered. keri-ts signs an approved
 * update's anchor before it stores it, so a second event authored in between would be signed at the
 * same sequence number, and members that saw them in another order would keep different KELs. Each
 * stage therefore takes the turn before it looks at the root's pending event and gives it back once
 * its own event is stored.
 */
import type { Operation } from "effection";
import { type Connection, connection } from "../../core/flow/connection.ts";

/** A connection that holds the one turn while no stage has it. */
export type RootTurn = Connection<"turn">;

/** The turn of one Agent's root, free. */
export function* rootTurn(): Operation<RootTurn> {
  const turn: RootTurn = connection(1);
  yield* turn.outlet.send("turn");
  return turn;
}

/** Run `body` while holding the turn; the other stage waits until it ends, however it ends. */
export function* inTurn<T>(turn: RootTurn, body: () => Operation<T>): Operation<T> {
  yield* turn.inlet.receive();
  try {
    return yield* body();
  } finally {
    yield* turn.outlet.send("turn");
  }
}
