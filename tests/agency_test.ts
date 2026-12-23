/**
 * The Agency and the role Tenancy (src/agency) with a small test type: the registry across a
 * restart, single-flight opening, routing by tenant and AID, an Agent's running operations and
 * test holds, idle closing against an injected clock, tenants on one listener, and shutdown.
 */
import { strict as assert } from "node:assert";
import {
  call,
  ensure,
  lift,
  type Operation,
  run,
  scoped,
  sleep,
  spawn,
  type WithResolvers,
  withResolvers,
} from "effection";
import { createHabery } from "keri-ts/db/lmdb";
import {
  createAgentRuntime,
  endpointRoleAccepted,
  fetchEndpointUrls,
  FetchHttpClient,
  type Habery,
  Oobiery,
  resolveOobi,
  Roles,
  runAgentRuntime,
  systemClock,
} from "keri-ts/runtime";
import type { Sql } from "postgres";
import {
  type Agency,
  type AgencyClock,
  type AgentType,
  UnknownAgent,
} from "../src/agency/agency.ts";
import { type Tenancy, UnknownTenant, useTenancy } from "../src/agency/tenancy.ts";
import { SERVER_KRAM } from "../src/keri/kram.ts";
import { agencyKey, keystoreSecrets } from "../src/agency/keys.ts";
import { roleKey } from "../src/runtime/secrets.ts";
import { useTestSchema } from "./fixtures/database.ts";
import { useTempDirectory } from "./fixtures/directory.ts";
import { initializeTestSchema } from "./fixtures/schema.ts";
import { InProcessGatewayReads } from "../src/adapters/in-process/gateway-reads.ts";
import { PostgresDatabase } from "../src/adapters/postgres/gateway/database.ts";
import { reportAuthorizedEdges } from "../src/agency/openings.ts";
import { agentFactSubject, authorizationFactSubject } from "../src/core/ports/gateway-reports.ts";
import { viewIn, writeIn } from "./ports/harness.ts";
import { commit, readView, unitOfWork } from "../src/core/ports/unit-of-work.ts";
import { MemoryRoleDatabase } from "./support/memory/database.ts";
import type { Custody } from "../src/agency/agent.ts";

const IDLE_MS = 60_000;

/** A clock the test moves by hand; the idle closer never waits on real time. */
function manualClock(): AgencyClock & { advance(ms: number): void } {
  let now = 0;
  const sleepers = new Set<{ at: number; wake: () => void }>();
  return {
    now: () => now,
    *sleep(ms: number) {
      const { operation, resolve } = withResolvers<void>();
      const sleeper = { at: now + ms, wake: resolve };
      sleepers.add(sleeper);
      try {
        yield* operation;
      } finally {
        sleepers.delete(sleeper);
      }
    },
    advance(ms: number) {
      now += ms;
      for (const sleeper of [...sleepers]) if (sleeper.at <= now) sleeper.wake();
    },
  };
}

/**
 * What the test sees of its Agencies' agents, from the Agencies themselves: how many of the
 * accounts it made have a keystore that may be open (opening, open or closing).
 */
interface Probe {
  accounts: string[];
  agencies: Agency<Custody>[];
  readonly live: number;
}

function newProbe(): Probe {
  return {
    accounts: [],
    agencies: [],
    get live() {
      return this.accounts.filter((account) => this.agencies.some((a) => a.isOpen(account)))
        .length;
    },
  };
}

/** A custody type with a probe route that reports the serving opening; the role opens it. */
function testType(): AgentType<Custody> {
  return {
    role: "custody",
    idleMs: IDLE_MS,
    holdsLiveOperations: false,
    credentials: false,
    routes: [
      { methods: ["PUT", "POST"], path: "", serve: "protocol" },
      { methods: ["GET"], path: "/oobi/", prefix: true, serve: "protocol" },
      {
        methods: ["GET"],
        path: "/probe",
        serve: lift((agent) =>
          Response.json({
            aid: agent.aid,
            member: agent.state.custodian.pre,
            opening: agent.opening,
            open: agent.hby.db.opened,
          })
        ),
      },
    ],
  };
}

/**
 * Make the next runtime that starts its OOBI loop throw once `signal` resolves; the ones after it
 * run normally. Restored when the caller's scope ends.
 */
function* crashNextRuntime(signal: WithResolvers<void>): Operation<void> {
  const original = Oobiery.prototype.oobiDo;
  let armed = true;
  Oobiery.prototype.oobiDo = function* (this: Oobiery, ...args) {
    if (!armed) return yield* original.apply(this, args);
    armed = false;
    yield* signal.operation;
    throw new Error("the OOBI loop fails");
  };
  yield* ensure(() => {
    Oobiery.prototype.oobiDo = original;
  });
}

function* useWorld() {
  const dataDir = yield* useTempDirectory("diddaemon-agency-");
  const { sql } = yield* useTestSchema("agency");
  yield* call(() => initializeTestSchema(sql));
  const key = roleKey(crypto.getRandomValues(new Uint8Array(32)), "custody");
  const probe = newProbe();
  const clock = manualClock();
  // The role's own store outlives a restart of the Tenancy, as its schema does.
  const roleDb = new MemoryRoleDatabase();
  const publicUrl = "http://127.0.0.1:1/keri/custody";
  const tenancy = (type = testType()) =>
    useTenancy({
      type,
      dataDir,
      roleKey: key,
      gatewayReads: new InProcessGatewayReads(new PostgresDatabase(sql), "custody"),
      roleDb,
      publicUrl,
      port: 0,
      kram: SERVER_KRAM,
      idleClock: clock,
    });
  /** The `default` tenant's Agency, with its Tenancy's listener URL. */
  function* open(type = testType()) {
    const opened = yield* tenancy(type);
    const agency = yield* opened.agency("default");
    probe.agencies.push(agency);
    return { ...agency, url: opened.url };
  }
  return { dataDir, sql, key, probe, clock, publicUrl, roleDb, tenancy, open };
}

function* newAccount(sql: Sql, tenant = "default", probe?: Probe): Operation<string> {
  const id = crypto.randomUUID();
  probe?.accounts.push(id);
  yield* call(() =>
    sql`INSERT INTO accounts(account_id, lead, capabilities, tenant)
    VALUES(${id}, 'edge', '{hold}', ${tenant})`
  );
  return id;
}

function* newTenant(sql: Sql, name: string): Operation<void> {
  yield* call(() => sql`INSERT INTO tenants(name, title) VALUES(${name}, ${name})`);
}

/** Create an agent, held only while it is made. */
function* createAgent(agency: Agency<Custody>, account: string) {
  return yield* scoped(function* () {
    const agent = yield* agency.agentForTest(account, true);
    return { aid: agent.aid, member: agent.state.custodian.pre };
  });
}

function* until(condition: () => boolean, what: string): Operation<void> {
  for (const start = Date.now(); !condition();) {
    if (Date.now() - start > 10_000) throw new Error(`timed out waiting for ${what}`);
    yield* sleep(5);
  }
}

/** Let every task that can run do so, in real time but without waiting on the idle timeout. */
const settle = () => sleep(50);

function* get(url: string) {
  const response = yield* call(() => fetch(url));
  if (response.status !== 200) {
    yield* call(() => response.body?.cancel());
    return { status: response.status };
  }
  return { status: 200, ...(yield* call(() => response.json())) };
}

/** A controller's inception as the wire a client would deliver. */
function* inception(): Operation<{ pre: string; wire: Uint8Array }> {
  const hby = yield* createHabery({
    name: crypto.randomUUID(),
    temp: true,
    skipConfig: true,
    bran: "throwawayBran01234567",
  });
  try {
    const hab = hby.makeHab("controller");
    const wire = new Uint8Array([...hby.db.clonePreIter(hab.pre, 0)].flatMap((e) => [...e]));
    return { pre: hab.pre, wire };
  } finally {
    yield* hby.close(true);
  }
}

Deno.test("the registry survives a restart; a reopened agent serves the same identifiers", async () => {
  await run(function* () {
    const world = yield* useWorld();
    const a = yield* newAccount(world.sql, "default", world.probe);
    const b = yield* newAccount(world.sql, "default", world.probe);
    const made = yield* scoped(function* () {
      const agency = yield* world.open();
      const agentA = yield* createAgent(agency, a);
      const agentB = yield* createAgent(agency, b);
      assert.notEqual(agentA.aid, agentB.aid);
      assert.equal(agency.aidOf(a), agentA.aid);
      assert.equal(agency.accountOf(agentB.aid), b);
      // Reopen after an idle close, in the same Agency.
      world.clock.advance(IDLE_MS);
      yield* until(() => world.probe.live === 0, "both agents to close");
      const reopened = yield* get(`${agency.url}/keri/custody/default/${agentA.aid}/probe`);
      assert.deepEqual(reopened, {
        status: 200,
        aid: agentA.aid,
        member: agentA.member,
        opening: 2,
        open: true,
      });
      return { agentA, agentB };
    });
    assert.equal(world.probe.live, 0, "closing the Agency closed every agent");

    const rows = yield* scoped(function* () {
      const q = yield* readView(world.roleDb);
      return yield* call(() => q.agents.ofTenant("default"));
    });
    assert.equal(rows.length, 2);
    yield* scoped(function* () {
      const agency = yield* world.open();
      assert.deepEqual(agency.health(), { role: "custody", known: 2, open: 0 });
      assert.equal(agency.aidOf(a), made.agentA.aid);
      assert.equal(agency.accountOf(made.agentB.aid), b);
      const agent = yield* agency.agentForTest(b);
      assert.equal(agent.aid, made.agentB.aid);
      assert.equal(agent.state.custodian.pre, made.agentB.member);
      assert.deepEqual(agency.health(), { role: "custody", known: 2, open: 1 });
      assert.throws(() => agency.agentForTest(crypto.randomUUID()), UnknownAgent);
    });

    // Each keystore opens only with its own account's key.
    const wrong = keystoreSecrets(agencyKey(world.key, "custody", "default"), "custody", b);
    let refused = false;
    try {
      const hby = yield* createHabery({
        name: "keystore",
        headDirPath: `${world.dataDir}/roles/custody/default/${a}`,
        skipConfig: true,
        ...wrong,
      });
      yield* hby.close();
    } catch {
      refused = true;
    }
    assert.ok(refused, "B's key opened A's keystore");
  });
});

Deno.test("a creation is registered once its row is committed, and a request that creates finds the same agent", async () => {
  await run(function* () {
    const world = yield* useWorld();
    const account = yield* newAccount(world.sql, "default", world.probe);
    const agency = yield* world.open();
    // The request that makes the account's Agent (an enrollment's) wakes it as a creation.
    yield* agency.wake(account, true);
    const aid = agency.aidOf(account);
    assert.ok(aid, "the creation was registered");
    // Memory and the role's map agree: the keystore exists, so the row does, and the path routes.
    const rows = yield* scoped(function* () {
      const q = yield* readView(world.roleDb);
      return yield* call(() => q.agents.ofTenant("default"));
    });
    assert.deepEqual(rows, [{ account, tenant: "default", aid, authorized: false }]);
    // The fact that tells the gateway is written with it, once, in the role's own store.
    const facts = yield* scoped(function* () {
      const q = yield* readView(world.roleDb);
      return yield* call(() => q.reports.get(agentFactSubject(account)));
    });
    assert.deepEqual(
      [facts?.body, facts?.terminal],
      [{ type: "agent", tenant: "default", aid }, true],
    );
    assert.equal((yield* get(`${agency.url}/keri/custody/default/${aid}/probe`)).status, 200);
    // A retry finds the same keystore and row.
    assert.equal((yield* createAgent(agency, account)).aid, aid);
    yield* agency.wake(account, true);
    assert.equal(agency.aidOf(account), aid);
    // A wake that is not a creation names an Agent that exists: an unknown account is refused.
    const stranger = yield* newAccount(world.sql, "default", world.probe);
    const refused = yield* scoped(function* () {
      try {
        yield* agency.wake(stranger);
        return undefined;
      } catch (error) {
        return error;
      }
    });
    assert.ok(refused instanceof UnknownAgent);
  });
});

Deno.test("an account that already has another agent in the role's own map stops the opening", async () => {
  await run(function* () {
    const world = yield* useWorld();
    const account = yield* newAccount(world.sql, "default", world.probe);
    const agency = yield* world.open();
    const other = "B" + "x".repeat(43);
    yield* scoped(function* () {
      const s = yield* unitOfWork(world.roleDb);
      assert.equal(yield* call(() => s.agents.register(account, "default", other)), "registered");
      yield* commit(s);
    });
    // The role's map says the account's agent is `other`, so the creation of another is refused
    // and leaves no fact for the gateway.
    const refused = yield* scoped(function* () {
      try {
        yield* agency.wake(account, true);
        return undefined;
      } catch (error) {
        return error;
      }
    });
    assert.match(String(refused), /already has another custody agent/);
    const facts = yield* scoped(function* () {
      const q = yield* readView(world.roleDb);
      return yield* call(() => q.reports.get(agentFactSubject(account)));
    });
    assert.equal(facts, undefined);
  });
});

Deno.test("every opening queues the agent fact again, so a gateway restored older than the role learns the agent", async () => {
  await run(function* () {
    const world = yield* useWorld();
    const account = yield* newAccount(world.sql, "default", world.probe);
    const agency = yield* world.open();
    const { aid } = yield* createAgent(agency, account);
    const subject = agentFactSubject(account);
    const row = () => viewIn(world.roleDb, (q) => call(() => q.reports.get(subject)));
    // The gateway took the fact and the role dropped its row, as the report stage does.
    const first = (yield* row())!;
    yield* writeIn(world.roleDb, (s) => call(() => s.reports.acknowledge(subject, first.seq)));
    assert.equal(yield* row(), undefined);
    // The agent closes when idle and opens again: the fact is queued again, for the gateway to
    // answer `stale`, or to record if it was restored from before the agent existed.
    world.clock.advance(IDLE_MS);
    yield* until(() => world.probe.live === 0, "the agent to close");
    yield* get(`${agency.url}/keri/custody/default/${aid}/probe`);
    const again = yield* row();
    assert.deepEqual(again?.body, { type: "agent", tenant: "default", aid });
    assert.ok(again!.seq > first.seq);
  });
});

Deno.test("300 junk mailbox replies do not displace the account's own edge, and change nothing", async () => {
  await run(function* () {
    const world = yield* useWorld();
    const account = yield* newAccount(world.sql, "default", world.probe);
    const agency = yield* world.open();
    const edge = "D" + "e".repeat(43);
    yield* writeIn(world.roleDb, (s) => call(() => s.agents.knowEdge(account, edge)));
    yield* scoped(function* () {
      const agent = yield* agency.agentForTest(account, true);
      const name = (cid: string) =>
        agent.hby.db.ends.pin([cid, Roles.mailbox, agent.aid], { allowed: true });
      for (let i = 0; i < 300; i++) name("A" + String(i).padStart(43, "0"));
      name(edge);
      yield* reportAuthorizedEdges(agent);
      const subject = authorizationFactSubject(account);
      const row = () => viewIn(world.roleDb, (q) => call(() => q.reports.get(subject)));
      const first = (yield* row())!;
      assert.deepEqual(first.body, {
        type: "authorized",
        tenant: "default",
        agent: agent.aid,
        edges: [edge],
      });
      // More junk, and the same edge again: the report is not written again.
      for (let i = 300; i < 330; i++) name("A" + String(i).padStart(43, "0"));
      yield* reportAuthorizedEdges(agent);
      assert.equal((yield* row())!.seq, first.seq);
      // Nothing was noted before the gateway answered.
      const waiting = yield* viewIn(
        world.roleDb,
        (q) => call(() => q.agents.awaitingAuthorization()),
      );
      assert.equal(waiting.length, 1);
    });
  });
});

Deno.test("a public request naming a well-formed tenant the role has no agents in opens nothing", async () => {
  await run(function* () {
    const world = yield* useWorld();
    const tenancy: Tenancy<Custody> = yield* world.tenancy();
    const aid = "B" + "z".repeat(43);
    const before = tenancy.health();
    for (const tenant of ["acme", "nobody-here"]) {
      const answer = yield* get(`${tenancy.url}/keri/custody/${tenant}/${aid}/probe`);
      assert.equal(answer.status, 404, tenant);
    }
    // No Agency was made for either, and no directory under the role's keystores.
    assert.deepEqual(tenancy.health(), before);
    const directories = yield* call(async () => {
      const found: string[] = [];
      try {
        for await (const entry of Deno.readDir(`${world.dataDir}/roles/custody`)) {
          found.push(entry.name);
        }
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }
      return found;
    });
    assert.deepEqual(directories, []);
  });
});

Deno.test("concurrent requests for a closed agent open one Habery; an unknown AID opens nothing", async () => {
  await run(function* () {
    const world = yield* useWorld();
    const account = yield* newAccount(world.sql, "default", world.probe);
    const agency = yield* world.open();
    const { aid } = yield* createAgent(agency, account);
    world.clock.advance(IDLE_MS);
    yield* until(() => world.probe.live === 0, "the agent to close");

    const [first, second] = yield* call(() =>
      Promise.all(
        [1, 2].map(() => run(() => get(`${agency.url}/keri/custody/default/${aid}/probe`))),
      )
    );
    assert.equal(first.status, 200);
    assert.deepEqual(first, second, "both requests were served by one opening");
    assert.equal(first.opening, 2, "the closed agent opened once more");
    assert.equal(world.probe.live, 1);

    world.clock.advance(IDLE_MS);
    yield* until(() => world.probe.live === 0, "the agent to close");
    const directories = () =>
      [...Deno.readDirSync(`${world.dataDir}/roles/custody/default`)].map((d) => d.name).sort();
    const listed = directories();
    const unknown = "B" + "x".repeat(43);
    for (
      const path of [
        `/keri/custody/default/${unknown}/probe`,
        `/keri/custody/default/${unknown}`,
        `/keri/custody/default/${aid}/extra`,
        `/keri/agent/default/${aid}/probe`,
        `/keri/custody/default/${aid.slice(1)}/probe`,
        `/keri/custody/nobody/${aid}/probe`,
        `/keri/custody/${aid}/probe`,
      ]
    ) {
      const response = yield* get(`${agency.url}${path}`);
      assert.equal(response.status, 404, path);
    }
    const put = yield* call(() =>
      fetch(`${agency.url}/keri/custody/default/${unknown}`, { method: "PUT", body: "x" })
    );
    yield* call(() => put.body?.cancel());
    assert.equal(put.status, 404);
    assert.equal(world.probe.live, 0, "a refused request opened an agent");
    assert.deepEqual(directories(), listed, "a refused request made a keystore");
    const health = yield* call(() => fetch(`${agency.url}/health`).then((r) => r.json()));
    assert.deepEqual(health, { role: "custody", tenants: 1, known: 1, open: 0 });
  });
});

Deno.test("a request for one agent never touches another agent's stores", async () => {
  await run(function* () {
    const world = yield* useWorld();
    const a = yield* newAccount(world.sql, "default", world.probe);
    const b = yield* newAccount(world.sql, "default", world.probe);
    const agency = yield* world.open();
    const agentA = yield* createAgent(agency, a);
    const agentB = yield* createAgent(agency, b);
    world.clock.advance(IDLE_MS);
    yield* until(() => world.probe.live === 0, "both agents to close");

    const controller = yield* inception();
    const response = yield* call(() =>
      fetch(`${agency.url}/keri/custody/default/${agentA.aid}`, {
        method: "PUT",
        // The path decides; a destination naming the other agent changes nothing.
        headers: { "content-type": "application/cesr", "cesr-destination": agentB.aid },
        body: controller.wire as BodyInit,
      })
    );
    yield* call(() => response.body?.cancel());
    assert.ok(response.ok, `ingress answered ${response.status}`);
    assert.deepEqual([agency.isOpen(a), agency.isOpen(b)], [true, false], "only A was opened");

    const storeA = yield* agency.agentForTest(a);
    assert.ok(storeA.hby.db.getKever(controller.pre), "A's store holds the delivered KEL");
    const storeB = yield* agency.agentForTest(b);
    assert.equal(storeB.hby.db.getKever(controller.pre), null, "B's store was touched");
  });
});

Deno.test("an agent's controller OOBI resolves under its path", async () => {
  await run(function* () {
    const world = yield* useWorld();
    const account = yield* newAccount(world.sql, "default", world.probe);
    const agency = yield* world.open();
    const { aid } = yield* createAgent(agency, account);

    const hby = yield* createHabery({
      name: crypto.randomUUID(),
      temp: true,
      skipConfig: true,
      bran: "resolverBran012345678",
    });
    yield* ensure(() => hby.close(true));
    const runtime = yield* createAgentRuntime(hby, new FetchHttpClient(), systemClock);
    yield* ensure(() => runtime.close());
    yield* spawn(() => runAgentRuntime(runtime, { pollMailbox: false }));

    const oobi = `${agency.url}/keri/custody/default/${aid}/oobi/${aid}/controller`;
    const { status } = yield* resolveOobi(
      runtime.results,
      { oobiery: runtime.oobiery, db: hby.db },
      oobi,
    );
    assert.equal(status.state, "resolved", JSON.stringify(status));
    assert.ok(hby.db.getKever(aid), "the resolver holds the agent's KEL");
    assert.ok(endpointRoleAccepted(hby, aid, Roles.controller, aid));
    assert.equal(fetchEndpointUrls(hby, aid, "http").http, `${world.publicUrl}/default/${aid}`);
  });
});

Deno.test("a lease keeps an agent open across the idle timeout; its release lets it close", async () => {
  await run(function* () {
    const world = yield* useWorld();
    const account = yield* newAccount(world.sql, "default", world.probe);
    const agency = yield* world.open();
    yield* createAgent(agency, account);
    assert.equal(world.probe.live, 1);

    const done = withResolvers<void>();
    let held: Habery | undefined;
    yield* spawn(function* () {
      const agent = yield* agency.agentForTest(account);
      held = agent.hby;
      yield* done.operation;
    });
    yield* until(() => held !== undefined, "the lease");
    world.clock.advance(10 * IDLE_MS);
    yield* settle();
    assert.equal(world.probe.live, 1, "a leased agent closed");
    assert.ok(held!.db.opened);

    done.resolve();
    yield* settle();
    assert.equal(world.probe.live, 1, "the idle time counts from the release");
    world.clock.advance(IDLE_MS - 1);
    yield* settle();
    assert.equal(world.probe.live, 1);
    world.clock.advance(1);
    yield* until(() => world.probe.live === 0, "the released agent to close");
    assert.equal(held!.db.opened, false);
  });
});

Deno.test("an idle close racing a request and a wake serves no closed store and opens once", async () => {
  await run(function* () {
    const world = yield* useWorld();
    const account = yield* newAccount(world.sql, "default", world.probe);
    const agency = yield* world.open(testType());
    const { aid } = yield* createAgent(agency, account);

    // The lease wins: one taken an instant before the deadline keeps the same opening.
    world.clock.advance(IDLE_MS - 1);
    yield* scoped(function* () {
      const agent = yield* agency.agentForTest(account);
      world.clock.advance(1);
      assert.equal(agent.opening, 1);
      yield* settle();
      assert.ok(agent.hby.db.opened);
      assert.equal(world.probe.live, 1);
    });

    // The close wins: a request and a wake arrive once the idle close has decided, while its
    // stores may still be closing.
    world.clock.advance(IDLE_MS);
    yield* until(() => agency.health().open === 0, "the idle close to decide");
    assert.equal(agency.health().open, 0, "a closing agent is not counted open");
    const request = yield* spawn(() => get(`${agency.url}/keri/custody/default/${aid}/probe`));
    const woken = yield* spawn(() => agency.wake(account));
    const served = yield* request;
    yield* woken;
    // Both were served by the one opening after the close, from open stores.
    assert.deepEqual(served, { status: 200, aid, member: served.member, opening: 2, open: true });
    assert.equal(world.probe.live, 1);
  });
});

Deno.test("a runtime fault closes only its agent; the others and the listener keep serving", async () => {
  await run(function* () {
    const world = yield* useWorld();
    const a = yield* newAccount(world.sql, "default", world.probe);
    const b = yield* newAccount(world.sql, "default", world.probe);
    const signal = withResolvers<void>();
    const agency = yield* world.open();
    yield* crashNextRuntime(signal);
    const agentA = yield* createAgent(agency, a);
    const agentB = yield* createAgent(agency, b);
    assert.equal(world.probe.live, 2);

    signal.resolve();
    yield* until(() => world.probe.live === 1, "the faulted agent to close");
    assert.equal(agency.isOpen(a), false, "the fault reopened an agent");
    const served = yield* get(`${agency.url}/keri/custody/default/${agentB.aid}/probe`);
    assert.deepEqual(served, {
      status: 200,
      aid: agentB.aid,
      member: agentB.member,
      opening: 1,
      open: true,
    });
    const health = yield* call(() => fetch(`${agency.url}/health`).then((r) => r.json()));
    assert.deepEqual(health, { role: "custody", tenants: 1, known: 2, open: 1 });
    assert.equal(agency.aidOf(a), agentA.aid, "the faulted agent left the registry");
  });
});

Deno.test("a faulted agent's next lease reopens it and serves", async () => {
  await run(function* () {
    const world = yield* useWorld();
    const account = yield* newAccount(world.sql, "default", world.probe);
    const signal = withResolvers<void>();
    const agency = yield* world.open();
    yield* crashNextRuntime(signal);
    const { aid, member } = yield* createAgent(agency, account);

    signal.resolve();
    yield* until(() => world.probe.live === 0, "the faulted agent to close");
    const agent = yield* agency.agentForTest(account);
    assert.equal(agent.aid, aid);
    assert.equal(agent.state.custodian.pre, member);
    assert.equal(agent.opening, 2);
    assert.ok(agent.hby.db.opened);
    const served = yield* get(`${agency.url}/keri/custody/default/${aid}/probe`);
    assert.deepEqual(served, { status: 200, aid, member, opening: 2, open: true });
    yield* settle();
    assert.equal(world.probe.live, 1, "the reopened agent faulted again");
  });
});

Deno.test("shutdown closes every open agent and leaves no open handles", async () => {
  await run(function* () {
    const world = yield* useWorld();
    const a = yield* newAccount(world.sql, "default", world.probe);
    const b = yield* newAccount(world.sql, "default", world.probe);
    const stores = yield* scoped(function* () {
      const agency = yield* world.open();
      yield* createAgent(agency, a);
      yield* createAgent(agency, b);
      const hbys = [(yield* agency.agentForTest(a)).hby, (yield* agency.agentForTest(b)).hby];
      assert.equal(agency.health().open, 2);
      return hbys;
    });
    assert.equal(world.probe.live, 0);
    assert.deepEqual(stores.map((hby) => hby.db.opened), [false, false]);
  });
});

Deno.test("tenants share one listener; each Agency serves only its own segment", async () => {
  await run(function* () {
    const world = yield* useWorld();
    const a = yield* newAccount(world.sql, "default", world.probe);
    const made = yield* scoped(function* () {
      const tenancy: Tenancy<Custody> = yield* world.tenancy();
      const home = yield* tenancy.agency("default");
      world.probe.agencies.push(home);
      const agentA = yield* createAgent(home, a);
      // A tenant registered after start: nothing serves it until its Agency is asked for.
      yield* newTenant(world.sql, "acme");
      const b = yield* newAccount(world.sql, "acme", world.probe);
      assert.deepEqual(tenancy.health(), { role: "custody", tenants: 1, known: 1, open: 1 });
      const acme = yield* tenancy.agency("acme");
      world.probe.agencies.push(acme);
      assert.equal(yield* tenancy.agency("acme"), acme, "a tenant's Agency opens once");
      const agentB = yield* createAgent(acme, b);
      assert.equal(acme.aidOf(b), agentB.aid);
      assert.equal(home.aidOf(b), undefined);

      const at = (tenant: string, aid: string) =>
        get(`${tenancy.url}/keri/custody/${tenant}/${aid}/probe`);
      assert.equal((yield* at("default", agentA.aid)).aid, agentA.aid);
      assert.equal((yield* at("acme", agentB.aid)).aid, agentB.aid);

      world.clock.advance(IDLE_MS);
      yield* until(() => world.probe.live === 0, "both agents to close");
      for (
        const [tenant, aid] of [["acme", agentA.aid], ["default", agentB.aid], ["nope", agentA.aid]]
      ) {
        assert.equal((yield* at(tenant, aid)).status, 404, `${tenant}/${aid}`);
      }
      assert.equal(world.probe.live, 0, "a refused request opened an agent");
      let unknown: unknown;
      try {
        yield* tenancy.agency("../nope");
      } catch (error) {
        unknown = error;
      }
      assert.ok(unknown instanceof UnknownTenant);

      const health = yield* call(() => fetch(`${tenancy.url}/health`).then((r) => r.json()));
      assert.deepEqual(health, { role: "custody", tenants: 2, known: 2, open: 0 });
      // The agent's location carries its tenant, and so its OOBIs.
      const location = (yield* acme.agentForTest(b)).url;
      assert.equal(location, `${world.publicUrl}/acme/${agentB.aid}`);
      return { agentA, agentB, b };
    });

    // A restart loads every tenant at start, each Agency with its own rows.
    yield* scoped(function* () {
      const tenancy = yield* world.tenancy();
      assert.deepEqual(tenancy.health(), { role: "custody", tenants: 2, known: 2, open: 0 });
      const acme = yield* tenancy.agency("acme");
      assert.equal(acme.aidOf(made.b), made.agentB.aid);
      assert.equal((yield* tenancy.agency("default")).aidOf(made.b), undefined);
    });

    // Keystores are per tenant, and one tenant's Agency key does not open another's keystore.
    assert.deepEqual(
      [...Deno.readDirSync(`${world.dataDir}/roles/custody`)].map((d) => d.name).sort(),
      ["acme", "default"],
    );
    let refused = false;
    try {
      const hby = yield* createHabery({
        name: "keystore",
        headDirPath: `${world.dataDir}/roles/custody/default/${a}`,
        skipConfig: true,
        ...keystoreSecrets(agencyKey(world.key, "custody", "acme"), "custody", a),
      });
      yield* hby.close();
    } catch {
      refused = true;
    }
    assert.ok(refused, "acme's key opened default's keystore");
  });
});

Deno.test("keystore keys differ per agent, role and tenant and are reproducible from the role key", () => {
  const vault = crypto.getRandomValues(new Uint8Array(32));
  const custody = roleKey(vault, "custody");
  const agent = roleKey(vault, "agent");
  assert.notDeepEqual(custody, agent);
  assert.deepEqual(roleKey(vault, "custody"), custody);
  const [x, y] = [crypto.randomUUID(), crypto.randomUUID()];
  const keys = [
    keystoreSecrets(custody, "custody", x),
    keystoreSecrets(custody, "custody", y),
    keystoreSecrets(agent, "agent", x),
  ];
  assert.equal(new Set(keys.map((k) => k.seed)).size, 3);
  assert.equal(new Set(keys.map((k) => k.aeid)).size, 3);
  assert.deepEqual(keystoreSecrets(roleKey(vault, "custody"), "custody", x), keys[0]);
  assert.match(keys[0].seed, /^A/);
  assert.notDeepEqual(
    agencyKey(custody, "custody", "default"),
    agencyKey(custody, "custody", "acme"),
  );
  assert.notDeepEqual(
    agencyKey(custody, "custody", "default"),
    agencyKey(custody, "agent", "default"),
  );
  assert.match(keys[0].aeid, /^B/);
});
