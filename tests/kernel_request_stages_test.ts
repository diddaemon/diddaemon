/**
 * A verifier's request as stages over the queues, end to end in the kernel world: the
 * agent role takes it from its inbox, asks the holder, follows the exchange, decides the state from
 * the issuer's registry evidence, reports the decision before it Admits, and ends the item with
 * its outcome, from which the gateway writes the verifier's result. Two service-led accounts: the
 * first issues to a holder's relaying edge (tests/helpers/relay.ts), the second verifies.
 *
 * - No Unit of Work of the role's store is open at any send.
 * - A restart after the decision is in `reports` and before the Admit sends one Admit and records
 *   one result, and decides nothing twice.
 * - A request whose registry is rejected fails with its failed result in the ending report.
 */
import { strict as assert } from "node:assert";
import { call, type Operation, run, spawn, suspend } from "effection";
import { concatBytes, type SerderKERI } from "cesr";
import { Wallet } from "@keri-ts/wallet";
import { createWalletBaser } from "@keri-ts/wallet/lmdb";
import { viewIn, writeIn } from "./ports/harness.ts";
import {
  enroll,
  openWorld,
  SERVICE_ACCOUNT_B,
  until,
  untilAsync,
  withAgent,
} from "./helpers/kernel.ts";
import { present, receiveCredential } from "./helpers/relay.ts";
import { MemoryRoleDatabase } from "./support/memory/database.ts";
import { steppedClock, type WatchedDatabase } from "./support/watched.ts";
import type { RoleReads, RoleStores } from "../src/core/ports/role-stores.ts";
import { attempt } from "../src/kernel/stages/service-network.ts";
import { requestAdmit } from "../src/kernel/stages/request.ts";
import { type Net, workOf } from "../src/kernel/stages/work.ts";
import type { InboxItem } from "../src/core/ports/inbox.ts";

const options = { sanitizeOps: false, sanitizeResources: false };

/** A world with an issuer, a verifier and a holder holding a credential, and the holder's wallet. */
function* requestWorld() {
  const world = yield* openWorld({ observe: true });
  const issuer = yield* enroll(world, "service");
  const verifier = yield* enroll(world, "service", SERVICE_ACCOUNT_B);
  const lane = yield* receiveCredential(world, issuer);
  const { device } = lane;
  const walletDb = yield* createWalletBaser({ name: crypto.randomUUID(), temp: true });
  const { hby, runtime } = device.role;
  const wallet = new Wallet({ hby, registry: runtime.acdc!.store, exc: runtime.exc, db: walletDb });
  yield* call(() => wallet.recordAdmission(lane.grant, lane.admit, { consent: true }));
  return {
    world,
    verifier,
    lane,
    device,
    wallet,
    *close() {
      yield* walletDb.close(true);
      yield* device.close();
      yield* issuer.device.close();
      yield* verifier.device.close();
    },
  };
}

/** The verifier's Admits of `grant`, accepted or escrowed, as its agent holds them. */
function admitsOf(
  hby: { db: { exns: { getTopItemIter(): Iterable<[unknown, SerderKERI]> } } },
  grant: string,
) {
  return [...hby.db.exns.getTopItemIter()]
    .filter(([, exn]) => exn.route === "/ipex/admit" && exn.sad!.p === grant)
    .map(([, exn]) => exn.said!);
}

Deno.test({
  ...options,
  name:
    "a request ends through the inbox with no Unit of Work open at a send, one result recorded, " +
    "and its item ended",
  fn: async () => {
    await run(function* () {
      const t = yield* requestWorld();
      try {
        const sends: number[] = [];
        yield* withAgent(t.world, t.verifier.account, function* (agent) {
          const { postman } = agent.runtime;
          // Every message keri-ts's postman hands to the transport, with the Units of Work of
          // the role's store open at that moment.
          for (const send of ["send", "sendStream", "sendExchange"] as const) {
            const original = postman[send].bind(postman) as (...args: unknown[]) => unknown;
            // deno-lint-ignore no-explicit-any
            (postman as any)[send] = (...args: unknown[]) => {
              sends.push(t.world.agentStore.open);
              return original(...args);
            };
          }
          const shared = yield* present(
            t.world,
            t.verifier,
            t.device,
            t.wallet,
            t.lane,
            "stages-one",
          );
          assert.equal(shared.result.body.state, "verified", JSON.stringify(shared.result.body));
          assert.equal(shared.result.body.result.credential_state, "issued");
          assert.ok(shared.result.body.result.admit, "the verifier admitted what reads issued");
        });
        // The introduction, the Apply, the Agree and the Admit were sent, none inside a Unit of Work.
        assert.ok(sends.length >= 4, `saw ${sends.length} sends`);
        assert.deepEqual(sends, sends.map(() => 0), "a send held a Unit of Work open");

        const results = yield* call(() =>
          t.world.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM verifier_results
            WHERE account_id=${t.verifier.account} AND request_id='stages-one'`
        );
        assert.equal(results[0].n, 1);
        const open = yield* viewIn(t.world.agentStore, (q) => call(() => q.inbox.open()));
        assert.deepEqual(open, [], "the item left the inbox with its outcome report");
      } finally {
        yield* t.close();
      }
    });
  },
});

/**
 * Stop the agent role after the decision is reported and before it acts on it: after the write
 * that reports the decision the next look at the role's store waits, then the role restarts, with
 * `beforeRestart` done first.
 */
function* restartAfterDecision(
  t: {
    world: { agentStore: WatchedDatabase<RoleStores, RoleReads>; restartAgent(): Operation<void> };
  },
  beforeRestart: () => void = () => {},
) {
  const store = t.world.agentStore;
  store.holdViewsAfterWrite(() =>
    run(() =>
      viewIn(
        store.inner,
        (q) =>
          call(async () =>
            (await q.reports.pending(new Date(8.64e15))).some((report) =>
              JSON.stringify(report.body).includes('"credentialState"')
            )
          ),
      )
    )
  );
  yield* spawn(function* () {
    yield* until(() => store.held, "the decision to be reported", 120_000);
    beforeRestart();
    yield* t.world.restartAgent();
    store.release();
    // The restarted role lives in this task's scope: it stays until the test ends.
    yield* suspend();
  });
}

Deno.test({
  ...options,
  name: "an agent restart after the decision is kept and before the Admit sends one Admit " +
    "and records one result",
  fn: async () => {
    await run(function* () {
      const t = yield* requestWorld();
      try {
        yield* restartAfterDecision(t);
        const shared = yield* present(
          t.world,
          t.verifier,
          t.device,
          t.wallet,
          t.lane,
          "stages-restart",
          false,
        );
        assert.equal(shared.result.body.state, "verified", JSON.stringify(shared.result.body));
        assert.equal(shared.result.body.result.credential_state, "issued");
        const admitted = yield* withAgent(t.world, t.verifier.account, function* (agent) {
          return admitsOf(agent.hby, shared.result.body.result.grant);
        });
        assert.equal(admitted.length, 1, "the restart authored a second Admit");
        const rows = yield* call(() =>
          t.world.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM verifier_results
            WHERE account_id=${t.verifier.account} AND request_id='stages-restart'`
        );
        assert.equal(rows[0].n, 1);
      } finally {
        t.world.agentStore.release();
        yield* t.close();
      }
    });
  },
});

Deno.test({
  ...options,
  name: "a decision restored after the role was down past the deadline sends no Admit, and the " +
    "request ends failed with a failed result",
  fn: async () => {
    await run(function* () {
      const t = yield* requestWorld();
      try {
        yield* restartAfterDecision(t, () => t.world.deadlines.advance(3 * 3_600_000));
        const shared = yield* present(
          t.world,
          t.verifier,
          t.device,
          t.wallet,
          t.lane,
          "stages-lapsed",
          false,
        );
        const { body } = shared.result;
        assert.equal(body.state, "failed", JSON.stringify(body));
        assert.equal(body.result.status, "failed");
        assert.match(body.result.reason, /Request expired/);
        assert.equal(body.result.admit, null);
        const admitted = yield* withAgent(t.world, t.verifier.account, function* (agent) {
          return admitsOf(agent.hby, body.result.grant);
        });
        assert.deepEqual(admitted, [], "an Admit was sent for a lapsed decision");
      } finally {
        t.world.agentStore.release();
        yield* t.close();
      }
    });
  },
});

/**
 * Make the verifier's agent refuse every send of an Admit while `gate.blocked`: the Admit is
 * accepted by the agent and never leaves it. The refused wires are kept in `dropped`.
 */
function* holdBackAdmit(
  t: { world: Parameters<typeof withAgent>[0]; verifier: { account: string } },
  gate: { blocked: boolean },
) {
  const dropped: string[] = [];
  yield* withAgent(t.world, t.verifier.account, function* (agent) {
    const { postman } = agent.runtime;
    const send = postman.sendExchange.bind(postman);
    postman.sendExchange = (exchange, options) => {
      const wire = new TextDecoder().decode(concatBytes(...exchange.msgs));
      if (!gate.blocked || !wire.includes('"r":"/ipex/admit"')) return send(exchange, options);
      dropped.push(wire);
      throw new Error("simulated failure of the Admit's send");
    };
  });
  return dropped;
}

/** The Admits of `grant` the holder holds. */
const heldAdmits = (device: { role: { hby: Parameters<typeof admitsOf>[0] } }, grant: string) =>
  [...device.role.hby.db.exns.getTopItemIter()]
    .filter(([, exn]) => exn.route === "/ipex/admit" && exn.sad!.p === grant);

Deno.test({
  ...options,
  name: "a crash after the Admit was accepted and before it was sent: the restart sends the " +
    "stored Admit, and the holder holds exactly one",
  fn: async () => {
    await run(function* () {
      const t = yield* requestWorld();
      try {
        const dropped = yield* holdBackAdmit(t, { blocked: true });
        yield* spawn(function* () {
          yield* until(() => dropped.length > 0, "the Admit to be accepted and held back", 120_000);
          // The item has not ended, so the restart finds it open.
          yield* t.world.restartAgent();
          yield* suspend();
        });
        const shared = yield* present(
          t.world,
          t.verifier,
          t.device,
          t.wallet,
          t.lane,
          "stages-redeliver",
          false,
        );
        assert.equal(shared.result.body.state, "verified", JSON.stringify(shared.result.body));
        const { grant } = shared.result.body.result;
        yield* until(
          () => heldAdmits(t.device, grant).length > 0,
          "the holder to receive the Admit",
          30_000,
        );
        assert.equal(heldAdmits(t.device, grant).length, 1, "the holder holds one Admit");
        const authored = yield* withAgent(t.world, t.verifier.account, function* (agent) {
          return admitsOf(agent.hby, grant);
        });
        assert.equal(authored.length, 1, "the restart authored a second Admit");
      } finally {
        yield* t.close();
      }
    });
  },
});

Deno.test({
  ...options,
  name: "an Admit whose send fails keeps the item open and is sent again, then the item ends",
  fn: async () => {
    await run(function* () {
      const t = yield* requestWorld();
      try {
        const gate = { blocked: true };
        const dropped = yield* holdBackAdmit(t, gate);
        const open = () => viewIn(t.world.agentStore, (q) => call(() => q.inbox.open()));
        yield* spawn(function* () {
          yield* until(() => dropped.length > 0, "the Admit's send to fail", 120_000);
          assert.equal((yield* open()).length, 1, "the item ended before its Admit was sent");
          gate.blocked = false;
          yield* suspend();
        });
        const shared = yield* present(
          t.world,
          t.verifier,
          t.device,
          t.wallet,
          t.lane,
          "stages-retry",
          false,
        );
        assert.equal(shared.result.body.state, "verified", JSON.stringify(shared.result.body));
        const { grant } = shared.result.body.result;
        yield* until(
          () => heldAdmits(t.device, grant).length > 0,
          "the holder to receive the Admit",
          30_000,
        );
        assert.equal(heldAdmits(t.device, grant).length, 1, "the holder holds one Admit");
        yield* untilAsync(
          () => run(() => open()).then((items) => items.length === 0),
          "the item to end",
          30_000,
        );
      } finally {
        yield* t.close();
      }
    });
  },
});

const ACCOUNT = "aaaaaaaa-0000-4000-8000-000000000001";

Deno.test("a rejected registry fails the request, and its failed result is in the ending report", async () => {
  await run(function* () {
    const clock = steppedClock();
    const db = new MemoryRoleDatabase();
    // The rejection is a decision already reported: it ends the request before anything is read
    // from a keystore; the root has no pending event to hold it open.
    const net = {
      agent: { account: ACCOUNT },
      lane: { hby: { db: { getKever: () => undefined } } },
      db,
      clock,
      registry: { registrar: "", observer: "" },
      inFlight: new Set<string>(),
    } as unknown as Net;
    const item: InboxItem = {
      operation: crypto.randomUUID(),
      kind: "request",
      account: ACCOUNT,
      tenant: "default",
      payload: { root: "E" + "r".repeat(43), request_id: "rejected" },
      deadline: new Date(clock.now().getTime() + 60_000),
      seq: 0,
      endedAt: null,
    };
    yield* writeIn(db, (s) => call(() => s.inbox.accept(item)));
    const work = workOf(item);
    const reason = "The credential's registry is rejected: duplicity";
    const result = {
      status: "failed" as const,
      reason,
      credentialState: "unavailable",
      credential: "Ecredential",
      issuer: "Eissuer",
      schema: "Eschema",
      attributes: {},
      grant: "Egrant",
      presented: "AAAA",
    };
    work.decision = { result, rejection: reason };
    const ended = yield* attempt(net, work, requestAdmit(net, work));
    assert.equal(ended, "gone");
    const report = yield* viewIn(db, (q) => call(() => q.reports.get(item.operation)));
    assert.equal(report?.terminal, true);
    assert.deepEqual(report?.body, {
      type: "outcome",
      tenant: "default",
      status: "failed",
      reason,
      outcome: { result, rejection: reason },
    });
    const held = yield* viewIn(db, (q) => call(() => q.inbox.get(item.operation)));
    assert.ok(held?.endedAt, "the item ended with its failed result");
  });
});

Deno.test("a credential that reads issued but fails the request gets no Admit", async () => {
  await run(function* () {
    const clock = steppedClock();
    const db = new MemoryRoleDatabase();
    // Nothing is read from a keystore and nothing is sent: a net with no keystore would throw on
    // the first touch, and the failed result is the only answer.
    const net = {
      agent: { account: ACCOUNT },
      db,
      clock,
      registry: { registrar: "", observer: "" },
      inFlight: new Set<string>(),
    } as unknown as Net;
    const item: InboxItem = {
      operation: crypto.randomUUID(),
      kind: "request",
      account: ACCOUNT,
      tenant: "default",
      payload: { root: "E" + "r".repeat(43), request_id: "wrong-schema" },
      deadline: new Date(clock.now().getTime() + 60_000),
      seq: 0,
      endedAt: null,
    };
    const work = workOf(item);
    work.decision = {
      result: {
        status: "failed",
        reason: "The credential is not of the requested schema",
        credentialState: "issued",
        credential: "Ecredential",
        issuer: "Eissuer",
        schema: "Eother",
        attributes: {},
        grant: "Egrant",
        presented: "AAAA",
      },
    };
    assert.equal(yield* requestAdmit(net, work), "next");
    assert.equal(work.admitError, undefined);
  });
});
