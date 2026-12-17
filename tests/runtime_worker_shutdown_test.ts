import { strict as assert } from "node:assert";
import postgres from "postgres";
import { afterEach, beforeEach, describe, it } from "@std/testing/bdd";
import { resource } from "effection";
import { joined } from "../src/core/effects.ts";
import { openFixture } from "./fixtures/lifecycle.ts";
import { useTempDirectory } from "./fixtures/directory.ts";
import { testDatabaseUrl, useTestDatabase } from "./fixtures/database.ts";
import { useRuntimeSecrets } from "./fixtures/secrets.ts";
import { LIFETIME_STOP } from "../src/runtime/process.ts";

/** Own an empty database, secret file and independent SQL observer; worker startup remains the action under test. */
function setUp() {
  return openFixture(function* () {
    const { url, name: database } = yield* useTestDatabase("worker_shutdown");
    const directory = yield* useTempDirectory("diddaemon-worker-shutdown-");
    const secretPath = directory + "/runtime.json";
    yield* useRuntimeSecrets(secretPath);
    const admin = yield* resource<ReturnType<typeof postgres>>(function* (provide) {
      const client = postgres(testDatabaseUrl(), {
        max: 1,
        /** Suppress expected PostgreSQL notices; SQL failures still reject. */
        onnotice() {},
      });
      try {
        yield* provide(client);
      } finally {
        yield* joined(() => client.end());
      }
    });
    return { url, database, directory, secretPath, admin };
  });
}

describe("Actual worker shutdown", () => {
  /** Fresh resources for each signal/pipe scenario; never reuse a preceding worker's state. */
  let environment: Awaited<ReturnType<typeof setUp>> | undefined;
  beforeEach(async () => {
    environment = await setUp();
  });
  afterEach(async () => {
    await environment?.close();
    environment = undefined;
  });

  /**
   * How the parent ends the worker. An owned stop sends what ProcessOwner.stop() sends; the stop
   * byte alone proves the pipe carries the stop without depending on when the signal lands; bare
   * EOF is a parent that died without stopping its worker.
   */
  const endings = [
    {
      name: "actual worker owned stop (SIGTERM, stop byte, EOF) joins without lost-parent alarm",
      signal: true,
      stopByte: true,
      intentional: true,
    },
    {
      name: "actual worker stop byte then EOF, with no signal, joins without lost-parent alarm",
      signal: false,
      stopByte: true,
      intentional: true,
    },
    {
      name: "actual worker unexpected parent EOF fails closed and remote SQL backends disappear",
      signal: false,
      stopByte: false,
      intentional: false,
    },
  ];
  for (const { name, signal, stopByte, intentional } of endings) {
    // Every case starts the real entrypoint and observes its database backend. Only how the
    // parent ends it differs: an owned stop must succeed; losing the parent must fail.
    it(
      name,
      async () => {
        const { url, database, directory, secretPath, admin } = environment!.value;
        // The worker runs billing passes only when Stripe is configured; synthetic values make it
        // open SQL. This empty database fails every pass, so we exercise the real process entry,
        // stdin, signal and SQL ownership, not provider behavior.
        let child: Deno.ChildProcess | undefined;
        let errors: Promise<string> | undefined;
        let done: Promise<Deno.CommandStatus> | undefined;
        let timeout: ReturnType<typeof setTimeout> | undefined;
        try {
          child = new Deno.Command(Deno.execPath(), {
            args: ["run", "-A", "src/runtime/worker.ts"],
            clearEnv: true,
            env: {
              HOME: Deno.env.get("HOME") ?? "",
              PATH: Deno.env.get("PATH") ?? "",
              DATABASE_URL: url.href,
              PUBLIC_ORIGIN: "http://127.0.0.1",
              DIDDAEMON_DATA_DIR: directory,
              DIDDAEMON_SECRET_FILE: secretPath,
              STRIPE_SECRET_KEY: "sk_test_fixture",
              STRIPE_WEBHOOK_SECRET: "whsec_fixture",
              STRIPE_PRICE_ID: "price_fixture",
              STRIPE_MODE: "test",
            },
            stdin: "piped",
            stdout: "null",
            stderr: "piped",
          }).spawn();
          errors = new Response(child.stderr).text();
          done = child.status;
          timeout = setTimeout(() => {
            try {
              child?.kill("SIGKILL");
            } catch { /* exited */ }
          }, 15000);
          const deadline = Date.now() + 10000;
          while (true) {
            const [row] =
              await admin`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=${database}`;
            if (row.n > 0) break;
            if (Date.now() > deadline) throw new Error("worker SQL startup deadline");
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
          if (signal) child.kill("SIGTERM");
          const pipe = child.stdin.getWriter();
          if (stopByte) await pipe.write(LIFETIME_STOP);
          await pipe.close();
          const status = await done;
          const stderr = await errors;
          if (intentional) {
            assert.equal(status.code, 0, stderr);
            assert.doesNotMatch(stderr, /lost its parent lifetime pipe|Uncaught/);
          } else {
            assert.notEqual(status.code, 0);
            assert.match(stderr, /lost its parent lifetime pipe/);
          }
          // postgres.end() can finish a nonidle connection before the server has observed
          // its socket termination. Process exit is local; backend disappearance is remote.
          // Keep the original deadline, rather than granting cleanup a new timeout.
          while (true) {
            const remaining =
              await admin`SELECT pid,state,wait_event_type,wait_event,left(query,120) query
        FROM pg_stat_activity WHERE datname=${database}`;
            if (!remaining.length) break;
            assert.ok(
              Date.now() < deadline,
              "SQL backends remain after process exit: " + JSON.stringify(remaining),
            );
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
        } finally {
          clearTimeout(timeout);
          try {
            child?.kill("SIGKILL");
          } catch { /* exited */ }
          await done;
          await errors;
        }
      },
    );
  }
});
