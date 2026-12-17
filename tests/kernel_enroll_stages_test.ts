/**
 * Enrollment as stages: the gateway, the agent role and custody each on a
 * database of their own, an enrollment's requests and reports crossing between them over signed
 * HTTP, and the Agents' stages running it from their roles' inboxes. The proving tests: both leads
 * enroll; a role killed at each boundary of its stages completes the enrollment with one root; a repeated request is a
 * no-op; no Unit of Work is open at a send; a proposal no inbox item asks for is not acted on and one that is not the agent's own inception
 * fails the enrollment; the pairing and sign-up reads are the gateway's own rows.
 */
import { strict as assert } from "node:assert";
import { call, type Operation, run, scoped, sleep } from "effection";
import { incept } from "keri-ts/runtime";
import { HttpRoleDispatch } from "../src/adapters/http/role-dispatch.ts";
import { systemClock } from "../src/core/ports/clock.ts";
import type { DispatchRequest } from "../src/core/ports/role-dispatch.ts";
import type { RoleDatabase } from "../src/core/ports/role-stores.ts";
import { PROTOCOL } from "../src/keri/protocol.ts";
import { encode, expectedInception, introduction, proposeInception } from "../src/kernel/keri.ts";
import { accountMembers, groupKeys } from "../src/kernel/members.ts";
import { heldProposals } from "../src/kernel/stages/proposals.ts";
import {
  authorAsEdge,
  enroll,
  gatewayRow,
  openDevice,
  openWorld,
  readPairing,
  SERVICE_ACCOUNT,
  signUp,
  until,
  untilAsync,
  untilRow,
  withAgent,
  type World,
} from "./helpers/kernel.ts";
import { learn, openProposer } from "./helpers/proposer.ts";
import { viewIn } from "./ports/harness.ts";

const options = { sanitizeOps: false, sanitizeResources: false };

/** The open items of a role's own store. */
const inboxOf = (store: RoleDatabase) => viewIn(store, (q) => call(() => q.inbox.open()));

/** The names of the habs an Agent's keystore holds. */
const habNames = (agent: { hby: { habs: Map<string, { name: string }> } }) =>
  [...agent.hby.habs.values()].map((hab) => hab.name).sort();

/** Wait until custody's Agent for `account` holds `group` as a joined root. */
function* untilJoined(world: World, account: string, group: string) {
  yield* untilAsync(
    () =>
      run(() =>
        scoped(function* () {
          const agent = yield* world.custody.agentForTest(account);
          return agent.hby.habs.has(group);
        })
      ),
    "custody to join the root",
  );
}

/**
 * What an enrollment leaves, whatever stopped on the way: one keystore and one registry row per
 * role, one root accepted at the inception the gateway recorded and signed by its lead alone, the
 * custodian a member of it, and the account ready.
 */
function* assertOneRoot(world: World, email: string, lead: "edge" | "service") {
  const row = yield* gatewayRow(world, email);
  assert.deepEqual([row.status, row.account_status, row.step], ["done", "ready", "done"]);
  const { group, inception, group_kel } = row.outcome;
  assert.equal(row.aid, group);
  assert.ok(group_kel, "the root's KEL is recorded");
  const roles = yield* call(() =>
    world.sql`SELECT role, count(*)::int AS n FROM role_agents WHERE account_id=${row.account_id}
      GROUP BY role ORDER BY role`
  );
  assert.deepEqual(
    roles.map((r) => [r.role, r.n]),
    lead === "service" ? [["agent", 1], ["custody", 1]] : [["custody", 1]],
  );
  yield* scoped(function* () {
    const custody = yield* world.custody.agentForTest(row.account_id);
    assert.deepEqual(habNames(custody), ["account", "agent", "custodian"]);
    assert.equal(custody.hby.db.getKever(group)?.said, inception);
    assert.equal(custody.hby.db.getKever(group)?.sn, 0);
    assert.deepEqual(custody.hby.db.sigs.get([group, inception]).map((s) => s.index), [0]);
  });
  if (lead === "service") {
    yield* withAgent(world, row.account_id, function* (agent) {
      assert.deepEqual(habNames(agent), ["account", "agent", "service"]);
      assert.equal(agent.hby.db.getKever(group)?.said, inception);
    });
  }
  return row;
}

const accountOf = (world: World, email: string) =>
  call(async () =>
    (await world.sql`SELECT account_id FROM profiles WHERE email=${email}`)[0]
      .account_id as string
  );

/** A role's store that fails every write from now on, as a store that went away does. */
const BROKEN = 1_000_000;

/** The directory of the role stages, which a stack names when a stage opened a Unit of Work. */
const STAGES = "src/kernel/stages/";

/** Whether the role's own map holds an agent: its keystore was made and recorded. */
const hasAgent = (store: RoleDatabase) =>
  run(() =>
    viewIn(store, (q) => call(async () => (await q.agents.awaitingAuthorization()).length > 0))
  );

/** Whether the role's inbox holds an item: it took the request and has done nothing more. */
const hasInboxItem = (store: RoleDatabase) =>
  run(() => viewIn(store, (q) => call(async () => (await q.inbox.open()).length > 0)));

Deno.test({
  name: "both leads enroll with the gateway and each role on a database of its own",
  ...options,
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld({ roleStores: "postgres" });
      const holder = yield* enroll(world, "edge");
      const service = yield* enroll(world, "service");
      try {
        // The gateway's schema holds no inbox or reports: those are the roles' own tables.
        const [{ n }] = yield* call(() =>
          world.sql`SELECT count(*)::int AS n FROM information_schema.tables
            WHERE table_name IN ('inbox','reports') AND table_schema=current_schema()`
        );
        assert.equal(n, 0);
        // An enrollment touches no phase; each role's report advanced its own mark; the agent
        // reported only the service-led one.
        const rows = yield* call(() =>
          world.sql`SELECT status, step, agent_seq::int AS agent_seq,
              custody_seq::int AS custody_seq
            FROM operations WHERE kind='enroll' ORDER BY created_at`
        );
        assert.deepEqual(rows.map((r) => [r.status, r.step]), [
          ["done", "done"],
          ["done", "done"],
        ]);
        assert.deepEqual(rows.map((r) => r.agent_seq > 0), [false, true]);
        assert.ok(rows.every((r) => r.custody_seq > 0));
        // Both roles ended their requests in their own inboxes.
        assert.deepEqual(yield* inboxOf(world.custodyStore), []);
        assert.deepEqual(yield* inboxOf(world.agentStore), []);
        // The three-member root: service, edge, custodian.
        const pairing = yield* readPairing(service.device);
        assert.deepEqual(pairing.members.map((m) => m.role), ["service", "edge", "custodian"]);
        assert.equal(pairing.enrollment.state, "done");
        assert.equal(pairing.enrollment.expected, service.head);
      } finally {
        yield* holder.device.close();
        yield* service.device.close();
      }
    });
  },
});

Deno.test({
  name: "custody killed after making its keystore, before its proposal, enrolls with one root",
  ...options,
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld({ roleStores: "postgres" });
      const email = "after-keystore@example.test";
      const device = yield* openDevice(world);
      try {
        // Custody's store takes the request into its inbox and the agent into its map, with the
        // fact that tells the gateway, and no write after: its stages report nothing more.
        world.custodyStore.failWritesAfter(() => hasAgent(world.custodyStore));
        yield* signUp(world, device, email);
        const account = yield* accountOf(world, email);
        yield* until(() => world.custody.aidOf(account) !== undefined, "custody's Agent");
        const before = yield* gatewayRow(world, email);
        assert.deepEqual([before.custody_seq, before.step, before.outcome], [0, null, null]);

        yield* world.stopCustody();
        world.custodyStore.failNext(0);
        yield* world.startCustody();
        yield* authorAsEdge(device);
        yield* untilRow(world, email, "the enrollment to finish", (row) => row.status === "done");
        yield* assertOneRoot(world, email, "edge");
      } finally {
        yield* device.close();
      }
    });
  },
});

Deno.test({
  name: "custody killed after its proposal, before the edge delivers, proposes the same root",
  ...options,
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld({ roleStores: "postgres" });
      const email = "after-proposal@example.test";
      const device = yield* openDevice(world);
      try {
        yield* signUp(world, device, email);
        yield* untilRow(world, email, "custody's proposal", (row) => !!row.outcome?.inception);
        const proposed = yield* gatewayRow(world, email);
        yield* world.restartCustody();
        yield* authorAsEdge(device);
        yield* untilRow(world, email, "the enrollment to finish", (row) => row.status === "done");
        const finished = yield* assertOneRoot(world, email, "edge");
        assert.equal(finished.outcome.inception, proposed.outcome.inception);
        assert.equal(finished.aid, proposed.outcome.group);
      } finally {
        yield* device.close();
      }
    });
  },
});

Deno.test({
  name: "custody killed after joining the root, before ending its item, ends it once restarted",
  ...options,
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld({ roleStores: "postgres" });
      const email = "after-join@example.test";
      const device = yield* openDevice(world);
      try {
        yield* signUp(world, device, email);
        // Custody waits for the edge, having reported that it does; it can join and write nothing
        // after: not its report, not the end of its item.
        yield* untilRow(world, email, "custody to wait", (row) => row.step === "settle", 5);
        world.custodyStore.failNext(BROKEN);
        yield* authorAsEdge(device);
        const row = yield* gatewayRow(world, email);
        yield* untilJoined(world, row.account_id, row.outcome.group);
        yield* sleep(300);
        assert.equal((yield* gatewayRow(world, email)).status, "open");
        assert.equal((yield* inboxOf(world.custodyStore)).length, 1);

        yield* world.stopCustody();
        world.custodyStore.failNext(0);
        yield* world.startCustody();
        yield* untilRow(world, email, "the enrollment to finish", (r) => r.status === "done");
        yield* assertOneRoot(world, email, "edge");
        assert.deepEqual(yield* inboxOf(world.custodyStore), []);
      } finally {
        yield* device.close();
      }
    });
  },
});

Deno.test({
  name:
    "the agent killed after making its keystore, before introducing its signer, enrolls with one root",
  ...options,
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld({ roleStores: "postgres" });
      const device = yield* openDevice(world);
      try {
        // The agent's store takes the request into its inbox and the agent into its map, with the
        // fact that tells the gateway, and no write after.
        world.agentStore.failWritesAfter(() => hasAgent(world.agentStore));
        yield* signUp(world, device, SERVICE_ACCOUNT);
        const account = yield* accountOf(world, SERVICE_ACCOUNT);
        yield* until(() => world.agent.aidOf(account) !== undefined, "the agent's Agent");
        const before = yield* gatewayRow(world, SERVICE_ACCOUNT);
        assert.deepEqual([before.agent_seq, before.custody_seq], [0, 0], "nothing was reported");

        yield* world.stopAgent();
        world.agentStore.failNext(0);
        yield* world.startAgent();
        yield* untilRow(
          world,
          SERVICE_ACCOUNT,
          "the enrollment to finish",
          (r) => r.status === "done",
        );
        yield* assertOneRoot(world, SERVICE_ACCOUNT, "service");
      } finally {
        yield* device.close();
      }
    });
  },
});

Deno.test({
  name:
    "a role killed after making its keystore, before recording its agent, registers it once at the gateway",
  ...options,
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld({ roleStores: "postgres" });
      const device = yield* openDevice(world);
      try {
        // Each role's store takes the request into its inbox and no write after: the keystore is
        // made, and the agent is neither in the role's map nor reported.
        world.agentStore.failWritesAfter(() => hasInboxItem(world.agentStore));
        world.custodyStore.failWritesAfter(() => hasInboxItem(world.custodyStore));
        yield* signUp(world, device, SERVICE_ACCOUNT);
        const account = yield* accountOf(world, SERVICE_ACCOUNT);
        const keystore = `${world.dataDir}/roles/agent/default/${account}`;
        yield* untilAsync(
          async () => {
            try {
              return (await Deno.stat(`${keystore}/keri`)).isDirectory;
            } catch {
              return false;
            }
          },
          "the agent's keystore",
        );
        // Every write after the inbox's is refused, so the opening cannot have recorded the agent.
        assert.equal(world.agent.aidOf(account), undefined, "the opening failed");
        const none = yield* call(() =>
          world.sql`SELECT count(*)::int AS n FROM role_agents WHERE account_id=${account}`
        );
        assert.equal(none[0].n, 0, "the gateway holds no agent for it");

        yield* world.stopAgent();
        yield* world.stopCustody();
        world.agentStore.failNext(0);
        world.custodyStore.failNext(0);
        yield* world.startAgent();
        yield* world.startCustody();
        yield* untilRow(
          world,
          SERVICE_ACCOUNT,
          "the enrollment to finish",
          (r) => r.status === "done",
        );
        // The reopened creation found the same keystore: one agent per role at the gateway.
        yield* assertOneRoot(world, SERVICE_ACCOUNT, "service");
      } finally {
        yield* device.close();
      }
    });
  },
});

Deno.test({
  name: "the agent killed after authoring the root, before ending its item, ends it once restarted",
  ...options,
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld({ roleStores: "postgres" });
      const device = yield* openDevice(world);
      try {
        yield* signUp(world, device, SERVICE_ACCOUNT);
        yield* untilRow(world, SERVICE_ACCOUNT, "the agent's introduction", (r) => r.agent_seq > 0);
        // The agent can author and deliver the root, and write nothing after.
        world.agentStore.failNext(BROKEN);
        yield* untilRow(world, SERVICE_ACCOUNT, "custody to join", (r) => r.status === "done");
        const row = yield* gatewayRow(world, SERVICE_ACCOUNT);
        assert.equal((yield* inboxOf(world.agentStore)).length, 1, "the agent's item stays open");
        // Having authored the real root, more proposals for other roots are held beside it.
        const account = yield* accountOf(world, SERVICE_ACCOUNT);
        const rogue = yield* sendRogueProposals(world, account, device.edge.pre, device.inception);

        yield* world.stopAgent();
        world.agentStore.failNext(0);
        yield* world.startAgent();
        yield* untilAsync(
          async () => (await run(() => inboxOf(world.agentStore))).length === 0,
          "the agent's item to end",
        );
        const finished = yield* assertOneRoot(world, SERVICE_ACCOUNT, "service");
        assert.equal(finished.outcome.group, row.outcome.group);
        yield* withAgent(world, account, function* (agent) {
          assert.equal(agent.hby.habByName("account")?.pre, row.outcome.group);
          for (const gid of Object.values(rogue)) assert.equal(agent.hby.db.getKever(gid), null);
        });
      } finally {
        yield* device.close();
      }
    });
  },
});

Deno.test({
  name:
    "custody killed after joining a service-led root, before ending its item, ends it once restarted",
  ...options,
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld({ roleStores: "postgres" });
      const device = yield* openDevice(world);
      try {
        yield* signUp(world, device, SERVICE_ACCOUNT);
        // Custody has proposed and offered the root, and can join it and write nothing after.
        // The agent still has to author and deliver it, which takes longer than this look.
        yield* untilRow(world, SERVICE_ACCOUNT, "custody's offer", (r) => r.step === "settle", 5);
        world.custodyStore.failNext(BROKEN);
        const row = yield* gatewayRow(world, SERVICE_ACCOUNT);
        yield* untilJoined(world, row.account_id, row.outcome.group);
        yield* sleep(300);
        assert.equal((yield* gatewayRow(world, SERVICE_ACCOUNT)).status, "open");

        yield* world.stopCustody();
        world.custodyStore.failNext(0);
        yield* world.startCustody();
        yield* untilRow(
          world,
          SERVICE_ACCOUNT,
          "the enrollment to finish",
          (r) => r.status === "done",
        );
        yield* assertOneRoot(world, SERVICE_ACCOUNT, "service");
      } finally {
        yield* device.close();
      }
    });
  },
});

/** The dispatch the gateway made to custody for `email`'s enrollment, rebuilt from its row. */
function* custodyRequest(world: World, email: string): Operation<DispatchRequest> {
  const row = yield* gatewayRow(world, email);
  return {
    operation: row.id,
    kind: "enroll",
    tenant: row.tenant,
    account: row.account_id,
    deadline: row.deadline.toISOString(),
    payload: { ...row.payload, lead: row.lead },
  };
}

Deno.test({
  name: "a request delivered again is one inbox item, open or ended",
  ...options,
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld({ roleStores: "postgres" });
      const email = "twice@example.test";
      const device = yield* openDevice(world);
      try {
        yield* signUp(world, device, email);
        yield* untilRow(world, email, "custody's proposal", (row) => !!row.outcome?.inception);
        const dispatch = new HttpRoleDispatch(
          {
            agent: world.agentTenancy.url,
            custody: world.custodyTenancy.url,
            registry: world.agentTenancy.url,
          },
          world.gateway,
          systemClock,
        );
        const request = yield* custodyRequest(world, email);
        const held = () =>
          viewIn(world.custodyStore, (q) => call(() => q.inbox.get(request.operation)));
        const first = (yield* held())!;
        yield* dispatch.send("custody", request);
        yield* dispatch.send("custody", request);
        assert.deepEqual(yield* held(), first, "the open item was not written again");
        assert.equal((yield* inboxOf(world.custodyStore)).length, 1);

        yield* authorAsEdge(device);
        yield* untilRow(world, email, "the enrollment to finish", (r) => r.status === "done");
        yield* untilAsync(
          async () => (await run(() => inboxOf(world.custodyStore))).length === 0,
          "custody to end its item",
        );
        const ended = (yield* held())!;
        assert.notEqual(ended.endedAt, null);
        const reports = yield* gatewayRow(world, email);

        // Delivered after it ended, the request is held by its tombstone: no second item, and the
        // enrollment is as it was.
        yield* dispatch.send("custody", request);
        yield* sleep(500);
        assert.deepEqual(yield* held(), ended);
        assert.deepEqual(yield* inboxOf(world.custodyStore), []);
        const after = yield* gatewayRow(world, email);
        assert.deepEqual(
          [after.status, after.custody_seq, after.outcome],
          [reports.status, reports.custody_seq, reports.outcome],
        );
        yield* assertOneRoot(world, email, "edge");
      } finally {
        yield* device.close();
      }
    });
  },
});

Deno.test({
  name: "no Unit of Work of a role is open when it sends to the other",
  ...options,
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld({ roleStores: "postgres" });
      // What each role's stages had open in its store when the other role's Agency took a
      // delivery of its Poster: custody's when the agent's did, the agent's when custody's did.
      // Only Units of Work and views asked for by a stage (src/kernel/stages) count: the role's
      // report stage and the opening's fact write are other tasks that may hold one at the same
      // moment, and are no part of the stage that sends.
      const seen: { to: string; open: number }[] = [];
      const watch = (agency: World["agent"] | World["custody"], to: string, open: () => number) => {
        const serve = agency.serve.bind(agency);
        agency.serve = (request, aid, suffix) => {
          if (request.method === "PUT") seen.push({ to, open: open() });
          return serve(request, aid, suffix);
        };
      };
      watch(world.agent, "agent", () => world.custodyStore.openFrom(STAGES));
      watch(world.custody, "custody", () => world.agentStore.openFrom(STAGES));
      const service = yield* enroll(world, "service");
      try {
        // The introduction and the proposal to the agent; the signed root back to custody.
        assert.ok(seen.filter((s) => s.to === "agent").length >= 2, JSON.stringify(seen));
        assert.ok(seen.filter((s) => s.to === "custody").length >= 1, JSON.stringify(seen));
        assert.deepEqual(seen.map((s) => s.open), seen.map(() => 0));
      } finally {
        yield* service.device.close();
      }
    });
  },
});

Deno.test({
  name: "a proposal the agent has no inbox item for is not acted on",
  ...options,
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld({ roleStores: "postgres" });
      const service = yield* enroll(world, "service");
      try {
        const proposer = yield* openProposer();
        const signer = yield* withAgent(world, service.account, function* (agent) {
          return {
            aid: agent.state.service.pre,
            introduction: encode(
              introduction(agent.hby, agent.state.service, agent.endpoint),
            ),
          };
        });
        yield* learn(proposer, signer.introduction, service.device.inception);
        // An inception for another root of the same service signer and edge, with its own
        // custodian: well formed, and for no operation the agent was asked to run.
        const members = accountMembers("service", {
          service: signer.aid,
          edge: service.device.edge.pre,
          custodian: proposer.member.pre,
        });
        const icp = expectedInception(proposer.hby, members);
        const { smids, rmids } = groupKeys(members);
        yield* proposeInception(proposer.runtime, proposer.member, signer.aid, smids, rmids, icp);
        yield* withAgent(world, service.account, function* (agent) {
          return yield* until(
            () => heldProposals(agent.hby, "/multisig/icp").some((p) => p.gid === icp.pre),
            "the agent to hold the proposal",
          );
        });
        yield* sleep(1500);
        yield* withAgent(world, service.account, function* (agent) {
          assert.deepEqual(habNames(agent), ["account", "agent", "service"]);
          assert.equal(agent.hby.db.getKever(icp.pre!), null, "the agent made no root of it");
        });
        assert.equal((yield* gatewayRow(world, SERVICE_ACCOUNT)).status, "done");
      } finally {
        yield* service.device.close();
      }
    });
  },
});

/**
 * What a party that reaches the account's agent and knows its service signer and edge sends it: a
 * well-formed proposal of a root with a custodian of its own, and one whose inception is not what
 * the members' keys make. Both name the account's members, so neither is told apart by shape.
 */
function* sendRogueProposals(
  world: World,
  account: string,
  edgeAid: string,
  edgeInception: string,
) {
  const signer = yield* withAgent(world, account, function* (agent) {
    return {
      aid: agent.state.service.pre,
      introduction: encode(introduction(agent.hby, agent.state.service, agent.endpoint)),
    };
  });
  const proposer = yield* openProposer();
  yield* learn(proposer, signer.introduction, edgeInception);
  const members = accountMembers("service", {
    service: signer.aid,
    edge: edgeAid,
    custodian: proposer.member.pre,
  });
  const { smids, rmids } = groupKeys(members);
  const well = expectedInception(proposer.hby, members);
  // The members and keys are the account's, the event is not: the custodian's threshold is
  // raised, so the root differs.
  const keys = smids.map((aid) => proposer.hby.db.getKever(aid)!.verfers[0].qb64);
  const next = proposer.hby.db.getKever(proposer.member.pre)!.ndigers[0].qb64;
  const forged = incept(keys, {
    isith: ["1", "1", "1"],
    ndigs: [next],
    nsith: "1",
    toad: 0,
    wits: [],
    cnfg: [],
    data: [],
    code: "E",
    version: PROTOCOL,
  });
  assert.notEqual(forged.pre, well.pre);
  for (const icp of [well, forged]) {
    yield* proposeInception(proposer.runtime, proposer.member, signer.aid, smids, rmids, icp);
  }
  yield* untilAsync(
    () =>
      run(() =>
        withAgent(world, account, function* (agent) {
          const held = heldProposals(agent.hby, "/multisig/icp").map((p) => p.gid);
          return held.includes(well.pre!) && held.includes(forged.pre!);
        })
      ),
    "the agent to hold both proposals",
  );
  return { well: well.pre!, forged: forged.pre! };
}

Deno.test({
  name:
    "proposals that are not the root custody reported are ignored, and the real enrollment completes",
  ...options,
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld({ roleStores: "postgres" });
      // Custody does not run, so the proposals that arrive first are the proposer's alone.
      yield* world.stopCustody();
      const device = yield* openDevice(world);
      try {
        yield* signUp(world, device, SERVICE_ACCOUNT);
        yield* untilRow(world, SERVICE_ACCOUNT, "the agent's introduction", (r) => r.agent_seq > 0);
        const account = yield* accountOf(world, SERVICE_ACCOUNT);
        const rogue = yield* sendRogueProposals(world, account, device.edge.pre, device.inception);
        yield* sleep(1500);
        // Not authored, and the enrollment is neither failed nor stalled by them.
        yield* withAgent(world, account, function* (agent) {
          assert.deepEqual(habNames(agent), ["agent", "service"], "the agent made no root");
          for (const gid of Object.values(rogue)) assert.equal(agent.hby.db.getKever(gid), null);
        });
        const waiting = yield* gatewayRow(world, SERVICE_ACCOUNT);
        assert.deepEqual([waiting.status, waiting.reason], ["open", null]);

        yield* world.startCustody();
        yield* untilRow(
          world,
          SERVICE_ACCOUNT,
          "the enrollment to finish",
          (r) => r.status === "done",
        );
        const row = yield* assertOneRoot(world, SERVICE_ACCOUNT, "service");
        yield* withAgent(world, account, function* (agent) {
          assert.equal(agent.hby.habByName("account")?.pre, row.outcome.group);
          for (const gid of Object.values(rogue)) assert.equal(agent.hby.db.getKever(gid), null);
        });
      } finally {
        yield* device.close();
      }
    });
  },
});

Deno.test({
  name: "the pairing and sign-up reads are served from the gateway's own rows",
  ...options,
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld({ roleStores: "postgres" });
      const email = "reads@example.test";
      const device = yield* openDevice(world);
      try {
        const operationId = yield* signUp(world, device, email);
        yield* untilRow(world, email, "custody's proposal", (row) => !!row.outcome?.inception);
        // With both roles down, what the roles reported answers every read.
        yield* world.stopCustody();
        yield* world.stopAgent();
        const proposing = yield* readPairing(device);
        const row = yield* gatewayRow(world, email);
        assert.equal(proposing.enrollment.expected, row.outcome.inception);
        assert.equal(proposing.group?.aid, row.outcome.group);
        assert.deepEqual(proposing.members.map((m) => m.role), ["edge", "custodian"]);
        assert.ok(proposing.members.find((m) => m.role === "custodian")!.introduction);
        const status = yield* call(() =>
          fetch(`${world.origin}/v1/operations/${operationId}`).then((r) => r.json())
        );
        assert.deepEqual([status.state, status.step], ["enrolling", row.step]);

        // Once the roles are back and the root is joined, the finished reads need neither.
        yield* world.startCustody();
        yield* world.startAgent();
        yield* authorAsEdge(device);
        yield* untilRow(world, email, "the enrollment to finish", (r) => r.status === "done");
        yield* world.stopCustody();
        yield* world.stopAgent();
        const finished = yield* readPairing(device);
        assert.deepEqual(
          [finished.enrollment.state, finished.account.status],
          ["done", "ready"],
        );
        assert.ok(finished.group?.kel, "the root's KEL is the gateway's");
        const done = yield* call(() =>
          fetch(`${world.origin}/v1/operations/${operationId}`).then((r) => r.json())
        );
        assert.deepEqual([done.state, done.step], ["account_ready", "done"]);
      } finally {
        yield* device.close();
      }
    });
  },
});
