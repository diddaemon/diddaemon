import { call, type Operation, resource, spawn } from "effection";

function signal(child: Deno.ChildProcess, name: Deno.Signal): void {
  try {
    child.kill(name);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
}
/**
 * The byte a parent writes on a child's lifetime pipe (its stdin) to stop it, before closing the
 * pipe. The pipe keeps order, so the child reads the stop before the EOF; a bare EOF means the
 * parent is gone. A signal alone cannot say this: the child may see the EOF first.
 */
export const LIFETIME_STOP = new Uint8Array([0x73]);

/** Write the stop byte and close the lifetime pipe; a child that already exited or closed it needs neither. */
async function sendLifetimeStop(child: Deno.ChildProcess): Promise<void> {
  try {
    const pipe = child.stdin.getWriter();
    try {
      await pipe.write(LIFETIME_STOP);
    } finally {
      await pipe.close();
    }
  } catch { /* Already closed. */ }
}

export interface ProcessOwner {
  child: Deno.ChildProcess;
  /** Idempotent OS shutdown/join. Invoke before releasing caller-owned resources. */
  stop(): Promise<void>;
}

/** Process I/O adapter; caller and resource cleanup share one bounded termination operation. */
export function* ownProcess(
  command: Deno.Command,
  graceMs = 5000,
  onSpawn: (owner: ProcessOwner) => void = () => {},
): Operation<Deno.ChildProcess> {
  return yield* resource(function* (provide) {
    const child = command.spawn();
    let exited = false;
    const status = child.status.then((value) => {
      exited = true;
      return value;
    });
    let shutdown: Promise<void> | undefined;
    const owner: ProcessOwner = {
      child,
      stop() {
        return shutdown ??= (async () => {
          // This starts synchronously: outer cleanup cannot wait for nested scope cleanup to start.
          let signalError: unknown;
          const attempt = (name: Deno.Signal) => {
            if (!exited) {
              try {
                signal(child, name);
              } catch (error) {
                signalError ??= error;
              }
            }
          };
          attempt("SIGTERM");
          const timer = setTimeout(() => attempt("SIGKILL"), graceMs);
          try {
            await sendLifetimeStop(child);
            await status;
            if (signalError) throw signalError;
          } finally {
            clearTimeout(timer);
          }
        })();
      },
    };
    try {
      onSpawn(owner);
      yield* spawn(function* () {
        const result = yield* call(() => status);
        if (!shutdown) {
          throw new Error(`Background worker exited unexpectedly (code ${result.code}).`);
        }
      });
      yield* provide(child);
    } finally {
      const stopping = owner.stop();
      yield* call(() => stopping);
    }
  });
}
