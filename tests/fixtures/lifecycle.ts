import { call, type Operation, run, type Scope, useScope } from "effection";

/** One live Effection owner spanning beforeEach, the test body and afterEach. */
export interface TestFixture<T> {
  /** Ready setup values; valid until close completes. */
  value: T;
  /** Run a scenario in the fixture's scope without creating another resource owner. */
  run<R>(operation: (value: T) => Operation<R>): Promise<R>;
  /** Stop child tasks, join cleanup, and report any setup/background/teardown failure. */
  close(): Promise<void>;
}

/** Acquire once in beforeEach; keep the owner alive until afterEach awaits close. */
export async function openFixture<T>(setup: () => Operation<T>): Promise<TestFixture<T>> {
  // Publish setup values once; rejecting this promise prevents a half-built fixture escaping.
  const ready = Promise.withResolvers<{ value: T; scope: Scope }>();
  // Normal completion signal from close(); resource finalizers still run and are joined.
  const finish = Promise.withResolvers<void>();
  // The single long-lived scope that parents setup resources and all scenario operations.
  const owner = run(function* () {
    // Values published only after setup finishes acquiring its environment.
    const value = yield* setup();
    ready.resolve({ value, scope: yield* useScope() });
    yield* call(() => finish.promise);
  });
  // Observe immediately: setup and background failures must never become detached rejections.
  const outcome = Promise.resolve(owner).then(
    () => ({ ok: true as const }),
    (error: unknown) => {
      ready.reject(error);
      return { ok: false as const, error };
    },
  );
  // Share one teardown result between repeated close calls, including a cleanup failure.
  let closing: Promise<void> | undefined;
  /** Request normal owner completion and surface its joined background/cleanup outcome. */
  const close = () =>
    closing ??= (async () => {
      finish.resolve();
      // Joined owner outcome; failures must propagate to the test instead of becoming detached.
      const result = await outcome;
      if (!result.ok) throw result.error;
    })();
  try {
    // Ready fixture values and their still-live resource scope.
    const { value, scope } = await ready.promise;
    return {
      value,
      /** Execute one scenario operation inside the live fixture; propagate its failure to the caller. */
      async run(operation) {
        // An expected rejection in a scenario must not destroy its surrounding fixture.
        const result = await scope.run(function* () {
          try {
            return { ok: true as const, value: yield* operation(value) };
          } catch (error) {
            return { ok: false as const, error };
          }
        });
        if (!result.ok) throw result.error;
        return result.value;
      },
      close,
    };
  } catch (error) {
    try {
      await close();
    } catch (cleanup) {
      if (cleanup !== error) throw new AggregateError([error, cleanup], "Fixture setup failed");
    }
    throw error;
  }
}
