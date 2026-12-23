/**
 * An offer or a request that reaches its own exchange deadline ends with the expired reason, whatever
 * the stage did at that moment. At the deadline keri-ts may refuse the agent's own message with
 * KRAM's lifetime reason before it reads the exchange `expired`, or still read it live for one more
 * look; neither may end the operation with another reason, since callers recognise expiry by it.
 * The keystore is a fake that reads nothing; the deadline is the one keri-ts reported for the
 * exchange, as `report` records it.
 */
import { strict as assert } from "node:assert";
import { call, type Operation, run } from "effection";
import { KramRefusedError } from "keri-ts/runtime";
import { attempt } from "../src/kernel/stages/service-network.ts";
import { type Net, type Work, workOf } from "../src/kernel/stages/work.ts";
import { REQUEST_EXPIRED } from "../src/kernel/operations.ts";
import type { InboxItem } from "../src/core/ports/inbox.ts";
import { viewIn, writeIn } from "./ports/harness.ts";
import { MemoryRoleDatabase } from "./support/memory/database.ts";
import { steppedClock } from "./support/watched.ts";

const ROOT = "E" + "r".repeat(43);
const ACCOUNT = "aaaaaaaa-0000-4000-8000-000000000002";
const EXCHANGE = "E" + "x".repeat(43);

/** A keystore that holds nothing: no registry, no root, no pending root event. */
function fakeNet(db: MemoryRoleDatabase, clock: ReturnType<typeof steppedClock>): Net {
  return {
    agent: { account: ACCOUNT },
    lane: {
      acdc: { registryByName: () => undefined },
      hby: { habs: new Map(), db: { getKever: () => undefined } },
    },
    db,
    clock,
    registry: { registrar: "", observer: "" },
    inFlight: new Set<string>(),
  } as unknown as Net;
}

/**
 * An open item of `kind` whose exchange keri-ts opened with the deadline `at`, as the stages hold
 * it once the Grant or the Apply is out.
 */
function* openExchange(db: MemoryRoleDatabase, kind: "issue" | "request", at: Date) {
  const item: InboxItem = {
    operation: crypto.randomUUID(),
    kind,
    account: ACCOUNT,
    tenant: "default",
    payload: { root: ROOT },
    deadline: new Date(at.getTime() - 60_000),
    seq: 0,
    endedAt: null,
  };
  yield* writeIn(db, (s) => call(() => s.inbox.accept(item)));
  const work = workOf(item);
  if (kind === "issue") {
    work.grant = EXCHANGE;
    work.awaited = "holder_key_exchange"; // as the last look at the live exchange noted it
  }
  if (kind === "request") work.apply = EXCHANGE;
  work.deadline = work.exchangeDeadline = at;
  return work;
}

/** A step that throws what keri-ts throws for the agent's own message past its lifetime. */
// deno-lint-ignore require-yield
function* refusedByKram(at: Date): Operation<"wait"> {
  throw new KramRefusedError(EXCHANGE, {
    kind: "drop",
    reason: "lifetime",
    deadline: at.toISOString(),
  });
}

// deno-lint-ignore require-yield
function* stillLive(): Operation<"wait"> {
  return "wait";
}

/** The item ended, failed, with `reason`; its report as the gateway reads it. */
function* endedWith(db: MemoryRoleDatabase, work: Work, reason: string) {
  const report = yield* viewIn(db, (q) => call(() => q.reports.get(work.item.operation)));
  assert.equal(report?.terminal, true, JSON.stringify(report));
  const body = report!.body as {
    status: string;
    reason: string;
    step?: string;
    outcome?: { expired_phase?: string };
  };
  assert.equal(body.status, "failed");
  assert.equal(body.reason, reason);
  return body;
}

for (const kind of ["issue", "request"] as const) {
  const reason = kind === "issue"
    ? "Issuance expired: the Grant's exchange deadline passed while it was waiting for the holder's " +
      "key exchange reply"
    : REQUEST_EXPIRED;
  for (
    const [what, step] of [["is refused by KRAM", refusedByKram], [
      "reads live",
      stillLive,
    ]] as const
  ) {
    Deno.test(`${kind}: an exchange whose stage ${what} at its deadline ends expired`, async () => {
      await run(function* () {
        const clock = steppedClock();
        const db = new MemoryRoleDatabase();
        const net = fakeNet(db, clock);
        const at = new Date(clock.now().getTime() + 60_000);
        const work = yield* openExchange(db, kind, at);
        clock.advance(60_000);
        assert.equal(yield* attempt(net, work, step(at)), "gone");
        const body = yield* endedWith(db, work, reason);
        if (kind === "issue") {
          assert.equal(body.step, "expired");
          assert.equal(body.outcome?.expired_phase, "holder_key_exchange");
        }
      });
    });
  }
}

Deno.test("an issuance past an operation deadline keri-ts never reported says it gave up", async () => {
  await run(function* () {
    const clock = steppedClock();
    const db = new MemoryRoleDatabase();
    const net = fakeNet(db, clock);
    const work = yield* openExchange(db, "issue", new Date(clock.now().getTime() + 60_000));
    work.exchangeDeadline = undefined;
    clock.advance(60_000);
    const failed = new Error("The holder is not reachable yet");
    assert.equal(
      yield* attempt(
        net,
        work,
        (function* (): Operation<"wait"> {
          throw failed;
        })(),
      ),
      "gone",
    );
    const report = yield* viewIn(db, (q) => call(() => q.reports.get(work.item.operation)));
    assert.match((report!.body as { reason: string }).reason, /^Gave up: the deadline .* passed/);
  });
});
