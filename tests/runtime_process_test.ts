import { strict as assert } from "node:assert";
import { call, run, scoped, suspend } from "effection";
import { ownProcess, type ProcessOwner } from "../src/runtime/process.ts";

/** A stopped caller must not leave owned work running. The scenario exposes the lifetime boundary and checks the resulting state before dependencies are released. */
Deno.test("owned process cancellation joins an uncooperative child before releasing caller resources", async () => {
  let pid = 0;
  let aliveAtRelease = false, released = false;
  let owned: ProcessOwner | undefined;
  const task = run(function* () {
    try {
      return yield* scoped(function* () {
        const child = yield* ownProcess(
          new Deno.Command(Deno.execPath(), {
            args: [
              "eval",
              'Deno.addSignalListener("SIGTERM", () => {}); console.log("ready"); while (true) {}',
            ],
            stdin: "piped",
            stdout: "piped",
            stderr: "null",
          }),
          50,
          (child) => {
            owned = child;
          },
        );
        const reader = child.stdout.getReader();
        try {
          yield* call(() => reader.read());
        } finally {
          reader.releaseLock();
        }
        pid = child.pid;
        yield* suspend();
      });
    } finally {
      const cleanup = (async () => {
        if (owned) await owned.stop();
        if (pid) {
          try {
            Deno.kill(pid, "SIGCONT");
            aliveAtRelease = true;
          } catch (error) {
            if (!(error instanceof Deno.errors.NotFound)) throw error;
          }
        }
        released = true;
      })();
      yield* call(() => cleanup);
    }
  });
  try {
    while (!pid) {
      await Promise.race([
        task,
        new Promise((resolve) => setTimeout(resolve, 10)),
      ]);
    }
  } finally {
    await task.halt();
  }
  assert.equal(released, true);
  assert.equal(aliveAtRelease, false, "caller cleanup must follow actual child termination");
  assert.throws(() => Deno.kill(pid, "SIGCONT"), Deno.errors.NotFound);
});

/** Keep the inputs and observable outcomes together: the actions below establish the behavior named by this test, including its negative cases. */
Deno.test("owned process unexpected exit fails its parent scope", async () => {
  await assert.rejects(() =>
    run(function* () {
      yield* ownProcess(
        new Deno.Command(Deno.execPath(), {
          args: ["eval", "Deno.exit(7)"],
          stdin: "piped",
          stdout: "null",
          stderr: "null",
        }),
      );
      yield* call(() => new Promise(() => {}));
    }), /worker exited unexpectedly.*7/);
});

/** Keep the inputs and observable outcomes together: the actions below establish the behavior named by this test, including its negative cases. */
Deno.test("signal failures remain fenced until actual process exit and are reported after joining", async () => {
  let owner!: ProcessOwner;
  const signals: unknown[] = [];
  let ready!: () => void;
  const started = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const task = run(function* () {
    yield* ownProcess(
      new Deno.Command(Deno.execPath(), {
        args: ["eval", "setInterval(() => {}, 1000)"],
        stdin: "piped",
        stdout: "null",
        stderr: "null",
      }),
      20,
      (value) => {
        owner = value;
        value.child.kill = (name) => {
          signals.push(name);
          throw new Error("injected signal failure");
        };
        ready();
      },
    );
    yield* suspend();
  });
  void Promise.resolve(task).catch(() => {});
  await started;
  let settled = false;
  const stopping = owner.stop();
  void stopping.then(() => {
    settled = true;
  }, () => {
    settled = true;
  });
  try {
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(settled, false, "a failed signal cannot release process ownership");
    assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);
  } finally {
    try {
      Deno.kill(owner.child.pid, "SIGKILL");
    } catch { /* Already exited on failed fixture. */ }
    await owner.child.status;
    await assert.rejects(() => stopping, /injected signal failure/);
    await task.halt().catch(() => {});
  }
});
