import { call, type Operation, resource, type WithResolvers, withResolvers } from "effection";
import type { Database, Transaction } from "../../src/core/ports/unit-of-work.ts";

/**
 * A {@link Database} that counts the Units of Work and read views open at this moment, so a stub
 * standing where a network call would be can prove none is open when it is called.
 */
export class WatchedDatabase<S extends object, R extends object> implements Database<S, R> {
  #open = 0;

  constructor(readonly inner: Database<S, R>) {}

  #failures = 0;
  #passes = 0;

  /**
   * Make `count` Units of Work fail to open, as a store that blips does: the next ones, or with
   * `after` the ones that follow the next `after`, which open as usual.
   */
  failNext(count: number, after = 0): void {
    this.#failures = count;
    this.#passes = after;
    this.#breakWhen = undefined;
    this.#broken = false;
  }

  #breakWhen?: () => Promise<boolean>;
  #broken = false;

  /**
   * After every write that ends, ask `when`; once it says yes, every later write fails, as a store
   * that went away does, until {@link failNext} (with 0) mends it. The evidence names the moment,
   * so a test does not count writes that other stages may make first.
   */
  failWritesAfter(when: () => Promise<boolean>): void {
    this.#breakWhen = when;
    this.#broken = false;
  }

  #hold?: { when: () => Promise<boolean>; gate?: WithResolvers<void> };
  #waiting?: WithResolvers<void>;

  /**
   * After every write that ends, ask `when`; once it says yes, the next view waits at its start
   * until {@link release}, and the views after it do not. A test uses it to stop a stage at the
   * first look after a write it names.
   */
  holdViewsAfterWrite(when: () => Promise<boolean>): void {
    this.#hold = { when };
  }

  /** Let the views held by {@link holdViewsAfterWrite} go, and hold none after. */
  release(): void {
    this.#hold?.gate?.resolve();
    this.#waiting?.resolve();
    this.#hold = undefined;
  }

  /** Whether a view waits now. */
  get held(): boolean {
    return !!this.#waiting;
  }

  /** Where each Unit of Work and view open now was asked for: the stack of its opening. */
  readonly #openedBy = new Set<{ stack: string }>();

  /**
   * How many Units of Work and views are open now that were asked for by code whose file path
   * contains `path`: a test that asks whether a stage holds one at a send names the stage's
   * directory, so a Unit of Work another stage of the role has open (the report stage, the
   * opening's fact) is not counted against it.
   */
  openFrom(path: string): number {
    return [...this.#openedBy].filter((holder) => holder.stack.includes(path)).length;
  }

  /** How many Units of Work and views are open now. */
  get open(): number {
    return this.#open;
  }

  write(): Operation<Transaction<S>> {
    // deno-lint-ignore no-this-alias
    const watched = this;
    // Called while the stage's own generator runs, so this stack names the stage.
    const holder = { stack: new Error().stack ?? "" };
    return resource(function* (provide) {
      if (watched.#broken) throw new Error("simulated role database failure");
      if (watched.#passes > 0) {
        watched.#passes--;
      } else if (watched.#failures > 0) {
        watched.#failures--;
        throw new Error("simulated role database failure");
      }
      watched.#open++;
      watched.#openedBy.add(holder);
      try {
        yield* provide(yield* watched.inner.write());
      } finally {
        watched.#open--;
        watched.#openedBy.delete(holder);
        if (watched.#breakWhen && !watched.#broken && (yield* call(watched.#breakWhen))) {
          watched.#broken = true;
        }
        const hold = watched.#hold;
        if (hold && !hold.gate && !watched.#waiting && (yield* call(hold.when))) {
          hold.gate = withResolvers<void>();
        }
      }
    });
  }

  view(): Operation<R> {
    // deno-lint-ignore no-this-alias
    const watched = this;
    const holder = { stack: new Error().stack ?? "" };
    return resource(function* (provide) {
      const gate = watched.#hold?.gate;
      if (gate && watched.#hold) {
        watched.#hold.gate = undefined;
        watched.#waiting = gate;
        yield* gate.operation;
      }
      watched.#open++;
      watched.#openedBy.add(holder);
      try {
        yield* provide(yield* watched.inner.view());
      } finally {
        watched.#open--;
        watched.#openedBy.delete(holder);
      }
    });
  }
}

/** A clock the test moves. */
export function steppedClock(start = Date.parse("2030-01-01T00:00:00.000Z")) {
  let now = start;
  return {
    now: () => new Date(now),
    advance: (ms: number) => void (now += ms),
  };
}
