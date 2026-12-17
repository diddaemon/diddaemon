import { action, type Operation } from "effection";

export interface NodeTermination {
  readonly requested: boolean;
  stop(): void;
  wait(): Operation<void>;
}

/** Node process signal guard. The body owns and joins its protocol resources. */
export function* withNodeTermination(
  body: (termination: NodeTermination) => Operation<void>,
  retainUntilExit = false,
): Operation<void> {
  let requested = false;
  let notify: (() => void) | undefined;
  const stop = () => {
    requested = true;
    notify?.();
  };
  Deno.addSignalListener("SIGTERM", stop);
  Deno.addSignalListener("SIGINT", stop);
  try {
    yield* body({
      get requested() {
        return requested;
      },
      stop,
      *wait() {
        yield* action<void>((resolve) => {
          notify = resolve;
          if (requested) resolve();
          return () => {
            notify = undefined;
          };
        });
      },
    });
  } finally {
    if (!retainUntilExit) {
      Deno.removeSignalListener("SIGTERM", stop);
      Deno.removeSignalListener("SIGINT", stop);
    }
  }
}
