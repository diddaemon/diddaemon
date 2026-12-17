import { type Operation, type WithResolvers, withResolvers } from "effection";

/**
 * A coalescing "there is work" flag between a producer and one stage: `raise` never waits and any
 * number of raises before the stage looks are one, so a busy stage cannot hold its producers (an
 * HTTP answer to the gateway among them). The stage `wait`s, then reads the durable queue for
 * what the flag stands for.
 */
export class Wake {
  #raised = false;
  #waiting?: WithResolvers<void>;

  /** Say there is work. Returns at once. */
  raise(): void {
    this.#raised = true;
    this.#waiting?.resolve();
  }

  /** Suspend until the flag is raised, then lower it. */
  *wait(): Operation<void> {
    while (!this.#raised) {
      this.#waiting = withResolvers<void>();
      try {
        yield* this.#waiting.operation;
      } finally {
        this.#waiting = undefined;
      }
    }
    this.#raised = false;
  }
}
