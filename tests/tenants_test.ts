import { afterEach, beforeEach, describe, it } from "@std/testing/bdd";
import { call } from "effection";
import { strict as assert } from "node:assert";
import { openFixture } from "./fixtures/lifecycle.ts";
import { useTestSchema } from "./fixtures/database.ts";
import { initializeTestSchema } from "./fixtures/schema.ts";
import { tenantStore } from "./helpers/unit-of-work.ts";

function setUp() {
  return openFixture(function* () {
    const { sql } = yield* useTestSchema("tenants");
    yield* call(() => initializeTestSchema(sql));
    return sql;
  });
}

describe("Tenants", () => {
  let environment: Awaited<ReturnType<typeof setUp>> | undefined;
  beforeEach(async () => {
    environment = await setUp();
  });
  afterEach(async () => {
    await environment?.close();
    environment = undefined;
  });

  it("a fresh database has an unbound default, and ensureDefault rewrites only its binding", async () => {
    const sql = environment!.value, tenants = tenantStore(sql);
    assert.equal(await tenants.count(), 1);
    const fresh = (await tenants.get("default"))!;
    assert.deepEqual(
      [fresh.title, fresh.aid, fresh.status, fresh.requests_per_minute],
      ["diddaemon", null, "active", 1_000_000],
    );

    await tenants.ensureDefault();
    await tenants.ensureDefault();
    const after = (await tenants.get("default"))!;
    assert.deepEqual(after, fresh);
    assert.equal(after.created_at.getTime(), fresh.created_at.getTime());
    assert.deepEqual((await tenants.list()).map((t) => t.name), ["default"]);
    assert.equal(await tenants.count(), 1);
  });

  it("the name rule holds in SQL and in get", async () => {
    const sql = environment!.value, tenants = tenantStore(sql);
    for (const name of ["a", "Acme", "1acme", "acme-", "has_underscore", "x".repeat(33)]) {
      assert.equal(await tenants.get(name), undefined, name);
      await assert.rejects(() => sql`INSERT INTO tenants(name,title) VALUES(${name},'t')`, name);
    }
    await sql`INSERT INTO tenants(name,title) VALUES('acme','Acme')`;
    assert.equal((await tenants.get("acme"))!.title, "Acme");
    assert.equal(await tenants.count(), 2);
  });

  it("an account's tenant must exist and email is unique per tenant", async () => {
    const sql = environment!.value;
    await sql`INSERT INTO tenants(name,title) VALUES('acme','Acme')`;
    const make = async (tenant: string, email: string) => {
      const id = crypto.randomUUID();
      await sql`INSERT INTO accounts(account_id,lead,capabilities,tenant)
        VALUES(${id},'edge','{hold}',${tenant})`;
      await sql`INSERT INTO profiles(account_id,tenant,email) VALUES(${id},${tenant},${email})`;
    };
    await make("default", "a@example.test");
    await make("acme", "a@example.test");
    await assert.rejects(() => make("default", "a@example.test"));
    await assert.rejects(() => make("nope", "b@example.test"));
  });

  it("usage rows need a tenant and the outbox accepts manager-rotation for an account", async () => {
    const sql = environment!.value;
    await sql`INSERT INTO tenant_usage(tenant,day,metric,count) VALUES('default','2026-11-14','requests',1)`;
    await assert.rejects(() =>
      sql`INSERT INTO tenant_usage(tenant,day,metric,count) VALUES('nope','2026-11-14','requests',1)`
    );
    const id = crypto.randomUUID(),
      outbox = (kind: string) =>
        sql`INSERT INTO email_outbox(id,account_id,kind,proof_digest,
        expires_at,envelope,available_at,created_at)
        VALUES(${crypto.randomUUID()},${id},${kind},${crypto.randomUUID()},1,'{}',0,0)`;
    await sql`INSERT INTO accounts(account_id,lead,capabilities,tenant)
      VALUES(${id},'edge','{hold}','default')`;
    await outbox("manager-rotation");
    await assert.rejects(() => outbox("other"));
  });
});
