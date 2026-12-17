/**
 * What a role reads of the gateway about tenants: the tenants, a tenant's service agents
 * and its pinned schemas, each answered to the role that needs it and for the tenant its
 * signature names.
 */
import { strict as assert } from "node:assert";
import { call, type Operation, run } from "effection";
import { InProcessGatewayReads } from "../src/adapters/in-process/gateway-reads.ts";
import { DEFAULT_SIGNUP_PROFILE } from "../src/account-profile.ts";
import { ReportRefused } from "../src/core/app/reports.ts";
import { readSchemas, readServiceAgents, readTenants } from "../src/core/app/tenant-reads.ts";
import { ALL_TENANTS } from "../src/core/ports/gateway-reads.ts";
import { ADDRESS, address } from "./helpers/schemas.ts";
import { publicEdge, writeIn } from "./ports/harness.ts";
import { MemoryDatabase } from "./support/memory/database.ts";

const aid = (c: string) => "B" + c.repeat(43);

function* refused(work: Operation<unknown>) {
  try {
    yield* work;
    return undefined;
  } catch (error) {
    if (error instanceof ReportRefused) return error.refusal;
    throw error;
  }
}

Deno.test("a role reads the tenants, a tenant's service agents and its schemas, and only as it may", async () => {
  await run(function* () {
    const db = new MemoryDatabase();
    const id = crypto.randomUUID();
    yield* writeIn(db, (s) =>
      call(async () => {
        await s.accounts.create({
          id,
          tenant: "default",
          email: "a@example.test",
          profile: { ...DEFAULT_SIGNUP_PROFILE, lead: "service" },
          edge: publicEdge(),
        });
        await s.agents.register("agent", id, aid("1"));
        await s.agents.register("custody", id, aid("2"));
        await s.tenants.pin("default", "address", address);
      }));
    const services = { db };

    assert.deepEqual(
      yield* readTenants(services, { slot: "registry", tenant: ALL_TENANTS }),
      ["default"],
    );
    assert.deepEqual(
      yield* readServiceAgents(services, { slot: "registry", tenant: "default" }, "default"),
      [{ account: id, aid: aid("1") }],
      "the agent role's agents, not custody's",
    );
    const raws = yield* readSchemas(services, { slot: "agent", tenant: "default" }, "default");
    assert.equal(raws.length, 1);
    assert.deepEqual(raws[0], address.raw);
    assert.equal(
      (yield* readSchemas(services, { slot: "custody", tenant: "default" }, "default")).length,
      1,
    );

    // Each read is for one role and one tenant: a signature naming another tenant, and a role that
    // has no use for the read, are refused.
    assert.equal(
      yield* refused(readTenants(services, { slot: "agent", tenant: ALL_TENANTS })),
      "forbidden",
    );
    assert.equal(
      yield* refused(readTenants(services, { slot: "registry", tenant: "default" })),
      "forbidden",
    );
    assert.equal(
      yield* refused(
        readServiceAgents(services, { slot: "agent", tenant: "default" }, "default"),
      ),
      "forbidden",
    );
    assert.equal(
      yield* refused(
        readServiceAgents(services, { slot: "registry", tenant: "acme" }, "default"),
      ),
      "forbidden",
    );
    assert.equal(
      yield* refused(readSchemas(services, { slot: "registry", tenant: "default" }, "default")),
      "forbidden",
    );
    assert.equal(
      yield* refused(readSchemas(services, { slot: "agent", tenant: "acme" }, "default")),
      "forbidden",
    );

    // The embedded wallet's in-process adapter answers the same.
    const reads = new InProcessGatewayReads(db, "registry");
    assert.deepEqual(yield* reads.tenants(), ["default"]);
    assert.deepEqual(yield* reads.serviceAgents("default"), [{ account: id, aid: aid("1") }]);
    assert.equal(ADDRESS.length > 0, true);
  });
});
