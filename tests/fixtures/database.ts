import postgres from "postgres";
import { type Operation, resource } from "effection";
import { joined } from "../../src/core/effects.ts";

/** Require an explicitly configured disposable database before any SQL fixture can create private state. */
export function testDatabaseUrl(): string {
  // Connection URL for this fixture only; subprocesses retain the same database namespace.
  const url = Deno.env.get("DIDDAEMON_TEST_DATABASE_URL");
  if (!url || !new URL(url).pathname.endsWith("_test")) {
    throw new Error("DIDDAEMON_TEST_DATABASE_URL must name an isolated _test database");
  }
  return url;
}

/** Subprocesses receive this URL; every client belongs to the same disposable database. */
export function* useTestDatabase(
  prefix: string,
  max = 8,
): Operation<{
  sql: ReturnType<typeof postgres>;
  url: URL;
  name: string;
  connect: (options?: postgres.Options<Record<string, never>>) => ReturnType<typeof postgres>;
}> {
  return yield* resource(function* (provide) {
    // Validated caller-supplied disposable database URL.
    const configured = testDatabaseUrl();
    // Unique SQL-safe database name kept within PostgreSQL's identifier limit.
    const name = prefix.slice(0, 24) + "_" + crypto.randomUUID().replaceAll("-", "") + "_test";
    if (!/^[a-z][a-z0-9_]+$/.test(name)) throw new Error("Invalid test database prefix");
    // Separate administrative client that creates and drops only this fixture namespace.
    const admin = postgres(configured, {
      max: 1,
      /** Suppress expected PostgreSQL notices; SQL failures still reject. */
      onnotice() {},
    });
    try {
      yield* joined(() => admin.unsafe(`CREATE DATABASE ${name}`));
      try {
        // Connection URL for this fixture only; subprocesses retain the same database namespace.
        const url = new URL(configured);
        url.pathname = "/" + name;
        // Reconnects are registered before exposure so even a failed setup closes every client.
        const clients: ReturnType<typeof postgres>[] = [];
        /** Open another connection to the same disposable database, retaining caller lease options. */
        const connect = (options: postgres.Options<Record<string, never>> = {}) => {
          // New client registered immediately with this fixture's teardown owner.
          const client = postgres(url.href, {
            max,
            /** Suppress expected PostgreSQL notices; SQL failures still reject. */
            onnotice() {},
            ...options,
          });
          clients.push(client);
          return client;
        };
        try {
          yield* provide({ sql: connect(), url, name, connect });
        } finally {
          // Joined cleanup outcomes; retain failures only after every client has been asked to close.
          const results = yield* joined(() => Promise.allSettled(clients.map((sql) => sql.end())));
          // Cleanup errors collected without preventing other clients from closing.
          const failures = results.filter((r) => r.status === "rejected");
          if (failures.length) {
            yield* joined(() =>
              Promise.reject(
                new AggregateError(
                  failures.map((r) => r.reason),
                  "Database client cleanup failed",
                ),
              )
            );
          }
        }
      } finally {
        yield* joined(() => admin.unsafe(`DROP DATABASE ${name}`));
      }
    } finally {
      yield* joined(() => admin.end());
    }
  });
}

/** In-process clients share a schema without changing the supplied database's public state. */
export function* useTestSchema(prefix: string, max = 4): Operation<{
  sql: ReturnType<typeof postgres>;
  schema: string;
  connect: (options?: postgres.Options<Record<string, never>>) => ReturnType<typeof postgres>;
}> {
  return yield* resource(function* (provide) {
    // Connection URL for this fixture only; subprocesses retain the same database namespace.
    const url = testDatabaseUrl();
    // Reserve 18 bytes for scenario-specific application_name suffixes within PostgreSQL's 63-byte limit.
    const schema = prefix.slice(0, 12) + "_" + crypto.randomUUID().replaceAll("-", "");
    if (!/^[a-z][a-z0-9_]+$/.test(schema)) throw new Error("Invalid test schema prefix");
    // Separate administrative client that creates and drops only this fixture namespace.
    const admin = postgres(url, {
      max: 1,
      /** Suppress expected PostgreSQL notices; SQL failures still reject. */
      onnotice() {},
    });
    // Every reconnect is registered here before it can be returned to a scenario.
    const clients: ReturnType<typeof postgres>[] = [];
    try {
      yield* joined(() => admin.unsafe(`CREATE SCHEMA ${schema}`));
      try {
        /** Open another client in this schema, preserving lease callbacks and observer settings. */
        const connect = (options: postgres.Options<Record<string, never>> = {}) => {
          // SQL client registered with the namespace owner before scenario code can use it.
          const sql = postgres(url, {
            max: 4,
            /** Suppress expected PostgreSQL migration notices; SQL errors still reject normally. */
            onnotice() {},
            ...options,
            connection: { ...options.connection, search_path: schema },
          });
          clients.push(sql);
          return sql;
        };
        try {
          yield* provide({ sql: connect({ max }), connect, schema });
        } finally {
          // Joined cleanup outcomes; retain failures only after every client has been asked to close.
          const results = yield* joined(() => Promise.allSettled(clients.map((sql) => sql.end())));
          // Cleanup errors collected without preventing other clients from closing.
          const failures = results.filter((r) => r.status === "rejected");
          if (failures.length) {
            yield* joined(() => Promise.reject(new AggregateError(failures.map((r) => r.reason))));
          }
        }
      } finally {
        yield* joined(() => admin.unsafe(`DROP SCHEMA ${schema} CASCADE`));
      }
    } finally {
      yield* joined(() => admin.end());
    }
  });
}
