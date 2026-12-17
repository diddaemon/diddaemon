/**
 * A restart of the custody role with work waiting, end to end: the role's feed of its inbox is what
 * reopens exactly the Agents that have work (one feed for the one custody process, read from its
 * one inbox), and each operation, an enrollment and a rotation, completes from where it waited.
 */
import { strict as assert } from "node:assert";
import { call, run } from "effection";
import { openRotationOn } from "./helpers/unit-of-work.ts";
import {
  authorAsEdge,
  authorRotation,
  enroll,
  gatewayRow,
  openDevice,
  openWorld,
  signUp,
  until,
  untilAsync,
  untilRow,
  type World,
} from "./helpers/kernel.ts";

/** The status and step of the operation `id`: how it ended, or where its roles say it waits. */
function* stateOf(world: World, id: string) {
  const [row] = yield* call(() =>
    world.sql`SELECT status, step, outcome FROM operations WHERE id=${id}`
  );
  return row;
}

Deno.test({
  name: "a restarted custody role's feed reopens the agents with waiting work, and each completes",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld();
      // An enrolled holder.
      const rotating = yield* enroll(world, "edge");
      // A ready account with no open work: nothing should reopen its agent.
      const idle = yield* enroll(world, "edge", "idle@example.test");
      yield* idle.device.restart(idle.device.edge, false);
      const joining = yield* openDevice(world);
      const newEdge = yield* openDevice(world);
      try {
        // An enrollment waiting for its edge's inception, custody's item open in its inbox.
        const email = "joining@example.test";
        yield* signUp(world, joining, email);
        const enrollment = yield* untilRow(
          world,
          email,
          "custody to wait",
          (r) => r.step === "settle",
        );
        // A rotation waiting for its new lead's signed rotation, custody's item open in its inbox.
        const deadline = new Date(Date.now() + 3_600_000);
        const rotation = yield* call(() =>
          openRotationOn(world.sql, rotating.account, newEdge.inception, deadline)
        );
        yield* untilAsync(
          async () => (await run(() => stateOf(world, rotation))).outcome?.rotation !== undefined,
          "custody to name the rotation",
        );
        // The holders stop polling, so only waiting work can keep an agent open.
        yield* rotating.device.restart(rotating.device.edge, false);
        yield* world.restartCustody();
        assert.equal(world.custody.health().open, 0, "the restart closed every agent");

        // The role's feed of its inbox reopens the enrolling agent and the rotating one: exactly
        // the two agents with waiting work.
        const reopened = () =>
          [enrollment.account_id, rotating.account, idle.account].map((account) =>
            world.custody.isOpen(account)
          );
        yield* until(() => world.custody.health().open === 2, "the role to reopen both agents");
        assert.deepEqual(reopened(), [true, true, false], "the agents with waiting work reopened");

        // Each completes from where it waited.
        yield* authorAsEdge(joining);
        yield* authorRotation(newEdge);
        yield* untilAsync(
          async () =>
            (await run(() => gatewayRow(world, email))).status === "done" &&
            (await run(() => stateOf(world, rotation))).status === "done",
          "the enrollment and the rotation to complete",
        );
      } finally {
        yield* newEdge.close();
        yield* joining.close();
        yield* rotating.device.close();
        yield* idle.device.close();
      }
    });
  },
});
