/**
 * Explicit TEL publication, end to end. An issuance publishes its registry to
 * the tenant's registrar after the inception anchor and before anything goes to the holder; a
 * revocation publishes after its anchor. Each is passed only when the registrar's answer names the
 * registry's local head. A registrar that is down, pending (202) or does not know the agent yet
 * (401, 403) is a wait; a refusal (422) fails an issuance; a revocation's publication never fails;
 * a repeat publication is safe, so a crash between the publish and its record sends it again. A
 * publication carries no opening: neither the registrar nor the observer holds one.
 *
 * The agent role publishes through a front before the registry role (tests/helpers/registry.ts)
 * that a test scripts. Ordering is by barriers on what the front and the rows record.
 */
import { strict as assert } from "node:assert";
import { call, type Operation, run, sleep } from "effection";
import { acceptedRegistryEvidence } from "keri-ts/runtime";
import { CREDENTIAL_BUDGET_MS } from "../src/kernel/operations.ts";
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

interface Row {
  status: string;
  outcome: Record<string, unknown> | null;
  reason: string | null;
  last_error: string | null;
}

function* rowOf(world: World, id: string): Operation<Row> {
  const [row] = yield* call(() =>
    world.sql<Row[]>`SELECT status, outcome, reason, last_error FROM operations WHERE id=${id}`
  );
  return row;
}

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

/** Wait until the operation's row satisfies `ready`. */
function* rowUntil(world: World, id: string, ready: (row: Row) => boolean, what: string) {
  yield* untilAsync(async () => ready(await run(() => rowOf(world, id))), what, 120_000);
  return yield* rowOf(world, id);
}

/** The head of `regid` as the tenant's registrar holds it, or undefined. */
function registrarHead(world: World, regid: string): string | undefined {
  return world.registry.tenant("default")?.registrar.registrar.store.head(regid)?.qb64;
}

/** The head of `regid` in the issuing account's own keystore. */
function* localHead(world: World, account: string, regid: string): Operation<string> {
  return yield* withAgent(world, account, function* (agent) {
    return agent.runtime.acdc!.store.head(regid)!.qb64;
  });
}

/** An issuer and a holder ready for an issuance between them. */
function* parties(world: World) {
  const issuer = yield* enroll(world, "service");
  const holder = yield* enroll(world, "edge");
  yield* prepareHolder(world, holder.device, holder.group, issuer.group);
  const group = holder.device.role.hby.habs.get(holder.group)!;
  return { issuer, holder, group };
}

type Parties = ReturnType<typeof parties> extends Operation<infer P> ? P : never;

/** Issue to the holder, follow it to `issued`; its operation and registry. */
function* issued(world: World, p: Parties) {
  const started = yield* issue(p.issuer.device);
  assert.equal(started.status, 202, JSON.stringify(started.body));
  yield* receive(p.holder.device, p.group);
  yield* poll(
    () => p.issuer.device.request(started.body.status_url),
    (r) => r.body.state !== "pending",
    "the issuance to end",
  );
  const row = yield* rowOf(world, started.body.operation_id);
  assert.equal(row.status, "done", JSON.stringify(row));
  return { id: started.body.operation_id as string, registry: row.outcome?.registry as string };
}

const options = { sanitizeOps: false, sanitizeResources: false };

Deno.test({
  ...options,
  name: "an issuance's and a revocation's publications carry no opening to registrar or observer",
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld({ observe: true });
      const p = yield* parties(world);
      try {
        const credential = yield* issued(world, p);
        const revoke = yield* p.issuer.device.request(
          `/v1/issuer/credentials/${credential.id}/revoke`,
          {},
        );
        assert.equal(revoke.status, 202, JSON.stringify(revoke.body));
        yield* poll(
          () => p.issuer.device.request(revoke.body.status_url),
          (r) => r.body.state === "revoked",
          "the revocation to end",
        );
        const local = yield* localHead(world, p.issuer.account, credential.registry);
        const tenant = world.registry.tenant("default")!;
        const stores = {
          registrar: tenant.registrar.registrar.store,
          observer: tenant.observer.runtime.acdc!.store,
        };
        yield* untilAsync(
          () => Promise.resolve(stores.observer.head(credential.registry)?.qb64 === local),
          "the observer to pull the revocation",
        );
        for (const [name, store] of Object.entries(stores)) {
          const chain = acceptedRegistryEvidence(store, credential.registry)!;
          assert.equal(chain.updates.at(-1)?.said, local, `${name} holds the revocation`);
          assert.ok(chain.updates.length >= 2, `${name} holds the issued update and revocation`);
          for (const update of chain.updates) {
            assert.equal(store.publicOpening(update.said!), null, `${name} holds an opening`);
          }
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
  name: "an issuance waits while the registrar is down, sends nothing to the holder, then goes on",
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld();
      const p = yield* parties(world);
      try {
        yield* world.stopRegistry();
        const started = yield* issue(p.issuer.device);
        assert.equal(started.status, 202, JSON.stringify(started.body));
        const id: string = started.body.operation_id;
        const waiting = yield* rowUntil(
          world,
          id,
          (row) => !!row.outcome?.registry && /registrar/.test(row.last_error ?? ""),
          "the publication to wait on the registrar",
        );
        assert.equal(waiting.status, "open");
        assert.equal(waiting.outcome?.grant, undefined, "the holder was sent a Grant");
        const view = yield* p.issuer.device.request(started.body.status_url);
        assert.equal(view.body.state, "pending");
        assert.equal(view.body.step, "awaitingRegistrar");

        yield* world.startRegistry();
        yield* receive(p.holder.device, p.group);
        const done = yield* poll(
          () => p.issuer.device.request(started.body.status_url),
          (r) => r.body.state !== "pending",
          "the issuance to end",
        );
        assert.equal(done.body.state, "issued", JSON.stringify(done.body));
        const registry = waiting.outcome?.registry as string;
        const local = yield* localHead(world, p.issuer.account, registry);
        assert.notEqual(local, registry, "the issued update is past the inception");
        assert.equal(
          registrarHead(world, registry),
          local,
          "the registrar holds the issued update",
        );
      } finally {
        yield* p.holder.device.close();
        yield* p.issuer.device.close();
      }
    });
  },
});

Deno.test({
  ...options,
  name: "an issuance whose issued update cannot be published stays open, then is done once it is",
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld();
      const p = yield* parties(world);
      try {
        const started = yield* issue(p.issuer.device);
        assert.equal(started.status, 202, JSON.stringify(started.body));
        const id: string = started.body.operation_id;
        // The inception is published and the Grant sent; then the registrar goes down.
        const granted = yield* rowUntil(world, id, (row) => !!row.outcome?.grant, "the Grant");
        const registry = granted.outcome?.registry as string;
        yield* world.stopRegistry();
        yield* receive(p.holder.device, p.group);
        yield* rowUntil(
          world,
          id,
          (row) => /registrar/.test(row.last_error ?? ""),
          "the issued update's publication to wait",
        );
        // Past the deadline it keeps sending: the credential is issued and may not fail.
        world.deadlines.advance(2 * CREDENTIAL_BUDGET_MS);
        const sent = world.registrarFront.seen.length;
        yield* untilAsync(
          () => Promise.resolve(world.registrarFront.seen.length >= sent + 2),
          "publications past the deadline",
        );
        assert.equal((yield* rowOf(world, id)).status, "open", "the issuance ended");
        const waiting = yield* p.issuer.device.request(started.body.status_url);
        assert.equal(waiting.body.state, "pending", JSON.stringify(waiting.body));
        assert.equal(waiting.body.step, "awaitingRegistrar");

        yield* world.startRegistry();
        const done = yield* poll(
          () => p.issuer.device.request(started.body.status_url),
          (r) => r.body.state !== "pending",
          "the issuance to end",
        );
        assert.equal(done.body.state, "issued", JSON.stringify(done.body));
        const local = yield* withAgent(world, p.issuer.account, function* (agent) {
          return agent.runtime.acdc!.store.head(registry)!.qb64;
        });
        assert.notEqual(local, registry, "the issued update is past the inception");
        assert.equal(
          registrarHead(world, registry),
          local,
          "the registrar holds the issued update",
        );
      } finally {
        yield* p.holder.device.close();
        yield* p.issuer.device.close();
      }
    });
  },
});

Deno.test({
  ...options,
  name: "a revocation's publication waits past its deadline for a registrar that is down",
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld();
      const p = yield* parties(world);
      try {
        const credential = yield* issued(world, p);
        yield* world.stopRegistry();
        const revoke = yield* p.issuer.device.request(
          `/v1/issuer/credentials/${credential.id}/revoke`,
          {},
        );
        assert.equal(revoke.status, 202, JSON.stringify(revoke.body));
        const id: string = revoke.body.operation_id;
        yield* rowUntil(
          world,
          id,
          (row) => /registrar/.test(row.last_error ?? ""),
          "the revocation's publication to wait",
        );
        // Past the deadline the flow keeps sending: two more attempts, and the operation is open.
        world.deadlines.advance(2 * CREDENTIAL_BUDGET_MS);
        const sent = world.registrarFront.seen.length;
        yield* untilAsync(
          () => Promise.resolve(world.registrarFront.seen.length >= sent + 2),
          "publications past the deadline",
        );
        assert.equal((yield* rowOf(world, id)).status, "open", "the revocation failed");
        const listed = yield* p.issuer.device.request(revoke.body.status_url);
        assert.equal(listed.body.state, "pending", JSON.stringify(listed.body));

        yield* world.startRegistry();
        const revoked = yield* poll(
          () => p.issuer.device.request(revoke.body.status_url),
          (r) => r.body.state !== "pending",
          "the revocation to end",
        );
        assert.equal(revoked.body.state, "revoked", JSON.stringify(revoked.body));
        const local = yield* withAgent(
          world,
          p.issuer.account,
          function* (agent) {
            return agent.runtime.acdc!.store.head(credential.registry)!.qb64;
          },
        );
        assert.equal(registrarHead(world, credential.registry), local);
        assert.notEqual(local, credential.registry, "the revocation is past the inception");
      } finally {
        yield* p.holder.device.close();
        yield* p.issuer.device.close();
      }
    });
  },
});

Deno.test({
  ...options,
  name: "a database failure applying a revocation's report past its deadline does not fail it",
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld();
      const p = yield* parties(world);
      try {
        const credential = yield* issued(world, p);
        yield* world.stopRegistry();
        const revoke = yield* p.issuer.device.request(
          `/v1/issuer/credentials/${credential.id}/revoke`,
          {},
        );
        assert.equal(revoke.status, 202, JSON.stringify(revoke.body));
        const id: string = revoke.body.operation_id;
        yield* rowUntil(
          world,
          id,
          (row) => /registrar/.test(row.last_error ?? ""),
          "the revocation's publication to wait",
        );
        world.deadlines.advance(2 * CREDENTIAL_BUDGET_MS);
        // The gateway's database refuses the report of the next answer, a 500 (whose body no reason
        // quotes): the role keeps the report and sends it again, and the operation, settled, is not
        // failed meanwhile.
        yield* call(() =>
          world.sql.unsafe(`
            CREATE FUNCTION refuse_blip() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
              IF NEW.last_error LIKE '%HTTP 500%' THEN
                RAISE EXCEPTION 'simulated database failure';
              END IF;
              RETURN NEW;
            END $$;
            CREATE TRIGGER refuse_blip BEFORE UPDATE ON operations
              FOR EACH ROW EXECUTE FUNCTION refuse_blip();`)
        );
        world.registrarFront.script({ kind: "answer", status: 500, body: "blip" });
        yield* untilAsync(
          async () => {
            const report = await run(() =>
              viewIn(world.agentStore, (q) => call(() => q.reports.get(id)))
            );
            return (report?.attempts ?? 0) > 0;
          },
          "the report to fail against the database",
        );
        yield* call(() => world.sql.unsafe(`DROP TRIGGER refuse_blip ON operations`));
        assert.equal((yield* rowOf(world, id)).status, "open", "the revocation failed");

        yield* world.startRegistry();
        const revoked = yield* poll(
          () => p.issuer.device.request(revoke.body.status_url),
          (r) => r.body.state !== "pending",
          "the revocation to end",
        );
        assert.equal(revoked.body.state, "revoked", JSON.stringify(revoked.body));
        assert.equal((yield* rowOf(world, id)).last_error, null, "done keeps a last error");
      } finally {
        yield* p.holder.device.close();
        yield* p.issuer.device.close();
      }
    });
  },
});

Deno.test({
  ...options,
  name: "a pending publication (202) is sent again until the registrar accepts it (200)",
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld();
      const p = yield* parties(world);
      try {
        world.registrarFront.script({
          kind: "answer",
          status: 202,
          body: { accepted: {}, pending: { stream: 1 }, rejected: {}, heads: {} },
        });
        const credential = yield* issued(world, p);
        const answers = world.registrarFront.seen.map((seen) => seen.answered);
        assert.deepEqual(answers.slice(0, 2), [202, 200]);
        const local = yield* localHead(world, p.issuer.account, credential.registry);
        assert.equal(registrarHead(world, credential.registry), local);
      } finally {
        yield* p.holder.device.close();
        yield* p.issuer.device.close();
      }
    });
  },
});

Deno.test({
  ...options,
  name: "a refused publication (422) fails the issuance with the registrar's reason",
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld();
      const p = yield* parties(world);
      try {
        const reason = "Hosting accepts only public KEL and rip/bup evidence";
        world.registrarFront.script({
          kind: "answer",
          status: 422,
          body: { accepted: {}, pending: {}, rejected: { stream: reason }, heads: {} },
        });
        const started = yield* issue(p.issuer.device);
        assert.equal(started.status, 202, JSON.stringify(started.body));
        const failed = yield* poll(
          () => p.issuer.device.request(started.body.status_url),
          (r) => r.body.state !== "pending",
          "the issuance to fail",
        );
        assert.equal(failed.body.state, "failed", JSON.stringify(failed.body));
        assert.match(failed.body.reason, /registrar refused the registry/);
        assert.ok(failed.body.reason.includes(reason), failed.body.reason);
        const row = yield* rowOf(world, started.body.operation_id);
        assert.equal(row.outcome?.grant, undefined, "the holder was sent a Grant");
        assert.equal(world.registrarFront.seen.length, 1);
      } finally {
        yield* p.holder.device.close();
        yield* p.issuer.device.close();
      }
    });
  },
});

Deno.test({
  ...options,
  name: "a crash between the publication and its record sends it again: the same head",
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld();
      const p = yield* parties(world);
      try {
        // The registrar accepts the publication; the agent never reads the answer, and any
        // publication the agent sends before it restarts is held unanswered and not forwarded.
        const front = world.registrarFront;
        front.hold();
        const started = yield* issue(p.issuer.device);
        assert.equal(started.status, 202, JSON.stringify(started.body));
        yield* front.held();
        const [first] = front.seen;
        assert.equal(first.registrar?.status, 200, JSON.stringify(first.registrar));
        yield* world.restartAgent();
        // Only the restarted agent's publications reach the registrar from here.
        const rerun = front.seen.length;
        front.resume();

        yield* receive(p.holder.device, p.group);
        const done = yield* poll(
          () => p.issuer.device.request(started.body.status_url),
          (r) => r.body.state !== "pending",
          "the issuance to end",
        );
        assert.equal(done.body.state, "issued", JSON.stringify(done.body));
        const again = front.seen[rerun];
        assert.equal(again?.answered, 200, "the rerun did not publish again");
        // deno-lint-ignore no-explicit-any
        const heads = (seen: typeof first) => (seen.registrar?.body as any)?.heads;
        assert.deepEqual(heads(again), heads(first));
      } finally {
        yield* p.holder.device.close();
        yield* p.issuer.device.close();
      }
    });
  },
});

Deno.test({
  ...options,
  name: "a newly created agent's first publication waits until the registrar enrols it",
  fn: async () => {
    await run(function* () {
      // Enrolment only when the registry role starts: the agents made after it are unknown.
      const world = yield* openWorld({ registryTockMs: 600_000 });
      const p = yield* parties(world);
      try {
        const started = yield* issue(p.issuer.device);
        assert.equal(started.status, 202, JSON.stringify(started.body));
        yield* rowUntil(
          world,
          started.body.operation_id,
          (row) => /registrar answered HTTP 403/.test(row.last_error ?? ""),
          "a refusal of the unknown publisher",
        );
        // The role's next start enrols the tenant's agents: the allowlist and their KELs.
        yield* world.stopRegistry();
        yield* world.startRegistry();
        yield* receive(p.holder.device, p.group);
        const done = yield* poll(
          () => p.issuer.device.request(started.body.status_url),
          (r) => r.body.state !== "pending",
          "the issuance to end",
        );
        assert.equal(done.body.state, "issued", JSON.stringify(done.body));
        const answers = world.registrarFront.seen.map((seen) => seen.answered);
        assert.equal(answers[0], 403);
        assert.equal(answers.at(-1), 200);
      } finally {
        yield* p.holder.device.close();
        yield* p.issuer.device.close();
      }
    });
  },
});
