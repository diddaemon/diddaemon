/**
 * Recovery after a forgotten password and password change, end to end: the roles, their kernel
 * loops and the app in process (tests/helpers/kernel.ts), devices standing in for browsers. Each
 * flow is opened by its request route and driven to the point where the new edge is the root's
 * edge; then the new edge follows the fresh-device path (seed, adopt the root, the group mailbox)
 * and the old edge is refused everywhere.
 */
import { strict as assert } from "node:assert";
import { call, type Operation, run, sleep } from "effection";
import { validateEdgeEvidence } from "../src/client/edge-evidence.ts";
import type { EmailMessage } from "../src/core/ports/mailer.ts";
import type { OperationRecord } from "../src/kernel/operations.ts";
import { SeedRequestRefused } from "../src/keri/seed.ts";
import {
  adoptRoot,
  authorRotation,
  type Device,
  enroll,
  obtainSeed,
  openDevice,
  openWorld,
  prepareHolder,
  readPairing,
  SERVICE_ACCOUNT,
  untilAsync,
  type World,
} from "./helpers/kernel.ts";
import { testEdge } from "./helpers/edge.ts";
import type { AccountLead } from "../src/account-profile.ts";

type Enrolled = ReturnType<typeof enroll> extends Operation<infer E> ? E : never;

const TEST = { sanitizeOps: false, sanitizeResources: false };
const EMAIL = { edge: "holder@example.test", service: SERVICE_ACCOUNT };

/** Deliver queued emails until one of `kind` goes out; return it. */
function* nextEmail(world: World, kind: EmailMessage["kind"]): Operation<EmailMessage> {
  for (const start = Date.now();;) {
    let sent: EmailMessage | undefined;
    yield* world.emails.processOne({
      *send(message) {
        sent = message;
        yield* sleep(0);
      },
    });
    if (sent?.kind === kind) return sent;
    if (Date.now() - start > 10_000) throw new Error(`no ${kind} email`);
    if (!sent) yield* sleep(50);
  }
}

function* rotation(world: World, id: string): Operation<OperationRecord<"rotate">> {
  const [row] = yield* call(() =>
    world.sql<OperationRecord<"rotate">[]>`SELECT * FROM operations WHERE id=${id}`
  );
  return row;
}

function* untilEnded(world: World, id: string): Operation<OperationRecord<"rotate">> {
  yield* untilAsync(
    async () => (await run(() => rotation(world, id))).status !== "open",
    "the rotation to end",
  );
  return yield* rotation(world, id);
}

/** Change the password: a call the old edge signs, carrying the new edge's inception. */
function* changePassword(world: World, account: Enrolled, next: Device): Operation<string> {
  const id = crypto.randomUUID();
  const opened = yield* account.device.request("/v1/auth/password", {
    edge: next.inception,
    operation_id: id,
  });
  assert.equal(opened.status, 202, JSON.stringify(opened.body));
  const notice = yield* nextEmail(world, "password-change");
  assert.equal(new URL(notice.url).searchParams.get("token"), null, "a notice, not a proof");
  return id;
}

/** Recover: the new edge asks, and confirms the emailed proof. */
function* recover(world: World, email: string, next: Device): Operation<string> {
  const id = crypto.randomUUID();
  const asked = yield* next.request("/v1/auth/recovery", {
    email,
    edge: next.inception,
    operation_id: id,
  });
  assert.equal(asked.status, 202, JSON.stringify(asked.body));
  const link = new URL((yield* nextEmail(world, "recovery")).url);
  assert.equal(link.searchParams.get("operation_id"), id);
  const confirmed = yield* next.request("/v1/auth/recovery/confirm", {
    token: link.searchParams.get("token"),
    edge: next.inception,
    operation_id: id,
  });
  assert.equal(confirmed.status, 202, JSON.stringify(confirmed.body));
  return id;
}

/**
 * Until the commit the old edge is the account's: its signed calls are served and custody
 * releases it the seed. Checked for a holder, whose rotation waits on the new edge.
 */
function* oldEdgeServed(account: Enrolled) {
  const read = yield* account.device.request("/v1/account");
  assert.equal(read.status, 200, "the old password works until the rotation commits");
  assert.equal(read.body.identity.head, account.head);
  assert.equal(yield* obtainSeed(account.device, yield* readPairing(account.device)), account.seed);
}

/**
 * Drive the opened rotation to its end (a holder's new edge authors it; a service-led account's agent
 * does) and check what it leaves: the new edge the root's edge, the old one refused everywhere,
 * and the new edge able to sign in as on a fresh device.
 */
function* finish(
  world: World,
  lead: AccountLead,
  account: Enrolled,
  next: Device,
  id: string,
) {
  const started = performance.now();
  if (lead === "edge") {
    yield* oldEdgeServed(account);
    yield* authorRotation(next);
  }
  const ended = yield* untilEnded(world, id);
  const ms = performance.now() - started;
  assert.equal(ended.status, "done", ended.reason ?? "");

  const pairing = yield* readPairing(next);
  assert.equal(pairing.rotation?.state, "done");
  assert.equal(pairing.members.find((m) => m.role === "edge")!.aid, next.edge.pre);
  const read = yield* next.request("/v1/account");
  assert.equal(read.status, 200);
  assert.equal(read.body.identity.head, ended.outcome!.rotation);

  // The old edge: every signed call, the pairing read, a password change and the seed.
  assert.equal((yield* account.device.request("/v1/account")).status, 401);
  assert.equal(
    (yield* account.device.request(`/v1/edges/${account.device.edge.pre}/pairing`)).status,
    401,
  );
  const again = yield* account.device.request("/v1/auth/password", {
    edge: validateEdgeEvidence(testEdge().wire).inceptionBase64,
    operation_id: crypto.randomUUID(),
  });
  assert.equal(again.status, 401);
  try {
    yield* obtainSeed(account.device, pairing);
    assert.fail("custody released the seed to a replaced edge");
  } catch (error) {
    assert.ok(error instanceof SeedRequestRefused && error.status === 403, String(error));
  }

  // The fresh-device path: the seed as the root's edge, the root adopted, the group mailbox.
  assert.equal(yield* obtainSeed(next, pairing), account.seed, "the seed did not change");
  const group = yield* adoptRoot(next, pairing);
  if (lead === "edge") yield* prepareHolder(world, next, group.pre, "", { learn: false });
  return ms;
}

for (const lead of ["edge", "service"] as const) {
  Deno.test({
    ...TEST,
    name: `${lead}-led: a password change, then a recovery, each rotate the root to the new edge`,
    fn: () =>
      run(function* () {
        const world = yield* openWorld();
        const account = yield* enroll(world, lead, EMAIL[lead]);
        const changed = yield* openDevice(world);
        const recovered = yield* openDevice(world);
        try {
          const change = yield* changePassword(world, account, changed);
          const changeMs = yield* finish(world, lead, account, changed, change);

          // Then a forgotten password: the edge the change made is the old one now.
          const after = {
            ...account,
            device: changed,
            head: (yield* rotation(world, change)).outcome!.rotation,
          };
          const recovery = yield* recover(world, EMAIL[lead], recovered);
          const recoveryMs = yield* finish(world, lead, after, recovered, recovery);
          console.log(
            `${lead}-led: password change ${changeMs.toFixed(0)} ms, recovery ${
              recoveryMs.toFixed(0)
            } ms (request to the new edge active)`,
          );
        } finally {
          yield* recovered.close();
          yield* changed.close();
          yield* account.device.close();
        }
      }),
  });
}

Deno.test({
  ...TEST,
  name: "an abandoned recovery leaves the account usable with the old password; a second " +
    "recovery completes",
  fn: () =>
    run(function* () {
      const world = yield* openWorld();
      const account = yield* enroll(world, "edge");
      const abandoned = yield* openDevice(world);
      const device = yield* openDevice(world);
      try {
        const first = yield* recover(world, EMAIL.edge, abandoned);
        // Custody names the rotation; the new edge never delivers it.
        yield* untilAsync(
          async () => !!(await run(() => readPairing(abandoned))).rotation?.expected,
          "custody to name the rotation",
        );
        yield* oldEdgeServed(account);
        // The proof that opened it expires on the roles' clock: custody gives up on the rotation.
        world.deadlines.advance(2 * 3_600_000);
        const failed = yield* untilEnded(world, first);
        world.deadlines.advance(-2 * 3_600_000);
        assert.equal(failed.status, "failed");
        assert.match(failed.reason!, /deadline .* passed/);
        yield* oldEdgeServed(account);
        assert.equal((yield* abandoned.request("/v1/account")).status, 401);

        const second = yield* recover(world, EMAIL.edge, device);
        yield* finish(world, "edge", account, device, second);
      } finally {
        yield* device.close();
        yield* abandoned.close();
        yield* account.device.close();
      }
    }),
});
