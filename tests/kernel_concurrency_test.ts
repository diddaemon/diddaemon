/**
 * KEL ordering under concurrency, end to end. Two issuances of one service-led account opened at
 * once each anchor their registry's inception in the account's root KEL. (The credential's own
 * issuance event is anchored later by keri-ts's issuance operation, once the holder consents; the
 * stages only follow it, so the race stops at the Grant.) The account's Agent takes both from its
 * inbox, and its `rootWrites` stage is strictly head-of-line: the second issuance's anchor waits
 * until the first one's is accepted, so the root's new events are one chain: distinct consecutive
 * sequence numbers, each authored on the one before it once that one was accepted, each anchoring
 * the inception of a different registry in the order the issuances were accepted, and no stage
 * thrown on the way (keri-ts throws `ValidationError` when a second authoring run meets a pending
 * anchor that does not seal its own event).
 */
import { strict as assert } from "node:assert";
import { call, type Operation, run } from "effection";
import { stub } from "@std/testing/mock";
import type { SerderKERI } from "cesr";
import { credentialDeadline, type IssuePayload } from "../src/kernel/operations.ts";
import { ADDRESS, ADDRESS_ATTRIBUTES } from "./helpers/schemas.ts";
import { writing } from "./helpers/unit-of-work.ts";
import {
  discovered,
  enroll,
  openWorld,
  prepareHolder,
  untilAsync,
  withAgent,
  type World,
} from "./helpers/kernel.ts";
import { openOperation } from "../src/core/app/open-operation.ts";

/** One TEL event a root KEL event anchors: its registry and whether it is the inception. */
interface Anchored {
  registry: string;
  event: "vcp" | "iss";
}

/** What a race of two issuances left: the root's new events and what each anchors. */
interface Race {
  /** The root's events after `before`, in sequence. */
  events: SerderKERI[];
  before: SerderKERI;
  anchored: Anchored[][];
  /** Each issuance's registry. */
  registries: string[];
  /** Every kernel throw or failure logged while the issuances ran. */
  failures: string[];
}

/** The issuance operations of `account` with what their stages reported. */
function* issuances(world: World, account: string) {
  return yield* call(() =>
    world.sql<
      {
        id: string;
        status: string;
        outcome: { registry?: string; credential?: string; grant?: string } | null;
      }[]
    >`
      SELECT id, status, outcome FROM operations
      WHERE kind='issue' AND account_id=${account} ORDER BY created_at`
  );
}

/** The registry event each seal of a root KEL event anchors, from the issuances' own records. */
function anchoredBy(
  event: SerderKERI,
  issued: { registry?: string; credential?: string }[],
): Anchored[] {
  const seals = (event.ked?.a ?? []) as { i: string }[];
  return seals.map(({ i }) => {
    const inception = issued.find((r) => r.registry === i);
    if (inception) return { registry: i, event: "vcp" };
    const issuance = issued.find((r) => r.credential === i);
    assert.ok(issuance, `the root's event ${event.sn} anchors ${i}, no issuance's event`);
    return { registry: issuance.registry!, event: "iss" };
  });
}

/** Wait until every issuance of `account` has made its Grant, past its anchor; a failure ends it. */
function* pastKelSteps(world: World, account: string, count: number) {
  yield* untilAsync(
    async () => {
      const rows = await run(() => issuances(world, account));
      const failed = rows.find((row) => row.status === "failed");
      if (failed) throw new Error(`issuance ${failed.id} failed`);
      const granted = (row: (typeof rows)[number]) => !!row.outcome?.grant;
      return rows.length === count && rows.every(granted);
    },
    `${count} issuances past their KEL steps`,
    240_000,
  );
}

/**
 * Open two issuances of one service-led account at once and let its stages run them to their Grant,
 * past their anchor. One issuance through the route first gives the payload the route
 * builds; the two racing ones copy it with their own issuance time and are committed in one Unit
 * of Work, so the gateway's delivery stage hands both to the agent role in one pass.
 * Returns the root's events authored by the two and what each anchors, and every kernel
 * failure logged meanwhile.
 */
function* raceTwoIssuances(world: World): Operation<Race> {
  const serviceAccount = yield* enroll(world, "service");
  const holderAccount = yield* enroll(world, "edge");
  const account = serviceAccount.account;
  const failures: string[] = [];
  try {
    yield* prepareHolder(world, holderAccount.device, holderAccount.group, serviceAccount.group);
    const first = yield* serviceAccount.device.request("/v1/issuer/credentials", {
      schema: ADDRESS,
      recipient: yield* discovered(serviceAccount.device, "holder@example.test"),
      attributes: ADDRESS_ATTRIBUTES,
    });
    assert.equal(first.status, 202, JSON.stringify(first.body));
    yield* pastKelSteps(world, account, 1);
    const [{ payload }] = yield* call(() =>
      world.sql<{ payload: IssuePayload }[]>`SELECT payload FROM operations
        WHERE kind='issue' AND account_id=${account}`
    );
    const before = yield* withAgent(world, account, function* (agent) {
      const kever = agent.hby.db.getKever(serviceAccount.group)!;
      return agent.hby.db.getEvtSerder(serviceAccount.group, kever.said)!;
    });
    const logged = stub(console, "error", (...args: unknown[]) => {
      const line = args.map(String).join(" ");
      if (/threw| failed:/.test(line)) failures.push(line);
    });
    try {
      yield* writing(world.sql, async (s) => {
        for (const offset of [1, 2]) {
          const dt = new Date(Date.parse(payload.dt) + offset * 1000).toISOString();
          const deadline = credentialDeadline(new Date());
          await openOperation(s, { kind: "issue", account, payload: { ...payload, dt }, deadline });
        }
      });
      yield* pastKelSteps(world, account, 3);
    } finally {
      logged.restore();
    }
    const issued = (yield* issuances(world, account)).slice(1).map((row) => row.outcome!);
    const events = yield* withAgent(world, account, function* (agent) {
      return [...agent.hby.db.getEvtPreIter(serviceAccount.group, Number(before.sn) + 1)];
    });
    return {
      events,
      before,
      anchored: events.map((event) => anchoredBy(event, issued)),
      registries: issued.map((result) => result.registry!),
      failures,
    };
  } finally {
    yield* holderAccount.device.close();
    yield* serviceAccount.device.close();
  }
}

/** The race's outcome is one chain of the registry anchors, with no flow thrown. */
function assertOneChain(outcome: Race) {
  const { events, before, anchored, registries, failures } = outcome;
  assert.deepEqual(failures, [], "no kernel stage threw");
  assert.equal(new Set(registries).size, 2, "each issuance has its own registry");
  assert.deepEqual(
    events.map((event) => Number(event.sn)),
    [1, 2].map((n) => Number(before.sn) + n),
    "two new events at distinct, consecutive sequence numbers",
  );
  events.forEach((event, at) => {
    const prior = at === 0 ? before : events[at - 1];
    assert.equal(event.ked?.p, prior.said, `event ${event.sn} was authored on the accepted head`);
    assert.equal(anchored[at].length, 1, `event ${event.sn} anchors one registry event`);
  });
  const flat = anchored.flat();
  assert.deepEqual(
    flat.map((a) => a.event),
    ["vcp", "vcp"],
    "each event anchors a registry's inception",
  );
  assert.deepEqual(
    flat.map((a) => a.registry),
    registries,
    "each event anchors a different registry, in the order the issuances were accepted",
  );
}

Deno.test({
  name: "two issuances of one service-led account author one chain of root KEL events",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld();
      assertOneChain(yield* raceTwoIssuances(world));
    });
  },
});
