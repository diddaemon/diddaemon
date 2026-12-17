/**
 * The registry role reads the gateway's tenants and service agents by signed request: an
 * agent created while the gateway does not answer is admitted to the allowlists once a retry is
 * answered.
 */
import { strict as assert } from "node:assert";
import { run } from "effection";
import { enroll, openWorld, until } from "./helpers/kernel.ts";

Deno.test({
  name:
    "the registry role's allowlist admits an agent created while the gateway did not answer, after a retry",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld({ roleStores: "postgres" });
      world.registryReads.closed = true;
      const issuer = yield* enroll(world, "service");
      try {
        const registrar = () => world.registry.tenant("default")!.registrar;
        // The registry has asked, and the gateway has not answered: it holds no KEL of the agent.
        const asked = world.registryReads.refused;
        yield* until(() => world.registryReads.refused >= asked + 2, "the registry to ask again");
        assert.equal(registrar().hby.db.getKever(issuer.agent!) ?? null, null);
        // The gateway answers: the next tock enrols the agent and the registry learns its KEL.
        world.registryReads.closed = false;
        yield* until(
          () => registrar().hby.db.getKever(issuer.agent!) != null,
          "the registrar to learn the agent",
        );
      } finally {
        yield* issuer.device.close();
      }
    });
  },
});

Deno.test({
  name: "the registry role reads a tenant's service agents once for its registrar and its observer",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await run(function* () {
      // One tock a day: only the read each tenant's enrolment makes when it opens.
      const world = yield* openWorld({ registryTockMs: 86_400_000 });
      // The tenant is visible once both enrolments have started, each having asked on its start.
      yield* until(() => !!world.registry.tenant("default"), "the tenant's registry to open");
      assert.equal(world.registryReads.asked, 1);
    });
  },
});
