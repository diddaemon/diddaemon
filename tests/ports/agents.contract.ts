import { describe } from "@std/testing/bdd";
import { call } from "effection";
import { strict as assert } from "node:assert";
import { contractCases, type MakeDatabase, newAccount, viewIn, writeIn } from "./harness.ts";

const aid = (c: string) => "B" + c.repeat(43);

/** Which agent each account has in each role. */
export function agentRegistryContract(adapter: string, make: MakeDatabase) {
  describe(`${adapter}: AgentRegistry`, () => {
    const test = contractCases(make);

    test("an account's agent is registered once per role", function* (db) {
      const account = yield* newAccount(db, "default");
      const registered = yield* writeIn(db, (s) =>
        call(async () => [
          await s.agents.register("custody", account, aid("1")),
          await s.agents.register("custody", account, aid("2")),
          await s.agents.register("agent", account, aid("3")),
        ]));
      assert.deepEqual(registered, [aid("1"), aid("1"), aid("3")]);
      const read = yield* viewIn(db, (q) =>
        call(async () => ({
          custody: await q.agents.of("custody", account),
          agent: await q.agents.of("agent", account),
        })));
      assert.deepEqual(read, { custody: aid("1"), agent: aid("3") });
    });

    test("an agent AID is one account's: another account cannot take it", function* (db) {
      const first = yield* newAccount(db, "default");
      const second = yield* newAccount(db, "default");
      const taken = yield* writeIn(db, (s) =>
        call(async () => ({
          first: await s.agents.register("agent", first, aid("1")),
          second: await s.agents.register("agent", second, aid("1")),
          other: await s.agents.register("custody", second, aid("1")),
        })));
      assert.deepEqual(taken, { first: aid("1"), second: undefined, other: undefined });
      const held = yield* viewIn(db, (q) => call(() => q.agents.of("agent", second)));
      assert.equal(held, undefined);
    });

    test("a tenant's agents of a role are its own accounts'", function* (db) {
      const ours = yield* newAccount(db, "default");
      yield* writeIn(
        db,
        (s) =>
          call(() => s.tenants.register({ name: "acme", title: "Acme", evidence: acmeEvidence })),
      );
      const theirs = yield* newAccount(db, "acme");
      yield* writeIn(db, (s) =>
        call(async () => {
          await s.agents.register("custody", ours, aid("1"));
          await s.agents.register("custody", theirs, aid("2"));
          await s.agents.register("agent", ours, aid("3"));
        }));
      const listed = yield* viewIn(db, (q) =>
        call(async () => ({
          custody: await q.agents.ofTenant("custody", "default"),
          agent: await q.agents.ofTenant("agent", "default"),
          acme: await q.agents.ofTenant("custody", "acme"),
        })));
      assert.deepEqual(listed, {
        custody: [{ account: ours, aid: aid("1") }],
        agent: [{ account: ours, aid: aid("3") }],
        acme: [{ account: theirs, aid: aid("2") }],
      });
    });
  });
}

const acmeEvidence = { aid: "E" + "a".repeat(43), key: "D" + "a".repeat(43), inceptionBase64: "x" };
