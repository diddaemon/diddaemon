/**
 * The query ports' contract. Only PostgreSQL implements them (the memory engine does not), so
 * the rows they read are seeded with SQL here.
 */
import { describe } from "@std/testing/bdd";
import { call } from "effection";
import { strict as assert } from "node:assert";
import type { Sql } from "postgres";
import { PostgresDatabase } from "../../src/adapters/postgres/gateway/database.ts";
import { useTestSchema } from "../fixtures/database.ts";
import { initializeTestSchema } from "../fixtures/schema.ts";
import { contractCases, viewIn } from "./harness.ts";

let sql: Sql;
const aid = (c: string) => "E" + c.repeat(43);
const agentAid = (c: string) => "B" + c.repeat(43);

/** The status, and the step an open operation shows, of an operation in `state`. */
const ended = (state: string) =>
  state === "done" || state === "failed"
    ? { status: state, step: null }
    : { status: "open", step: state };
const DEADLINE = new Date("2030-01-01T00:00:00Z");

/** One account with its profile and enrollment operation; its id. */
async function account(
  {
    tenant = "default",
    lead = "service",
    capabilities = ["issue"],
    status = "ready",
    root = null,
    email = `${crypto.randomUUID()}@example.test`,
    name = null as string | null,
    enroll = "done",
  }: Record<string, unknown> = {},
): Promise<string> {
  const id = crypto.randomUUID();
  await sql`INSERT INTO accounts(account_id, lead, capabilities, status, aid, tenant)
    VALUES(${id}, ${lead as string}, ${capabilities as string[]}, ${status as string},
      ${root as string | null}, ${tenant as string})`;
  await sql`INSERT INTO profiles(account_id, tenant, email, display_name)
    VALUES(${id}, ${tenant as string}, ${email as string}, ${name as string | null})`;
  const enrollment = ended(enroll as string);
  // An operation has no phase: its roles report the step it shows and what it made.
  await sql`INSERT INTO operations(id, kind, account_id, status, step, payload, outcome,
      reason, deadline)
    VALUES(${crypto.randomUUID()}, 'enroll', ${id}, ${enrollment.status}, ${enrollment.step},
      ${sql.json({ edge_aid: "D" + "e".repeat(43) })}, ${sql.json({ inception: "Einc" })},
      ${enrollment.status === "failed" ? "test" : null}, ${DEADLINE})`;
  return id;
}

describe("postgres: query ports", () => {
  const test = contractCases(function* () {
    const fixture = yield* useTestSchema("queries", 4);
    yield* call(() => initializeTestSchema(fixture.sql));
    sql = fixture.sql;
    return { db: new PostgresDatabase(fixture.sql) };
  });

  test("the directory lists ready, enrolled participants with their agent", function* (db) {
    yield* call(async () => {
      const issuer = await account({ root: aid("b"), name: "Issuer" });
      const quiet = await account({ root: aid("a"), capabilities: [], name: "Quiet" });
      const enrolling = await account({ root: aid("c"), name: "Later", enroll: "settle" });
      for (const [id, c] of [[issuer, "1"], [quiet, "2"], [enrolling, "3"]]) {
        await sql`INSERT INTO role_agents(role, account_id, agent_aid)
          VALUES('agent', ${id}, ${agentAid(c)})`;
      }
    });
    const listed = yield* viewIn(db, (q) => call(() => q.directory.participants("default")));
    assert.deepEqual(listed, [
      { aid: aid("b"), capabilities: ["issue"], displayName: "Issuer", agentAid: agentAid("1") },
    ]);
  });

  test("a pairing carries the account, members, agents and latest rotation", function* (db) {
    const edge = "D" + "p".repeat(43);
    const id = yield* call(async () => {
      const id = await account({ root: aid("p"), lead: "edge", capabilities: ["hold"] });
      await sql`INSERT INTO edge_associations(edge_aid, account_id, public_key, key_fingerprint,
          inception, status, activation_head)
        VALUES(${edge}, ${id}, 'Dkey', 'f', 'x', 'active', ${aid("h")})`;
      await sql`INSERT INTO account_members(account_id, position, role, aid, introduction)
        VALUES(${id}, 1, 'custodian', ${aid("m")}, 'intro'), (${id}, 0, 'edge', ${edge}, NULL)`;
      await sql`INSERT INTO role_agents(role, account_id, agent_aid)
        VALUES('custody', ${id}, ${agentAid("c")})`;
      for (const [status, step] of [["done", "done"], ["open", "settle"]]) {
        await sql`INSERT INTO operations(id, kind, account_id, status, step, payload, outcome,
            deadline)
          VALUES(${crypto.randomUUID()}, 'rotate', ${id}, ${status}, ${step}, '{}',
            ${sql.json({ rotation: step })}, ${DEADLINE})`;
      }
      return id;
    });
    const pairing = yield* viewIn(db, (q) => call(() => q.pairing.ofEdge(edge)));
    assert.deepEqual(pairing?.account, {
      id,
      tenant: "default",
      lead: "edge",
      capabilities: ["hold"],
      status: "ready",
      aid: aid("p"),
    });
    assert.deepEqual(pairing?.enrollment, {
      status: "done",
      step: null,
      outcome: { inception: "Einc" },
      reason: null,
    });
    assert.equal(pairing?.rotation?.outcome?.rotation, "settle");
    assert.equal(pairing?.rotation?.step, "settle");
    assert.deepEqual(pairing?.members.map((m) => m.role), ["edge", "custodian"]);
    assert.deepEqual(pairing?.agents, { custody: agentAid("c") });
    assert.equal(yield* viewIn(db, (q) => call(() => q.pairing.ofEdge(aid("z")))), undefined);
  });

  test("operations: a sign-up before and after its account, and a managed one", function* (db) {
    const early = crypto.randomUUID(), used = crypto.randomUUID();
    const [id, enroll] = yield* call(async () => {
      const id = await account({ lead: "service", capabilities: ["issue"], name: "Org" });
      const [{ id: enroll }] = await sql`SELECT id FROM operations WHERE account_id=${id}`;
      for (const [operation, accountId] of [[early, null], [used, id]]) {
        await sql`INSERT INTO signup_requests(operation_id, edge_aid, edge_key, edge_fingerprint,
            edge_inception, tenant, id, email, token_digest, expires_at, used_operation,
            account_id)
          VALUES(${operation}, 'D', 'k', ${crypto.randomUUID()}, 'x', 'default',
            ${crypto.randomUUID()}, 'a@example.test', ${crypto.randomUUID()}, 0,
            ${accountId && operation}, ${accountId})`;
      }
      return [id, enroll as string];
    });
    const read = yield* viewIn(db, (q) =>
      call(async () => ({
        early: await q.operations.signup(early),
        used: await q.operations.signup(used),
        missing: await q.operations.signup(crypto.randomUUID()),
        managed: await q.operations.managed("default", "enroll", enroll),
        wrongKind: await q.operations.managed("default", "rotate", enroll),
        wrongTenant: await q.operations.managed("acme", "enroll", enroll),
      })));
    assert.deepEqual(read.early, {
      accountId: null,
      status: null,
      step: null,
      lead: null,
      reason: null,
    });
    assert.deepEqual(read.used, {
      accountId: id,
      status: "done",
      step: null,
      lead: "service",
      reason: null,
    });
    assert.equal(read.missing, undefined);
    assert.equal(read.managed?.accountId, id);
    assert.equal(read.managed?.edgeAid, "D" + "e".repeat(43));
    assert.equal(read.managed?.edgeStatus, null);
    assert.equal(read.managed?.agentAuthorized, false);
    assert.equal(read.wrongKind, undefined);
    assert.equal(read.wrongTenant, undefined);
  });

  test("usage counts a month's requests and operations, ready accounts and agents", function* (db) {
    yield* call(async () => {
      const id = await account({ status: "ready" });
      await account({ lead: "edge", capabilities: ["hold"], status: "pending" });
      await sql`INSERT INTO tenant_usage(tenant, day, metric, count)
        VALUES('default', '2026-11-03', 'requests', 5), ('default', '2026-12-01', 'requests', 7)`;
      await sql`UPDATE operations SET created_at='2026-11-04T00:00:00Z'`;
      await sql`INSERT INTO role_agents(role, account_id, agent_aid)
        VALUES('agent', ${id}, ${agentAid("u")})`;
    });
    const usage = yield* viewIn(db, (q) =>
      call(async () => ({
        month: await q.usage.month("default", "2026-11"),
        accounts: await q.usage.readyAccounts("default"),
        agents: await q.usage.agents("default"),
      })));
    assert.equal(usage.month.requests, 5);
    assert.equal(usage.month.enroll, 2);
    assert.equal(usage.month.issue, 0);
    assert.deepEqual(usage.accounts, { edge: 0, service: 1 });
    assert.deepEqual(usage.agents, { custody: 0, agent: 1 });
  });
});
