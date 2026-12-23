/**
 * Enrollment end to end: the three roles in process with their kernel loops, the HTTP app, a test
 * database, and throwaway device Haberies standing in for browser wallets (tests/helpers/kernel.ts).
 * The root's lead authors its inception and delivers it to the custodian, which is reached at its
 * CustodyAgent's path: a holder's edge with the event builder, a service-led account's agent with
 * `makeGroupHab`. Custody signs none. Each account's custody is its own keystore.
 */
import { openRotationOn, writing } from "./helpers/unit-of-work.ts";
import { strict as assert } from "node:assert";
import type { SerderKERI, Siger, Signer } from "cesr";
import { call, type Operation, run, scoped, sleep } from "effection";
import {
  approveGroupIssuanceExchange,
  issuanceStatus,
  messagize,
  proposeGroupAdmit,
  Roles,
  waitForGroupIpex,
} from "keri-ts/runtime";
import { rootInception, rootRotation } from "../src/keri/root.ts";
import { deliver } from "../src/kernel/keri.ts";

import { SERVER_KRAM } from "../src/keri/kram.ts";
import { putSignupGrant } from "../src/tenancy/signup-grants.ts";
import { validateControllerEvidence } from "../src/tenancy/evidence.ts";
import { validateEdgeEvidence } from "../src/client/edge-evidence.ts";
import { signHttpRequest } from "../src/signing/http.ts";
import { testEdge } from "./helpers/edge.ts";
import { ADDRESS, address, ADDRESS_ATTRIBUTES } from "./helpers/schemas.ts";
import { base64ToBytes } from "../src/keri/bytes.ts";
import {
  adoptRoot,
  authorAsEdge,
  authorRotation,
  custodySeed,
  discovered,
  enroll,
  gatewayRow,
  obtainSeed,
  openDevice,
  openWorld,
  pendingGrants,
  prepareHolder,
  readPairing,
  SERVICE_ACCOUNT,
  SERVICE_ACCOUNT_B,
  signUp,
  until,
  untilAsync,
  untilRow,
  withAgent,
  type World,
} from "./helpers/kernel.ts";
import type { CustodyAgent, ServiceAgent } from "../src/agency/agent.ts";

/** Run `body` with the account's CustodyAgent leased; the lease ends when it returns. */
function withCustody<T>(
  world: World,
  account: string,
  body: (agent: CustodyAgent) => Operation<T>,
): Operation<T> {
  return scoped(function* () {
    return yield* body(yield* world.custody.agentForTest(account));
  });
}

const habNames = (agent: CustodyAgent) => [...agent.hby.habs.values()].map((h) => h.name).sort();

const registry = (world: World) =>
  call(async () => [
    ...await world.sql<{ account_id: string; agent_aid: string }[]>`
      SELECT account_id, agent_aid FROM role_agents WHERE role='custody' ORDER BY account_id`,
  ]);

const keystores = (world: World) =>
  [...Deno.readDirSync(`${world.dataDir}/roles/custody/default`)].map((d) => d.name).sort();

/** A CESR delivery to a CustodyAgent's path, as a sender's Poster makes it. */
function* put(world: World, path: string, body: Uint8Array, headers: HeadersInit = {}) {
  const response = yield* call(() =>
    fetch(`${world.origin}${path}`, {
      method: "PUT",
      headers: { "content-type": "application/cesr", ...headers },
      body: body as BodyInit,
    })
  );
  yield* call(() => response.body?.cancel());
  return response.status;
}

Deno.test({
  name: "each account's custodian is a member with its own agent, in its own keystore",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld();
      const config = yield* call(() => fetch(`${world.origin}/v1/config`).then((r) => r.json()));
      assert.deepEqual(config, {
        kram: { exchange_lifetime_ms: SERVER_KRAM.exchangeLifetimeMs },
      });
      const enrolled = [];
      for (const lead of ["edge", "service"] as const) {
        const result = yield* enroll(world, lead);
        console.log(`${lead}-led enrollment ${result.ms} ms (email proof to account ready)`);
        const pairing = yield* readPairing(result.device);
        enrolled.push({ ...result, lead, account: pairing.account.id, pairing });
      }
      const [holderAccount, serviceAccount] = enrolled;

      // One registry row, one keystore and one agent per account; nothing made ahead of one.
      const rows = yield* registry(world);
      assert.deepEqual(
        rows.map((r) => r.account_id),
        [holderAccount.account, serviceAccount.account].sort(),
      );
      assert.deepEqual(keystores(world), [holderAccount.account, serviceAccount.account].sort());
      assert.deepEqual(world.custody.health(), { role: "custody", known: 2, open: 2 });

      for (const account of enrolled) {
        yield* withCustody(world, account.account, function* (agent) {
          const { hby, endpoint, state: { custodian } } = agent;
          assert.deepEqual(habNames(agent), ["account", "agent", "custodian"]);
          assert.equal(agent.url, `${world.origin}/keri/custody/default/${agent.aid}`);
          assert.equal(world.custody.accountOf(agent.aid), account.account);
          // The agent identifier: non-transferable, located at its path, its own controller.
          assert.match(endpoint.pre, /^B/);
          assert.deepEqual(endpoint.fetchUrls(endpoint.pre), { http: agent.url });
          assert.deepEqual(endpoint.endsFor(endpoint.pre), {
            controller: { [endpoint.pre]: { http: agent.url } },
          });
          // The member: transferable, no location or controller role, an agent role to AGc.
          assert.match(custodian.pre, /^E/);
          assert.deepEqual(custodian.fetchUrls(custodian.pre), {});
          assert.equal(
            hby.db.ends.get([custodian.pre, Roles.controller, custodian.pre]) ?? null,
            null,
          );
          assert.deepEqual(custodian.endsFor(custodian.pre), {
            agent: { [endpoint.pre]: { http: agent.url } },
          });
          // The group record of the account's root, with the custodian as its local member.
          const root = hby.habs.get(account.group)!;
          assert.equal(root.name, "account");
          assert.equal(hby.db.getHab(root.pre)?.mid, custodian.pre);
          // The introduction the pairing read carries: the member's KEL, the agent's inception,
          // its location and the member's agent role, nothing else.
          const intro = account.pairing.members.find((m) => m.role === "custodian")!;
          assert.equal(intro.aid, custodian.pre);
          const before = account.device.role.hby.db.getKever(endpoint.pre);
          assert.ok(before, "the device learned the agent identifier from the introduction");
          assert.ok(base64ToBytes(intro.introduction!).length < 4096);
        });
      }

      // Isolation: neither keystore holds the other account's root, edge or members.
      const holds = (agent: CustodyAgent, pre: string) => !!agent.hby.db.getKever(pre);
      yield* withCustody(world, holderAccount.account, function* (agent) {
        for (
          const pre of [serviceAccount.group, serviceAccount.lead, serviceAccount.device.edge.pre]
        ) {
          assert.equal(holds(agent, pre), false, `holder custody holds ${pre}`);
        }
      });
      yield* withCustody(world, serviceAccount.account, function* (agent) {
        for (const pre of [holderAccount.group, holderAccount.device.edge.pre]) {
          assert.equal(holds(agent, pre), false, `service-led account custody holds ${pre}`);
        }
      });

      // A delivery to one agent's path reaches that keystore only, whatever it names.
      const stranger = yield* openDevice(world);
      try {
        const holderAid = world.custody.aidOf(holderAccount.account)!;
        const serviceAid = world.custody.aidOf(serviceAccount.account)!;
        const status = yield* put(
          world,
          `/keri/custody/default/${holderAid}`,
          base64ToBytes(stranger.inception),
          { "cesr-destination": serviceAid },
        );
        assert.ok(status >= 200 && status < 300, `delivery answered ${status}`);
        yield* withCustody(world, holderAccount.account, function* (agent) {
          assert.ok(holds(agent, stranger.edge.pre), "the delivery reached its path's keystore");
        });
        yield* withCustody(world, serviceAccount.account, function* (agent) {
          assert.equal(holds(agent, stranger.edge.pre), false, "the delivery crossed accounts");
        });
      } finally {
        yield* stranger.close();
      }
      for (const account of enrolled) yield* account.device.close();
    });
  },
});

Deno.test({
  name:
    "a CustodyAgent stays open while its enrollment waits, closes when idle and a request reopens it",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld();
      const { custody, clock } = world;
      const device = yield* openDevice(world);
      const other = yield* openDevice(world);
      try {
        const email = "idle@example.test";
        yield* signUp(world, device, email);
        const proposed = yield* untilRow(
          world,
          email,
          "the enrollment",
          (row) => !!row.outcome?.inception,
        );
        const account = proposed.account_id;
        const aid = custody.aidOf(account)!;
        const path = `/keri/custody/default/${aid}`;
        // An Agent with an open inbox item is not idle: its stage is waiting for the edge.
        for (let n = 0; n < 5; n++) {
          clock.advance(60_000);
          yield* sleep(100);
        }
        assert.equal(custody.health().open, 1, "the enrolling agent closed");

        yield* authorAsEdge(device);
        yield* untilRow(world, email, "the enrollment", (row) => row.status === "done");
        yield* until(() => world.custodyStore.open === 0, "custody's store to be idle");
        // A wallet that learns the custodian posts it a receipt (keri-ts behavior, not asked for
        // here), which is a use too: let the idle time pass until nothing comes after it. The edge
        // polls its agent, which keeps it open: stop polling, as a closed tab.
        yield* device.restart(device.edge, false);
        const close = function* () {
          for (const start = Date.now(); custody.health().open > 0;) {
            if (Date.now() - start > 5_000) throw new Error("the CustodyAgent did not close");
            clock.advance(60_000);
            yield* sleep(100);
          }
        };
        yield* close();

        // Only what the kind routes reaches it; anything else opens nothing.
        for (
          const [method, suffix, type] of [
            ["GET", "", "application/cesr"],
            ["PUT", "", "application/json"],
            ["PUT", "/extra", "application/cesr"],
            ["DELETE", "", "application/cesr"],
          ]
        ) {
          const response = yield* call(() =>
            fetch(`${world.origin}${path}${suffix}`, {
              method,
              headers: { "content-type": type },
              body: method === "GET" ? undefined : new Uint8Array(1),
            })
          );
          yield* call(() => response.body?.cancel());
          assert.equal(response.status, 404, `${method} ${suffix} ${type}`);
        }
        assert.equal(custody.health().open, 0, "a refused request opened the agent");
        // A delivery reopens it, and its store kept the root.
        assert.equal(yield* put(world, path, base64ToBytes(other.inception)), 204);
        assert.equal(custody.health().open, 1);
        yield* withCustody(world, account, function* (agent) {
          assert.ok(agent.hby.db.getKever(other.edge.pre), "the delivery reached the keystore");
          assert.equal(
            agent.hby.db.getKever(proposed.outcome.group)?.said,
            proposed.outcome.inception,
          );
        });
        yield* close();
        yield* adoptRoot(device, yield* readPairing(device));
      } finally {
        yield* other.close();
        yield* device.close();
      }
    });
  },
});

const issuerRegistry = (world: World) =>
  call(async () => [
    ...await world.sql<{ account_id: string; agent_aid: string }[]>`
      SELECT account_id, agent_aid FROM role_agents WHERE role='agent' ORDER BY account_id`,
  ]);

const serviceKeystores = (world: World) =>
  [...Deno.readDirSync(`${world.dataDir}/roles/agent/default`)].map((d) => d.name).sort();

const serviceNames = (agent: ServiceAgent) =>
  [...agent.hby.habs.values()].map((h) => h.name).sort();

/** GET a path under the app and read the body; returns the status, the bytes and the time. */
function* read(world: World, path: string) {
  const started = performance.now();
  const response = yield* call(() => fetch(`${world.origin}${path}`));
  const bytes = new Uint8Array(yield* call(() => response.arrayBuffer()));
  return { status: response.status, bytes, ms: performance.now() - started };
}

/** Let the agents' idle time pass until no ServiceAgent is open. */
function* closeServiceAgents(world: World) {
  for (const start = Date.now(); world.agent.health().open > 0;) {
    if (Date.now() - start > 10_000) throw new Error("an ServiceAgent did not close");
    world.clock.advance(10 * 60_000);
    yield* sleep(100);
  }
}

Deno.test({
  name:
    "each service-led account's service signer is a member with its own agent, in its own keystore",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld();
      const a = yield* enroll(world, "service", SERVICE_ACCOUNT);
      const b = yield* enroll(world, "service", SERVICE_ACCOUNT_B);
      console.log(
        `service-led account enrollments ${a.ms} ms and ${b.ms} ms (email proof to ready)`,
      );
      const serviceAccounts = [a, b];
      try {
        // One registry row, one keystore and one agent per service-led account.
        assert.deepEqual(
          (yield* issuerRegistry(world)).map((r) => [r.account_id, r.agent_aid]),
          serviceAccounts.map((o) => [o.account, o.agent]).sort(),
        );
        assert.deepEqual(serviceKeystores(world), serviceAccounts.map((o) => o.account).sort());
        assert.equal(world.agent.health().known, 2);

        for (const serviceAccount of serviceAccounts) {
          yield* withAgent(world, serviceAccount.account, function* (agent) {
            const { hby, endpoint, state: { service } } = agent;
            assert.deepEqual(serviceNames(agent), ["account", "agent", "service"]);
            assert.equal(agent.aid, serviceAccount.agent);
            assert.equal(agent.url, `${world.origin}/keri/agent/default/${agent.aid}`);
            // The agent identifier: non-transferable, located at its path, its own controller.
            assert.match(endpoint.pre, /^B/);
            assert.deepEqual(endpoint.fetchUrls(endpoint.pre), { http: agent.url });
            assert.deepEqual(endpoint.endsFor(endpoint.pre), {
              controller: { [endpoint.pre]: { http: agent.url } },
            });
            // The service signer: transferable, the root's lead, no location or controller role
            // of its own, an agent role naming the agent identifier.
            assert.match(service.pre, /^E/);
            assert.equal(service.pre, serviceAccount.lead);
            assert.deepEqual(service.fetchUrls(service.pre), {});
            assert.equal(
              hby.db.ends.get([service.pre, Roles.controller, service.pre]) ?? null,
              null,
            );
            assert.deepEqual(service.endsFor(service.pre), {
              agent: { [endpoint.pre]: { http: agent.url } },
            });
            // The root's group record with S as its local member; its agent and its mailbox are
            // the agent identifier.
            const root = hby.habs.get(serviceAccount.group)!;
            assert.equal(root.name, "account");
            assert.equal(hby.db.getHab(root.pre)?.mid, service.pre);
            assert.deepEqual(root.endsFor(root.pre), {
              agent: { [endpoint.pre]: { http: agent.url } },
              mailbox: { [endpoint.pre]: { http: agent.url } },
            });
            // The tenant's schemas, pinned at opening.
            assert.ok(hby.db.schema.get(ADDRESS));
          });
        }

        // Isolation: neither keystore holds the other service-led account's root, members or agent.
        for (const [mine, theirs] of [[a, b], [b, a]]) {
          yield* withAgent(world, mine.account, function* (agent) {
            for (const pre of [theirs.group, theirs.lead, theirs.device.edge.pre, theirs.agent!]) {
              assert.equal(!!agent.hby.db.getKever(pre), false, `${mine.account} holds ${pre}`);
            }
          });
        }

        // Each root's OOBI and the schemas are served under its own agent's path, and only there.
        const directory = yield* call(() =>
          fetch(`${world.origin}/v1/tenants/default/directory`).then((r) => r.json())
        );
        for (const serviceAccount of serviceAccounts) {
          const path =
            `/keri/agent/default/${serviceAccount.agent}/oobi/${serviceAccount.group}/agent/${serviceAccount.agent}`;
          const listed = directory.participants.find((p: { aid: string }) =>
            p.aid === serviceAccount.group
          );
          assert.equal(listed.oobi, `${world.origin}${path}`);
          const oobi = yield* read(world, path);
          assert.equal(oobi.status, 200);
          assert.ok(oobi.bytes.length > 0);
          const other = serviceAccount === a ? b : a;
          const elsewhere = yield* read(
            world,
            `/keri/agent/default/${other.agent}/oobi/${serviceAccount.group}/agent/${serviceAccount.agent}`,
          );
          assert.notEqual(elsewhere.status, 200, "another agent served this root's OOBI");
        }
        // The tenant serves each schema it pinned as a data OOBI, and every agent serves it too.
        assert.deepEqual(directory.schemas.map((s: { said: string }) => s.said), [ADDRESS]);
        for (const schema of directory.schemas) {
          assert.equal(schema.oobi, `${world.origin}/v1/tenants/default/oobi/${schema.said}`);
          const raw = yield* read(world, new URL(schema.oobi).pathname);
          assert.equal(raw.status, 200);
          for (const serviceAccount of serviceAccounts) {
            const served = yield* read(
              world,
              `/keri/agent/default/${serviceAccount.agent}/oobi/${schema.said}`,
            );
            assert.equal(served.status, 200);
          }
        }

        // The agent's surface: CESR deliveries to its path and OOBI reads under it. Nothing else.
        const path = `/keri/agent/default/${a.agent}`;
        for (
          const [method, suffix, type] of [
            ["GET", "", "application/cesr"],
            ["PUT", "", "application/json"],
            ["PUT", "/extra", "application/cesr"],
            ["DELETE", "", "application/cesr"],
            ["PUT", `/oobi/${a.group}`, "application/cesr"],
          ]
        ) {
          const response = yield* call(() =>
            fetch(`${world.origin}${path}${suffix}`, {
              method,
              headers: { "content-type": type },
              body: method === "GET" ? undefined : new Uint8Array(1),
            })
          );
          yield* call(() => response.body?.cancel());
          assert.equal(response.status, 404, `${method} ${suffix} ${type}`);
        }
        const bare = yield* read(world, "/keri/agent");
        assert.equal(bare.status, 404);

        // Stopped by idle time, an agent is started by a request to its path. The administrators'
        // edges poll their agents, which keeps them open: stop polling, as closed tabs.
        for (const serviceAccount of serviceAccounts) {
          yield* serviceAccount.device.restart(serviceAccount.device.edge, false);
        }
        const warm = yield* read(world, `${path}/oobi/${a.group}/agent/${a.agent}`);
        yield* closeServiceAgents(world);
        const cold = yield* read(world, `${path}/oobi/${a.group}/agent/${a.agent}`);
        assert.equal(cold.status, 200);
        assert.deepEqual(cold.bytes, warm.bytes);
        assert.equal(world.agent.health().open, 1);
        console.log(
          `root OOBI: warm ${warm.ms.toFixed(1)} ms, stopped agent ${cold.ms.toFixed(1)} ms`,
        );
        // A CESR delivery to a stopped agent starts it, and lands in that keystore only.
        yield* closeServiceAgents(world);
        const stranger = yield* openDevice(world);
        try {
          const started = performance.now();
          const status = yield* put(world, path, base64ToBytes(stranger.inception), {
            "cesr-destination": b.agent!,
          });
          const ms = performance.now() - started;
          assert.equal(status, 204);
          console.log(`a delivery to a stopped ServiceAgent: ${ms.toFixed(1)} ms`);
          yield* withAgent(world, a.account, function* (agent) {
            assert.ok(
              agent.hby.db.getKever(stranger.edge.pre),
              "the delivery reached its keystore",
            );
          });
          yield* withAgent(world, b.account, function* (agent) {
            assert.equal(!!agent.hby.db.getKever(stranger.edge.pre), false, "it crossed accounts");
          });
        } finally {
          yield* stranger.close();
        }
      } finally {
        for (const serviceAccount of serviceAccounts) yield* serviceAccount.device.close();
      }
    });
  },
});

Deno.test({
  name: "events delivered to custody that are not the expected inception leave the account pending",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld();
      const { sql } = world;
      const device = yield* openDevice(world);
      const other = yield* openDevice(world);
      try {
        const email = "wrong@example.test";
        yield* signUp(world, device, email);
        const operation = yield* untilRow(
          world,
          email,
          "the enrollment",
          (row) => !!row.outcome?.inception,
        );
        const root = operation.outcome.group, expected = operation.outcome.inception;
        const sign = (event: SerderKERI, signer: Signer) =>
          messagize(event, {
            sigers: [signer.sign(event.raw, { index: 0, only: true }) as Siger],
            pipelined: false,
          });
        // The expected inception signed by a key that is not the lead's.
        const forged = yield* authorAsEdge(device, other.signer);
        const { custodian, keys } = forged;
        const cKey = keys.verfers[0].qb64, cNext = keys.ndigers[0].qb64;
        // A valid inception for another prefix (another edge as lead).
        const elsewhere = rootInception(other.signer.verfer.qb64, cKey, cNext);
        yield* deliver(device.role.runtime, device.edge.pre, custodian, [
          sign(elsewhere, other.signer),
        ]);
        // A rotation of the expected root, signed by the lead, with no inception before it.
        const rotation = rootRotation(root, expected, 1, device.signer.verfer.qb64, cKey, cNext);
        yield* deliver(device.role.runtime, device.edge.pre, custodian, [
          sign(rotation, device.signer),
        ]);
        // What custody's store makes of them: the other prefix is just another KEL.
        yield* withCustody(world, operation.account_id, function* (agent) {
          yield* until(
            () => !!agent.hby.db.getKever(elsewhere.pre!),
            "custody to process the deliveries",
          );
          assert.equal(agent.hby.db.getKever(root) ?? null, null, "no key state for the root");
        });
        yield* sleep(500);
        const waiting = yield* gatewayRow(world, email);
        assert.equal(waiting.status, "open");
        const [account] = yield* call(() =>
          sql`SELECT a.status FROM accounts a JOIN profiles p USING(account_id)
            WHERE p.email=${email}`
        );
        assert.equal(account.status, "pending");
        assert.equal((yield* readPairing(device)).account.status, "pending");
        // Nothing marks it failed but its deadline, the sign-up proof's expiry, which custody
        // reads on its own clock.
        world.deadlines.advance(waiting.deadline.getTime() - Date.now() + 1);
        const failed = yield* untilRow(
          world,
          email,
          "the enrollment",
          (row) => row.status === "failed",
        );
        assert.match(failed.reason!, /^Gave up: the deadline .* passed$/);
        assert.equal((yield* readPairing(device)).enrollment.state, "failed");
      } finally {
        yield* other.close();
        yield* device.close();
      }
    });
  },
});

Deno.test({
  name: "an enrollment whose root event never arrives fails when its sign-up proof expires",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld();
      const { sql } = world;
      const device = yield* openDevice(world);
      try {
        const email = "late@example.test";
        yield* signUp(world, device, email);
        const waiting = yield* untilRow(
          world,
          email,
          "the enrollment",
          (row) => !!row.outcome?.inception,
        );
        // The enrollment is due when the email proof that started it expires.
        const [{ expires_at }] = yield* call(() =>
          sql`SELECT expires_at FROM signup_requests WHERE email=${email}`
        );
        assert.equal(waiting.deadline.getTime(), Number(expires_at));
        // One millisecond before it custody still waits; at it custody fails the item.
        world.deadlines.advance(waiting.deadline.getTime() - Date.now() - 1000);
        yield* sleep(600);
        assert.equal((yield* gatewayRow(world, email)).status, "open");
        world.deadlines.advance(1000);
        const failed = yield* untilRow(
          world,
          email,
          "the enrollment",
          (row) => row.status === "failed",
        );
        assert.equal(
          failed.reason,
          `Gave up: the deadline ${waiting.deadline.toISOString()} passed`,
        );
        assert.equal(failed.step, "settle", "it failed in the step it was waiting in");
      } finally {
        yield* device.close();
      }
    });
  },
});

Deno.test({
  name:
    "a tenant registered after the roles started enrolls, issues and rotates in its own Agencies",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld();
      const { sql } = world;
      // Both roles started with `default` alone; `acme` is registered afterwards, with the same
      // service-led account email as `default`'s.
      assert.equal(world.custodyTenancy.health().tenants, 1);
      assert.equal(world.agentTenancy.health().tenants, 1);
      yield* call(() => sql`INSERT INTO tenants(name,title) VALUES('acme','Acme')`);
      yield* writing(sql, (s) =>
        putSignupGrant(s, "acme", SERVICE_ACCOUNT, {
          lead: "service",
          capabilities: ["issue"],
          schemas: null,
          displayName: "Acme Issuer",
        }));
      yield* writing(sql, (s) => s.tenants.pin("acme", "address", address));
      // `enroll` checks the members, relay and delivery URLs carry `acme` and that each agent is
      // in acme's Agencies: the kernel claimed each step and opened acme's Agency for it.
      const serviceAccount = yield* enroll(world, "service", SERVICE_ACCOUNT, "acme");
      const holderAccount = yield* enroll(world, "edge", "holder@example.test", "acme");
      const devices = [serviceAccount.device, holderAccount.device];
      try {
        // Nothing of acme's is in `default`'s Agencies or directories.
        for (const { account } of [serviceAccount, holderAccount]) {
          assert.equal(world.custody.aidOf(account), undefined);
          assert.equal(world.agent.aidOf(account), undefined);
        }
        const listed = (role: string) =>
          [...Deno.readDirSync(`${world.dataDir}/roles/${role}/acme`)].map((d) => d.name).sort();
        assert.deepEqual(listed("custody"), [serviceAccount.account, holderAccount.account].sort());
        assert.deepEqual(listed("agent"), [serviceAccount.account]);

        // Issue: the flow runs in acme's ServiceAgent, which introduces the account to the
        // holder's CustodyAgent in acme's custody Agency.
        yield* prepareHolder(
          world,
          holderAccount.device,
          holderAccount.group,
          serviceAccount.group,
        );
        const holder = holderAccount.device.role;
        const ops = holder.runtime.operations!;
        const holderAccountHab = holder.hby.habs.get(holderAccount.group)!;
        const issued = yield* serviceAccount.device.request("/v1/issuer/credentials", {
          schema: ADDRESS,
          recipient: yield* discovered(serviceAccount.device, "holder@example.test"),
          attributes: ADDRESS_ATTRIBUTES,
        });
        assert.equal(issued.status, 202, JSON.stringify(issued.body));
        let grant: string | undefined;
        yield* until(
          () => {
            grant = pendingGrants(holder, holderAccountHab)[0]?.grant;
            return !!grant;
          },
          "the Grant at the holder",
          120_000,
        );
        approveGroupIssuanceExchange(ops.issuance, grant!);
        yield* until(
          () => {
            const read = issuanceStatus(ops.issuance, grant!);
            return read.state === "active" && read.needs === "admit";
          },
          "the holder's turn to admit",
          120_000,
        );
        const admit = yield* proposeGroupAdmit(ops.groupIpex, {
          hab: holderAccountHab,
          grant: grant!,
          message: "",
        });
        const admitted = yield* waitForGroupIpex(
          holder.runtime.results,
          ops.groupIpex,
          admit.said,
          { timeoutMs: 30_000 },
        );
        assert.equal(admitted.status.state, "done");
        yield* untilAsync(
          async () => {
            const status = await run(() => serviceAccount.device.request(issued.body.status_url));
            return status.body.state === "issued";
          },
          "the issuance to finish",
          120_000,
        );

        // Rotate the holder's root to a new edge, in acme's custody Agency.
        const device = yield* openDevice(world, undefined, "acme");
        devices.push(device);
        const id = yield* call(() =>
          openRotationOn(
            sql,
            holderAccount.account,
            device.inception,
            new Date(Date.now() + 3_600_000),
          )
        );
        yield* authorRotation(device);
        yield* untilAsync(async () => {
          const [{ status }] = await sql`SELECT status FROM operations WHERE id=${id}`;
          return status === "done";
        }, "the rotation to finish");
        const current = yield* device.request("/v1/account");
        assert.equal(current.status, 200, JSON.stringify(current.body));
        assert.equal(world.custody.aidOf(holderAccount.account), undefined);
      } finally {
        for (const device of devices) yield* device.close();
      }
    });
  },
});

Deno.test({
  name: "a tenant's manager enrolls a holder with no email proof, and the edge finishes it",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld();
      const manager = testEdge();
      const evidence = validateControllerEvidence(
        validateEdgeEvidence(manager.wire).inceptionBase64,
      );
      yield* writing(world.sql, (s) =>
        s.tenants.register({
          name: "acme",
          title: "Acme",
          evidence,
        }));
      const device = yield* openDevice(world, undefined, "acme");
      try {
        const operationId = crypto.randomUUID();
        const started = yield* call(async () => {
          const request = await signHttpRequest(
            new Request(`${world.origin}/v1/tenants/acme/accounts`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                email: "holder@example.test",
                edge: device.inception,
                operation_id: operationId,
                lead: "edge",
                capabilities: ["hold"],
              }),
            }),
            { signer: manager.signer, resource: evidence.aid, tenant: "acme", maxBodyBytes: 16384 },
          );
          const response = await fetch(request);
          return { status: response.status, body: await response.json() };
        });
        assert.equal(started.status, 202, JSON.stringify(started.body));
        // From here the browser's path is sign-up's: the pending edge follows its pairing read.
        yield* authorAsEdge(device);
        let pairing = yield* readPairing(device);
        yield* untilAsync(async () => {
          pairing = await run(() => readPairing(device));
          return pairing.account.status === "ready";
        }, "manager enrollment");
        assert.equal(pairing.account.lead, "edge");
        assert.deepEqual(pairing.account.capabilities, ["hold"]);
        assert.equal(
          yield* obtainSeed(device, pairing),
          yield* custodySeed(world, pairing.account.id, "acme"),
        );
        yield* adoptRoot(device, pairing);
      } finally {
        yield* device.close();
      }
    });
  },
});
