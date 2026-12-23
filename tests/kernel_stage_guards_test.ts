/**
 * The guards of the ServiceAgent's stages around a root event that is pending: the head of
 * `rootWrites` writes only when no pending root event is another's, and an item whose anchor may
 * still take effect is held open, reporting itself settled, rather than failed. A pending root
 * event does not last for a service-led account (its service signer alone satisfies the root's
 * threshold), so the keystore is a fake that holds one on purpose; everything else is real.
 */
import { strict as assert } from "node:assert";
import { call, run } from "effection";
import type { SerderACDC } from "cesr";
import type { Hab } from "keri-ts/runtime";
import { anchorPending, anchorStep } from "../src/kernel/stages/anchor.ts";
import { attempt, report } from "../src/kernel/stages/service-network.ts";
import { rootTurn } from "../src/kernel/stages/root-turn.ts";
import { type Net, workOf } from "../src/kernel/stages/work.ts";
import type { InboxItem } from "../src/core/ports/inbox.ts";
import { viewIn, writeIn } from "./ports/harness.ts";
import { MemoryRoleDatabase } from "./support/memory/database.ts";
import { steppedClock } from "./support/watched.ts";

const ROOT = "E" + "r".repeat(43);
const ACCOUNT = "aaaaaaaa-0000-4000-8000-000000000001";

const REGISTRY = "E" + "g".repeat(43);
const INCEPTION = "E" + "e".repeat(43);

/** The pending root event of a fake keystore: its digest and what it is. */
interface Pending {
  said: string | null;
  ilk: string;
  seals: { d: string }[];
}

/** A keystore whose root has a pending event at its next sequence number while `pending.said`. */
function* fakeNet(roleDb: MemoryRoleDatabase, clock: ReturnType<typeof steppedClock>) {
  const pending: Pending = { said: "E" + "p".repeat(43), ilk: "rot", seals: [] };
  const net = {
    agent: { account: ACCOUNT },
    lane: {
      acdc: {
        registryByName: () => ({ regk: REGISTRY }),
        store: { event: () => ({ said: INCEPTION }) },
      },
      hby: {
        db: {
          getKever: () => ({ sn: 0 }),
          pses: { getLast: () => pending.said },
          getEvtSerder: () => ({ ilk: pending.ilk, seals: pending.seals }),
        },
      },
      runtime: { counselor: { status: () => ({ state: "pending" }) } },
    },
    db: roleDb,
    clock,
    registry: { registrar: "", observer: "" },
    rootTurn: yield* rootTurn(),
    inFlight: new Set<string>(),
  } as unknown as Net;
  return { net, pending };
}

/** An open inbox item for a new issuance whose deadline is `at`. */
function* itemOf(db: MemoryRoleDatabase, at: Date) {
  const item: InboxItem = {
    operation: crypto.randomUUID(),
    kind: "issue",
    account: ACCOUNT,
    tenant: "default",
    payload: { root: ROOT },
    deadline: at,
    seq: 0,
    endedAt: null,
  };
  yield* writeIn(db, (s) => call(() => s.inbox.accept(item)));
  return item;
}

const event = { said: INCEPTION } as SerderACDC;
const hab = { pre: ROOT } as Hab;

Deno.test("the head of rootWrites waits while a root event it did not propose is pending", async () => {
  await run(function* () {
    const clock = steppedClock();
    const db = new MemoryRoleDatabase();
    const { net, pending } = yield* fakeNet(db, clock);
    const work = workOf(yield* itemOf(db, new Date(clock.now().getTime() + 60_000)));
    const logged0: string[] = [];
    const original0 = console.error;
    console.error = (...args: unknown[]) => void logged0.push(args.join(" "));
    try {
      yield* anchorStep(net, work, hab, event);
    } finally {
      console.error = original0;
    }
    assert.equal(logged0.length, 1);
    assert.match(logged0[0], /waits behind a pending root rot event E/);
    work.step = null;

    // Another's event is pending at the next sequence number: nothing is proposed, and the item
    // says so.
    assert.equal(yield* anchorStep(net, work, hab, event), "wait");
    assert.equal(work.step, "rootEventPending");
    assert.equal(work.anchoring, undefined);
    assert.equal(anchorPending(net, work), false, "a foreign pending event is not this item's");

    // It says once which event it waits behind, however often it looks.
    const logged: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => void logged.push(args.join(" "));
    try {
      yield* anchorStep(net, work, hab, event);
      yield* anchorStep(net, work, hab, event);
    } finally {
      console.error = original;
    }
    assert.deepEqual(logged, [], "already said on the first look");

    // An interaction event sealing this item's own TEL event is its own.
    pending.ilk = "ixn";
    pending.seals = [{ d: INCEPTION }];
    assert.equal(anchorPending(net, work), true);
    pending.said = null;
    assert.equal(anchorPending(net, work), false);
  });
});

Deno.test("an item past its deadline with an anchor that may take effect stays open and settled, and fails once none is pending", async () => {
  await run(function* () {
    const clock = steppedClock();
    const db = new MemoryRoleDatabase();
    const { net, pending } = yield* fakeNet(db, clock);
    const item = yield* itemOf(db, new Date(clock.now().getTime() + 60_000));
    const work = workOf(item);
    // The pending root event is an interaction event sealing this item's own inception.
    pending.ilk = "ixn";
    pending.seals = [{ d: INCEPTION }];
    clock.advance(120_000);

    const held = yield* attempt(
      net,
      work,
      (function* () {
        return "next" as const;
      })(),
    );
    assert.equal(held, "wait");
    assert.equal(work.heldPending, true);
    assert.equal(work.step, "anchorPending");
    assert.match(work.lastError!, /Gave up: the deadline/);
    yield* report(net, work);
    const reported = yield* viewIn(db, (q) => call(() => q.reports.get(item.operation)));
    assert.equal(reported?.terminal, false, "no terminal report while it may take effect");
    assert.deepEqual(reported?.body, {
      type: "progress",
      tenant: "default",
      step: "anchorPending",
      lastError: work.lastError,
      settled: true,
    });
    const open = yield* viewIn(db, (q) => call(() => q.inbox.get(item.operation)));
    assert.equal(open?.endedAt, null);

    // The pending event is cleared: nothing can take effect, and the item ends failed.
    pending.said = null;
    const ended = yield* attempt(
      net,
      work,
      (function* () {
        return "next" as const;
      })(),
    );
    assert.equal(ended, "gone");
    const final = yield* viewIn(db, (q) => call(() => q.reports.get(item.operation)));
    assert.deepEqual(
      [final?.terminal, (final?.body as { status?: string }).status],
      [true, "failed"],
    );
    const gone = yield* viewIn(db, (q) => call(() => q.inbox.get(item.operation)));
    assert.ok(gone?.endedAt);
  });
});

Deno.test("an item parked behind another's pending root event fails cleanly at its deadline", async () => {
  await run(function* () {
    const clock = steppedClock();
    const db = new MemoryRoleDatabase();
    const { net } = yield* fakeNet(db, clock); // a rotation awaiting custody's countersignature
    const item = yield* itemOf(db, new Date(clock.now().getTime() + 60_000));
    const work = workOf(item);
    clock.advance(120_000);

    const ended = yield* attempt(
      net,
      work,
      (function* () {
        return "next" as const;
      })(),
    );
    assert.equal(ended, "gone", "the account's open operation ends, so it can rotate again");
    assert.equal(work.heldPending, undefined);
    const gone = yield* viewIn(db, (q) => call(() => q.inbox.get(item.operation)));
    assert.ok(gone?.endedAt);
  });
});
