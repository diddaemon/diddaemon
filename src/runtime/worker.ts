import postgres from "postgres";
import type { BillingService } from "../billing/service.ts";
import { createBilling } from "../billing/stripe.ts";
import { call, run, scoped, sleep, spawn, type Task } from "effection";
import { loadSecrets } from "./secrets.ts";
import { withOwnership } from "../core/effects.ts";
import { PostgresDatabase } from "../adapters/postgres/gateway/database.ts";
import { PostgresBillingLeases } from "../adapters/postgres/gateway/billing.ts";
import { systemClock } from "../core/ports/clock.ts";
import { withNodeTermination } from "./termination.ts";
import { LIFETIME_STOP } from "./process.ts";

/** Dedicated isolate for durable billing provider work. SQL is the only work handoff. */
if (import.meta.main) {
  await run(() =>
    withNodeTermination(function* (termination) {
      const database = Deno.env.get("DATABASE_URL");
      const secretPath = Deno.env.get("DIDDAEMON_SECRET_FILE");
      const origin = Deno.env.get("PUBLIC_ORIGIN");
      if (!database || !secretPath || !origin) {
        throw new Error("Worker configuration missing");
      }
      const secrets = yield* call(() => loadSecrets(secretPath));
      const sql = postgres(database, {
        max: 8,
        onnotice() {},
        connect_timeout: 10,
        idle_timeout: 20,
        connection: { statement_timeout: 5000, lock_timeout: 1000 },
      });
      let billing: BillingService | undefined;
      let workers: Task<void> | undefined;
      // Drain registered SQL promises and nested writer releases before ending the
      // shared driver; a task halt alone can precede those cleanup promises.
      yield* withOwnership(function* () {
        if (termination.requested) return;
        yield* scoped(function* () {
          workers = yield* spawn(function* () {
            let closingStdin = false;
            let pendingRead: Promise<number | null> | undefined;
            try {
              // The parent's stop byte ends the worker cleanly. EOF before it means the parent
              // died without stopping us (SIGKILL), which fails closed. SIGTERM also stops us, but
              // cannot order itself before the EOF that follows it, so the pipe carries the stop.
              yield* spawn(function* () {
                const bytes = new Uint8Array(1);
                try {
                  while (true) {
                    pendingRead = Deno.stdin.read(bytes);
                    const read = yield* call(() => pendingRead!);
                    const parentGone = read === null;
                    if (parentGone) break;
                    const parentStopped = bytes[0] === LIFETIME_STOP[0];
                    if (parentStopped) {
                      termination.stop();
                      break;
                    }
                  }
                } catch (error) {
                  if (
                    !(closingStdin && (error instanceof Deno.errors.BadResource ||
                      error instanceof Deno.errors.Interrupted))
                  ) throw error;
                }
                if (!termination.requested) {
                  throw new Error("Background worker lost its parent lifetime pipe");
                }
              });
              billing = createBilling(
                (key) => Deno.env.get(key),
                origin,
                {
                  db: new PostgresDatabase(sql),
                  leases: new PostgresBillingLeases(sql),
                  clock: systemClock,
                },
                secrets.vaultKey,
              );
              if (billing) {
                yield* spawn(function* () {
                  while (true) {
                    try {
                      yield* billing!.processOne();
                    } catch {
                      /* Durable provider intents remain queued with bounded retry admission. */
                    }
                    yield* sleep(1000);
                  }
                });
              }
              yield* termination.wait();
            } finally {
              // This process exclusively owns the lifetime pipe. Closing the native read
              // end settles pending I/O before the scope joins children and closes SQL.
              closingStdin = true;
              Deno.stdin.close();
              if (pendingRead) {
                const joined = pendingRead.catch((error) => {
                  if (
                    !(error instanceof Deno.errors.BadResource ||
                      error instanceof Deno.errors.Interrupted)
                  ) throw error;
                });
                yield* call(() => joined);
              }
            }
          });
          yield* workers;
        });
      }, async () => {
        try {
          try {
            if (workers) await workers.halt();
          } finally {
            await sql.end();
          }
        } finally {
          billing?.close();
          secrets.vaultKey.fill(0);
        }
      });
    }, true)
  );
}
