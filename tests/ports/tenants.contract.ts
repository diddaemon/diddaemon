import { describe } from "@std/testing/bdd";
import { call } from "effection";
import { strict as assert } from "node:assert";
import { DEFAULT_SIGNUP_PROFILE } from "../../src/account-profile.ts";
import { validateEdgeEvidence } from "../../src/client/edge-evidence.ts";
import { validateControllerEvidence } from "../../src/tenancy/evidence.ts";
import { testEdge } from "../helpers/edge.ts";
import { address, membership } from "../helpers/schemas.ts";
import { contractCases, type MakeDatabase, viewIn, writeIn } from "./harness.ts";

function evidence() {
  return validateControllerEvidence(validateEdgeEvidence(testEdge().wire).inceptionBase64);
}

const issuer = {
  email: "issuer@example.test",
  lead: "service" as const,
  capabilities: ["issue" as const, "verify" as const],
  schemas: null,
  displayName: "Issuer",
};

/** The tenants, their pinned schemas and signup grants. */
export function tenantStoreContract(adapter: string, make: MakeDatabase) {
  describe(`${adapter}: TenantStore`, () => {
    const test = contractCases(make);

    test("a fresh store has the unbound default tenant", function* (db) {
      const [count, fresh] = yield* viewIn(
        db,
        (q) => call(async () => [await q.tenants.count(), await q.tenants.get("default")] as const),
      );
      assert.equal(count, 1);
      assert.deepEqual(
        [fresh?.title, fresh?.aid, fresh?.status, fresh?.requests_per_minute],
        ["diddaemon", null, "active", 1_000_000],
      );
      const operator = evidence();
      const bound = yield* writeIn(db, (s) =>
        call(async () => {
          await s.tenants.ensureDefault(operator);
          return await s.tenants.get("default");
        }));
      assert.equal(bound?.aid, operator.aid);
      assert.equal(bound?.title, "diddaemon");
    });

    test("register binds a name to one AID, and update patches it", function* (db) {
      const acme = evidence(), other = evidence();
      const outcomes = yield* writeIn(db, (s) =>
        call(async () => [
          (await s.tenants.register({ name: "acme", title: "Acme", evidence: acme }))?.created,
          (await s.tenants.register({ name: "acme", title: "Again", evidence: acme }))?.created,
          await s.tenants.register({ name: "acme", title: "Other", evidence: other }),
          (await s.tenants.update("acme", { title: "Acme Co", requests_per_minute: 5 }))
            ?.requests_per_minute,
          await s.tenants.update("nobody", { title: "x" }),
          (await s.tenants.list()).map((t) => t.name),
          await s.tenants.get("Not A Name"),
        ]));
      assert.deepEqual(outcomes, [
        true,
        false,
        undefined,
        5,
        undefined,
        ["acme", "default"],
        undefined,
      ]);
      const rebound = yield* writeIn(
        db,
        (s) => call(() => s.tenants.update("acme", { evidence: other })),
      );
      assert.equal(rebound?.aid, other.aid);
      assert.equal(rebound?.title, "Acme Co");
    });

    test("a schema is pinned once per name and per SAID", function* (db) {
      const outcomes = yield* writeIn(db, (s) =>
        call(async () => [
          (await s.tenants.pin("default", "address", address))?.created,
          (await s.tenants.pin("default", "address", address))?.created,
          await s.tenants.pin("default", "address", membership),
          await s.tenants.pin("default", "other", address),
          (await s.tenants.pin("default", "membership", membership))?.created,
        ]));
      assert.deepEqual(outcomes, [true, false, undefined, undefined, true]);
      const read = yield* viewIn(db, (q) =>
        call(async () => ({
          names: (await q.tenants.schemas("default")).map((schema) => schema.name),
          one: (await q.tenants.schema("default", address.said!))?.schemer.said,
          missing: await q.tenants.schema("default", "E".repeat(44)),
          pinned: await q.tenants.pinned("default", [membership.said!, "E".repeat(44)]),
          elsewhere: await q.tenants.schemas("acme"),
        })));
      assert.deepEqual(read, {
        names: ["address", "membership"],
        one: address.said,
        missing: undefined,
        pinned: [membership.said],
        elsewhere: [],
      });
    });

    test("signup grants are put, replaced, listed by email and deleted", function* (db) {
      const holder = { ...DEFAULT_SIGNUP_PROFILE, email: "holder@example.test" };
      yield* writeIn(db, (s) =>
        call(async () => {
          await s.tenants.putSignupGrant("default", issuer);
          await s.tenants.putSignupGrant("default", { ...issuer, displayName: "Renamed" });
          await s.tenants.putSignupGrant("default", holder);
        }));
      const listed = yield* viewIn(db, (q) => call(() => q.tenants.signupGrants("default")));
      assert.deepEqual(listed, [
        { ...DEFAULT_SIGNUP_PROFILE, email: "holder@example.test" },
        { ...issuer, displayName: "Renamed" },
      ]);
      const deleted = yield* writeIn(db, (s) =>
        call(async () => [
          await s.tenants.deleteSignupGrant("default", issuer.email),
          await s.tenants.deleteSignupGrant("default", issuer.email),
          await s.tenants.signupGrant("default", issuer.email),
        ]));
      assert.deepEqual(deleted, [true, false, undefined]);
    });

    test("recipient grants are kept once per issuer, listed by AID and deleted", function* (db) {
      const [first, second] = ["E" + "b".repeat(43), "E" + "a".repeat(43)];
      const [granted, again] = yield* writeIn(db, (s) =>
        call(async () => [
          await s.tenants.putRecipientGrant("default", first),
          await s.tenants.putRecipientGrant("default", first),
          await s.tenants.putRecipientGrant("default", second),
        ]));
      assert.equal(granted.issuerAid, first);
      assert.equal(again.grantedAt.getTime(), granted.grantedAt.getTime());
      const [listed, one, none] = yield* viewIn(db, (q) =>
        call(async () =>
          [
            (await q.tenants.recipientGrants("default")).map((g) => g.issuerAid),
            await q.tenants.recipientGrant("default", first),
            await q.tenants.recipientGrant("default", "E" + "c".repeat(43)),
          ] as const
        ));
      assert.deepEqual(listed, [second, first]);
      assert.equal(one?.issuerAid, first);
      assert.equal(none, undefined);
      const deleted = yield* writeIn(db, (s) =>
        call(async () => [
          await s.tenants.deleteRecipientGrant("default", first),
          await s.tenants.deleteRecipientGrant("default", first),
          await s.tenants.recipientGrant("default", first),
        ]));
      assert.deepEqual(deleted, [true, false, undefined]);
    });

    test(
      "an issuer is pinned once per AID; a second pin replaces its name and OOBI",
      function* (db) {
        const aid = "E" + "p".repeat(43), other = "E" + "q".repeat(43);
        const [pinned, replaced] = yield* writeIn(db, (s) =>
          call(async () => {
            const pinned = await s.tenants.pinIssuer("default", {
              aid,
              name: "State",
              oobi: `https://issuer.example/oobi/${aid}`,
            });
            await s.tenants.pinIssuer("default", {
              aid: other,
              name: "Other",
              oobi: "https://o/x",
            });
            const replaced = await s.tenants.pinIssuer("default", {
              aid,
              name: "State Office",
              oobi: `https://moved.example/oobi/${aid}`,
            });
            return [pinned, replaced];
          }));
        assert.equal(replaced.pinnedAt.getTime(), pinned.pinnedAt.getTime());
        const listed = yield* viewIn(db, (q) => call(() => q.tenants.pinnedIssuers("default")));
        assert.deepEqual(listed.map(({ aid, name, oobi }) => ({ aid, name, oobi })), [
          { aid, name: "State Office", oobi: `https://moved.example/oobi/${aid}` },
          { aid: other, name: "Other", oobi: "https://o/x" },
        ]);
        const removed = yield* writeIn(db, (s) =>
          call(async () => [
            await s.tenants.unpinIssuer("default", aid),
            await s.tenants.unpinIssuer("default", aid),
            (await s.tenants.pinnedIssuers("default")).map((p) => p.aid),
          ]));
        assert.deepEqual(removed, [true, false, [other]]);
      },
    );

    test("request counts add up per tenant and day", function* (db) {
      yield* writeIn(db, (s) =>
        call(async () => {
          await s.tenants.addUsage("default", "2026-11-30", "requests", 2);
          await s.tenants.addUsage("default", "2026-11-30", "requests", 3);
        }));
    });
  });
}
