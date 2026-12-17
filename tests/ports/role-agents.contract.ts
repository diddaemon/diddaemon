import { describe } from "@std/testing/bdd";
import { call } from "effection";
import { strict as assert } from "node:assert";
import type { RoleDatabase } from "../../src/core/ports/role-stores.ts";
import { contractCases, type MakeDatabase, viewIn, writeIn } from "./harness.ts";

const aid = (c: string) => "B" + c.repeat(43);
const accountA = "aaaaaaaa-0000-4000-8000-000000000001";
const accountB = "bbbbbbbb-0000-4000-8000-000000000002";

/** A role's own map of its accounts to their agents, whatever the engine. */
export function roleAgentStoreContract(adapter: string, make: MakeDatabase<RoleDatabase>) {
  describe(`${adapter}: RoleAgentStore`, () => {
    const test = contractCases(make);

    test("an account's agent is recorded once, and an AID is one account's", function* (db) {
      const results = yield* writeIn(db, (s) =>
        call(async () => ({
          first: await s.agents.register(accountA, "default", aid("1")),
          again: await s.agents.register(accountA, "default", aid("1")),
          another: await s.agents.register(accountA, "default", aid("2")),
          taken: await s.agents.register(accountB, "default", aid("1")),
          other: await s.agents.register(accountB, "acme", aid("3")),
        })));
      assert.deepEqual(results, {
        first: "registered",
        again: "held",
        another: "conflict",
        taken: "conflict",
        other: "registered",
      });
    });

    test(
      "a tenant's agents are its own, and an agent awaits its edge until one is reported",
      function* (db) {
        yield* writeIn(db, (s) =>
          call(async () => {
            await s.agents.register(accountA, "default", aid("1"));
            await s.agents.register(accountB, "acme", aid("2"));
          }));
        const read = (tenant: string) => viewIn(db, (q) => call(() => q.agents.ofTenant(tenant)));
        assert.deepEqual(yield* read("default"), [
          { account: accountA, tenant: "default", aid: aid("1"), authorized: false },
        ]);
        assert.deepEqual(yield* read("acme"), [
          { account: accountB, tenant: "acme", aid: aid("2"), authorized: false },
        ]);
        assert.deepEqual(yield* read("nobody"), []);
        assert.deepEqual(yield* viewIn(db, (q) => call(() => q.agents.tenants())), [
          "acme",
          "default",
        ]);

        yield* writeIn(db, (s) => call(() => s.agents.authorized(accountA)));
        yield* writeIn(db, (s) => call(() => s.agents.authorized(accountA)));
        const waiting = yield* viewIn(db, (q) => call(() => q.agents.awaitingAuthorization()));
        assert.deepEqual(waiting.map((agent) => agent.account), [accountB]);
        assert.equal((yield* read("default"))[0].authorized, true);
      },
    );

    test(
      "the edges a role's requests named are its own, and an abandoned enrollment is not awaited",
      function* (db) {
        const edge = (c: string) => "D" + c.repeat(43);
        yield* writeIn(db, (s) =>
          call(async () => {
            await s.agents.register(accountA, "default", aid("1"));
            await s.agents.register(accountB, "default", aid("2"));
            await s.agents.knowEdge(accountA, edge("2"));
            await s.agents.knowEdge(accountA, edge("1"));
            await s.agents.knowEdge(accountA, edge("1"));
            await s.agents.abandon(accountB);
            await s.agents.abandon("cccccccc-0000-4000-8000-000000000003");
          }));
        const read = yield* viewIn(db, (q) =>
          call(async () => ({
            edges: await q.agents.edgesOf(accountA),
            none: await q.agents.edgesOf(accountB),
            waiting: (await q.agents.awaitingAuthorization()).map((agent) => agent.account),
          })));
        assert.deepEqual(read, { edges: [edge("1"), edge("2")], none: [], waiting: [accountA] });
      },
    );
  });
}
