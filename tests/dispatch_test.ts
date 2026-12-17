/**
 * Dispatch: the gateway's delivery stage and a role's intake, on the memory engines. A
 * `WatchedDatabase` stands where a network call would be, so a send that held a Unit of Work
 * open fails the test.
 */
import { strict as assert } from "node:assert";
import { call, type Operation, run, scoped, sleep, spawn, withResolvers } from "effection";
import { InProcessRoleDispatch } from "../src/adapters/in-process/role-dispatch.ts";
import { runDeliveries, sendDue } from "../src/core/app/dispatch.ts";
import { connection } from "../src/core/flow/connection.ts";
import type { DeliveryRole } from "../src/core/ports/deliveries.ts";
import {
  type DispatchRequest,
  type RoleDispatch,
  RoleRefused,
} from "../src/core/ports/role-dispatch.ts";
import type { RoleDatabase } from "../src/core/ports/role-stores.ts";
import { commit, unitOfWork } from "../src/core/ports/unit-of-work.ts";
import type { GatewayDatabase } from "../src/core/ports/gateway-stores.ts";
import { viewIn, writeIn } from "./ports/harness.ts";
import { MemoryDatabase, MemoryRoleDatabase } from "./support/memory/database.ts";
import { steppedClock, WatchedDatabase } from "./support/watched.ts";
import {
  type AccountRef,
  DispatchRefused,
  parseRequest,
  RoleIntake,
} from "../src/core/app/role-intake.ts";

const ACCOUNT = "aaaaaaaa-0000-4000-8000-000000000001";
const DEADLINE = "2030-01-01T01:00:00.000Z";

/** The request of a new operation of `account`. */
function request(account = ACCOUNT, kind: DispatchRequest["kind"] = "issue"): DispatchRequest {
  return {
    operation: crypto.randomUUID(),
    kind,
    tenant: "default",
    account,
    deadline: DEADLINE,
    payload: { schema: "E" + "s".repeat(43) },
  };
}

/** Write the delivery of `req` to the agent role, due `at`. */
function owe(
  db: GatewayDatabase,
  req: DispatchRequest,
  at: Date,
  role: DeliveryRole = "agent",
) {
  return writeIn(
    db,
    (s) =>
      call(() =>
        s.deliveries.enqueue({ operation: req.operation, role, body: req, notBefore: at })
      ),
  );
}

/** A dispatch that records the Units of Work open at each send and answers by `answer`. */
function stub(open: () => number, answer: (request: DispatchRequest) => Error | undefined) {
  const sent: { operation: string; open: number }[] = [];
  const dispatch: RoleDispatch = {
    // deno-lint-ignore require-yield
    *send(_role: DeliveryRole, req: DispatchRequest) {
      sent.push({ operation: req.operation, open: open() });
      const failure = answer(req);
      if (failure) throw failure;
    },
  };
  return { dispatch, sent };
}

Deno.test("a delivery is sent with no Unit of Work open and deleted once the role takes it", async () => {
  await run(function* () {
    const clock = steppedClock();
    const db = new WatchedDatabase(new MemoryDatabase());
    const { dispatch, sent } = stub(() => db.open, () => undefined);
    // The watcher counts: one Unit of Work open reads 1.
    yield* scoped(function* () {
      yield* unitOfWork(db);
      assert.equal(db.open, 1);
    });
    assert.equal(db.open, 0);
    const [first, second] = [request(), request()];
    for (const req of [first, second]) yield* owe(db, req, clock.now());

    assert.equal(yield* sendDue({ db, clock, dispatch }), 2);

    assert.deepEqual(sent.map((s) => s.operation), [first.operation, second.operation]);
    assert.deepEqual(sent.map((s) => s.open), [0, 0], "no Unit of Work or view at a send");
    const left = yield* viewIn(db, (q) => call(() => q.deliveries.of(first.operation)));
    assert.deepEqual(left, [], "the accepted delivery is gone");
  });
});

Deno.test("two accounts' custody deliveries are sent one at a time in seq order", async () => {
  await run(function* () {
    const clock = steppedClock();
    const db = new MemoryDatabase();
    const { dispatch, sent } = stub(() => 0, () => undefined);
    const [first, second] = [
      request(ACCOUNT),
      request("bbbbbbbb-0000-4000-8000-000000000002"),
    ];
    yield* owe(db, first, clock.now(), "custody");
    yield* owe(db, second, clock.now(), "custody");

    assert.equal(yield* sendDue({ db, clock, dispatch }), 2);
    assert.deepEqual(sent.map((s) => s.operation), [first.operation, second.operation]);
  });
});

Deno.test("a role's 4xx refusal backs off that row alone, and a 5xx holds back the rest", async () => {
  await run(function* () {
    const clock = steppedClock();
    const db = new MemoryDatabase();
    const [refusedReq, behind] = [request(), request()];
    const refusing: RoleDispatch = {
      // deno-lint-ignore require-yield
      *send(_role, req) {
        if (req.operation === refusedReq.operation) throw new RoleRefused("HTTP 400");
      },
    };
    yield* owe(db, refusedReq, clock.now());
    yield* owe(db, behind, clock.now());
    assert.equal(yield* sendDue({ db, clock, dispatch: refusing }), 1, "the later row went");
    const [kept] = yield* viewIn(db, (q) => call(() => q.deliveries.of(refusedReq.operation)));
    assert.equal(kept.attempts, 1);
    assert.deepEqual(yield* viewIn(db, (q) => call(() => q.deliveries.of(behind.operation))), []);

    // A role that is down (no 4xx) keeps every row behind the failed one, unsent.
    const [first, second] = [request(), request()];
    const { dispatch, sent } = stub(() => 0, () => new Error("HTTP 503"));
    yield* owe(db, first, clock.now());
    yield* owe(db, second, clock.now());
    assert.equal(yield* sendDue({ db, clock, dispatch }), 0);
    assert.deepEqual(sent.map((s) => s.operation), [first.operation]);
  });
});

Deno.test("a failed send keeps its row behind the due ones and is sent again once due", async () => {
  await run(function* () {
    const clock = steppedClock();
    const db = new MemoryDatabase();
    let down = true;
    const [stuck, other] = [request(), request()];
    const { dispatch, sent } = stub(
      () => 0,
      (req) =>
        down && req.operation === stuck.operation ? new Error("the role is down") : undefined,
    );
    // Different targets: the one that is down does not hold the other back.
    yield* owe(db, stuck, clock.now());
    yield* owe(db, other, clock.now(), "registry");

    assert.equal(yield* sendDue({ db, clock, dispatch }), 1, "the other one went");
    const [row] = yield* viewIn(db, (q) => call(() => q.deliveries.of(stuck.operation)));
    assert.equal(row.attempts, 1);
    assert.equal(row.lastError, "the role is down");
    assert.ok(row.notBefore > clock.now(), "it waits");

    // Not due: nothing is sent, and nothing is dropped however often a pass runs.
    sent.length = 0;
    assert.equal(yield* sendDue({ db, clock, dispatch }), 0);
    assert.deepEqual(sent, []);

    clock.advance(40_000);
    assert.equal(yield* sendDue({ db, clock, dispatch }), 0, "still down");
    const [again] = yield* viewIn(db, (q) => call(() => q.deliveries.of(stuck.operation)));
    assert.equal(again.attempts, 2);
    assert.ok(
      again.notBefore.getTime() - clock.now().getTime() <= 30_000,
      "the wait is capped",
    );

    down = false;
    clock.advance(40_000);
    assert.equal(yield* sendDue({ db, clock, dispatch }), 1);
    assert.deepEqual(yield* viewIn(db, (q) => call(() => q.deliveries.of(stuck.operation))), []);
  });
});

/** A role's intake over `roleDb` and the feed it puts accounts on. */
function intakeOver(roleDb: RoleDatabase) {
  const feed = connection<AccountRef>(8);
  return { intake: new RoleIntake({ role: "agent", db: roleDb, feed: feed.outlet }), feed };
}

/** The open inbox items of `roleDb`. */
const openItems = (roleDb: RoleDatabase) => viewIn(roleDb, (q) => call(() => q.inbox.open()));

Deno.test("a request is one inbox item however often it is delivered, across restarts too", async () => {
  await run(function* () {
    const roleDb = new MemoryRoleDatabase();
    const req = request();
    const first = intakeOver(roleDb);
    yield* first.intake.accept(req);
    assert.deepEqual(yield* first.feed.inlet.receive(), {
      tenant: "default",
      account: ACCOUNT,
      creates: false,
    });

    // A repeat before and after a restart of the role (a new intake, its nonce memory gone).
    yield* first.intake.accept(req);
    const restarted = intakeOver(roleDb);
    yield* restarted.intake.accept(req);

    const items = yield* openItems(roleDb);
    assert.equal(items.length, 1);
    assert.equal(items[0].operation, req.operation);
    // Each repeat still puts the account on the feed, so a crash before the first feed is healed.
    assert.deepEqual(yield* first.feed.inlet.receive(), {
      tenant: "default",
      account: ACCOUNT,
      creates: false,
    });
    assert.deepEqual(yield* restarted.feed.inlet.receive(), {
      tenant: "default",
      account: ACCOUNT,
      creates: false,
    });
  });
});

Deno.test("a request delivered after its item ended is not accepted again", async () => {
  await run(function* () {
    const roleDb = new MemoryRoleDatabase();
    const { intake } = intakeOver(roleDb);
    const req = request();
    yield* intake.accept(req);
    yield* scoped(function* () {
      const s = yield* unitOfWork(roleDb);
      yield* call(() => s.inbox.end(req.operation, new Date()));
      yield* commit(s);
    });
    yield* intake.accept(req);
    assert.deepEqual(yield* openItems(roleDb), [], "the tombstone holds the key");
  });
});

Deno.test("a role refuses a kind it does not take, whatever the account", async () => {
  await run(function* () {
    const roleDb = new MemoryRoleDatabase();
    const { intake } = intakeOver(roleDb);
    yield* refused(intake.accept(request(ACCOUNT, "bogus" as DispatchRequest["kind"])));
    const custody = new RoleIntake({
      role: "custody",
      db: roleDb,
      feed: connection<AccountRef>(8).outlet,
    });
    // Custody takes no credential kinds, so every account is refused for its kind alone: no account
    // is refused for where it is.
    for (const account of [ACCOUNT, crypto.randomUUID(), crypto.randomUUID()]) {
      const refusal = yield* refused(custody.accept(request(account, "issue")));
      assert.match(refusal.message, /takes no issue request/);
    }
    assert.deepEqual(yield* openItems(roleDb), []);
  });
});

function* refused(operation: Operation<unknown>): Operation<DispatchRefused> {
  try {
    yield* operation;
  } catch (error) {
    assert.ok(error instanceof DispatchRefused, String(error));
    return error;
  }
  throw new Error("expected a refusal");
}

Deno.test("a request that is not exactly a dispatch is refused", () => {
  const good = request();
  const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
  assert.deepEqual(parseRequest(bytes(good)), good);
  const bad: unknown[] = [
    "not an object",
    { ...good, extra: 1 },
    { ...good, operation: "not-a-uuid" },
    { ...good, account: good.account.toUpperCase() },
    { ...good, tenant: "" },
    { ...good, tenant: "../acme" },
    { ...good, tenant: "Acme" },
    { ...good, deadline: "tomorrow" },
    { ...good, payload: null },
    { ...good, payload: "text" },
  ];
  for (const value of bad) assert.throws(() => parseRequest(bytes(value)), DispatchRefused);
  assert.throws(() => parseRequest(new TextEncoder().encode("{")), DispatchRefused);
  const { payload: _payload, ...missing } = good;
  assert.throws(() => parseRequest(bytes(missing)), DispatchRefused);
});

Deno.test("a request accepted whose delivery row survived is sent again and held by the inbox key", async () => {
  await run(function* () {
    const clock = steppedClock();
    const gateway = new MemoryDatabase();
    const roleDb = new MemoryRoleDatabase();
    const { intake } = intakeOver(roleDb);
    const dispatch = new InProcessRoleDispatch({ agent: intake, custody: intake });
    const req = request();
    yield* owe(gateway, req, clock.now());

    // The role took it, and the gateway crashed before it deleted the row: the row is sent again.
    yield* intake.accept(req);
    assert.equal(yield* sendDue({ db: gateway, clock, dispatch }), 1);

    assert.equal((yield* openItems(roleDb)).length, 1, "one item, not two");
    assert.deepEqual(yield* viewIn(gateway, (q) => call(() => q.deliveries.of(req.operation))), []);
  });
});

Deno.test("after a target fails, its remaining rows back off without a send", async () => {
  await run(function* () {
    const clock = steppedClock();
    const db = new MemoryDatabase();
    const { dispatch, sent } = stub(() => 0, () => new Error("the role is down"));
    const rows = [request(), request(), request()];
    for (const req of rows) yield* owe(db, req, clock.now());

    assert.equal(yield* sendDue({ db, clock, dispatch }), 0);

    assert.equal(sent.length, 1, "one attempt, not three");
    for (const req of rows) {
      const [row] = yield* viewIn(db, (q) => call(() => q.deliveries.of(req.operation)));
      assert.equal(row.attempts, 1);
      assert.ok(row.notBefore > clock.now());
    }
  });
});

Deno.test("a target that never answers does not delay delivery to a healthy one", async () => {
  await run(function* () {
    const db = new MemoryDatabase();
    const hung = withResolvers<void>();
    const healthy = withResolvers<void>();
    const blackholed = request(), fine = request();
    const dispatch: RoleDispatch = {
      *send(role, req) {
        if (role === "registry") return yield* hung.operation;
        assert.equal(req.operation, fine.operation);
        healthy.resolve();
      },
    };
    yield* owe(db, blackholed, new Date(0), "registry");
    yield* owe(db, fine, new Date(0));

    yield* scoped(function* () {
      yield* spawn(() => runDeliveries({ db, clock: { now: () => new Date() }, dispatch }, 5));
      yield* healthy.operation;
      // The healthy delivery's row is deleted right after its send returns.
      let left: unknown[] = [1];
      for (let turn = 0; left.length > 0 && turn < 1000; turn++) {
        yield* sleep(0);
        left = yield* viewIn(db, (q) => call(() => q.deliveries.of(fine.operation)));
      }
      assert.deepEqual(left, []);
      assert.equal(
        (yield* viewIn(db, (q) => call(() => q.deliveries.of(blackholed.operation)))).length,
        1,
      );
    });
  });
});

Deno.test("an enrollment's request makes its account's Agent: the feed says so", async () => {
  await run(function* () {
    for (const role of ["agent", "custody"] as const) {
      const roleDb = new MemoryRoleDatabase();
      const feed = connection<AccountRef>(8);
      const intake = new RoleIntake({ role, db: roleDb, feed: feed.outlet });
      yield* intake.accept(request(ACCOUNT, "enroll"));
      assert.deepEqual(yield* feed.inlet.receive(), {
        tenant: "default",
        account: ACCOUNT,
        creates: true,
      });
      assert.equal((yield* openItems(roleDb)).length, 1);
    }
  });
});
