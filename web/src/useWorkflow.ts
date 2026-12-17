import { useEffect, useRef, useState } from "react";
import {
  type Operation,
  run,
  type Scope,
  suspend,
  type Task,
  useScope,
} from "effection";

/** Each visible page lifetime owns a request scope, including BFCache restoration. */
export function useWorkflow() {
  const scope = useRef<Scope | null>(null);
  const active = useRef(false);
  const current = useRef<Task<void> | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  useEffect(() => {
    let mounted = true;
    let generation = 0;
    const launch = () =>
      run(function* () {
        const owned = yield* useScope();
        scope.current = owned;
        try {
          yield* suspend();
        } finally {
          if (scope.current === owned) scope.current = null;
        }
      });
    let lifetime = launch();
    const stop = () => {
      generation++;
      scope.current = null;
      // halt() is lazy: consuming it starts cancellation during pagehide, even
      // if the document enters BFCache and is never restored.
      void lifetime.halt().then(undefined, () => {
        if (mounted) setError("Page cleanup failed. Reload before continuing.");
      });
    };
    const restore = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      const restoring = ++generation;
      // The retained React tree survives BFCache, but its request scope does not.
      // Join old cleanup before allowing a new workflow to own this page.
      void Promise.resolve(lifetime.halt()).then(() => {
        if (!mounted || generation !== restoring) return;
        current.current = null;
        active.current = false;
        setBusy(false);
        lifetime = launch();
      });
    };
    globalThis.addEventListener("pagehide", stop);
    globalThis.addEventListener("pageshow", restore);
    return () => {
      mounted = false;
      globalThis.removeEventListener("pagehide", stop);
      globalThis.removeEventListener("pageshow", restore);
      stop();
    };
  }, []);
  function start(work: () => Operation<void>, replace = false) {
    if ((active.current && !replace) || !scope.current) return;
    const previous = current.current;
    active.current = true;
    setError("");
    setNotice("");
    setBusy(true);
    current.current = scope.current.run(function* () {
      if (replace && previous) yield* previous.halt();
      active.current = true;
      setBusy(true);
      try {
        yield* work();
      } catch (cause) {
        setError(
          cause instanceof Error
            ? cause.message
            : "Something went wrong. Please try again.",
        );
      } finally {
        active.current = false;
        setBusy(false);
      }
    });
  }
  return { busy, error, notice, setNotice, start };
}
