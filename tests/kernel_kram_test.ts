/**
 * A service-led account's credential exchanges live exactly as long as KRAM says, end to end: the roles,
 * the app, a test database and a device standing in for the browser wallet (tests/helpers/
 * kernel.ts), with the whole process's wall clock moved by hand (`useShiftedTime`) so minutes of
 * protocol time pass at once and every party sees them pass together.
 *
 * An issuance's deadline is its Grant's date plus the agent's exchange lifetime; a verifier's
 * request's is its Apply's date plus the same. Each operation stays open until that moment and fails
 * then, with keri-ts's reason, in the API read. A holder answering before it is heard. The device
 * runs KRAM as the browser wallet does, with the exchange lifetime `/v1/config` publishes, and the
 * client's listings and answers run over it (`deviceSession`): an offer and a request leave the
 * lists at the moment the service-led account's agent stops listening, and an answer after it is refused
 * at once with KRAM's reason (`lifetime`, which tests/kram_test.ts shows a receiver refusing such
 * an answer with). Custody's agents, which run no workers, apply KRAM to each delivery too.
 */
import { strict as assert } from "node:assert";
import { type SerderKERI, Vrsn_2_0 } from "cesr";
import { call, type Operation, run, scoped, sleep } from "effection";
import { Wallet } from "@keri-ts/wallet";
import { createWalletBaser } from "@keri-ts/wallet/lmdb";
import {
  answerUnblind,
  approveGroupIssuanceExchange,
  exchange,
  issuanceStatus,
  pendingApplies,
  pendingGroupGrants,
  posterDelivery,
  presentationStatus,
  proposeGroupAdmit,
  proposeGroupNegotiation,
  proposeGroupPresentation,
  Receiptor,
  timestampMicros,
  waitForGroupIpex,
} from "keri-ts/runtime";
import {
  acceptCredential,
  ExchangeExpiredError,
  type HeldCredential,
  listOffers,
  listRequests,
  presentCredential,
} from "../src/client/credentials.ts";
import type { Session } from "../src/client/session.ts";
import { SERVER_KRAM } from "../src/keri/kram.ts";
import { ADDRESS } from "./helpers/schemas.ts";
import { useShiftedTime } from "./fixtures/time.ts";
import {
  discovered,
  enroll,
  openWorld,
  pendingGrants,
  prepareHolder,
  until,
  withAgent,
  type World,
} from "./helpers/kernel.ts";

// deno-lint-ignore no-explicit-any
type Reply = { status: number; body: any };

const TEST = { sanitizeOps: false, sanitizeResources: false };
const ATTRIBUTES = {
  name: "Alex Holder",
  mailingAddress: {
    streetAddress: "123 Main St",
    addressLocality: "Springfield",
    addressRegion: "EX",
    postalCode: "00101",
  },
};

/** keri-ts's deadline text as epoch milliseconds; exact, its microseconds are whole. */
const ms = (deadline: string) => Number(timestampMicros(deadline)! / 1000n);
/** The date a message carries, as epoch milliseconds. */
const dated = (serder: SerderKERI) => ms(serder.stamp!);

const EXPIRED_ISSUANCE =
  "Issuance expired: The selected Grant reached its original exchange deadline";
const EXPIRED_REQUEST = "Request expired: The presentation reached its original exchange deadline";

/** Read a signed route once a second (the app allows 120 requests a minute) until `done`. */
function* poll(
  read: () => Operation<Reply>,
  done: (value: Reply) => boolean,
  what: string,
  limit = 60_000,
): Operation<Reply> {
  for (const start = performance.now(); performance.now() - start < limit; yield* sleep(500)) {
    const value = yield* read();
    assert.equal(value.status, 200, JSON.stringify(value.body));
    if (done(value)) return value;
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** Read `read` for `seconds` of real time and check `held` every time. */
function* holds(read: () => Operation<Reply>, held: (value: Reply) => boolean, seconds = 2) {
  for (let i = 0; i < seconds * 2; i++) {
    const value = yield* read();
    assert.ok(held(value), JSON.stringify(value.body));
    yield* sleep(500);
  }
}

/** A service-led account and a holder on one host, the holder's wallet ready to receive. */
function* openLane(world: World) {
  const serviceAccount = yield* enroll(world, "service");
  const holderAccount = yield* enroll(world, "edge", "holder@example.test");
  yield* prepareHolder(world, holderAccount.device, holderAccount.group, serviceAccount.group);
  const holder = holderAccount.device.role;
  const hab = holder.hby.habs.get(holderAccount.group)!;
  const ops = holder.runtime.operations!;
  return { serviceAccount, holderAccount, holder, hab, ops };
}
type Lane = ReturnType<typeof openLane> extends Operation<infer L> ? L : never;

/**
 * The client's session over the device: what `listOffers`, `listRequests`, `acceptCredential` and
 * `presentCredential` read of the web wallet, which wraps the same keri-ts reads (the group's
 * pending Grants, the Applies addressed to it). Answering stops at their deadline check here.
 */
function deviceSession(world: World, lane: Lane): Session {
  const { holder, hab, ops } = lane;
  const deps = { hby: holder.hby, exc: holder.runtime.exc, clock: holder.runtime.clock };
  return {
    apiBase: world.origin,
    tenant: "default",
    edge: { aid: lane.holderAccount.device.edge.pre },
    reconciled: true,
    custodyAnswered: new Set<string>(),
    wallet: {
      hby: holder.hby,
      runtime: holder.runtime,
      credentials: {
        pending: () => pendingGroupGrants(ops.issuance, { group: hab }),
        applies: (_pre: string, options: { includeAnswered?: boolean }) =>
          pendingApplies(deps, { hab, ...options }),
        receive: () => assert.fail("a late acceptance reached keri-ts"),
        present: () => assert.fail("a late answer reached keri-ts"),
      },
    },
  } as unknown as Session;
}

/** `answer` rejects at once with the client's expiry error, naming `deadline` and KRAM's reason. */
function* refusedLate(answer: () => Promise<unknown>, deadline: string) {
  const started = performance.now();
  const error = yield* call(() => answer().then(() => assert.fail("answered"), (e) => e));
  assert.ok(error instanceof ExchangeExpiredError, String(error));
  assert.equal(error.reason, "lifetime");
  assert.equal(error.deadline, deadline);
  assert.ok(performance.now() - started < 1000, "it waited");
}

/** Issue a credential to the holder; resolves once its Grant is in the wallet. */
function* offer(lane: Lane) {
  const { serviceAccount, holder, hab } = lane;
  const issued = yield* serviceAccount.device.request("/v1/issuer/credentials", {
    schema: ADDRESS,
    recipient: yield* discovered(serviceAccount.device, "holder@example.test"),
    attributes: ATTRIBUTES,
  });
  assert.equal(issued.status, 202, JSON.stringify(issued.body));
  const known = new Set(pendingGrants(holder, hab).map((g) => g.grant));
  let grant: string | undefined;
  yield* until(() => {
    grant = pendingGrants(holder, hab).find((g) => !known.has(g.grant))
      ?.grant;
    return !!grant;
  }, "the Grant at the holder");
  const read = () => serviceAccount.device.request(issued.body.status_url);
  const open = yield* poll(read, (r) => !!r.body.exchange?.deadline, "the issuance's deadline");
  const serder = holder.runtime.exc.retainedInput(grant!)!.serder;
  return { grant: grant!, read, deadline: ms(open.body.exchange.deadline), serder };
}

/** Ask the holder for its credential; resolves once the Apply is in the wallet. */
function* ask(lane: Lane, requestId: string) {
  const { serviceAccount, holderAccount, holder } = lane;
  const request = yield* serviceAccount.device.request("/v1/verifier/requests", {
    schema: ADDRESS,
    holder: holderAccount.group,
    request_id: requestId,
  });
  assert.equal(request.status, 202, JSON.stringify(request.body));
  let apply: SerderKERI | undefined;
  yield* until(() => {
    for (const [, exn] of holder.hby.db.exns.getTopItemIter()) {
      if (
        exn.route === "/ipex/apply" && (exn.sad!.a as { request?: string }).request === requestId
      ) {
        apply = exn;
      }
    }
    return !!apply && holder.runtime.exc.complete(apply.said!);
  }, "the Apply at the holder");
  const read = () => serviceAccount.device.request(`/v1/verifier/requests/${requestId}`);
  const asked = yield* poll(read, (r) => !!r.body.deadline, "the request's deadline");
  return { apply: apply!, read, deadline: ms(asked.body.deadline) };
}

/** The wallet's view of the holder's credentials, as the browser wallet keeps it. */
function* presenting(lane: Lane) {
  const { holder } = lane;
  const db = yield* createWalletBaser({ name: crypto.randomUUID(), temp: true });
  const wallet = new Wallet({
    hby: holder.hby,
    registry: holder.runtime.acdc!.store,
    exc: holder.runtime.exc,
    db,
  });
  const deps = {
    hby: holder.hby,
    rgy: holder.runtime.acdc!,
    exc: holder.runtime.exc,
    receiptor: new Receiptor(
      holder.hby,
      holder.runtime.protocol,
      holder.runtime.http,
      holder.runtime.clock,
    ),
    reactor: holder.runtime.reactor,
    protocol: holder.runtime.protocol,
    delivery: posterDelivery(holder.runtime.postman),
    clock: holder.runtime.clock,
    views: wallet,
  };
  return { db, wallet, deps };
}

type Presenting = ReturnType<typeof presenting> extends Operation<infer P> ? P : never;

/** The holder offers the credential it holds from `grant` in answer to `apply`. */
function* answer(lane: Lane, deps: Presenting["deps"], grant: string, apply: string) {
  return yield* proposeGroupNegotiation(deps, lane.ops.groupIpex, {
    verb: "offer",
    hab: lane.hab,
    selection: { fromGrant: grant, presenterAuthorized: true },
    options: { recipient: lane.serviceAccount.group, message: "", priorSaid: apply },
  });
}

/**
 * Wait until the wallet's keri-ts dropped an expired Grant. Its issuance reads expired until
 * KRAM's sweep removes the Grant; from then a read of it is refused with KRAM's lifetime reason.
 */
function* dropped(ops: Lane["ops"], grant: string) {
  yield* until(() => {
    try {
      assert.equal(issuanceStatus(ops.issuance, grant).state, "expired");
      return false;
    } catch (error) {
      if (error instanceof Error && /lifetime/.test(error.message)) return true;
      throw error;
    }
  }, "the wallet to drop the expired Grant");
}

/** One open lifetime check: pending just before `deadline`, failed with `reason` once past it. */
function* expiresAt(
  time: { set(at: number): void },
  read: () => Operation<Reply>,
  deadline: number,
  open: (r: Reply) => boolean,
  reason: string,
  step: string,
) {
  time.set(deadline - 5_000);
  yield* holds(read, open);
  time.set(deadline);
  const failed = yield* poll(
    read,
    (r) => r.body.state === "failed",
    "the operation to fail",
    15_000,
  );
  assert.equal(failed.body.reason, reason, JSON.stringify(failed.body));
  if ("step" in failed.body) assert.equal(failed.body.step, step);
  return failed;
}

Deno.test({
  ...TEST,
  name: "with a short exchange lifetime, a holder is heard inside it and not after",
  fn: () =>
    run(function* () {
      const time = yield* useShiftedTime();
      const kram = { ...SERVER_KRAM, exchangeLifetimeMs: 90_000 };
      const world = yield* openWorld({ kram });
      const lane = yield* openLane(world);
      const { serviceAccount, holder, hab, ops } = lane;
      const { db, wallet, deps } = yield* presenting(lane);
      const session = deviceSession(world, lane);
      try {
        // Inside: the deadline is the Grant's own date plus the configured lifetime, and a holder
        // that accepts twenty seconds before it gets the credential.
        const first = yield* offer(lane);
        assert.equal(first.deadline, dated(first.serder) + 90_000);
        time.set(first.deadline - 20_000);
        approveGroupIssuanceExchange(ops.issuance, first.grant);
        yield* until(() => {
          const read = issuanceStatus(ops.issuance, first.grant);
          return read.state === "active" && read.needs === "admit";
        }, "the holder's turn to admit");
        const admit = yield* proposeGroupAdmit(ops.groupIpex, {
          hab,
          grant: first.grant,
          message: "",
        });
        assert.equal(
          (yield* waitForGroupIpex(holder.runtime.results, ops.groupIpex, admit.said, {
            timeoutMs: 30_000,
          })).status.state,
          "done",
        );
        const issued = yield* poll(first.read, (r) => r.body.state !== "pending", "issued");
        assert.equal(issued.body.state, "issued", JSON.stringify(issued.body));
        yield* call(() => wallet.recordAdmission(first.grant, admit.said, { consent: true }));

        // Outside: the wallet lists the offer with the server's deadline until it; at it the
        // server fails the issuance with keri-ts's reason, and the offer leaves the wallet's list
        // at once. Accepting it then is refused at once with KRAM's reason.
        const second = yield* offer(lane);
        time.set(second.deadline - 5_000);
        const listed = (yield* call(() => listOffers(session))).find((o) =>
          o.grant === second.grant
        );
        assert.equal(listed && ms(listed.deadline), second.deadline);
        yield* expiresAt(
          time,
          second.read,
          second.deadline,
          (r) => r.body.state === "pending" && r.body.exchange?.state === "active",
          EXPIRED_ISSUANCE,
          "expired",
        );
        assert.deepEqual(yield* call(() => listOffers(session)), []);
        yield* refusedLate(() => acceptCredential(session, listed!), listed!.deadline);
        // keri-ts drops the Grant from its escrow at the same deadline; a read of it is then
        // refused with KRAM's lifetime reason, not as an unknown Grant.
        yield* dropped(ops, second.grant);

        // A request, answered inside: the deadline is the Apply's date plus the lifetime; the
        // holder offers twenty seconds before it and the verifier records what it presented.
        const asked = yield* ask(lane, "inside");
        assert.equal(asked.deadline, dated(asked.apply) + 90_000);
        const requests = yield* call(() => listRequests(session));
        assert.deepEqual(requests.map((q) => [q.requestId, q.answered, ms(q.deadline!)]), [
          ["inside", false, asked.deadline],
        ]);
        time.set(asked.deadline - 20_000);
        const offered = yield* answer(lane, deps, first.grant, asked.apply.said!);
        let agree: string | undefined;
        yield* until(() => {
          for (const [, exn] of holder.hby.db.exns.getTopItemIter()) {
            if (exn.route === "/ipex/agree" && exn.sad!.p === offered.said) agree = exn.said!;
          }
          return !!agree && holder.runtime.exc.complete(agree);
        }, "the verifier's Agree");
        const presentation = yield* proposeGroupPresentation(deps, ops.groupIpex, {
          hab,
          selection: { fromGrant: first.grant, presenterAuthorized: true },
          options: { recipient: serviceAccount.group, message: "", priorSaid: agree! },
        });
        yield* until(
          () => holder.runtime.exc.retainedInput(presentation.said) !== null,
          "the presentation Grant",
        );
        answerUnblind(ops.unblinding, presentation.said, {
          states: ["issued", "revoked", ""],
          proposer: lane.holderAccount.lead,
        });
        const verified = yield* poll(asked.read, (r) => r.body.result !== null, "the verdict");
        assert.equal(verified.body.state, "verified", JSON.stringify(verified.body));
        assert.equal(verified.body.result.credential_state, "issued");

        // A request answered outside: open until the deadline, failed at it with keri-ts's
        // reason. The request leaves the wallet's list at once, and answering it then is refused
        // at once. An Offer signed anyway is refused by KRAM, as dated past the deadline, with
        // the reason the client's error carries.
        const missed = yield* ask(lane, "outside");
        const request = (yield* call(() => listRequests(session))).find((q) =>
          q.requestId === "outside"
        )!;
        assert.equal(ms(request.deadline!), missed.deadline);
        yield* expiresAt(
          time,
          missed.read,
          missed.deadline,
          (r) => r.body.state === "awaiting_offer",
          EXPIRED_REQUEST,
          "interrupted",
        );
        assert.deepEqual(
          (yield* call(() => listRequests(session))).map((q) => [q.requestId, q.answered]),
          [["inside", true]],
        );
        const held = { grant: first.grant } as HeldCredential;
        yield* refusedLate(() => presentCredential(session, request, held), request.deadline!);
        // Signed anyway, past the client's check, the group's Offer is refused by the wallet's own
        // KRAM as dated past the exchange's lifetime: keri-ts throws the refusal at the proposer
        // and stores nothing.
        let refused: unknown;
        try {
          yield* answer(lane, deps, first.grant, missed.apply.said!);
        } catch (error) {
          refused = error;
        }
        assert.match(String(refused), /KRAM refused message .*: lifetime/);
        yield* withAgent(world, serviceAccount.account, function* (agent) {
          // keri-ts's own reading of the Apply, which the request's reason quotes.
          const apply = presentationStatus(
            agent.runtime.operations!.presentation,
            missed.apply.said!,
          );
          assert.equal(apply.state, "expired");
        });
      } finally {
        yield* db.close(true);
        yield* lane.holderAccount.device.close();
        yield* serviceAccount.device.close();
      }
    }),
});

Deno.test({
  ...TEST,
  name: "with the default lifetime, an offer and a request stay answerable fifteen minutes",
  fn: () =>
    run(function* () {
      const time = yield* useShiftedTime();
      const world = yield* openWorld();
      // The wallet reads the server's lifetime from /v1/config and holds exchanges open as long.
      const lane = yield* openLane(world);
      const { ops, serviceAccount } = lane;
      const session = deviceSession(world, lane);
      try {
        const offered = yield* offer(lane);
        assert.equal(offered.deadline, dated(offered.serder) + 15 * 60_000);
        const asked = yield* ask(lane, "default");
        assert.equal(asked.deadline, dated(asked.apply) + 15 * 60_000);
        const [listed] = yield* call(() => listOffers(session));
        assert.equal(ms(listed.deadline), offered.deadline);
        const [request] = yield* call(() => listRequests(session));
        assert.equal(ms(request.deadline!), asked.deadline);
        yield* expiresAt(
          time,
          offered.read,
          offered.deadline,
          (r) => r.body.state === "pending",
          EXPIRED_ISSUANCE,
          "expired",
        );
        // The offer leaves the client's list at the same moment, and keri-ts drops the Grant
        // from the wallet's escrow soon after: until KRAM's sweep the issuance reads expired, then a
        // read of it is refused with KRAM's lifetime reason.
        assert.deepEqual(yield* call(() => listOffers(session)), []);
        yield* dropped(ops, offered.grant);
        yield* expiresAt(
          time,
          asked.read,
          asked.deadline,
          (r) => r.body.state === "awaiting_offer",
          EXPIRED_REQUEST,
          "interrupted",
        );
        assert.deepEqual(yield* call(() => listRequests(session)), []);
      } finally {
        yield* lane.holderAccount.device.close();
        yield* serviceAccount.device.close();
      }
    }),
});

Deno.test({
  ...TEST,
  name: "a CustodyAgent, which runs no workers, applies KRAM to every delivery",
  fn: () =>
    run(function* () {
      const world = yield* openWorld();
      const holderAccount = yield* enroll(world, "edge");
      try {
        const { edge } = holderAccount.device;
        const url = `${world.custodyTenancy.url}/keri/custody/default/${
          world.custody.aidOf(holderAccount.account)
        }`;
        // A message the edge signs, dated `ago` milliseconds before now, delivered to custody.
        const deliver = function* (ago: number) {
          const [serder] = exchange("/test/ping", {}, {
            sender: edge.pre,
            stamp: new Date(Date.now() - ago).toISOString().replace("Z", "000+00:00"),
            pvrsn: Vrsn_2_0,
            gvrsn: Vrsn_2_0,
          });
          const body = edge.endorse(serder, { gvrsn: Vrsn_2_0, genusify: true, pipelined: false });
          const response = yield* call(() =>
            fetch(url, {
              method: "POST",
              headers: { "content-type": "application/cesr" },
              body: body.slice(),
            })
          );
          yield* call(() => response.body?.cancel());
          // KRAM's replay record of the message: written only for what it lets through.
          return yield* scoped(function* () {
            const agent = yield* world.custody.agentForTest(holderAccount.account);
            return {
              status: response.status,
              seen: !!agent.hby.db.msgc.get([edge.pre, serder.said!]),
            };
          });
        };
        // Older than the drift plus the exchange lifetime (an exchange message's lags): refused, and
        // answered 422 with KRAM's reason.
        const lag = SERVER_KRAM.clockDriftMs + SERVER_KRAM.exchangeLifetimeMs;
        assert.deepEqual(yield* deliver(lag + 10_000), { status: 422, seen: false });
        assert.deepEqual(yield* deliver(0), { status: 204, seen: true });
      } finally {
        yield* holderAccount.device.close();
      }
    }),
});
