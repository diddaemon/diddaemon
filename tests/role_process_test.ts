import { call, run } from "effection";
import { strict as assert } from "node:assert";
import { provisionRole, roleLoginUrl } from "../src/adapters/postgres/role/provision.ts";
import postgres from "postgres";
import { roleEnvironment } from "../src/roles/config.ts";
import { loadSecrets } from "../src/runtime/secrets.ts";
import { useTestDatabase } from "./fixtures/database.ts";
import { initializeTestSchema } from "./fixtures/schema.ts";

/** Loopback ports nothing listens on: the agent's, custody's and the registry's. */
function freePorts(count: number): number[] {
  const listeners = Array.from({ length: count }, () => Deno.listen({ port: 0 }));
  const ports = listeners.map((listener) => (listener.addr as Deno.NetAddr).port);
  listeners.forEach((listener) => listener.close());
  return ports;
}

/** The first output line that says the role is listening, or the output so far if it ends. */
async function readUntilListening(stream: ReadableStream<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  let seen = "";
  for await (const chunk of stream) {
    seen += decoder.decode(chunk, { stream: true });
    if (/role listening on \d+/.test(seen)) return seen;
  }
  return seen;
}

for (const role of ["registry", "custody"] as const) {
  Deno.test(`the ${role} role process starts with only its own database, and stops on EOF`, async () => {
    await run(function* () {
      const database = yield* useTestDatabase("role_process", 2);
      yield* call(() => initializeTestSchema(database.sql));
      const id = crypto.randomUUID().replaceAll("-", "").slice(0, 10);
      const login = `role_t${id}_${role}`;
      const password = crypto.randomUUID();
      yield* call(() => provisionRole(database.sql, { schema: `role_${role}`, login, password }));
      try {
        const directory = yield* call(() => Deno.makeTempDir({ prefix: "diddaemon-role-" }));
        try {
          const secretFile = `${directory}/secret.json`;
          yield* call(() => loadSecrets(secretFile, true));
          const [agent, custody, registry] = freePorts(3);
          const port = role === "custody" ? custody : registry;
          const child = new Deno.Command(Deno.execPath(), {
            args: ["run", "-A", "--unstable-ffi", "src/roles/process.ts", role],
            // As the supervisor starts it: its own environment, which holds the gateway's
            // `DATABASE_URL` and the other roles' store URLs, without them.
            clearEnv: true,
            env: roleEnvironment(role, {
              ...Deno.env.toObject(),
              DATABASE_URL: database.url.href,
              DIDDAEMON_AGENT_DATABASE_URL: "postgres://agent.invalid/other",
              DIDDAEMON_REGISTRY_DATABASE_URL: "postgres://registry.invalid/other",
              DIDDAEMON_CUSTODY_DATABASE_URL: "postgres://custody.invalid/other",
            }, {
              [`DIDDAEMON_${role.toUpperCase()}_DATABASE_URL`]: roleLoginUrl(
                database.url.href,
                login,
                password,
              ),
              DIDDAEMON_DATA_DIR: `${directory}/data`,
              DIDDAEMON_SECRET_FILE: secretFile,
              PUBLIC_ORIGIN: "http://127.0.0.1",
              DIDDAEMON_AGENT_PORT: `${agent}`,
              DIDDAEMON_CUSTODY_PORT: `${custody}`,
              DIDDAEMON_REGISTRY_PORT: `${registry}`,
              DIDDAEMON_GATEWAY_INTERNAL_URL: "http://127.0.0.1:1",
            }),
            stdin: "piped",
            stdout: "piped",
            stderr: "inherit",
          }).spawn();
          try {
            const output = yield* call(() => readUntilListening(child.stdout));
            assert.match(output, new RegExp(`${role} role listening on ${port}`));
            // The role applied its baseline to its own schema, through its own login.
            const [tables] = yield* call(() =>
              database.sql`SELECT count(*)::int AS n FROM pg_tables
              WHERE schemaname = ${`role_${role}`} AND tablename = 'inbox'`
            );
            assert.equal(tables.n, 1);
            // It started with no gateway database URL, and its login cannot read a gateway table.
            const own = postgres(
              roleLoginUrl(database.url.href, login, password),
              { max: 1, onnotice: () => {} },
            );
            try {
              yield* call(() =>
                assert.rejects(
                  own`SELECT count(*) FROM public.accounts`.then((rows) => rows),
                  (error: { code?: string }) => error.code === "42501",
                )
              );
            } finally {
              yield* call(() => own.end());
            }
            // It has a service AID of its own, which it publishes, and refuses an unsigned internal call.
            const identity = yield* call(() =>
              fetch(`http://127.0.0.1:${port}/identity`).then((r) => r.json())
            );
            assert.match(identity.aid, /^[A-Za-z0-9_-]{44}$/);
            const unsigned = yield* call(() =>
              fetch(`http://127.0.0.1:${port}/internal/default/x`, { method: "POST", body: "{}" })
                .then(async (r) => (await r.body?.cancel(), r.status))
            );
            assert.equal(unsigned, 401);
            // Its identity lives at `{dataDir}/{role}/identity`, whatever the role.
            assert.ok(
              (yield* call(() => Deno.stat(`${directory}/data/${role}/identity`))).isDirectory,
            );
            // The lifetime pipe's EOF is how its supervisor stops it.
            yield* call(() => child.stdin.close());
            const status = yield* call(() => child.status);
            assert.equal(status.success, true);
          } finally {
            try {
              child.kill("SIGKILL");
            } catch { /* already exited */ }
            yield* call(() => child.status);
            yield* call(() => child.stdout.cancel().catch(() => {}));
          }
        } finally {
          yield* call(() => Deno.remove(directory, { recursive: true }));
        }
      } finally {
        yield* call(async () => {
          await database.sql.unsafe(`DROP OWNED BY "${login}"`);
          await database.sql.unsafe(`DROP ROLE "${login}"`);
        });
      }
    });
  });
}

Deno.test("a role's environment is an allow-list: its own store URL and what it reads, and no secret or other store", () => {
  const parent = {
    PATH: "/bin",
    HOME: "/home/x",
    DENO_DIR: "/deno",
    PUBLIC_ORIGIN: "https://example.test",
    DIDDAEMON_DATA_DIR: "/data",
    DIDDAEMON_SECRET_FILE: "/secret",
    DIDDAEMON_KRAM_RETENTION_MS: "1000",
    DIDDAEMON_AGENT_PORT: "8101",
    DIDDAEMON_CUSTODY_AID: "C".repeat(44),
    DIDDAEMON_AGENT_AID: "A".repeat(44),
    DATABASE_URL: "postgres://gateway/db",
    DIDDAEMON_AGENT_DATABASE_URL: "postgres://agent/db",
    DIDDAEMON_CUSTODY_DATABASE_URL: "postgres://custody/db",
    DIDDAEMON_REGISTRY_DATABASE_URL: "postgres://registry/db",
    STRIPE_SECRET_KEY: "sk_live_x",
    STRIPE_WEBHOOK_SECRET: "whsec_x",
    RESEND_API_KEY: "re_x",
    PGPASSWORD: "pw",
    PGHOST: "db",
    DIDDAEMON_SIGNUP_GRANTS: "a=b",
  };
  const env = roleEnvironment("custody", parent, { DIDDAEMON_GATEWAY_INTERNAL_URL: "http://g" });
  assert.deepEqual(env, {
    PATH: "/bin",
    HOME: "/home/x",
    DENO_DIR: "/deno",
    PUBLIC_ORIGIN: "https://example.test",
    DIDDAEMON_DATA_DIR: "/data",
    DIDDAEMON_SECRET_FILE: "/secret",
    DIDDAEMON_KRAM_RETENTION_MS: "1000",
    DIDDAEMON_AGENT_PORT: "8101",
    DIDDAEMON_CUSTODY_AID: "C".repeat(44),
    DIDDAEMON_CUSTODY_DATABASE_URL: "postgres://custody/db",
    DIDDAEMON_GATEWAY_INTERNAL_URL: "http://g",
  });
  for (
    const absent of [
      "DATABASE_URL",
      "DIDDAEMON_AGENT_DATABASE_URL",
      "DIDDAEMON_REGISTRY_DATABASE_URL",
      "STRIPE_SECRET_KEY",
      "STRIPE_WEBHOOK_SECRET",
      "RESEND_API_KEY",
      "PGPASSWORD",
      "PGHOST",
    ]
  ) assert.equal(absent in env, false, absent);
});
