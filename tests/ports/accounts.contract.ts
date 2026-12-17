import { describe } from "@std/testing/bdd";
import { call, type Operation } from "effection";
import { strict as assert } from "node:assert";
import type { AccountProfile } from "../../src/account-profile.ts";
import { DEFAULT_SIGNUP_PROFILE } from "../../src/account-profile.ts";
import { validateEdgeEvidence } from "../../src/client/edge-evidence.ts";
import { RegistrationRejected } from "../../src/core/errors.ts";
import type { PublicEdge } from "../../src/core/ports/accounts.ts";
import type { GatewayDatabase } from "../../src/core/ports/gateway-stores.ts";
import { validateControllerEvidence } from "../../src/tenancy/evidence.ts";
import { testEdge } from "../helpers/edge.ts";
import { contractCases, type MakeDatabase, publicEdge, viewIn, writeIn } from "./harness.ts";

const aid = (c: string) => "B" + c.repeat(43);
const head = (c: string) => "E" + c.repeat(43);

const issuer: AccountProfile = {
  lead: "service",
  capabilities: ["issue", "verify"],
  schemas: null,
  displayName: "Issuer",
};

/** A new account of `tenant` and the edge it was created with. */
function open(
  db: GatewayDatabase,
  input: { tenant?: string; email: string; profile?: AccountProfile },
): Operation<{ id: string; edge: PublicEdge }> {
  return writeIn(db, (s) =>
    call(async () => {
      const id = crypto.randomUUID(), edge = publicEdge();
      await s.accounts.create({
        id,
        tenant: input.tenant ?? "default",
        email: input.email,
        profile: input.profile ?? DEFAULT_SIGNUP_PROFILE,
        edge,
      });
      return { id, edge };
    }));
}

/** The error `work` throws, or undefined when it completes. */
function* refused(work: Operation<unknown>): Operation<unknown> {
  try {
    yield* work;
  } catch (error) {
    return error;
  }
  return undefined;
}

/** Accounts, their profiles, edge associations and members, whatever the engine. */
export function accountStoreContract(adapter: string, make: MakeDatabase) {
  describe(`${adapter}: AccountStore`, () => {
    const test = contractCases(make);

    test("create makes a pending account with its profile and pending edge", function* (db) {
      const { id, edge } = yield* open(db, { email: "a@example.test", profile: issuer });
      const read = yield* viewIn(db, (q) =>
        call(async () => ({
          account: await q.accounts.byEmail("default", "a@example.test"),
          elsewhere: await q.accounts.byEmail("acme", "a@example.test"),
          byId: await q.accounts.byId(id),
          unknown: await q.accounts.byId(crypto.randomUUID()),
          edge: (await q.accounts.edge(edge.aid))?.association,
        })));
      assert.deepEqual(read.byId, read.account);
      assert.equal(read.unknown, undefined);
      assert.deepEqual(
        [
          read.account?.account_id,
          read.account?.status,
          read.account?.lead,
          read.account?.capabilities,
          read.account?.schemas,
          read.account?.display_name,
          read.account?.aid,
          read.account?.head,
        ],
        [id, "pending", "service", ["issue", "verify"], null, "Issuer", null, null],
      );
      assert.equal(read.elsewhere, undefined);
      assert.deepEqual(
        [read.edge?.account_id, read.edge?.status, read.edge?.tenant, read.edge?.public_key],
        [id, "pending", "default", edge.key],
      );
    });

    test("an email has one account per tenant, and an edge key one account", function* (db) {
      const { edge } = yield* open(db, { email: "a@example.test" });
      const again = yield* refused(open(db, { email: "a@example.test" }));
      assert.ok(again instanceof RegistrationRejected, "the email is taken: a typed error");
      assert.equal(again.code, "account_exists");
      const reused = yield* refused(writeIn(db, (s) =>
        call(() =>
          s.accounts.create({
            id: crypto.randomUUID(),
            tenant: "default",
            email: "b@example.test",
            profile: DEFAULT_SIGNUP_PROFILE,
            edge,
          })
        )));
      assert.ok(reused instanceof RegistrationRejected, "the edge key is taken: a typed error");
      assert.equal(reused.code, "edge_taken");
    });

    test("lockEmail finds the account of an email and its enrollment's state", function* (db) {
      const { id, edge } = yield* open(db, { email: "a@example.test" });
      const unenrolled = yield* writeIn(
        db,
        (s) => call(() => s.accounts.lockEmail("default", "a@example.test")),
      );
      assert.deepEqual(unenrolled, { account: id, enrollment: null });
      yield* writeIn(db, (s) =>
        call(() =>
          s.operations.open({
            id: crypto.randomUUID(),
            kind: "enroll",
            account: id,
            payload: { edge_aid: edge.aid, edge: edge.inceptionBase64 },
            deadline: new Date(Date.now() + 60_000),
          })
        ));
      const enrolling = yield* writeIn(db, (s) =>
        call(async () => [
          await s.accounts.lockEmail("default", "a@example.test"),
          await s.accounts.lockEmail("default", "nobody@example.test"),
          await s.accounts.lockEmail("acme", "a@example.test"),
        ]));
      assert.deepEqual(enrolling, [{ account: id, enrollment: "open" }, undefined, undefined]);
      const read = yield* viewIn(
        db,
        (q) => call(() => q.accounts.enrollmentOf("default", "a@example.test")),
      );
      assert.deepEqual(read, { account: id, enrollment: "open" });
    });

    test("releaseEnrollment frees the email and the pending edge key", function* (db) {
      const { id, edge } = yield* open(db, { email: "a@example.test" });
      yield* writeIn(db, (s) => call(() => s.accounts.releaseEnrollment(id)));
      const read = yield* viewIn(db, (q) =>
        call(async () => ({
          byEmail: await q.accounts.byEmail("default", "a@example.test"),
          edge: (await q.accounts.edge(edge.aid))?.association,
        })));
      assert.deepEqual(read, { byEmail: undefined, edge: undefined });
      const holder = yield* writeIn(db, (s) =>
        call(async () => {
          const holder = await s.accounts.keyHolder(edge.keyFingerprint);
          await s.accounts.create({
            id: crypto.randomUUID(),
            tenant: "default",
            email: "a@example.test",
            profile: DEFAULT_SIGNUP_PROFILE,
            edge,
          });
          return holder;
        }));
      assert.equal(holder, undefined);
    });

    test("keyHolder says who holds an edge key and how", function* (db) {
      const { id, edge } = yield* open(db, { email: "a@example.test" });
      const held = yield* writeIn(db, (s) =>
        call(async () => {
          const pending = await s.accounts.keyHolder(edge.keyFingerprint);
          await s.accounts.activate(id, head("1"), edge.aid);
          const active = await s.accounts.keyHolder(edge.keyFingerprint);
          const unknown = await s.accounts.keyHolder(publicEdge().keyFingerprint);
          return { pending, active, unknown };
        }));
      assert.deepEqual(held, {
        pending: { account: id, status: "pending" },
        active: { account: id, status: "active" },
        unknown: undefined,
      });
    });

    test(
      "an active edge of a ready account authorizes it; a revoked key stays revoked",
      function* (db) {
        const { id, edge } = yield* open(db, { email: "a@example.test" });
        const next = publicEdge();
        const read = yield* writeIn(db, (s) =>
          call(async () => {
            const before = (await s.accounts.edge(edge.aid))?.account;
            await s.accounts.activate(id, head("1"), edge.aid);
            const activated = (await s.accounts.edge(edge.aid))?.account;
            await s.accounts.pendEdge(id, next);
            const pending = (await s.accounts.edge(next.aid))?.account;
            await s.accounts.rotateEdge(id, head("2"), next.aid);
            return {
              before,
              activated,
              pending,
              old: (await s.accounts.edge(edge.aid))?.account,
              now: (await s.accounts.edge(next.aid))?.account,
              oldEdge: (await s.accounts.edge(edge.aid))?.association,
              newEdge: (await s.accounts.edge(next.aid))?.association,
              oldRevoked: await s.accounts.keyRevoked(edge.keyFingerprint),
              newRevoked: await s.accounts.keyRevoked(next.keyFingerprint),
              lockedStatus: await s.accounts.lockForRotation(id),
            };
          }));
        assert.equal(read.before, undefined);
        assert.deepEqual(
          [read.activated?.account_id, read.activated?.status, read.activated?.edge_aid],
          [id, "ready", edge.aid],
        );
        assert.equal(read.activated?.head, head("1"));
        assert.equal(read.pending, undefined);
        assert.equal(read.old, undefined);
        assert.deepEqual([read.now?.account_id, read.now?.edge_aid, read.now?.head], [
          id,
          next.aid,
          head("2"),
        ]);
        assert.deepEqual(
          [read.oldEdge?.status, read.oldEdge?.activation_head],
          ["revoked", head("1")],
        );
        assert.deepEqual(
          [read.newEdge?.status, read.newEdge?.activation_head],
          ["active", head("2")],
        );
        assert.deepEqual([read.oldRevoked, read.newRevoked, read.lockedStatus], [
          true,
          false,
          "ready",
        ]);
      },
    );

    test("lockForRotation reads the status; pendEdge keeps one pending edge", function* (db) {
      const { id, edge } = yield* open(db, { email: "a@example.test" });
      const [first, second] = [publicEdge(), publicEdge()];
      const read = yield* writeIn(db, (s) =>
        call(async () => {
          const pending = await s.accounts.lockForRotation(id);
          const unknown = await s.accounts.lockForRotation(crypto.randomUUID());
          await s.accounts.activate(id, head("1"), edge.aid);
          await s.accounts.pendEdge(id, first);
          await s.accounts.pendEdge(id, first);
          const held = await s.accounts.keyHolder(first.keyFingerprint);
          await s.accounts.pendEdge(id, second);
          return {
            pending,
            unknown,
            held,
            replaced: await s.accounts.keyHolder(first.keyFingerprint),
            current: await s.accounts.keyHolder(second.keyFingerprint),
            active: await s.accounts.keyHolder(edge.keyFingerprint),
          };
        }));
      assert.deepEqual(read, {
        pending: "pending",
        unknown: undefined,
        held: { account: id, status: "pending" },
        replaced: undefined,
        current: { account: id, status: "pending" },
        active: { account: id, status: "active" },
      });
    });

    test(
      "assignRoot records the root and its members; the custodian's introduction changes",
      function* (db) {
        const { id } = yield* open(db, { email: "a@example.test", profile: issuer });
        const root = aid("r");
        const members = [
          { role: "service" as const, aid: aid("s"), introduction: "service-intro" },
          { role: "edge" as const, aid: aid("e"), introduction: null },
          { role: "custodian" as const, aid: aid("c"), introduction: "custodian-intro" },
        ];
        const read = yield* writeIn(db, (s) =>
          call(async () => {
            await s.accounts.assignRoot(id, root, members);
            const stored = await s.accounts.members(id);
            await s.accounts.introduceCustodian(id, "rotated-intro");
            return {
              stored,
              rotated: await s.accounts.members(id),
              lead: await s.accounts.lead(id),
              noLead: await s.accounts.lead(crypto.randomUUID()),
              head: await s.accounts.head(id),
            };
          }));
        assert.deepEqual(read.stored, members);
        assert.deepEqual(read.rotated.map((m) => m.introduction), [
          "service-intro",
          null,
          "rotated-intro",
        ]);
        assert.deepEqual(
          [read.lead, read.noLead, read.head],
          ["service", undefined, null],
        );
      },
    );

    test("rotateEdge moves the edge member to the new edge", function* (db) {
      const { id, edge } = yield* open(db, { email: "a@example.test" });
      const next = publicEdge();
      const members = [
        { role: "edge" as const, aid: edge.aid, introduction: null },
        { role: "custodian" as const, aid: aid("c"), introduction: "custodian-intro" },
      ];
      const read = yield* writeIn(db, (s) =>
        call(async () => {
          await s.accounts.assignRoot(id, aid("r"), members);
          await s.accounts.activate(id, head("1"), edge.aid);
          await s.accounts.pendEdge(id, next);
          await s.accounts.rotateEdge(id, head("2"), next.aid);
          return { members: await s.accounts.members(id), head: await s.accounts.head(id) };
        }));
      assert.deepEqual(read.members.map((m) => m.aid), [next.aid, aid("c")]);
      assert.equal(read.head, head("2"));
    });

    test("lockGrant finds an account by email, and replaceGrant changes its grant", function* (db) {
      const { id } = yield* open(db, { email: "a@example.test" });
      const granted: AccountProfile = {
        lead: "edge",
        capabilities: ["hold"],
        schemas: [aid("s")],
        displayName: "Shown",
      };
      const read = yield* writeIn(db, (s) =>
        call(async () => {
          const found = await s.accounts.lockGrant("default", "a@example.test");
          const missing = await s.accounts.lockGrant("default", "nobody@example.test");
          await s.accounts.replaceGrant(id, granted);
          return { found, missing, account: await s.accounts.byEmail("default", "a@example.test") };
        }));
      assert.deepEqual(read.found, { account: id, lead: "edge" });
      assert.equal(read.missing, undefined);
      assert.deepEqual(
        [read.account?.capabilities, read.account?.schemas, read.account?.display_name],
        [["hold"], [aid("s")], "Shown"],
      );
    });

    test(
      "the display-name guard compares participants' names trimmed and case-insensitively",
      function* (db) {
        yield* writeIn(
          db,
          (s) =>
            call(() =>
              s.tenants.register({
                name: "acme",
                title: "Acme",
                evidence: validateControllerEvidence(
                  validateEdgeEvidence(testEdge().wire).inceptionBase64,
                ),
              })
            ),
        );
        yield* open(db, { email: "issuer@example.test", profile: issuer });
        yield* open(db, {
          email: "holder@example.test",
          profile: { ...DEFAULT_SIGNUP_PROFILE, displayName: "Quiet" },
        });
        const shown = yield* writeIn(db, (s) =>
          call(async () => {
            await s.accounts.lockDisplayNames("default");
            return [
              await s.accounts.participantShows("default", "  ISSUER ", "other@example.test"),
              await s.accounts.participantShows("default", "Issuer", "issuer@example.test"),
              await s.accounts.participantShows("acme", "Issuer", "other@example.test"),
              await s.accounts.participantShows("default", "Quiet", "other@example.test"),
            ];
          }));
        assert.deepEqual(shown, [true, false, false, false]);
      },
    );

    test("an edge's mailbox authorization is recorded for its own account, once", function* (db) {
      const { id, edge } = yield* open(db, { email: "a@example.test", profile: issuer });
      const other = yield* open(db, { email: "b@example.test", profile: issuer });
      const read = yield* writeIn(db, (s) =>
        call(async () => {
          await s.accounts.activate(id, head("1"), edge.aid);
          const waiting = await s.accounts.unauthorizedEdges(id);
          return {
            waiting,
            empty: await s.accounts.recordAgentAuthorized(id, []),
            // Another account's edge is not this account's to record.
            foreign: await s.accounts.recordAgentAuthorized(id, [other.edge.aid]),
            first: await s.accounts.recordAgentAuthorized(id, [edge.aid]),
            again: await s.accounts.recordAgentAuthorized(id, [edge.aid]),
            unauthorized: await s.accounts.unauthorizedEdges(id),
            others: await s.accounts.unauthorizedEdges(other.id),
          };
        }));
      assert.deepEqual(read, {
        waiting: [edge.aid],
        empty: [],
        foreign: [],
        first: [edge.aid],
        again: [],
        unauthorized: [],
        others: [other.edge.aid],
      });
    });
  });
}
