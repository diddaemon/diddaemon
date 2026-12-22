/**
 * Facts: the agent registry and the edges' mailbox authorizations reach the gateway as
 * what a role reports about an account, on the facts route's use case. The gateway checks the
 * signing slot, the tenant and the account's own rows before it records anything, and records
 * idempotently; a role's report stage sends a fact with no Unit of Work open and keeps it until
 * the gateway has it. Memory engines; a `WatchedDatabase` stands where a network call would be.
 */
import { strict as assert } from "node:assert";
import { call, type Operation, run } from "effection";
import { InProcessGatewayReports } from "../src/adapters/in-process/gateway-reports.ts";
import { DEFAULT_SIGNUP_PROFILE } from "../src/account-profile.ts";
import { applyFact, parseFact, ReportRefused } from "../src/core/app/reports.ts";
import {
  agentFactSubject,
  authorizationFactSubject,
  type FactBody,
  GatewayNotReady,
  GatewayRefused,
  type GatewayReports,
  type ReportAnswer,
  type SentFact,
} from "../src/core/ports/gateway-reports.ts";
import type { GatewayDatabase } from "../src/core/ports/gateway-stores.ts";
import type { RoleDatabase } from "../src/core/ports/role-stores.ts";
import { publicEdge, viewIn, writeIn } from "./ports/harness.ts";
import { MemoryDatabase, MemoryRoleDatabase } from "./support/memory/database.ts";
import { steppedClock, WatchedDatabase } from "./support/watched.ts";
import { putIfChanged, sendPending } from "../src/core/app/role-reports.ts";

const TENANT = "default";
const aid = (c: string) => "B" + c.repeat(43);

const agentCaller = { slot: "agent", tenant: TENANT };
const custodyCaller = { slot: "custody", tenant: TENANT };
const agentFact = (id: string): FactBody => ({ type: "agent", tenant: TENANT, aid: id });
const authorized = (agent: string, edges: string[]): FactBody => ({
  type: "authorized",
  tenant: TENANT,
  agent,
  edges,
});

/** A committed account of `tenant` with a pending edge: its id and edge. */
function* account(db: GatewayDatabase, lead: "service" | "edge", tenant = TENANT) {
  const edge = publicEdge();
  const id = crypto.randomUUID();
  yield* writeIn(db, (s) =>
    call(() =>
      s.accounts.create({
        id,
        tenant,
        email: `${id}@example.test`,
        profile: { ...DEFAULT_SIGNUP_PROFILE, lead },
        edge,
      })
    ));
  return { id, edge: edge.aid };
}

/** What the gateway holds of an account's agents and of the edges that authorized them. */
function* held(db: GatewayDatabase, id: string, edges: string[] = []) {
  return yield* viewIn(db, (q) =>
    call(async () => ({
      agent: await q.agents.of("agent", id),
      custody: await q.agents.of("custody", id),
      waiting: (await q.accounts.unauthorizedEdges(id)).filter((e) => edges.includes(e)),
    })));
}

/** The refusal an operation throws, or undefined. */
function* refusal(work: Operation<unknown>) {
  try {
    yield* work;
    return undefined;
  } catch (error) {
    if (error instanceof ReportRefused) return error.refusal;
    throw error;
  }
}

Deno.test("an agent fact registers the account's agent once, and a repeat writes nothing", async () => {
  await run(function* () {
    const db = new MemoryDatabase();
    const { id } = yield* account(db, "service");
    assert.equal(yield* applyFact({ db }, agentCaller, id, agentFact(aid("1"))), "applied");
    // The same fact again, and again: nothing is written and the answer says so.
    for (let i = 0; i < 2; i++) {
      assert.equal(yield* applyFact({ db }, agentCaller, id, agentFact(aid("1"))), "stale");
    }
    assert.deepEqual((yield* held(db, id)).agent, aid("1"));
    // Custody's agent is its own, in its own slot.
    assert.equal(yield* applyFact({ db }, custodyCaller, id, agentFact(aid("2"))), "applied");
    assert.deepEqual(
      [(yield* held(db, id)).agent, (yield* held(db, id)).custody],
      [aid("1"), aid("2")],
    );
  });
});

Deno.test("the gateway refuses a fact that its signature, its slot or the account's rows do not bind", async () => {
  await run(function* () {
    const db = new MemoryDatabase();
    const serviceLed = yield* account(db, "service");
    const edgeLed = yield* account(db, "edge");
    yield* writeIn(db, (s) =>
      call(() =>
        s.tenants.register({
          name: "acme",
          title: "Acme",
          evidence: { aid: aid("e"), key: aid("k"), inceptionBase64: "x" },
        })
      ));
    const acme = yield* account(db, "service", "acme");
    const apply = (caller: { slot: string; tenant: string }, id: string, body: FactBody) =>
      refusal(applyFact({ db }, caller, id, body));

    // A role reports only about the tenant its signature covers.
    assert.equal(yield* apply(agentCaller, serviceLed.id, agentFact(aid("1"))), undefined);
    assert.equal(
      yield* apply({ slot: "agent", tenant: "acme" }, serviceLed.id, {
        type: "agent",
        tenant: "acme",
        aid: aid("2"),
      }),
      "unknown",
      "an account of another tenant is not the signed tenant's",
    );
    assert.equal(
      yield* apply(agentCaller, acme.id, { type: "agent", tenant: "acme", aid: aid("3") }),
      "forbidden",
      "the body's tenant must be the signature's",
    );
    assert.equal(yield* apply(agentCaller, crypto.randomUUID(), agentFact(aid("4"))), "unknown");
    assert.equal(yield* apply(agentCaller, "not-an-id", agentFact(aid("4"))), "unknown");

    // Only the agent role and custody report facts.
    for (const slot of ["registry", "gateway", "admin"]) {
      assert.equal(
        yield* apply({ slot, tenant: TENANT }, serviceLed.id, agentFact(aid("5"))),
        "forbidden",
        slot,
      );
    }
    // The agent role serves only a service-led account; custody serves any.
    assert.equal(yield* apply(agentCaller, edgeLed.id, agentFact(aid("6"))), "forbidden");
    assert.equal(yield* apply(custodyCaller, edgeLed.id, agentFact(aid("6"))), undefined);
    // Custody reports no edge authorization.
    assert.equal(
      yield* apply(custodyCaller, edgeLed.id, authorized(aid("6"), [edgeLed.edge])),
      "forbidden",
    );

    // An account's agent does not change, and an agent AID is one account's.
    assert.equal(yield* apply(agentCaller, serviceLed.id, agentFact(aid("7"))), "conflict");
    const other = yield* account(db, "service");
    assert.equal(yield* apply(agentCaller, other.id, agentFact(aid("1"))), "conflict");
    assert.deepEqual(
      [(yield* held(db, serviceLed.id)).agent, (yield* held(db, other.id)).agent],
      [aid("1"), undefined],
    );
  });
});

Deno.test("an authorization names the account's own agent, and records only the account's own edges", async () => {
  await run(function* () {
    const db = new MemoryDatabase();
    const mine = yield* account(db, "service");
    const theirs = yield* account(db, "service");
    const stranger = aid("s");
    yield* applyFact({ db }, agentCaller, mine.id, agentFact(aid("1")));
    yield* applyFact({ db }, agentCaller, theirs.id, agentFact(aid("2")));
    const edges = [mine.edge, theirs.edge, stranger];

    // Before the agent is the account's, and for another agent than the account's, nothing is
    // recorded.
    const early = yield* account(db, "service");
    assert.equal(
      yield* refusal(applyFact({ db }, agentCaller, early.id, authorized(aid("9"), [early.edge]))),
      "premature",
    );
    assert.equal(
      yield* refusal(applyFact({ db }, agentCaller, mine.id, authorized(aid("2"), edges))),
      "forbidden",
    );
    assert.deepEqual((yield* held(db, mine.id, edges)).waiting, [mine.edge]);

    // The agent's own: only this account's edge is recorded. Another account's edge, named by this
    // account's agent, is not recorded, and neither is an AID that is no edge.
    assert.equal(
      yield* applyFact({ db }, agentCaller, mine.id, authorized(aid("1"), edges)),
      "applied",
    );
    assert.deepEqual((yield* held(db, mine.id, edges)).waiting, []);
    assert.deepEqual((yield* held(db, theirs.id, edges)).waiting, [theirs.edge]);
    // Repeated, or sent again after a newer fact, it writes nothing.
    assert.equal(
      yield* applyFact({ db }, agentCaller, mine.id, authorized(aid("1"), edges)),
      "stale",
    );
    assert.equal(
      yield* applyFact({ db }, agentCaller, mine.id, authorized(aid("1"), [mine.edge])),
      "stale",
    );
  });
});

Deno.test("a fact that is not exactly one is malformed", () => {
  const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
  const good = { type: "agent", tenant: TENANT, aid: aid("1") };
  assert.deepEqual(parseFact(encode(good)), good);
  for (
    const bad of [
      "not json at all",
      [],
      { ...good, type: "other" },
      { ...good, tenant: "" },
      { ...good, aid: "short" },
      { ...good, extra: 1 },
      { type: "authorized", tenant: TENANT, agent: aid("1"), edges: [] },
      { type: "authorized", tenant: TENANT, agent: aid("1"), edges: ["short"] },
      { type: "authorized", tenant: TENANT, agent: aid("1"), edges: aid("2") },
      { type: "authorized", tenant: TENANT, agent: aid("1"), edges: [aid("2")], more: true },
    ]
  ) {
    const body = typeof bad === "string" ? new TextEncoder().encode(bad) : encode(bad);
    assert.throws(
      () => parseFact(body),
      (error) => error instanceof ReportRefused && error.refusal === "malformed",
    );
  }
});

/** A gateway stub that records each fact and the Units of Work open at its send. */
function gateway(open: () => number, answers: (ReportAnswer | Error)[]) {
  const facts: { account: string; body: FactBody; open: number }[] = [];
  const reports: GatewayReports = {
    // deno-lint-ignore require-yield
    *send() {
      throw new Error("This test sends facts only.");
    },
    // deno-lint-ignore require-yield
    *sendFact(fact: SentFact) {
      facts.push({ account: fact.account, body: fact.body, open: open() });
      const answer = answers.shift() ?? "applied";
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
  return { reports, facts };
}

/** Write a fact the way a stage does, in a Unit of Work of its own. */
function* writeFact(db: RoleDatabase, account: string, subject: string, body: FactBody) {
  const terminal = subject === agentFactSubject(account);
  return yield* writeIn(
    db,
    (s) => putIfChanged(s, { subject, account, body, terminal }, steppedClock().now()),
  );
}

Deno.test("a fact reaches the gateway once: sent with no Unit of Work open, kept across a failed send, and whole-state changes only", async () => {
  await run(function* () {
    const clock = steppedClock();
    const roleDb = new WatchedDatabase(new MemoryRoleDatabase());
    const id = crypto.randomUUID();
    const agentSubject = agentFactSubject(id), edgesSubject = authorizationFactSubject(id);

    assert.equal(yield* writeFact(roleDb, id, agentSubject, agentFact(aid("1"))), true);
    // The same state is not written again, so a re-opened agent adds nothing to send.
    assert.equal(yield* writeFact(roleDb, id, agentSubject, agentFact(aid("1"))), false);
    assert.equal(
      yield* writeFact(roleDb, id, edgesSubject, authorized(aid("1"), [aid("e")])),
      true,
    );
    assert.equal(
      yield* writeFact(roleDb, id, edgesSubject, authorized(aid("1"), [aid("e")])),
      false,
    );

    // The gateway is down: both rows stay, with a later `not_before`, and nothing is lost.
    const down = gateway(() => roleDb.open, [new Error("down")]);
    const logged: unknown[][] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => void logged.push(args);
    try {
      assert.equal(yield* sendPending({ db: roleDb, clock, reports: down.reports }), 0);
    } finally {
      console.error = original;
    }
    assert.equal(down.facts.length, 1, "the pass stops at the first failure");
    clock.advance(10 * 60_000);

    // Back up: each fact is sent once with no Unit of Work open; the agent fact, which is
    // terminal, is dropped once the gateway has it, and the authorization stays as the latest state.
    const up = gateway(() => roleDb.open, ["applied", "stale"]);
    assert.equal(yield* sendPending({ db: roleDb, clock, reports: up.reports }), 2);
    assert.deepEqual(up.facts.map((f) => f.open), [0, 0]);
    assert.deepEqual(up.facts.map((f) => f.body.type).sort(), ["agent", "authorized"]);
    assert.deepEqual(
      yield* viewIn(roleDb, (q) =>
        call(async () => [
          await q.reports.get(agentSubject),
          (await q.reports.get(edgesSubject))?.sentSeq,
        ])),
      [undefined, 2],
    );
    // Nothing is pending now: the facts reached the gateway once.
    const quiet = gateway(() => roleDb.open, []);
    assert.equal(yield* sendPending({ db: roleDb, clock, reports: quiet.reports }), 0);
    assert.equal(quiet.facts.length, 0);

    // A new authorization (a second edge) is a new state: it replaces the row and is sent.
    assert.equal(
      yield* writeFact(roleDb, id, edgesSubject, authorized(aid("1"), [aid("e"), aid("f")])),
      true,
    );
    assert.equal(yield* sendPending({ db: roleDb, clock, reports: quiet.reports }), 1);
    assert.deepEqual((quiet.facts[0].body as { edges: string[] }).edges, [aid("e"), aid("f")]);
  });
});

Deno.test("a fact the gateway refuses is that row's own failure: dropped, and the next row is sent", async () => {
  await run(function* () {
    const clock = steppedClock();
    const roleDb = new MemoryRoleDatabase();
    const first = crypto.randomUUID(), second = crypto.randomUUID();
    yield* writeFact(roleDb, first, agentFactSubject(first), agentFact(aid("1")));
    yield* writeFact(roleDb, second, agentFactSubject(second), agentFact(aid("2")));
    const stub = gateway(() => 0, [new GatewayRefused("HTTP 409"), "applied"]);
    const original = console.error;
    console.error = () => {};
    let answered: number;
    try {
      answered = yield* sendPending({ db: roleDb, clock, reports: stub.reports });
    } finally {
      console.error = original;
    }
    assert.equal(answered, 1);
    assert.deepEqual(stub.facts.map((f) => f.account), [first, second]);
    const rows = yield* viewIn(roleDb, (q) =>
      call(async () => [
        await q.reports.get(agentFactSubject(first)),
        await q.reports.get(agentFactSubject(second)),
      ]));
    assert.deepEqual(rows, [undefined, undefined]);
  });
});

Deno.test("an embedded wallet's in-process adapter applies a fact with the same checks", async () => {
  await run(function* () {
    const db = new MemoryDatabase();
    const { id } = yield* account(db, "service");
    const reports = new InProcessGatewayReports(db, "agent");
    const send = (body: FactBody, slot = "agent") =>
      new InProcessGatewayReports(db, slot).sendFact({ account: id, body });
    assert.equal(yield* reports.sendFact({ account: id, body: agentFact(aid("1")) }), "applied");
    assert.equal(yield* send(agentFact(aid("1"))), "stale");
    let refused: unknown;
    try {
      yield* send(agentFact(aid("2")));
    } catch (error) {
      refused = error;
    }
    assert.ok(refused instanceof GatewayRefused, "a conflict is refused for good");
    refused = undefined;
    try {
      yield* send(agentFact(aid("3")), "registry");
    } catch (error) {
      refused = error;
    }
    assert.ok(refused instanceof GatewayRefused, "another slot's fact is refused for good");
    assert.equal((yield* held(db, id)).agent, aid("1"));
  });
});

/** The role's report row of `subject`, or undefined. */
const rowOf = (db: RoleDatabase, subject: string) =>
  viewIn(db, (q) => call(() => q.reports.get(subject)));

Deno.test("a fact in backoff does not let the same account's later rows overtake it; other accounts go on", async () => {
  await run(function* () {
    const clock = steppedClock();
    const roleDb = new MemoryRoleDatabase();
    const a = crypto.randomUUID(), b = crypto.randomUUID();
    yield* writeFact(roleDb, a, agentFactSubject(a), agentFact(aid("1")));
    yield* writeFact(roleDb, a, authorizationFactSubject(a), authorized(aid("1"), [aid("e")]));
    yield* writeFact(roleDb, b, agentFactSubject(b), agentFact(aid("2")));
    // The gateway is not ready for A's first fact; B's goes through.
    const first = gateway(() => 0, [new GatewayNotReady("later")]);
    assert.equal(yield* sendPending({ db: roleDb, clock, reports: first.reports }), 1);
    assert.deepEqual(first.facts.map((f) => f.account), [a, b], "A's later fact was not sent");
    // While A's agent fact is in backoff, nothing of A's is due, whatever its own state.
    const held = gateway(() => 0, []);
    assert.equal(yield* sendPending({ db: roleDb, clock, reports: held.reports }), 0);
    assert.equal(held.facts.length, 0);
    // Once the backoff passes, A's rows go in order.
    clock.advance(10 * 60_000);
    const later = gateway(() => 0, []);
    assert.equal(yield* sendPending({ db: roleDb, clock, reports: later.reports }), 2);
    assert.deepEqual(later.facts.map((f) => f.body.type), ["agent", "authorized"]);
  });
});

Deno.test("an authorization that reaches a gateway with no agent yet is retried and lands, and the role notes it only then", async () => {
  await run(function* () {
    const clock = steppedClock();
    const roleDb = new MemoryRoleDatabase();
    const db = new MemoryDatabase();
    const { id, edge } = yield* account(db, "service");
    yield* writeIn(roleDb, (s) => call(() => s.agents.register(id, TENANT, aid("1"))));
    const body = authorized(aid("1"), [edge]);
    yield* writeFact(roleDb, id, authorizationFactSubject(id), body);
    const reports = new InProcessGatewayReports(db, "agent");
    const noted = () =>
      viewIn(roleDb, (q) => call(async () => (await q.agents.awaitingAuthorization()).length));

    // The gateway holds no agent for the account: the row stays, backed off, and nothing is noted.
    const logged = console.error;
    console.error = () => {};
    try {
      assert.equal(yield* sendPending({ db: roleDb, clock, reports }), 0);
    } finally {
      console.error = logged;
    }
    assert.equal((yield* rowOf(roleDb, authorizationFactSubject(id)))?.attempts, 1);
    assert.equal(yield* noted(), 1);

    // The agent fact arrives; the retried authorization lands and the role notes it.
    yield* applyFact({ db }, agentCaller, id, agentFact(aid("1")));
    clock.advance(10 * 60_000);
    assert.equal(yield* sendPending({ db: roleDb, clock, reports }), 1);
    assert.deepEqual((yield* held(db, id, [edge])).waiting, []);
    assert.equal(yield* noted(), 0);
  });
});
