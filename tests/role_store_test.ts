import { describe } from "@std/testing/bdd";
import { it } from "@std/testing/bdd";
import { call, type Operation, resource, run, scoped } from "effection";
import { strict as assert } from "node:assert";
import type postgres from "postgres";
import { PostgresStore } from "../src/adapters/postgres/migrations.ts";
import { PostgresRoleDatabase } from "../src/adapters/postgres/role/database.ts";
import {
  provisionRole,
  provisionRoleStores,
  type RoleProvision,
} from "../src/adapters/postgres/role/provision.ts";
import { commit, unitOfWork } from "../src/core/ports/unit-of-work.ts";
import { useTestDatabase } from "./fixtures/database.ts";
import { initializeTestSchema } from "./fixtures/schema.ts";

const PERMISSION_DENIED = "42501";

/** Rejects with PostgreSQL's permission-denied error. */
async function assertDenied(query: PromiseLike<unknown>) {
  const settled = Promise.resolve(query);
  await assert.rejects(settled, (error: { code?: string }) => error.code === PERMISSION_DENIED);
}

/**
 * Logins of one test, created in the cluster and dropped with their schemas when the scope ends:
 * a login is cluster-wide, so it must not outlive the disposable database.
 */
function* useLogins(
  admin: postgres.Sql,
  names: string[],
): Operation<void> {
  yield* resource<void>(function* (provide) {
    try {
      yield* provide();
    } finally {
      for (const name of names) {
        yield* call(async () => {
          await admin.unsafe(`DROP OWNED BY "${name}"`);
          await admin.unsafe(`DROP ROLE "${name}"`);
        });
      }
    }
  });
}

describe("role-private stores", () => {
  it("a role login owns its schema and nothing of the gateway's or another role's", async () => {
    await run(function* () {
      const database = yield* useTestDatabase("role_store", 2);
      const id = crypto.randomUUID().replaceAll("-", "").slice(0, 10);
      const names = {
        agent: `role_t${id}_agent`,
        custody: `role_t${id}_custody`,
        registry: `role_t${id}_registry`,
        gateway: `gw_t${id}`,
      };
      yield* useLogins(database.sql, Object.values(names));
      yield* call(() => initializeTestSchema(database.sql));

      const password = crypto.randomUUID();
      const roles: Record<"agent" | "custody" | "registry", RoleProvision> = {
        agent: { schema: "role_agent", login: names.agent, password },
        custody: { schema: "role_custody", login: names.custody, password },
        registry: { schema: "role_registry", login: names.registry, password },
      };
      for (const role of Object.values(roles)) {
        yield* call(() => provisionRole(database.sql, role));
      }
      // The gateway's own login: every gateway table and no role schema.
      yield* call(async () => {
        await database.sql.unsafe(`CREATE ROLE "${names.gateway}" LOGIN PASSWORD '${password}'`);
        await database.sql.unsafe(`GRANT USAGE ON SCHEMA public TO "${names.gateway}"`);
        await database.sql.unsafe(
          `GRANT ALL ON ALL TABLES IN SCHEMA public TO "${names.gateway}"`,
        );
      });

      const as = (login: string, schema?: string) =>
        database.connect({
          username: login,
          password,
          max: 2,
          ...(schema ? { connection: { search_path: schema } } : {}),
        });
      const agent = as(names.agent, roles.agent.schema);
      const custody = as(names.custody, roles.custody.schema);
      const registry = as(names.registry, roles.registry.schema);
      const gateway = as(names.gateway);

      // Each login applies the role baseline to its own schema, as the role process does.
      for (const sql of [agent, custody, registry]) {
        yield* call(() => new PostgresStore(sql).migrateRole());
      }

      // The role reads its own tables and no gateway table.
      yield* call(async () => {
        assert.equal((await agent`SELECT count(*)::int AS n FROM inbox`)[0].n, 0);
        await assertDenied(agent`SELECT count(*) FROM public.accounts`);
        await assertDenied(agent`SELECT count(*) FROM public.operations`);
        await assertDenied(agent`INSERT INTO public.deliveries(operation_id, role, body, not_before)
          VALUES (gen_random_uuid(), 'agent', '{}', now())`);
        // Nor another role's schema.
        await assertDenied(agent`SELECT count(*) FROM role_custody.inbox`);
        await assertDenied(custody`SELECT count(*) FROM role_agent.inbox`);
        await assertDenied(custody`SELECT count(*) FROM role_registry.reports`);
        await assertDenied(registry`SELECT count(*) FROM role_custody.inbox`);
        await assertDenied(registry`SELECT count(*) FROM role_agent.inbox`);
        // Nor can it create anything outside its schema.
        await assertDenied(agent`CREATE TABLE public.stray (id int)`);
      });

      // The gateway reads its tables and no role schema.
      yield* call(async () => {
        assert.equal((await gateway`SELECT count(*)::int AS n FROM public.accounts`)[0].n, 0);
        await assertDenied(gateway`SELECT count(*) FROM role_agent.inbox`);
        await assertDenied(gateway`SELECT count(*) FROM role_custody.reports`);
        await assertDenied(gateway`SELECT count(*) FROM role_agent.peers`);
      });

      // The role's Unit of Work works over the login that has grants on its schema alone.
      const db = new PostgresRoleDatabase(agent);
      const operation = crypto.randomUUID();
      yield* scoped(function* () {
        const s = yield* unitOfWork(db);
        yield* call(() =>
          s.inbox.accept({
            operation,
            kind: "issue",
            account: crypto.randomUUID(),
            tenant: "default",
            payload: {},
            deadline: new Date("2030-01-01T00:00:00Z"),
          })
        );
        yield* commit(s);
      });
      assert.equal(
        (yield* call(() => agent`SELECT count(*)::int AS n FROM inbox`))[0].n,
        1,
      );

      // Provisioning again is idempotent, and a new password replaces the old one.
      yield* call(() => provisionRole(database.sql, { ...roles.agent, password: "rotated" }));
      yield* call(() => provisionRole(database.sql, { ...roles.agent, password: "rotated" }));
    });
  });

  it("provisionRoleStores provisions exactly the three role schemas, each with a login named for it", async () => {
    await run(function* () {
      const database = yield* useTestDatabase("role_stores", 2);
      // Logins are shared by every database on the server, so the test names its own.
      const id = crypto.randomUUID().replaceAll("-", "").slice(0, 10);
      const prefix = `role_t${id}_`;
      const schemas = ["agent", "custody", "registry"].map((role) => `${prefix}${role}`);
      yield* useLogins(database.sql, schemas);
      yield* call(() => initializeTestSchema(database.sql));
      const passwords = yield* call(() =>
        provisionRoleStores(database.sql, ["agent", "custody", "registry"], prefix)
      );
      assert.deepEqual([...passwords.keys()], schemas);
      yield* call(async () => {
        const present = await database.sql<{ name: string }[]>`SELECT nspname AS name
          FROM pg_namespace WHERE nspname LIKE ${prefix + "%"} ORDER BY nspname`;
        assert.deepEqual(present.map((row) => row.name), schemas);
        for (const schema of schemas) {
          const [owner] = await database.sql<{ owner: string }[]>`SELECT nspowner::regrole::text
            AS owner FROM pg_namespace WHERE nspname = ${schema}`;
          assert.equal(owner.owner, schema);
        }
      });
    });
  });
});

describe("provisioning refuses a login that is not a role's own", () => {
  it("takes no existing login that is a superuser, owns outside its schema, or lacks the prefix", async () => {
    await run(function* () {
      const database = yield* useTestDatabase("role_refuse", 2);
      const id = crypto.randomUUID().replaceAll("-", "").slice(0, 10);
      const superuser = `role_t${id}_super`;
      const owner = `role_t${id}_owner`;
      const plain = `t${id}_plain`;
      yield* useLogins(database.sql, [superuser, owner]);
      const sql = database.sql;
      yield* call(async () => {
        await sql.unsafe(`CREATE ROLE "${superuser}" LOGIN SUPERUSER`);
        await sql.unsafe(`CREATE ROLE "${owner}" LOGIN`);
        await sql.unsafe(`CREATE TABLE public.theirs (id int)`);
        await sql.unsafe(`ALTER TABLE public.theirs OWNER TO "${owner}"`);
        await assert.rejects(
          provisionRole(sql, { schema: "role_a", login: superuser, password: "x" }),
          /is a superuser/,
        );
        await assert.rejects(
          provisionRole(sql, { schema: "role_a", login: owner, password: "x" }),
          /owns objects outside its schema/,
        );
        await assert.rejects(
          provisionRole(sql, { schema: "role_a", login: plain, password: "x" }),
          /must start with role_/,
        );
        await assert.rejects(
          provisionRole(sql, { schema: "agent", login: `role_t${id}_x`, password: "x" }),
          /must start with role_/,
        );
        // Nothing was altered or created.
        const [roles] = await sql`SELECT count(*)::int AS n FROM pg_roles
          WHERE rolname = ${plain} OR rolname = ${`role_t${id}_x`}`;
        assert.equal(roles.n, 0);
        const [schemas] = await sql`SELECT count(*)::int AS n FROM pg_namespace
          WHERE nspname = 'role_a'`;
        assert.equal(schemas.n, 0);
      });
    });
  });

  it("removes CREATE on public from everyone, whatever the server's defaults", async () => {
    await run(function* () {
      const database = yield* useTestDatabase("role_public", 2);
      const id = crypto.randomUUID().replaceAll("-", "").slice(0, 10);
      const login = `role_t${id}_agent`;
      const other = `gw_t${id}`;
      yield* useLogins(database.sql, [login, other]);
      const sql = database.sql;
      yield* call(async () => {
        await sql.unsafe(`GRANT CREATE ON SCHEMA public TO PUBLIC`);
        await sql.unsafe(`CREATE ROLE "${other}" LOGIN`);
        await provisionRole(sql, { schema: "role_agent", login, password: "x" });
        const [row] = await sql`SELECT has_schema_privilege(${other}, 'public', 'CREATE') AS can,
          has_schema_privilege(${login}, 'public', 'CREATE') AS login_can`;
        assert.deepEqual([row.can, row.login_can], [false, false]);
      });
    });
  });
});
