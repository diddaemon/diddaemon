/**
 * Issuance and revocation as stages over the queues, end to end in the kernel world:
 * the agent role takes each from its inbox, writes the root's history one operation at a time,
 * publishes, follows the holder and ends the item with its outcome. A restart finds each effect in
 * the keystore and authors no second anchor or Grant, and no Unit of Work of the role's store is
 * open when a registry reaches the registrar.
 */
import { strict as assert } from "node:assert";
import type { SerderKERI } from "cesr";
import { call, type Operation, run, sleep } from "effection";
import type { Habery } from "keri-ts/runtime";
import { viewIn } from "./ports/harness.ts";
import { ADDRESS, ADDRESS_ATTRIBUTES } from "./helpers/schemas.ts";
import {
  type Device,
  discovered,
  enroll,
  openWorld,
  prepareHolder,
  receive,
  untilAsync,
  withAgent,
  type World,
} from "./helpers/kernel.ts";

// deno-lint-ignore no-explicit-any
type Reply = { status: number; body: any };

const options = { sanitizeOps: false, sanitizeResources: false };

/** Read a signed route once a second until `done`. */
function* poll(
  read: () => Operation<Reply>,
  done: (value: Reply) => boolean,
  what: string,
  ms = 120_000,
): Operation<Reply> {
  for (const start = Date.now(); Date.now() - start < ms; yield* sleep(1000)) {
    const value = yield* read();
    assert.equal(value.status, 200, JSON.stringify(value.body));
    if (done(value)) return value;
  }
  throw new Error(`timed out waiting for ${what}: ${JSON.stringify((yield* read()).body)}`);
}

function* issue(device: Device) {
  return yield* device.request("/v1/issuer/credentials", {
    schema: ADDRESS,
    recipient: yield* discovered(device, "holder@example.test"),
    attributes: ADDRESS_ATTRIBUTES,
  });
}

interface Row {
  status: string;
  step: string | null;
  outcome: { registry?: string; credential?: string; grant?: string } | null;
  last_error: string | null;
}

function* rowOf(world: World, id: string): Operation<Row> {
  const [row] = yield* call(() =>
    world.sql<Row[]>`SELECT status, step, outcome, last_error FROM operations WHERE id=${id}`
  );
  return row;
}

function* rowUntil(world: World, id: string, ready: (row: Row) => boolean, what: string) {
  yield* untilAsync(async () => ready(await run(() => rowOf(world, id))), what, 120_000);
  return yield* rowOf(world, id);
}

/** The root's KEL events that anchor some event of `registry`, as the account's agent holds them. */
function anchorsOf(hby: Habery, root: string, registry: string): SerderKERI[] {
  const seals = (event: SerderKERI) => (event.ked?.a ?? []) as { i?: string }[];
  return [...hby.db.getEvtPreIter(root, 0)].filter((event) =>
    seals(event).some((seal) => seal.i === registry)
  );
}

/** The Grants `sender` authored for `credential`, accepted or escrowed. */
function grantsOf(hby: Habery, sender: string, credential: string): string[] {
  const stored = [...hby.db.exns.getTopItemIter(), ...hby.db.epse.getTopItemIter()];
  return stored.map(([, body]) => body)
    .filter((body) =>
      body.pre === sender && body.route === "/ipex/grant" &&
      (body.sad!.a as { o?: string[] }).o?.[0] === credential
    )
    .map((body) => body.said!);
}

function* parties(world: World) {
  const issuer = yield* enroll(world, "service");
  const holder = yield* enroll(world, "edge");
  yield* prepareHolder(world, holder.device, holder.group, issuer.group);
  return { issuer, holder, group: holder.device.role.hby.habs.get(holder.group)! };
}

Deno.test({
  ...options,
  name: "an issuance and a revocation end through the inbox, with no Unit of Work open at a " +
    "publication and the inbox items ended",
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld();
      const p = yield* parties(world);
      try {
        const started = yield* issue(p.issuer.device);
        assert.equal(started.status, 202, JSON.stringify(started.body));
        yield* receive(p.holder.device, p.group);
        const issued = yield* poll(
          () => p.issuer.device.request(started.body.status_url),
          (r) => r.body.state !== "pending",
          "the issuance to end",
        );
        assert.equal(issued.body.state, "issued", JSON.stringify(issued.body));
        const revoke = yield* p.issuer.device.request(
          `/v1/issuer/credentials/${started.body.operation_id}/revoke`,
          {},
        );
        assert.equal(revoke.status, 202, JSON.stringify(revoke.body));
        const revoked = yield* poll(
          () => p.issuer.device.request(revoke.body.status_url),
          (r) => r.body.state !== "pending",
          "the revocation to end",
        );
        assert.equal(revoked.body.state, "revoked", JSON.stringify(revoked.body));

        // The registry reached the registrar for the issuance, the issued update and the
        // revocation, each with no Unit of Work of the role's store open.
        const seen = world.registrarFront.seen;
        assert.ok(seen.length >= 3, `three publications, saw ${seen.length}`);
        assert.deepEqual(seen.map((entry) => entry.open), seen.map(() => 0));
        // Each item left the inbox in the Unit of Work that wrote its outcome report.
        const open = yield* viewIn(world.agentStore, (q) => call(() => q.inbox.open()));
        assert.deepEqual(open, [], "an ended item is a tombstone, not an open item");
        for (const id of [started.body.operation_id, revoke.body.operation_id]) {
          const item = yield* viewIn(world.agentStore, (q) => call(() => q.inbox.get(id)));
          assert.ok(item?.endedAt, `the inbox item of ${id} ended`);
        }
      } finally {
        yield* p.holder.device.close();
        yield* p.issuer.device.close();
      }
    });
  },
});

Deno.test({
  ...options,
  name: "an agent restart after the registry's publication reached the registrar, before the " +
    "agent read its answer, completes with one anchor and one Grant",
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld();
      const p = yield* parties(world);
      try {
        // The registrar takes the first publication and the agent never reads the answer: the
        // crash between that effect and the agent's own record of it.
        world.registrarFront.hold();
        const started = yield* issue(p.issuer.device);
        assert.equal(started.status, 202, JSON.stringify(started.body));
        const id: string = started.body.operation_id;
        yield* world.registrarFront.held();
        const waiting = yield* rowUntil(world, id, (row) => !!row.outcome?.registry, "the anchor");
        const registry = waiting.outcome!.registry!;
        assert.equal(waiting.outcome?.grant, undefined, "nothing went to the holder yet");

        world.registrarFront.resume();
        yield* world.restartAgent();
        yield* receive(p.holder.device, p.group);
        const done = yield* poll(
          () => p.issuer.device.request(started.body.status_url),
          (r) => r.body.state !== "pending",
          "the issuance to end",
        );
        assert.equal(done.body.state, "issued", JSON.stringify(done.body));
        yield* withAgent(world, p.issuer.account, function* (agent) {
          const inceptions = anchorsOf(agent.hby, p.issuer.group, registry).length;
          // The inception, and the issuance event keri-ts's issuance operation anchored.
          assert.equal(inceptions, 2, "the restart authored a second registry anchor");
          const grants = grantsOf(agent.hby, p.issuer.group, done.body.credential.said);
          assert.equal(grants.length, 1, "the restart authored a second Grant");
        });
      } finally {
        yield* p.holder.device.close();
        yield* p.issuer.device.close();
      }
    });
  },
});

Deno.test({
  ...options,
  name: "an agent restart after a revocation's anchor, before it is published, completes with " +
    "one revocation anchor",
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld();
      const p = yield* parties(world);
      try {
        const started = yield* issue(p.issuer.device);
        yield* receive(p.holder.device, p.group);
        const issued = yield* poll(
          () => p.issuer.device.request(started.body.status_url),
          (r) => r.body.state !== "pending",
          "the issuance to end",
        );
        assert.equal(issued.body.state, "issued", JSON.stringify(issued.body));
        const registry: string = issued.body.credential.registry;

        yield* world.stopRegistry();
        const revoke = yield* p.issuer.device.request(
          `/v1/issuer/credentials/${started.body.operation_id}/revoke`,
          {},
        );
        assert.equal(revoke.status, 202, JSON.stringify(revoke.body));
        const id: string = revoke.body.operation_id;
        yield* rowUntil(world, id, (row) => /registrar/.test(row.last_error ?? ""), "the wait");
        const anchored = yield* withAgent(world, p.issuer.account, function* (agent) {
          return anchorsOf(agent.hby, p.issuer.group, registry).length;
        });

        yield* world.restartAgent();
        yield* world.startRegistry();
        const revoked = yield* poll(
          () => p.issuer.device.request(revoke.body.status_url),
          (r) => r.body.state !== "pending",
          "the revocation to end",
        );
        assert.equal(revoked.body.state, "revoked", JSON.stringify(revoked.body));
        yield* withAgent(world, p.issuer.account, function* (agent) {
          assert.equal(
            anchorsOf(agent.hby, p.issuer.group, registry).length,
            anchored,
            "the restart authored a second revocation anchor",
          );
        });
      } finally {
        yield* p.holder.device.close();
        yield* p.issuer.device.close();
      }
    });
  },
});

interface Gateway {
  status: string;
  step: string | null;
  settled: boolean;
  deadline: Date;
  reason: string | null;
}

function* gatewayRow(world: World, id: string): Operation<Gateway> {
  const [row] = yield* call(() =>
    world.sql<Gateway[]>`SELECT status, step, settled, deadline, reason
      FROM operations WHERE id=${id}`
  );
  return row;
}

function* gatewayUntil(world: World, id: string, ready: (row: Gateway) => boolean, what: string) {
  yield* untilAsync(async () => ready(await run(() => gatewayRow(world, id))), what, 120_000);
  return yield* gatewayRow(world, id);
}

Deno.test({
  ...options,
  name:
    "a transient failure of the role's database does not close the Agent, and the item completes",
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld();
      const p = yield* parties(world);
      try {
        yield* withAgent(world, p.issuer.account, function* (agent) {
          const opening = agent.opening;
          const started = yield* issue(p.issuer.device);
          assert.equal(started.status, 202, JSON.stringify(started.body));
          // The item is in the inbox; the next writes of the role's store fail.
          yield* untilAsync(
            async () =>
              (await run(() => viewIn(world.agentStore, (q) => call(() => q.inbox.open()))))
                .length > 0,
            "the item to be accepted",
          );
          world.agentStore.failNext(3);
          yield* receive(p.holder.device, p.group);
          const done = yield* poll(
            () => p.issuer.device.request(started.body.status_url),
            (r) => r.body.state !== "pending",
            "the issuance to end",
          );
          assert.equal(done.body.state, "issued", JSON.stringify(done.body));
          assert.equal(agent.opening, opening, "the Agent closed and opened again");
        });
      } finally {
        yield* p.holder.device.close();
        yield* p.issuer.device.close();
      }
    });
  },
});

Deno.test({
  ...options,
  name: "the exchange's deadline is reported once the Grant is out, and every send holds no " +
    "Unit of Work, the introduction included",
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld();
      const p = yield* parties(world);
      try {
        yield* withAgent(world, p.issuer.account, function* (agent) {
          // Every message keri-ts's postman hands to the transport, with the Units of Work of
          // the role's store open at that moment.
          const { postman } = agent.runtime;
          const sends: number[] = [];
          const original = postman.sendStream.bind(postman);
          postman.sendStream = (...args: Parameters<typeof original>) => {
            sends.push(world.agentStore.open);
            return original(...args);
          };
          const started = yield* issue(p.issuer.device);
          assert.equal(started.status, 202, JSON.stringify(started.body));
          const id: string = started.body.operation_id;
          const first = yield* gatewayRow(world, id);
          const granted = yield* gatewayUntil(
            world,
            id,
            (row) => row.deadline.getTime() > first.deadline.getTime(),
            "the exchange's deadline to be reported with the Grant",
          );
          assert.equal(granted.status, "open");
          assert.ok(sends.length > 0, "the introduction and the Grant were sent");
          assert.deepEqual(sends, sends.map(() => 0), "a send held a Unit of Work open");
          yield* receive(p.holder.device, p.group);
          yield* poll(
            () => p.issuer.device.request(started.body.status_url),
            (r) => r.body.state !== "pending",
            "the issuance to end",
          );
        });
      } finally {
        yield* p.holder.device.close();
        yield* p.issuer.device.close();
      }
    });
  },
});

Deno.test({
  ...options,
  name:
    "a revocation the registrar keeps refusing ends failed at its deadline, and its inbox item ends",
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld();
      const p = yield* parties(world);
      try {
        const started = yield* issue(p.issuer.device);
        yield* receive(p.holder.device, p.group);
        yield* poll(
          () => p.issuer.device.request(started.body.status_url),
          (r) => r.body.state !== "pending",
          "the issuance to end",
        );
        const refusal = {
          kind: "answer",
          status: 422,
          body: { rejected: { reason: "no" } },
        } as const;
        world.registrarFront.script(...Array.from({ length: 40 }, () => refusal));
        const revoke = yield* p.issuer.device.request(
          `/v1/issuer/credentials/${started.body.operation_id}/revoke`,
          {},
        );
        assert.equal(revoke.status, 202, JSON.stringify(revoke.body));
        const id: string = revoke.body.operation_id;
        // Settled, so refused, it waits; past its deadline the refusal ends it.
        yield* gatewayUntil(world, id, (row) => row.settled, "the revocation to settle");
        assert.equal((yield* gatewayRow(world, id)).status, "open");
        world.deadlines.advance(2 * 10 * 60_000);
        const failed = yield* gatewayUntil(
          world,
          id,
          (row) => row.status === "failed",
          "the revocation to end",
        );
        assert.match(failed.reason!, /The registrar refused the revocation/);
        const item = yield* viewIn(world.agentStore, (q) => call(() => q.inbox.get(id)));
        assert.ok(item?.endedAt, "the inbox item ended");
      } finally {
        yield* p.holder.device.close();
        yield* p.issuer.device.close();
      }
    });
  },
});
