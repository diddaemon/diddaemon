/**
 * Self-service enrollment retry (slice 14r), end to end with the roles: a sign-up whose
 * enrollment failed by its deadline signs up again with the same email and a new edge key, under a
 * fresh email proof and a new operation, and reaches ready. The failed account is released, not
 * erased: its row, its operation and its role-side rows stay as the failed run left them
 * (src/kernel/README.md, Failure).
 */
import { strict as assert } from "node:assert";
import { call, run } from "effection";
import {
  enroll,
  gatewayRow,
  openDevice,
  openWorld,
  SERVICE_ACCOUNT,
  signUp,
  untilAsync,
  untilRow,
  type World,
} from "./helpers/kernel.ts";
import { viewIn } from "./ports/harness.ts";

const options = { sanitizeOps: false, sanitizeResources: false };

/** Sign `email` up as `device` and let its enrollment fail at its deadline. */
function* failEnrollment(world: World, device: Parameters<typeof signUp>[1], email: string) {
  const operationId = yield* signUp(world, device, email);
  const waiting = yield* untilRow(
    world,
    email,
    "the first enrollment",
    (row) => !!row.outcome?.inception,
  );
  // The edge never authors the root's inception, so nothing ends the enrollment but its deadline.
  const skew = waiting.deadline.getTime() - Date.now() + 1;
  world.deadlines.advance(skew);
  const failed = yield* untilRow(world, email, "the enrollment", (row) => row.status === "failed");
  // The gateway reads its proofs' expiry on the host clock: the roles' clock returns to it, or a
  // new sign-up's deadline would already be past for them.
  world.deadlines.advance(-skew);
  assert.match(failed.reason!, /^Gave up: the deadline .* passed$/);
  return { operationId, failed };
}

Deno.test({
  name:
    "a sign-up whose enrollment failed by its deadline signs up again with a new edge key and reaches ready",
  ...options,
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld();
      const email = "retry-holder@example.test";
      const first = yield* openDevice(world);
      try {
        const { operationId, failed } = yield* failEnrollment(world, first, email);
        const roles = yield* call(() =>
          world.sql`SELECT role, agent_aid FROM role_agents WHERE account_id=${failed.account_id}`
        );
        assert.deepEqual(roles.map((r) => r.role), ["custody"], "the failed run made its keystore");

        // The same email signs up again as a new device, and the retry runs to ready.
        const retried = yield* enroll(world, "edge", email);
        try {
          assert.notEqual(retried.account, failed.account_id);
          const row = yield* gatewayRow(world, email);
          assert.deepEqual([row.status, row.account_status], ["done", "ready"]);
          assert.equal(row.account_id, retried.account);

          // Exactly one live account holds the email; the failed one is released but kept.
          const held = yield* call(() =>
            world.sql`SELECT account_id FROM profiles WHERE tenant='default' AND email=${email}`
          );
          assert.deepEqual(held.map((r) => r.account_id), [retried.account]);
          const [old] = yield* call(() =>
            world.sql`SELECT a.status, i.id, i.status AS enrollment, i.reason,
                (SELECT count(*)::int FROM profiles WHERE account_id=a.account_id) AS profiles,
                (SELECT count(*)::int FROM edge_associations
                  WHERE account_id=a.account_id) AS edges
              FROM accounts a JOIN operations i USING(account_id)
              WHERE a.account_id=${failed.account_id}`
          );
          assert.deepEqual(
            [old.status, old.id, old.enrollment, old.reason, old.profiles, old.edges],
            ["pending", failed.id, "failed", failed.reason, 0, 0],
          );
          // The failed account's custody agent stays registered, unused; the new account has its own.
          const agents = yield* call(() =>
            world.sql`SELECT account_id FROM role_agents WHERE role='custody'`
          );
          assert.deepEqual(
            agents.map((r) => r.account_id).sort(),
            [failed.account_id, retried.account].sort(),
          );
          const mapped = yield* viewIn(
            world.custodyStore,
            (q) => call(() => q.agents.ofTenant("default")),
          );
          assert.deepEqual(
            mapped.map((agent) => agent.account).sort(),
            [failed.account_id, retried.account].sort(),
          );
          assert.notEqual(operationId, row.id);
        } finally {
          yield* retried.device.close();
        }
      } finally {
        yield* first.close();
      }
    });
  },
});

/** The one live account of `email` and what the failed one left, after a retry with the same key. */
function* assertRetried(world: World, email: string, failedAccount: string, retried: string) {
  const row = yield* gatewayRow(world, email);
  assert.deepEqual([row.status, row.account_status, row.account_id], ["done", "ready", retried]);
  assert.notEqual(retried, failedAccount);
  const held = yield* call(() =>
    world.sql`SELECT account_id FROM profiles WHERE tenant='default' AND email=${email}`
  );
  assert.deepEqual(held.map((r) => r.account_id), [retried]);
  const edges = yield* call(() => world.sql`SELECT account_id FROM edge_associations`);
  assert.ok(edges.every((e) => e.account_id === retried), "the old edge association is released");
}

Deno.test({
  name:
    "an edge-led sign-up retried with the same edge key (the same password) reaches ready with a new root",
  ...options,
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld();
      const email = "same-key-holder@example.test";
      const key = crypto.getRandomValues(new Uint8Array(32));
      const first = yield* openDevice(world, key);
      let open = true;
      try {
        const { failed } = yield* failEnrollment(world, first, email);
        // The failed run's device is gone, as when the person reloads and signs in again.
        yield* first.close();
        open = false;
        const retried = yield* enroll(world, "edge", email, "default", { key });
        try {
          yield* assertRetried(world, email, failed.account_id, retried.account);
          assert.notEqual(retried.group, failed.aid);
        } finally {
          yield* retried.device.close();
        }
      } finally {
        if (open) yield* first.close();
      }
    });
  },
});

Deno.test({
  name:
    "a service-led sign-up retried with the same edge key abandons its agent and reaches ready with a new agent and root",
  ...options,
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld();
      const email = SERVICE_ACCOUNT;
      const key = crypto.getRandomValues(new Uint8Array(32));
      const first = yield* openDevice(world, key);
      let open = true;
      try {
        // Custody is down, so the root is never proposed: the agent has its keystore and waits.
        yield* world.stopCustody();
        yield* signUp(world, first, email);
        const waiting = yield* untilRow(world, email, "the agent's introduction", () => true);
        yield* untilAsync(
          async () =>
            (await world.sql`SELECT 1 FROM role_agents WHERE account_id=${waiting.account_id}
              AND role='agent'`).length > 0,
          "the agent registered",
        );
        const skew = waiting.deadline.getTime() - Date.now() + 1;
        world.deadlines.advance(skew);
        const failed = yield* untilRow(
          world,
          email,
          "the enrollment",
          (row) => row.status === "failed",
        );
        world.deadlines.advance(-skew);
        yield* first.close();
        open = false;
        yield* world.startCustody();

        // The agent role keeps the failed account's agent in its map and no longer opens it for
        // an authorization that will not come (`abandoned_at`).
        const mapped = yield* viewIn(
          world.agentStore,
          (q) => call(async () => (await q.agents.ofTenant("default")).map((a) => a.account)),
        );
        assert.deepEqual(mapped, [failed.account_id]);
        const awaiting = yield* viewIn(
          world.agentStore,
          (q) => call(async () => (await q.agents.awaitingAuthorization()).map((a) => a.account)),
        );
        assert.deepEqual(awaiting, [], "an abandoned agent is not reopened for its authorization");

        const retried = yield* enroll(world, "service", email, "default", { key });
        try {
          yield* assertRetried(world, email, failed.account_id, retried.account);
          assert.notEqual(retried.group, failed.aid);
          assert.ok(retried.agent, "the retried account has an agent");
          const now = yield* viewIn(
            world.agentStore,
            (q) =>
              call(async () => (await q.agents.ofTenant("default")).map((a) => [a.account, a.aid])),
          );
          assert.deepEqual(
            now.map(([account]) => account).sort(),
            [failed.account_id, retried.account].sort(),
          );
          const [, newAid] = now.find(([account]) => account === retried.account)!;
          assert.equal(newAid, retried.agent);
          const [, oldAid] = now.find(([account]) => account === failed.account_id)!;
          assert.notEqual(oldAid, newAid, "a new agent, not the abandoned one");
        } finally {
          yield* retried.device.close();
        }
      } finally {
        if (open) yield* first.close();
      }
    });
  },
});
