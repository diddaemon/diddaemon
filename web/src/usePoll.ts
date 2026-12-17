import { useCallback, useEffect, useState } from "react";
import { run, sleep } from "effection";
import { request } from "./api.ts";

/**
 * Poll a signed GET until unmounted. Failures keep the last good value and are
 * reported through `error`; `refresh()` forces an immediate extra fetch.
 */
export function usePoll<T>(path: string | null, intervalMs: number, initial: T | null = null) {
  const [data, setData] = useState<T | null>(initial);
  const [error, setError] = useState<unknown>(null);
  const [tick, setTick] = useState(0);
  const refresh = useCallback(() => setTick((value) => value + 1), []);
  useEffect(() => {
    if (!path) return;
    const task = run(function* () {
      for (;;) {
        try {
          setData(yield* request<T>(path));
          setError(null);
        } catch (cause) {
          setError(cause);
        }
        yield* sleep(intervalMs);
      }
    });
    return () => {
      void task.halt().then(undefined, () => {});
    };
  }, [path, intervalMs, tick]);
  return { data, error, refresh };
}
