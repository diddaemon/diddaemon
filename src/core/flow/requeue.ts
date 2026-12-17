import { type Operation, race, sleep } from "effection";
import type { Inlet } from "./connection.ts";

const TIMEOUT = Symbol("a parked item is due");

/**
 * The back of a stage's queue for the items that wait: an item waiting on remote evidence
 * goes behind the ones that can run, with a not-before time kept in memory. A stage `next`s from
 * its inlet and this place together, so a due item and a new one are served in the order they
 * become runnable, and a parked item never holds the stage.
 */
export class Requeue<T> {
  readonly #parked: { ip: T; due: number }[] = [];

  /** How many items wait. */
  get size(): number {
    return this.#parked.length;
  }

  /** Put `ip` at the back, not to run again before `delayMs` have passed. */
  park(ip: T, delayMs: number): void {
    this.#parked.push({ ip, due: Date.now() + delayMs });
  }

  /** The next item to run: the oldest parked one that is due, else what `inlet` brings first. */
  *next(inlet: Inlet<T>): Operation<T> {
    while (true) {
      const now = Date.now();
      const ready = this.#parked.findIndex((parked) => parked.due <= now);
      if (ready >= 0) return this.#parked.splice(ready, 1)[0].ip;
      if (this.#parked.length === 0) return yield* inlet.receive();
      const wait = Math.min(...this.#parked.map((parked) => parked.due)) - now;
      const first = yield* race([inlet.receive(), timeout(wait)]);
      if (first !== TIMEOUT) return first as T;
    }
  }
}

function* timeout(ms: number): Operation<typeof TIMEOUT> {
  yield* sleep(ms);
  return TIMEOUT;
}
