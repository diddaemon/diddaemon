import { useCallback, useEffect, useRef, useState } from "react";

/**
 * Read `read` now and every `intervalMs` until unmounted; `refresh()` reads again at once. A failed
 * read keeps the last value and is logged.
 */
export function useLive<T>(read: () => Promise<T> | T, intervalMs: number) {
  const [data, setData] = useState<T | null>(null);
  const [tick, setTick] = useState(0);
  const current = useRef(read);
  current.current = read;
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const next = async () => {
      try {
        const value = await current.current();
        if (!stopped) setData(value);
      } catch (cause) {
        console.error(cause);
      }
      if (!stopped) timer = setTimeout(next, intervalMs);
    };
    void next();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [intervalMs, tick]);
  const refresh = useCallback(() => setTick((value) => value + 1), []);
  return { data, refresh };
}
