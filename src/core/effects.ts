import { call, createContext, type Operation, scoped, type Task, useScope } from "effection";

class OwnedEffects {
  private pending = new Set<Promise<unknown>>();
  private closed = false;
  constructor(private parent?: OwnedEffects) {}
  assertOpen(): void {
    if (this.closed) throw new Error("effect ownership is closing");
    this.parent?.assertOpen();
  }
  track<T>(pending: Promise<T>): void {
    this.pending.add(pending);
    this.parent?.track(pending);
    void pending.then(() => this.pending.delete(pending), () => this.pending.delete(pending));
  }
  async closeAndDrain(): Promise<void> {
    this.closed = true;
    await Promise.allSettled([...this.pending]);
  }
}
const effectsContext = createContext<OwnedEffects>("diddaemon.effects");

/** Writer cleanup must explicitly drain its pending effects; nested operation cleanup alone does not order release. */
export function* withOwnership<T>(
  work: () => Operation<T>,
  release: () => PromiseLike<void>,
): Operation<T> {
  return yield* scoped(function* () {
    const parent = yield* effectsContext.get();
    parent?.assertOpen();
    const effects = new OwnedEffects(parent);
    let finished!: () => void;
    const completion = new Promise<void>((resolve) => {
      finished = resolve;
    });
    // An ancestor must retain ownership until nested owners have also released their leases.
    parent?.track(completion);
    const scope = yield* useScope();
    let owned: Task<{ ok: true; value: T } | { ok: false; error: unknown }> | undefined;
    try {
      yield* effectsContext.set(effects);
      owned = scope.run(function* () {
        try {
          return { ok: true as const, value: yield* work() };
        } catch (error) {
          return { ok: false as const, error };
        }
      });
      const result = yield* owned;
      if (!result.ok) throw result.error;
      return result.value;
    } finally {
      // Start cleanup before yielding; cancellation cannot discard the release callback.
      const cleanup = (async () => {
        try {
          // Start child teardown explicitly before waiting for child ownership completion.
          // Implicit scope teardown may otherwise wait behind this parent's finalizer.
          await owned?.halt();
        } finally {
          try {
            await effects.closeAndDrain();
            await release();
          } finally {
            finished();
          }
        }
      })();
      yield* call(() => cleanup);
    }
  });
}

/** Register before awaiting. Callers requiring lease ordering must establish withOwnership. */
export function* joined<T>(work: () => PromiseLike<T>): Operation<T> {
  return yield* scoped(function* () {
    const effects = yield* effectsContext.get();
    effects?.assertOpen();
    const pending = Promise.resolve(work());
    effects?.track(pending);
    try {
      return yield* call(() => pending);
    } finally {
      yield* call(() => pending.then(() => {}, () => {}));
    }
  });
}
