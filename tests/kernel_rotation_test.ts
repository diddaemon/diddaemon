/**
 * Rotation of an account root to a new edge as stages: the gateway, the agent
 * role and custody each on a database of their own, a rotation's requests and reports crossing
 * between them over signed HTTP, and the Agents' stages running it from their roles' inboxes. The
 * root's lead authors the rotation (a holder's new edge, a service-led account's service signer)
 * and custody countersigns last, only the event it computed and only once the lead's signature is
 * on it. The proving tests of the slice: both leads rotate; a role killed at each boundary of its
 * stages completes the rotation with one root and no second signature; a rotation the gateway
 * ended is dropped by the agent, whose item holds the head of `rootWrites` until then; an
 * authored rotation nobody countersigned is re-driven, not authored again, when the rotation is
 * run again, and an issuance then completes.
 */
import { groupKeys } from "../src/kernel/members.ts";
import { openRotationOn, writing } from "./helpers/unit-of-work.ts";
import { strict as assert } from "node:assert";
import { Signer } from "cesr";
import { call, type Operation, run, scoped, sleep } from "effection";
import { groupIssuanceElection, settleRuntimeIngress } from "keri-ts/runtime";
import {
  credentialDeadline,
  type IssuePayload,
  type OperationRecord,
  type RotateOutcome,
} from "../src/kernel/operations.ts";
import type { KernelRole } from "../src/kernel/keri.ts";
import { RotationRefused } from "../src/core/errors.ts";
import { base64ToBytes } from "../src/keri/bytes.ts";
import { ADDRESS, ADDRESS_ATTRIBUTES } from "./helpers/schemas.ts";
import { viewIn } from "./ports/harness.ts";
import {
  authorRotation,
  type Device,
  discovered,
  enroll,
  meetAgent,
  openDevice,
  openWorld,
  prepareHolder,
  readPairing,
  receive,
  until,
  untilAsync,
  withAgent,
  type World,
} from "./helpers/kernel.ts";
import { openOperation } from "../src/core/app/open-operation.ts";
import type { CustodyAgent } from "../src/agency/agent.ts";

type Enrolled = ReturnType<typeof enroll> extends Operation<infer E> ? E : never;

const TEST = { sanitizeOps: false, sanitizeResources: false };

/** A role store that fails every write from now on, as a store that went away does. */
const BROKEN = 1_000_000;

/** A rotation's deadline: an hour after now on the clock the roles read deadlines on. */
const inAnHour = (world: World) => new Date(world.deadlines.now().getTime() + 3_600_000);

/** The rotation `id` as its row holds it. */
const rowOf = (world: World, id: string) =>
  call(async () =>
    (await world.sql<(OperationRecord<"rotate"> & { custody_seq: string })[]>`
      SELECT * FROM operations WHERE id=${id}`)[0]
  );

/** Wait until the rotation `id` satisfies `ready`. */
function* untilRow(
  world: World,
  id: string,
  what: string,
  ready: (row: OperationRecord<"rotate">) => boolean,
) {
  yield* untilAsync(async () => ready(await run(() => rowOf(world, id))), what);
}

/** Wait until custody has named the rotation: it proposed, and the new edge reads it. */
const untilNamed = (world: World, id: string) =>
  untilRow(world, id, "custody to name the rotation", (row) => !!row.outcome?.rotation);

/** Wait until the rotation `id` has ended `status`. */
const untilEnded = (world: World, id: string, status: "done" | "failed") =>
  untilRow(world, id, `the rotation to be ${status}`, (row) => row.status === status);

/** Let the idle time pass until every CustodyAgent has closed. */
function* closeCustody(world: World) {
  for (const start = Date.now(); world.custody.health().open > 0;) {
    if (Date.now() - start > 5_000) throw new Error("the CustodyAgent did not close");
    world.clock.advance(60_000);
    yield* sleep(100);
  }
}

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

/** Read from the account's CustodyAgent under a lease. */
function readCustody<T>(world: World, account: string, read: (agent: CustodyAgent) => T) {
  return scoped(function* () {
    return read(yield* world.custody.agentForTest(account));
  });
}

/** The signatures a store holds on an event, as `[index, prior-next index]`. */
const signatures = (role: KernelRole, pre: string, said: string) =>
  role.hby.db.sigs.get([pre, said]).map((s) => [s.index, s.ondex ?? null]).sort();

/** One server store's copy of a rotated root: key state, signatures, members, election. */
function checkRoot(
  name: string,
  role: KernelRole,
  outcome: RotateOutcome,
  custody: CustodyAgent,
  device: Device,
): void {
  const { group, rotation, members } = outcome;
  const custodian = custody.state.custodian;
  const kever = role.hby.db.getKever(group)!;
  assert.equal(kever.said, rotation, `${name} at the rotation`);
  assert.equal(kever.sn, 1, name);
  assert.deepEqual(
    kever.verfers.map((v) => v.qb64),
    members.map((m) =>
      m.role === "custodian"
        ? custodian.kever!.verfers[0].qb64
        : role.hby.db.getKever(m.aid)!.verfers[0].qb64
    ),
    `${name}: the new edge's key and the custodian's new key`,
  );
  assert.equal(kever.verfers[members.findIndex((m) => m.role === "edge")].qb64, device.edge.pre);
  assert.deepEqual(kever.ndigers.map((d) => d.qb64), [custodian.kever!.ndigers[0].qb64]);
  // The lead signed at index 0 alone; custody last, at its index with prior-next index 0.
  assert.deepEqual(
    signatures(role, group, rotation),
    [[0, null], [members.length - 1, 0]],
    `${name}: the lead's and custody's signatures`,
  );
  assert.deepEqual(role.hby.db.getHab(group)!.smids, members.map((m) => m.aid), name);
  const election = groupIssuanceElection(role.runtime.operations!.issuance, group);
  assert.equal(election.custodian, members[0].aid, `${name} elects the lead`);
  assert.equal(election.lead, name === "agent", name);
}

/**
 * Everything a finished rotation leaves: the head, the associations and the members in the
 * database; the root's key state, signatures and members in every server store that holds it,
 * each still electing the lead; the result back to the new edge in its pairing read; the old
 * edge's signed requests refused and the new edge's served. `of` is the account's enrollment.
 */
function* assertRotated(
  world: World,
  account: Enrolled,
  device: Device,
  id: string,
  lead: "edge" | "service",
) {
  const row = yield* rowOf(world, id);
  assert.equal(row.status, "done", row.last_error ?? "");
  const outcome = row.outcome!;
  const { group, rotation, members } = outcome;
  assert.equal(group, account.group);
  const [{ head }] = yield* call(() =>
    world.sql`SELECT head FROM accounts WHERE account_id=${account.account}`
  );
  assert.equal(head, rotation);
  const edges = yield* call(() =>
    world.sql`SELECT edge_aid, status, activation_head, removal_head FROM edge_associations
      WHERE account_id=${account.account} ORDER BY status`
  );
  assert.deepEqual(edges.map((e) => ({ ...e })), [
    {
      edge_aid: device.edge.pre,
      status: "active",
      activation_head: rotation,
      removal_head: null,
    },
    {
      edge_aid: account.device.edge.pre,
      status: "revoked",
      activation_head: account.head,
      removal_head: rotation,
    },
  ]);
  const rows = yield* call(() =>
    world.sql`SELECT role, aid FROM account_members WHERE account_id=${account.account}
      ORDER BY position`
  );
  assert.deepEqual(rows.map((m) => ({ ...m })), members);
  assert.equal(members.find((m) => m.role === "edge")!.aid, device.edge.pre);

  yield* scoped(function* () {
    const custody = yield* world.custody.agentForTest(account.account);
    const holders: [string, KernelRole][] = [["custody", custody]];
    if (lead === "service") {
      holders.push(["agent", yield* world.agent.agentForTest(account.account)]);
    }
    assert.equal(custody.state.custodian.kever!.sn, 1, "the custodian rotated once");
    for (const [name, role] of holders) checkRoot(name, role, outcome, custody, device);
  });

  // The countersigned rotation comes back as the root's KEL in the pairing read.
  const pairing = yield* readPairing(device);
  assert.deepEqual(pairing.rotation, { state: "done", expected: rotation, reason: null });
  assert.deepEqual(pairing.members.map((m) => m.aid), members.map((m) => m.aid));
  const fresh = yield* openDevice(world);
  try {
    yield* settleRuntimeIngress(fresh.role.runtime, [
      ...pairing.members.flatMap((m) => m.introduction ? [base64ToBytes(m.introduction)] : []),
      base64ToBytes(pairing.group!.kel!),
    ]);
    assert.equal(fresh.role.hby.db.getKever(group)?.said, rotation, "the pairing KEL verifies");
  } finally {
    yield* fresh.close();
  }

  // The swap is the gateway's too: the old edge's signed requests are refused.
  const old = yield* account.device.request("/v1/account");
  assert.equal(old.status, 401, JSON.stringify(old.body));
  const oldPairing = yield* account.device.request(`/v1/edges/${account.device.edge.pre}/pairing`);
  assert.equal(oldPairing.status, 401);
  const current = yield* device.request("/v1/account");
  assert.equal(current.status, 200, JSON.stringify(current.body));
  assert.equal(current.body.identity.head, rotation);
}

Deno.test({
  ...TEST,
  name: "both leads rotate with the gateway and each role on a database of its own",
  fn: () =>
    run(function* () {
      const world = yield* openWorld({ roleStores: "postgres" });
      const holder = yield* enroll(world, "edge");
      const service = yield* enroll(world, "service");
      const holderEdge = yield* openDevice(world);
      const serviceEdge = yield* openDevice(world);
      try {
        // A holder's rotation: custody proposes, the new edge signs, custody countersigns.
        const first = yield* call(() =>
          openRotationOn(world.sql, holder.account, holderEdge.inception, inAnHour(world))
        );
        yield* untilNamed(world, first);
        yield* authorRotation(holderEdge);
        yield* untilEnded(world, first, "done");
        yield* assertRotated(world, holder, holderEdge, first, "edge");

        // A service-led account's: the agent authors in the new edge's place.
        const second = yield* call(() =>
          openRotationOn(world.sql, service.account, serviceEdge.inception, inAnHour(world))
        );
        yield* untilEnded(world, second, "done");
        yield* untilAsync(
          async () => (await run(() => inboxOf(world.agentStore))).length === 0,
          "the agent's rotate item to leave the head of its rootWrites",
        );
        yield* assertRotated(world, service, serviceEdge, second, "service");

        // A rotation touches no phase: each role's report advanced its own mark, the agent's only
        // for the service-led one.
        const rows = yield* call(() =>
          world.sql`SELECT agent_seq::int AS agent_seq, custody_seq::int AS custody_seq
            FROM operations WHERE kind='rotate' ORDER BY created_at`
        );
        assert.deepEqual(rows.map((r) => r.agent_seq > 0), [false, true]);
        assert.ok(rows.every((r) => r.custody_seq > 0));
        const columns = yield* call(() =>
          world.sql`SELECT column_name FROM information_schema.columns
            WHERE table_name='operations' AND table_schema=current_schema()
              AND column_name IN ('phase','result')`
        );
        assert.deepEqual(columns.map((c) => c.column_name), []);
        // Both roles ended their requests in their own inboxes.
        assert.deepEqual(yield* inboxOf(world.custodyStore), []);
        assert.deepEqual(yield* inboxOf(world.agentStore), []);
      } finally {
        yield* serviceEdge.close();
        yield* holderEdge.close();
        yield* holder.device.close();
        yield* service.device.close();
      }
    }),
});

/** The open items of a role's own store. */
const inboxOf = (store: World["agentStore"]) => viewIn(store, (q) => call(() => q.inbox.open()));

Deno.test({
  ...TEST,
  name: "a holder's root rotates to a new edge; its CustodyAgent stays open while it waits",
  fn: () =>
    run(function* () {
      const world = yield* openWorld();
      const account = yield* enroll(world, "edge");
      const device = yield* openDevice(world);
      try {
        // An edge that names the CustodyAgent its mailbox polls it, which keeps it open: each
        // device stops polling once it has delivered, as a closed browser tab does.
        yield* account.device.restart(account.device.edge, false);
        yield* closeCustody(world);
        const id = yield* call(() =>
          openRotationOn(world.sql, account.account, device.inception, inAnHour(world))
        );

        // The request opens the agent; the custodian rotates; nothing is signed.
        yield* untilNamed(world, id);
        assert.equal(world.custody.health().open, 1, "the request opened the agent");
        const { outcome } = yield* rowOf(world, id);
        assert.equal(outcome!.prior, account.head);
        yield* withCustody(world, account.account, function* (agent) {
          assert.equal(agent.state.custodian.kever!.sn, 1);
          assert.equal(agent.hby.db.getKever(account.group)!.sn, 0);
          assert.deepEqual(agent.hby.db.sigs.get([account.group, outcome!.rotation]), []);
        });

        // An Agent with an open inbox item is not idle, however long it waits for the new edge.
        world.clock.advance(60 * 60_000);
        yield* sleep(300);
        assert.equal(world.custody.health().open, 1, "the waiting rotation held the agent open");

        // The new edge's delivery reaches the agent; custody countersigns last and the swap commits.
        yield* authorRotation(device);
        yield* device.restart(device.edge, false);
        yield* untilEnded(world, id, "done");
        yield* closeCustody(world);
        yield* assertRotated(world, account, device, id, "edge");
      } finally {
        yield* device.close();
        yield* account.device.close();
      }
    }),
});

Deno.test({
  ...TEST,
  name: "a service-led account's rotation: a request made while one is open waits behind it",
  fn: () =>
    run(function* () {
      const world = yield* openWorld();
      const account = yield* enroll(world, "service");
      const device = yield* openDevice(world);
      try {
        const id = yield* call(() =>
          openRotationOn(world.sql, account.account, device.inception, inAnHour(world))
        );
        // No rotation opens twice, and the gateway refuses an issuance meanwhile.
        yield* call(() =>
          assert.rejects(
            openRotationOn(world.sql, account.account, device.inception, inAnHour(world)),
            (error) => error instanceof RotationRefused && error.message !== "",
          )
        );
        yield* untilEnded(world, id, "done");
        yield* assertRotated(world, account, device, id, "service");
      } finally {
        yield* device.close();
        yield* account.device.close();
      }
    }),
});

Deno.test({
  ...TEST,
  name: "custody killed after rotating its member, before its proposal, rotates once",
  fn: () =>
    run(function* () {
      const world = yield* openWorld({ roleStores: "postgres" });
      const account = yield* enroll(world, "service");
      const device = yield* openDevice(world);
      try {
        // Custody's store takes the request into its inbox and no write after: its stages can
        // rotate the member and make no report. The inbox item names the moment: a write counted
        // from here could be one of the role's other stages, and the request would find a store
        // that is down.
        world.custodyStore.failWritesAfter(async () =>
          (await run(() => inboxOf(world.custodyStore))).length > 0
        );
        const id = yield* call(() =>
          openRotationOn(world.sql, account.account, device.inception, inAnHour(world))
        );
        yield* until(
          () => world.custody.isOpen(account.account),
          "custody's Agent to open for the rotation",
        );
        yield* untilAsync(
          async () =>
            (await run(() =>
              readCustody(world, account.account, (a) => a.state.custodian.kever!.sn)
            )) === 1,
          "custody to rotate its member",
        );
        yield* sleep(300);
        const before = yield* rowOf(world, id);
        assert.equal(before.outcome, null, "nothing was reported");

        yield* world.stopCustody();
        world.custodyStore.failNext(0);
        yield* world.startCustody();
        yield* untilEnded(world, id, "done");
        yield* assertRotated(world, account, device, id, "service");
      } finally {
        yield* device.close();
        yield* account.device.close();
      }
    }),
});

Deno.test({
  ...TEST,
  name: "the agent killed after authoring, before it adopts, ends its item once restarted",
  fn: () =>
    run(function* () {
      const world = yield* openWorld({ roleStores: "postgres" });
      const account = yield* enroll(world, "service");
      const device = yield* openDevice(world);
      try {
        const id = yield* call(() =>
          openRotationOn(world.sql, account.account, device.inception, inAnHour(world))
        );
        // The agent authors and delivers; from then on its store answers nothing, so it can
        // adopt the rotation custody countersigns and report nothing.
        yield* untilNamed(world, id);
        const { outcome } = yield* rowOf(world, id);
        yield* untilAsync(
          async () =>
            await run(() =>
              withAgent(world, account.account, function* (agent) {
                return agent.hby.db.sigs.get([account.group, outcome!.rotation]).length > 0;
              })
            ),
          "the agent to author the rotation",
        );
        world.agentStore.failNext(BROKEN);
        yield* untilEnded(world, id, "done");
        const row = yield* rowOf(world, id);
        yield* withAgent(world, account.account, function* (agent) {
          assert.equal(agent.hby.db.getKever(account.group)!.said, row.outcome!.rotation);
        });
        assert.equal((yield* inboxOf(world.agentStore)).length, 1, "the agent's item stays open");

        yield* world.stopAgent();
        world.agentStore.failNext(0);
        yield* world.startAgent();
        yield* untilAsync(
          async () => (await run(() => inboxOf(world.agentStore))).length === 0,
          "the agent's item to end",
        );
        yield* assertRotated(world, account, device, id, "service");
      } finally {
        yield* device.close();
        yield* account.device.close();
      }
    }),
});

Deno.test({
  ...TEST,
  name: "custody killed after countersigning, before its outcome, ends the rotation once restarted",
  fn: () =>
    run(function* () {
      const world = yield* openWorld({ roleStores: "postgres" });
      const account = yield* enroll(world, "service");
      const device = yield* openDevice(world);
      try {
        world.custodyStore.holdViewsAfterWrite(async () => {
          const [row] = await world.sql`SELECT bool_or(settled) AS settled FROM operations
            WHERE kind='rotate'`;
          return row.settled === true;
        });
        const id = yield* call(() =>
          openRotationOn(world.sql, account.account, device.inception, inAnHour(world))
        );
        // Custody commits, then its store answers no write: it can countersign and accept, and
        // report nothing.
        yield* untilNamed(world, id);
        yield* until(() => world.custodyStore.held, "custody to stop at its commit point");
        world.custodyStore.failNext(BROKEN);
        world.custodyStore.release();
        yield* untilAsync(
          async () =>
            await run(() =>
              readCustody(world, account.account, (a) => a.hby.db.getKever(account.group)!.sn)
            ) === 1,
          "custody to countersign",
        );
        yield* sleep(300);
        assert.equal((yield* rowOf(world, id)).status, "open");
        assert.equal((yield* inboxOf(world.custodyStore)).length, 1);

        yield* world.stopCustody();
        world.custodyStore.failNext(0);
        yield* world.startCustody();
        yield* untilEnded(world, id, "done");
        yield* assertRotated(world, account, device, id, "service");
        assert.deepEqual(yield* inboxOf(world.custodyStore), []);
      } finally {
        yield* device.close();
        yield* account.device.close();
      }
    }),
});

Deno.test({
  ...TEST,
  name: "the agent stopped after authoring is adopted by once restarted, with one signature each",
  fn: () =>
    run(function* () {
      const world = yield* openWorld({ roleStores: "postgres" });
      const account = yield* enroll(world, "service");
      const device = yield* openDevice(world);
      try {
        const id = yield* call(() =>
          openRotationOn(world.sql, account.account, device.inception, inAnHour(world))
        );
        yield* untilNamed(world, id);
        const { outcome } = yield* rowOf(world, id);
        // The agent authored and delivered: custody holds the lead's signature, then countersigns
        // while the agent is down, and cannot hand it the root's KEL.
        yield* untilAsync(
          async () =>
            await run(() =>
              readCustody(world, account.account, (a) =>
                signatures(a, account.group, outcome!.rotation).length > 0)
            ),
          "the agent's signed rotation to reach custody",
        );
        yield* world.stopAgent();
        yield* sleep(500);
        yield* world.startAgent();
        yield* untilEnded(world, id, "done");
        yield* untilAsync(
          async () =>
            (await run(() =>
              inboxOf(world.agentStore)
            )).length === 0,
          "the agent's item to end",
        );
        yield* assertRotated(world, account, device, id, "service");
      } finally {
        yield* device.close();
        yield* account.device.close();
      }
    }),
});

Deno.test({
  ...TEST,
  name: "an abandoned rotation leaves no custody signature, and a second rotation completes",
  fn: () =>
    run(function* () {
      const world = yield* openWorld();
      const account = yield* enroll(world, "edge");
      const abandoned = yield* openDevice(world);
      const device = yield* openDevice(world);
      try {
        const first = yield* call(() =>
          openRotationOn(world.sql, account.account, abandoned.inception, inAnHour(world))
        );
        yield* untilNamed(world, first);
        // The new edge never delivers; custody gives up at the deadline its opener set.
        world.deadlines.advance(2 * 3_600_000);
        yield* untilEnded(world, first, "failed");
        const failed = yield* rowOf(world, first);
        assert.match(failed.reason!, /^Gave up: the deadline .* passed$/);
        const [edge] = yield* call(() =>
          world.sql`SELECT status FROM edge_associations WHERE edge_aid=${abandoned.edge.pre}`
        );
        assert.equal(edge.status, "pending");

        // Delivered late, its event is still never countersigned.
        const stale = yield* authorRotation(abandoned);
        assert.equal(stale.said, failed.outcome!.rotation);
        yield* withCustody(world, account.account, function* (agent) {
          assert.equal(agent.state.custodian.kever!.sn, 1, "a rotated custodian");
          assert.equal(agent.hby.db.getKever(account.group)!.sn, 0, "the root as it was");
          assert.deepEqual(signatures(agent, account.group, stale.said!), [[0, null]]);
        });

        // A second rotation: the custodian is not rotated again, and the event at the same
        // sequence number is another one.
        const second = yield* call(() =>
          openRotationOn(world.sql, account.account, device.inception, inAnHour(world))
        );
        const [gone] = yield* call(() =>
          world.sql`SELECT 1 FROM edge_associations WHERE edge_aid=${abandoned.edge.pre}`
        );
        assert.equal(gone, undefined, "the abandoned pending edge is replaced");
        yield* untilNamed(world, second);
        const { outcome } = yield* rowOf(world, second);
        assert.notEqual(outcome!.rotation, stale.said);
        yield* authorRotation(device);
        yield* untilEnded(world, second, "done");
        yield* assertRotated(world, account, device, second, "edge");
        yield* withCustody(world, account.account, function* (agent) {
          assert.deepEqual(signatures(agent, account.group, stale.said!), [[0, null]]);
        });
      } finally {
        yield* device.close();
        yield* abandoned.close();
        yield* account.device.close();
      }
    }),
});

Deno.test({
  ...TEST,
  name: "a delivered rotation that is not the expected one is not countersigned",
  fn: () =>
    run(function* () {
      const world = yield* openWorld();
      const account = yield* enroll(world, "edge");
      const device = yield* openDevice(world);
      try {
        const id = yield* call(() =>
          openRotationOn(world.sql, account.account, device.inception, inAnHour(world))
        );
        yield* untilNamed(world, id);
        const { outcome } = yield* rowOf(world, id);
        const stranger = new Signer({
          code: "A",
          raw: crypto.getRandomValues(new Uint8Array(32)),
          transferable: false,
        });
        const custodianSaid = yield* readCustody(
          world,
          account.account,
          (agent) => agent.state.custodian.kever!.said,
        );
        const forged = [
          // Another new edge's key, properly signed by it.
          yield* authorRotation(device, { key: stranger.verfer.qb64, signer: stranger }),
          // A prior event that is not the root's head.
          yield* authorRotation(device, { prior: custodianSaid }),
        ];
        // The expected event, signed by the old edge.
        yield* authorRotation(device, { signer: account.device.signer });
        yield* sleep(1000);
        assert.equal((yield* rowOf(world, id)).status, "open");
        yield* withCustody(world, account.account, function* (agent) {
          const { hby } = agent;
          assert.equal(hby.db.getKever(account.group)!.sn, 0);
          for (const event of forged) {
            assert.notEqual(event.said, outcome!.rotation);
            assert.ok(
              signatures(agent, account.group, event.said!).every(([index]) => index === 0),
              "custody signed a forged rotation",
            );
          }
          assert.deepEqual(signatures(agent, account.group, outcome!.rotation), []);
        });

        // The new edge's own signature on the expected event completes it.
        yield* authorRotation(device);
        yield* untilEnded(world, id, "done");
        yield* assertRotated(world, account, device, id, "edge");
      } finally {
        yield* device.close();
        yield* account.device.close();
      }
    }),
});

/** An issuance through the route as `requester`, and its holder's part, until it ends done. */
function* issueAndReceive(world: World, requester: Device, holder: Enrolled): Operation<string> {
  const started = yield* requester.request("/v1/issuer/credentials", {
    schema: ADDRESS,
    recipient: yield* discovered(requester, "holder@example.test"),
    attributes: ADDRESS_ATTRIBUTES,
  });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  yield* receive(holder.device, holder.device.role.hby.habs.get(holder.group)!);
  yield* untilAsync(
    async () => {
      const [row] = await world.sql`SELECT status FROM operations
      WHERE id=${started.body.operation_id}`;
      if (row.status === "failed") throw new Error("the issuance failed");
      return row.status === "done";
    },
    "the issuance to end",
    120_000,
  );
  return started.body.operation_id;
}

/** The root's sequence number as the account's agent holds it. */
const agentSn = (world: World, account: string, root: string) =>
  scoped(function* () {
    const agent = yield* world.agent.agentForTest(account);
    return agent.hby.db.getKever(root)!.sn;
  });

Deno.test({
  ...TEST,
  name: "a rotation the agent authored and custody never countersigned, run again, is " +
    "countersigned as authored, and an issuance then completes",
  fn: () =>
    run(function* () {
      const world = yield* openWorld();
      const issuer = yield* enroll(world, "service");
      const holder = yield* enroll(world, "edge");
      yield* prepareHolder(world, holder.device, holder.group, issuer.group);
      const device = yield* openDevice(world);
      try {
        const first = yield* call(() =>
          openRotationOn(world.sql, issuer.account, device.inception, inAnHour(world))
        );
        // Custody proposes, the agent authors and delivers; custody goes away before it can
        // countersign (its Poster deliveries to the agent fail), and the rotation is abandoned.
        yield* untilNamed(world, first);
        const { outcome } = yield* rowOf(world, first);
        const rotation = outcome!.rotation;
        const sn = yield* agentSn(world, issuer.account, issuer.group);
        yield* world.stopCustody();
        yield* untilAsync(
          async () =>
            await run(() =>
              withAgent(world, issuer.account, function* (agent) {
                return agent.hby.db.sigs.get([issuer.group, rotation]).some((s) => s.index === 0);
              })
            ),
          "the agent to author the rotation",
        );
        // (a) The deadline passes: the agent ends its item and the gateway ends the rotation.
        world.deadlines.advance(2 * 3_600_000);
        yield* untilEnded(world, first, "failed");
        world.deadlines.advance(-2 * 3_600_000);
        yield* untilAsync(
          async () => (await run(() => inboxOf(world.agentStore))).length === 0,
          "the agent to drop its rotate item",
        );
        // The authored event is still held, signed by the lead alone, and the root is as it was.
        yield* withAgent(world, issuer.account, function* (agent) {
          assert.equal(agent.hby.db.getKever(issuer.group)!.sn, sn, "the root is as it was");
          assert.deepEqual(signatures(agent, issuer.group, rotation), [[0, null]]);
        });

        // (b) The rotation run again, for the same edge: the agent finds the event it authored,
        // writes no other and delivers it again; custody countersigns it.
        yield* world.startCustody();
        const second = yield* call(() =>
          openRotationOn(world.sql, issuer.account, device.inception, inAnHour(world))
        );
        yield* untilEnded(world, second, "done");
        const done = yield* rowOf(world, second);
        assert.equal(done.outcome!.rotation, rotation, "the same event, not a new one");
        yield* untilAsync(
          async () => (await run(() => inboxOf(world.agentStore))).length === 0,
          "the agent's item to end",
        );
        yield* assertRotated(world, issuer, device, second, "service");
        yield* withAgent(world, issuer.account, function* (agent) {
          assert.deepEqual(signatures(agent, issuer.group, rotation), [[0, null], [2, 0]]);
        });

        // The new edge names the agent its mailbox, and an issuance then anchors on the rotated
        // root and completes.
        const pairing = yield* readPairing(device);
        yield* meetAgent(world, device, pairing.agent!);
        yield* issueAndReceive(world, device, holder);
      } finally {
        yield* device.close();
        yield* holder.device.close();
        yield* issuer.device.close();
      }
    }),
});

Deno.test({
  ...TEST,
  name: "an issuance accepted during a rotation anchors after the agent adopts it",
  fn: () =>
    run(function* () {
      const world = yield* openWorld();
      const issuer = yield* enroll(world, "service");
      const holder = yield* enroll(world, "edge");
      yield* prepareHolder(world, holder.device, holder.group, issuer.group);
      const device = yield* openDevice(world);
      try {
        // One issuance through the route gives the payload the route builds.
        const first = yield* issueAndReceive(world, issuer.device, holder);
        const [{ payload }] = yield* call(() =>
          world.sql<{ payload: IssuePayload }[]>`SELECT payload FROM operations
            WHERE id=${first}`
        );
        // The rotation is open with custody away, so its item holds the head of the agent's
        // rootWrites.
        yield* world.stopCustody();
        const id = yield* call(() =>
          openRotationOn(world.sql, issuer.account, device.inception, inAnHour(world))
        );
        yield* untilAsync(
          async () => (await run(() => inboxOf(world.agentStore))).length === 1,
          "the agent to take the rotate item",
        );
        // The new edge names the agent its mailbox, as the agent needs to reach every member.
        const pairing = yield* readPairing(device);
        yield* meetAgent(world, device, pairing.agent!);
        // An issuance reaches the agent behind it. The gateway guards its own opening, so the
        // test writes it as the gateway would have before the rotation opened.
        const sn = yield* agentSn(world, issuer.account, issuer.group);
        const dt = new Date(Date.parse(payload.dt) + 1000).toISOString();
        yield* writing(world.sql, async (s) => {
          await openOperation(s, {
            kind: "issue",
            account: issuer.account,
            payload: { ...payload, dt },
            deadline: credentialDeadline(new Date()),
          });
        });
        yield* sleep(1500);
        assert.equal(
          yield* agentSn(world, issuer.account, issuer.group),
          sn,
          "the issuance wrote nothing to the root behind the rotation",
        );

        yield* world.startCustody();
        yield* untilEnded(world, id, "done");
        const { outcome } = yield* rowOf(world, id);
        yield* untilAsync(
          async () => {
            const rows = await world.sql<
              {
                status: string;
                step: string | null;
                reason: string | null;
                last_error: string | null;
                outcome: { grant?: string } | null;
              }[]
            >`
            SELECT status, step, reason, last_error, outcome FROM operations WHERE kind='issue' AND account_id=${issuer.account}
            ORDER BY created_at`;
            if (rows[1]?.status === "failed") throw new Error(rows[1].reason!);
            return rows.length === 2 && !!rows[1].outcome?.grant;
          },
          "the issuance to reach its Grant",
          120_000,
        );
        yield* withAgent(world, issuer.account, function* (agent) {
          const events = [...agent.hby.db.getEvtPreIter(issuer.group, sn + 1)];
          assert.equal(events[0].ilk, "rot");
          assert.equal(events[0].said, outcome!.rotation);
          assert.equal(events[1].ked?.p, outcome!.rotation, "anchored on the adopted rotation");
        });
      } finally {
        yield* device.close();
        yield* holder.device.close();
        yield* issuer.device.close();
      }
    }),
});

Deno.test({
  ...TEST,
  name: "an issuance accepted after an abandoned rotation's deadline still anchors",
  fn: () =>
    run(function* () {
      const world = yield* openWorld();
      const issuer = yield* enroll(world, "service");
      const holder = yield* enroll(world, "edge");
      yield* prepareHolder(world, holder.device, holder.group, issuer.group);
      const device = yield* openDevice(world);
      try {
        // The rotation is open and abandoned with custody away: the agent's item holds the head
        // until the deadline, then ends and the gateway has the rotation failed.
        yield* world.stopCustody();
        const id = yield* call(() =>
          openRotationOn(world.sql, issuer.account, device.inception, inAnHour(world))
        );
        yield* untilAsync(
          async () => (await run(() => inboxOf(world.agentStore))).length === 1,
          "the agent to take the rotate item",
        );
        world.deadlines.advance(2 * 3_600_000);
        yield* untilEnded(world, id, "failed");
        world.deadlines.advance(-2 * 3_600_000);
        yield* untilAsync(
          async () => (await run(() => inboxOf(world.agentStore))).length === 0,
          "the agent to drop its rotate item",
        );
        // Nothing was authored, so nothing is held in the root's escrow, and an issuance anchors
        // (custody is back: the holder's relay is its agent).
        yield* world.startCustody();
        yield* issueAndReceive(world, issuer.device, holder);
      } finally {
        yield* device.close();
        yield* holder.device.close();
        yield* issuer.device.close();
      }
    }),
});

/** The rotation `id` as the gateway's row holds it, with its settled flag. */
const settledOf = (world: World, id: string) =>
  call(async () =>
    (await world.sql<{ settled: boolean; status: string }[]>`
      SELECT settled, status FROM operations WHERE id=${id}`)[0]
  );

Deno.test({
  ...TEST,
  name: "a rotation the gateway ended before custody settled is not countersigned, and the " +
    "root's key state stays as it was",
  fn: () =>
    run(function* () {
      const world = yield* openWorld();
      const account = yield* enroll(world, "edge");
      const device = yield* openDevice(world);
      try {
        const id = yield* call(() =>
          openRotationOn(world.sql, account.account, device.inception, inAnHour(world))
        );
        yield* untilNamed(world, id);
        const { outcome } = yield* rowOf(world, id);
        // The gateway ends it (an agent-side failure, or a deadline) before custody hears.
        yield* call(() =>
          world.sql`UPDATE operations SET status='failed', reason='ended by the gateway'
            WHERE id=${id}`
        );
        // The new edge's signed rotation reaches custody all the same.
        yield* authorRotation(device);
        yield* untilAsync(
          async () => (await run(() => inboxOf(world.custodyStore))).length === 0,
          "custody to drop the ended rotation",
        );
        yield* sleep(500);
        yield* withCustody(world, account.account, function* (agent) {
          assert.equal(agent.hby.db.getKever(account.group)!.sn, 0, "the root did not move");
          assert.deepEqual(signatures(agent, account.group, outcome!.rotation), [[0, null]]);
        });
        const row = yield* rowOf(world, id);
        assert.equal(row.status, "failed");
        const [head] = yield* call(() =>
          world.sql`SELECT head FROM accounts WHERE account_id=${account.account}`
        );
        assert.equal(head.head, account.head, "the gateway's head did not move");
      } finally {
        yield* device.close();
        yield* account.device.close();
      }
    }),
});

Deno.test({
  ...TEST,
  name: "a settled rotation whose done report is held past its deadline and the grace is still " +
    "applied",
  fn: () =>
    run(function* () {
      const world = yield* openWorld();
      const account = yield* enroll(world, "edge");
      const device = yield* openDevice(world);
      try {
        const id = yield* call(() =>
          openRotationOn(world.sql, account.account, device.inception, inAnHour(world))
        );
        yield* untilNamed(world, id);
        // Hold custody's reads once its done report is written: it is signed and accepted, and
        // the gateway has not heard.
        world.custodyStore.holdViewsAfterWrite(async () => {
          const report = await run(() =>
            viewIn(world.custodyStore.inner, (q) => call(() => q.reports.get(id)))
          );
          return report?.terminal === true;
        });
        yield* authorRotation(device);
        yield* until(() => world.custodyStore.held, "custody's done report to be held");
        assert.equal((yield* settledOf(world, id)).settled, true, "custody committed first");
        // The deadline and the grace pass at the gateway and on the roles' clock.
        yield* call(() =>
          world.sql`UPDATE operations SET deadline = now() - interval '5 minutes'
            WHERE id=${id}`
        );
        world.deadlines.advance(2 * 3_600_000);
        yield* sleep(1000);
        assert.equal((yield* settledOf(world, id)).status, "open", "a settled rotation is kept");
        world.custodyStore.release();
        yield* untilEnded(world, id, "done");
        world.deadlines.advance(-2 * 3_600_000);
        yield* assertRotated(world, account, device, id, "edge");
      } finally {
        world.custodyStore.release();
        yield* device.close();
        yield* account.device.close();
      }
    }),
});

Deno.test({
  ...TEST,
  name: "custody that crashed holding its own signature finishes the rotation once restarted, " +
    "past its deadline, with the gateway and the root agreeing",
  fn: () =>
    run(function* () {
      const world = yield* openWorld();
      const account = yield* enroll(world, "edge");
      const device = yield* openDevice(world);
      try {
        const id = yield* call(() =>
          openRotationOn(world.sql, account.account, device.inception, inAnHour(world))
        );
        yield* untilNamed(world, id);
        const { outcome } = yield* rowOf(world, id);
        // Custody commits (the gateway holds its settled report) and stops before it signs.
        world.custodyStore.holdViewsAfterWrite(async () =>
          (await run(() => settledOf(world, id))).settled
        );
        yield* authorRotation(device);
        yield* until(() => world.custodyStore.held, "custody to stop at its commit point");
        // It signs, as it would have an instant before the crash, and the process dies.
        yield* withCustody(world, account.account, function* (agent) {
          const { smids, rmids, isith, nsith } = groupKeys(outcome!.members);
          agent.hby.rotateGroupHab("account", smids, rmids, { isith, nsith });
          const position = outcome!.members.findIndex((m) => m.role === "custodian");
          assert.ok(
            signatures(agent, account.group, outcome!.rotation).some(([i]) => i === position),
          );
        });
        yield* world.stopCustody();
        world.custodyStore.release();
        // The deadline lapses while it is down.
        world.deadlines.advance(2 * 3_600_000);
        yield* world.startCustody();
        yield* untilEnded(world, id, "done");
        world.deadlines.advance(-2 * 3_600_000);
        yield* assertRotated(world, account, device, id, "edge");
      } finally {
        world.custodyStore.release();
        yield* device.close();
        yield* account.device.close();
      }
    }),
});

Deno.test({
  ...TEST,
  name: "a pending event custody did not compute is not countersigned, whoever signed it",
  fn: () =>
    run(function* () {
      const world = yield* openWorld();
      const account = yield* enroll(world, "edge");
      const device = yield* openDevice(world);
      try {
        const id = yield* call(() =>
          openRotationOn(world.sql, account.account, device.inception, inAnHour(world))
        );
        yield* untilNamed(world, id);
        const { outcome } = yield* rowOf(world, id);
        // Custody's own keys change after it proposed, so what it computes now is another event
        // than the one it proposed and the new edge signed.
        yield* withCustody(world, account.account, function* (agent) {
          agent.state.custodian.rotate();
        });
        yield* authorRotation(device);
        yield* untilEnded(world, id, "failed");
        const failed = yield* rowOf(world, id);
        assert.match(failed.reason!, /not the one it proposed/);
        yield* withCustody(world, account.account, function* (agent) {
          assert.equal(agent.hby.db.getKever(account.group)!.sn, 0);
          assert.deepEqual(signatures(agent, account.group, outcome!.rotation), [[0, null]]);
        });
      } finally {
        yield* device.close();
        yield* account.device.close();
      }
    }),
});

Deno.test({
  ...TEST,
  name: "a rotation to another edge after one the agent authored and nobody countersigned",
  fn: () =>
    run(function* () {
      const world = yield* openWorld();
      const issuer = yield* enroll(world, "service");
      const holder = yield* enroll(world, "edge");
      yield* prepareHolder(world, holder.device, holder.group, issuer.group);
      const edgeA = yield* openDevice(world);
      const edgeB = yield* openDevice(world);
      try {
        const first = yield* call(() =>
          openRotationOn(world.sql, issuer.account, edgeA.inception, inAnHour(world))
        );
        yield* untilNamed(world, first);
        const { outcome } = yield* rowOf(world, first);
        const rotationA = outcome!.rotation;
        yield* world.stopCustody();
        yield* untilAsync(
          async () =>
            await run(() =>
              withAgent(world, issuer.account, function* (agent) {
                return agent.hby.db.sigs.get([issuer.group, rotationA]).some((s) => s.index === 0);
              })
            ),
          "the agent to author the rotation to edge A",
        );
        world.deadlines.advance(2 * 3_600_000);
        yield* untilEnded(world, first, "failed");
        world.deadlines.advance(-2 * 3_600_000);
        yield* world.startCustody();

        const second = yield* call(() =>
          openRotationOn(world.sql, issuer.account, edgeB.inception, inAnHour(world))
        );
        const pairing = yield* readPairing(edgeB);
        yield* meetAgent(world, edgeB, pairing.agent!);
        yield* untilEnded(world, second, "done");
        const done = yield* rowOf(world, second);
        assert.notEqual(done.outcome!.rotation, rotationA, "another event at the same sequence");
        yield* assertRotated(world, issuer, edgeB, second, "service");
        // Later anchors work once B is accepted.
        yield* issueAndReceive(world, edgeB, holder);
      } finally {
        yield* edgeB.close();
        yield* edgeA.close();
        yield* holder.device.close();
        yield* issuer.device.close();
      }
    }),
});
