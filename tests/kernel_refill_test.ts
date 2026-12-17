/**
 * Refill through a holder's CustodyAgent, end
 * to end: a holder's relaying edge holds a credential (tests/helpers/relay.ts), its custodian
 * lost the disclosure and gets it back by `/push`, and then the device is wiped. A new, empty
 * store of the same edge re-joins the root, asks `/status`, pulls the disclosure and then the
 * registry root by `/pull`, lists the credential as held, and presents it to the issuer as
 * verifier, answering the verifier's Unblind. A request from an edge that is not the root's
 * current edge is refused.
 */
import { openRotationOn, read, reading } from "./helpers/unit-of-work.ts";
import { strict as assert } from "node:assert";
import { concatBytes, Diger, Encrypter, essrChunks, MtrDex, Texter, Vrsn_1_0 } from "cesr";
import { call, type Operation, run, scoped } from "effection";
import { Wallet } from "@keri-ts/wallet";
import { createWalletBaser } from "@keri-ts/wallet/lmdb";
import {
  type CredentialImportResult,
  exchange,
  exportDisclosureStream,
  type Hab,
  type Habery,
  importCredentialStream,
  listApplyThreads,
  listGroupDisclosures,
  pendingApplies,
  rejoinGroup,
  type Relay,
  replaySources,
  settleRuntimeIngress,
} from "keri-ts/runtime";
import { openEssr, sealEssr } from "../src/keri/essr.ts";
import { listCredentials, listRequests, presentCredential } from "../src/client/credentials.ts";
import type { Session } from "../src/client/session.ts";
import {
  custodianOf,
  CustodyAnswerError,
  finishRefill,
  PULL_ROUTE,
  type PullLists,
  PUSH_ROUTE,
  refillPlan,
  type RefillRoutes,
  refillRoutes,
  type RefillRoutesOptions,
  REPLY_ROUTE,
  restoreHistory,
  STATUS_ROUTE,
  storeHistory,
  type WalletHistory,
  type WalletStatus,
} from "../src/keri/refill.ts";

import { useShiftedTime } from "./fixtures/time.ts";
import { pinSchemers } from "../src/keri/schemas.ts";
import { base64ToBytes } from "../src/keri/bytes.ts";
import {
  type Device,
  enroll,
  openDevice,
  openWorld,
  readPairing,
  until,
  untilAsync,
  type World,
} from "./helpers/kernel.ts";
import {
  learnDirectory,
  openSecondStore,
  poll,
  present,
  receiveCredential,
} from "./helpers/relay.ts";

/** POST CESR to one of the agent's routes; the status and the body's bytes. */
function* post(url: string, body: Uint8Array, headers: Record<string, string> = {}) {
  return yield* call(async () => {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/cesr", ...headers },
      body: body as BodyInit,
    });
    return { status: response.status, body: new Uint8Array(await response.arrayBuffer()) };
  });
}

/** The client of `agent` for `root`, asking as `device`'s edge from its store. */
function clientOf(agent: string, device: Device, root: string): RefillRoutes {
  const options: RefillRoutesOptions = {
    url: agent,
    runtime: device.role.runtime,
    edge: device.edge,
    root,
    custodian: custodianOf(device.role.hby, root),
  };
  return refillRoutes(options);
}

/** A request in the clear, well signed by `edge`: what a refill route no longer accepts. */
function plainRequest(edge: Hab, route: string, attributes: Record<string, unknown>): Uint8Array {
  const [request] = exchange(route, attributes, { sender: edge.pre, pvrsn: Vrsn_1_0 });
  return edge.endorse(request, { pipelined: false, gvrsn: Vrsn_1_0 });
}

/** `/status` for `root`, asked as the device's edge. */
function* walletStatus(agent: string, device: Device, root: string): Operation<WalletStatus> {
  return yield* call(() => clientOf(agent, device, root).status());
}

/**
 * The device is wiped: close it, open a new, empty store of the same edge and re-join the root.
 * The pairing read gives the store the members' KELs, the group's OOBI at the agent the root's.
 */
function* wipeAndRejoin(
  world: World,
  device: Device,
  lane: { relay: Relay; holderOobi: string; groupHab: Hab },
): Operation<Device> {
  yield* device.close();
  const second = (yield* openSecondStore(world, device, lane.relay)).device;
  const { hby, runtime } = second.role;
  const pairing = yield* readPairing(second);
  yield* settleRuntimeIngress(
    runtime,
    pairing.members.flatMap((m) => m.introduction ? [base64ToBytes(m.introduction)] : []),
  );
  const joined = yield* rejoinGroup(
    {
      hby,
      oobiery: runtime.oobiery,
      clock: runtime.clock,
      mailboxPoller: runtime.mailboxPoller,
      kelPublisher: runtime.kelPublisher,
      rootReplicator: runtime.rootReplicator,
    },
    {
      oobi: lane.holderOobi,
      group: lane.groupHab.pre,
      member: second.edge,
      alias: "account",
      timeoutMs: 30_000,
    },
  );
  assert.equal(joined.outcome, "joined", JSON.stringify(joined));
  assert.equal(joined.written, true, "the store had no record of the root");
  return second;
}

Deno.test({
  name: "an empty store of a holder's edge refills from its agent, a stranger's request is " +
    "refused with 403, and the custodian gets back a disclosure it lacks",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld();
      const serviceAccount = yield* enroll(world, "service");
      const lane = yield* receiveCredential(world, serviceAccount);
      const { device, relay, account, groupHab, grant, admit, credential, registry } = lane;
      const group = groupHab.pre;
      const agent = `${world.origin}/keri/custody/default/${relay.aid}`;
      const walletDb = yield* createWalletBaser({ name: crypto.randomUUID(), temp: true });
      let second: Device | undefined;
      let first: Device | undefined = device;
      try {
        // A sealed request from an edge that is not the root's current edge.
        const stranger = yield* openDevice(world);
        try {
          const pairing = yield* readPairing(device);
          yield* settleRuntimeIngress(
            stranger.role.runtime,
            pairing.members.flatMap((m) => m.introduction ? [base64ToBytes(m.introduction)] : []),
          );
          const strangerClient = refillRoutes({
            url: agent,
            runtime: stranger.role.runtime,
            edge: stranger.edge,
            root: group,
            custodian: pairing.members.find((m) => m.role === "custodian")!.aid,
          });
          {
            const failure = yield* call(() => strangerClient.status().then(() => null, (e) => e));
            assert.ok(failure instanceof CustodyAnswerError, String(failure));
            assert.equal(failure.status, 403, "not the root's current edge");
          }
        } finally {
          yield* stranger.close();
        }

        // The custodian loses the Admit; the edge pushes its own stream of the disclosure back.
        yield* scoped(function* () {
          const custody = yield* world.custody.agentForTest(account);
          custody.hby.db.erpy.rem([grant]);
          custody.hby.db.exns.rem([admit]);
        });
        assert.deepEqual((yield* walletStatus(agent, device, group)).disclosures, []);
        const stream = yield* exportDisclosureStream(
          replaySources(device.role.runtime),
          device.edge,
          grant,
        );
        yield* call(() => clientOf(agent, device, group).push([stream]));
        const held = yield* walletStatus(agent, device, group);
        assert.deepEqual(
          held.disclosures.map((row) => [row.grant, row.admit, row.role]),
          [[grant, admit, "holder"]],
          "the custodian lists the pushed disclosure",
        );
        assert.ok(held.registries.includes(registry));

        // The device is wiped. A new store of the same edge re-joins the root.
        first = undefined;
        second = yield* wipeAndRejoin(world, device, lane);
        const { hby, runtime } = second.role;

        // Reconcile: what the custodian holds and this store lacks, disclosures first.
        const status = yield* walletStatus(agent, second, group);
        assert.equal(status.sn, hby.db.getKever(group)!.sn);
        assert.equal(status.head, hby.db.getKever(group)!.said);
        const local = listGroupDisclosures(hby, runtime.exc, group).map((row) => row.grant);
        const grants = status.disclosures.map((row) => row.grant).filter((g) => !local.includes(g));
        assert.deepEqual(grants, [grant]);
        pinSchemers(
          hby,
          (yield* reading(world.sql, (q) => q.tenants.schemas("default"))).map((s) => s.schemer),
        );
        const disclosures = yield* call(() =>
          clientOf(agent, second!, group).pullDisclosures(grants)
        );
        const result = yield* importCredentialStream(
          runtime.protocol,
          runtime.vdr!.reger,
          disclosures,
          runtime.clock,
        );
        assert.equal(result.complete, true, JSON.stringify(result));
        const wallet = new Wallet({
          hby,
          registry: runtime.acdc!.store,
          exc: runtime.exc,
          db: walletDb,
        });
        yield* call(() => wallet.reconcileAdmissions());
        assert.deepEqual(
          wallet.inventory().held.map((row) => [row.credential, row.grant, row.admit]),
          [[credential, grant, admit]],
          "the refilled store lists the credential as held",
        );

        // Then the blinds: a root copy of each registry the custodian holds and this store lacks.
        const roots = status.registries.filter((r) =>
          !runtime.registryRoot!.held(group).includes(r)
        );
        assert.ok(roots.includes(registry));
        yield* call(() => clientOf(agent, second!, group).pullRoots(roots));
        yield* until(
          () => runtime.registryRoot!.held(group).includes(registry),
          "the registry root copy at the refilled store",
        );

        // The refilled store presents the credential and answers the verifier's Unblind.
        yield* learnDirectory(world, second, serviceAccount.group);
        const shown = yield* present(
          world,
          serviceAccount,
          second,
          wallet,
          { ...lane, groupHab: hby.habs.get(group)! },
          "refill-1",
        );
        assert.equal(shown.result.body.state, "verified", JSON.stringify(shown.result.body));
        assert.equal(shown.result.body.result.credential, credential);
        assert.equal(shown.result.body.result.credential_state, "issued");
      } finally {
        yield* walletDb.close(true);
        if (second) yield* second.close();
        if (first) yield* first.close();
        yield* serviceAccount.device.close();
      }
    });
  },
});

/** Every refill request and response body the process's `fetch` carried to `agent`. */
interface WireCapture {
  bodies: Uint8Array[];
  /** The request bodies alone, and the `CESR-DESTINATION` each request carried. */
  requests: Uint8Array[];
  destinations: (string | null)[];
  restore(): void;
}

/** Record the bodies of every `/status`, `/pull` and `/push` POST to `agent`, both ways. */
function captureRefillWire(agent: string): WireCapture {
  const realFetch = globalThis.fetch;
  const bodies: Uint8Array[] = [];
  const requests: Uint8Array[] = [];
  const destinations: (string | null)[] = [];
  const isRefill = (url: string) =>
    ["/status", "/pull", "/push"].some((suffix) => url === `${agent}${suffix}`);
  globalThis.fetch = async (input, init) => {
    const response = await realFetch(input, init);
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (isRefill(url)) {
      bodies.push(init!.body as Uint8Array);
      requests.push(init!.body as Uint8Array);
      destinations.push(new Headers(init!.headers).get("cesr-destination"));
      bodies.push(new Uint8Array(await response.clone().arrayBuffer()));
    }
    return response;
  };
  return { bodies, requests, destinations, restore: () => void (globalThis.fetch = realFetch) };
}

/** Whether `needle`'s UTF-8 bytes occur anywhere in `haystack`. */
function containsBytes(haystack: Uint8Array, needle: string): boolean {
  const wanted = new TextEncoder().encode(needle);
  const last = haystack.length - wanted.length;
  for (let at = 0; at <= last; at++) {
    if (wanted.every((byte, offset) => haystack[at + offset] === byte)) return true;
  }
  return false;
}

Deno.test({
  name: "refill bodies are sealed both ways and a plaintext request is refused",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld();
      const serviceAccount = yield* enroll(world, "service");
      const lane = yield* receiveCredential(world, serviceAccount);
      const { device, relay, account, groupHab, grant, admit, credential } = lane;
      const group = groupHab.pre;
      const agent = `${world.origin}/keri/custody/default/${relay.aid}`;
      const capture = captureRefillWire(agent);
      try {
        // A pull, a status, and a push of what custody lost, all through the client.
        const client = clientOf(agent, device, group);
        const stream = yield* exportDisclosureStream(
          replaySources(device.role.runtime),
          device.edge,
          grant,
        );
        const pulled = yield* call(() => client.pullDisclosures([grant]));
        assert.ok(containsBytes(pulled, grant), "the opened pull carries the Grant");
        // Positive controls for the wire check below: what it looks for is in the opened pull.
        assert.ok(containsBytes(pulled, admit), "the opened pull carries the Admit");
        assert.ok(containsBytes(pulled, credential), "the opened pull carries the credential");
        yield* scoped(function* () {
          const custody = yield* world.custody.agentForTest(account);
          custody.hby.db.erpy.rem([grant]);
          custody.hby.db.exns.rem([admit]);
        });
        assert.deepEqual((yield* call(() => client.status())).disclosures, []);
        yield* call(() => client.push([stream]));
        const held = yield* call(() => client.status());
        assert.deepEqual(held.disclosures.map((row) => row.grant), [grant]);

        // The largest push the client makes, a full batch, fits custody's limit sealed and the
        // custodian imports it all: the same stream again and again, which import absorbs.
        const copies = Math.floor((512 * 1024) / stream.length);
        yield* call(() => client.push(Array.from({ length: copies }, () => stream)));

        // 1 request and 1 response per call: pull, status, push, status, push.
        assert.equal(capture.bodies.length, 10);
        const secrets = [
          grant,
          admit,
          credential,
          "Alex Holder",
          "123 Main St",
          "Springfield",
        ];
        for (const body of capture.bodies) {
          for (const secret of secrets) {
            assert.equal(containsBytes(body, secret), false, `${secret} is on the wire`);
          }
        }

        // Every request names the custodian in `CESR-DESTINATION`; custody refuses a header that
        // names anyone else, before it reads the body.
        assert.deepEqual(
          [...new Set(capture.destinations)],
          [custodianOf(device.role.hby, group)],
          "every captured request names the custodian",
        );
        for (const path of ["/status", "/pull", "/push"]) {
          const wrong = yield* post(`${agent}${path}`, capture.requests[0], {
            "cesr-destination": device.edge.pre,
          });
          assert.equal(wrong.status, 400, `${path} with another destination`);
        }

        // A plaintext request, well signed by the root's current edge, is refused on each route.
        const plain: [string, string, Record<string, unknown>][] = [
          ["/status", STATUS_ROUTE, { root: group }],
          ["/pull", PULL_ROUTE, { root: group, grants: [grant], presentations: [], roots: [] }],
          ["/push", PUSH_ROUTE, { root: group }],
        ];
        for (const [path, route, attributes] of plain) {
          const refused = yield* post(
            `${agent}${path}`,
            plainRequest(device.edge, route, attributes),
          );
          assert.equal(refused.status, 400, `plaintext ${path} is refused`);
        }
      } finally {
        capture.restore();
        yield* device.close();
        yield* serviceAccount.device.close();
      }
    });
  },
});

/**
 * A refill of a device's store against `status`, as the client's reconcile runs it: the plan,
 * `restoreHistory`, then `finishRefill`. Resolves with the SAIDs its pulls named, by list. With
 * `failThreadImport` the presentation threads it pulls do not import.
 */
async function refill(
  world: World,
  agent: string,
  device: Device,
  wallet: Wallet,
  root: string,
  status: WalletStatus,
  { failThreadImport = false }: { failThreadImport?: boolean } = {},
): Promise<PullLists> {
  const { hby, runtime } = device.role;
  const named: PullLists = { grants: [], presentations: [], roots: [] };
  const client = clientOf(agent, device, root);
  const routes: RefillRoutes = {
    ...client,
    pullDisclosures: (grants) => {
      named.grants.push(...grants);
      return client.pullDisclosures(grants);
    },
    pullThreads: (applies) => {
      named.presentations.push(...applies);
      return client.pullThreads(applies);
    },
    pullRoots: (roots) => {
      named.roots.push(...roots);
      return client.pullRoots(roots);
    },
  };
  const history: WalletHistory = {
    ...storeHistory({ runtime, edge: device.edge, root }),
    import: async (bytes) => {
      if (failThreadImport && named.presentations.length > 0) {
        // The thread stream arrived and did not import, as `restoreHistory` logs and goes on.
        return { complete: false, unaccepted: ["injected"] } as unknown as CredentialImportResult;
      }
      pinSchemers(
        hby,
        (await read(world.sql, (q) => q.tenants.schemas("default"))).map((s) => s.schemer),
      );
      return await run(() =>
        importCredentialStream(runtime.protocol, runtime.vdr!.reger, bytes, runtime.clock)
      );
    },
    rebuild: () => wallet.reconcileAdmissions(),
  };
  const plan = refillPlan(history.holdings(), status);
  await restoreHistory(routes, history, plan.pull);
  await finishRefill(routes, history, plan);
  return named;
}

/** The accepted Apply to `group` that carries `requestId`, or undefined. */
function applyOf(hby: Habery, group: string, requestId: string): () => string | undefined {
  return () => {
    for (const [, exn] of hby.db.exns.getTopItemIter()) {
      const sad = exn.sad!;
      const isApply = exn.route === "/ipex/apply";
      const isRequest = (sad.a as { request?: string }).request === requestId;
      if (isApply && sad.ri === group && isRequest) return exn.said!;
    }
    return undefined;
  };
}

/**
 * The client's session over a wiped device's store, as tests/kernel_kram_test.ts shapes it:
 * `listRequests`, `listCredentials` and `presentCredential` run over keri-ts's own reads, and an
 * answer that reaches keri-ts fails the test. `restored` is what the test set once its refill
 * resolved, as the client's reconcile does once `restoreHistory` has.
 */
function answeringSession(
  world: World,
  device: Device,
  wallet: Wallet,
  group: string,
  restored: () => boolean,
  custodyAnswered: () => ReadonlySet<string> = () => new Set(),
): Session {
  const { hby, runtime } = device.role;
  const hab = hby.habs.get(group)!;
  const deps = { hby, exc: runtime.exc, clock: runtime.clock };
  return {
    apiBase: world.origin,
    tenant: "default",
    edge: { aid: device.edge.pre },
    get reconciled() {
      return restored();
    },
    get custodyAnswered() {
      return custodyAnswered();
    },
    wallet: {
      hby,
      runtime,
      credentials: {
        list: () => wallet.inventory(),
        applies: (_pre: string, options: { includeAnswered?: boolean }) =>
          pendingApplies(deps, { hab, ...options }),
        present: () => assert.fail("an answered request reached keri-ts"),
      },
    },
  } as unknown as Session;
}

/** The routes of `thread`'s exchanges, in order. */
function routes(thread: { exchanges: { route: string }[] }): string[] {
  return thread.exchanges.map((exchange) => exchange.route);
}

Deno.test({
  name: "a wiped store lists the requests it answered as answered",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld();
      const serviceAccount = yield* enroll(world, "service");
      const lane = yield* receiveCredential(world, serviceAccount);
      const { device, account, groupHab, grant, admit, issueId } = lane;
      const group = groupHab.pre;
      const agent = `${world.origin}/keri/custody/default/${lane.relay.aid}`;
      const walletDb = yield* createWalletBaser({ name: crypto.randomUUID(), temp: true });
      let second: Device | undefined;
      let first: Device | undefined = device;
      try {
        // The first device shares the credential, the service-led account revokes it, and the device
        // shares it again: the verifier answers the second Grant with no Admit.
        const { hby, runtime } = device.role;
        const wallet = new Wallet({
          hby,
          registry: runtime.acdc!.store,
          exc: runtime.exc,
          db: walletDb,
        });
        yield* call(() => wallet.recordAdmission(grant, admit, { consent: true }));
        const shared = yield* present(world, serviceAccount, device, wallet, lane, "shared-1");
        assert.equal(shared.result.body.state, "verified", JSON.stringify(shared.result.body));
        const revoke = yield* serviceAccount.device.request(
          `/v1/issuer/credentials/${issueId}/revoke`,
          {},
        );
        assert.equal(revoke.status, 202, JSON.stringify(revoke.body));
        const revoked = yield* poll(
          () => serviceAccount.device.request(revoke.body.status_url),
          (r) => r.body.state !== "pending",
          "revoked",
        );
        assert.equal(revoked.body.state, "revoked", JSON.stringify(revoked.body));
        const refused = yield* present(world, serviceAccount, device, wallet, lane, "shared-2");
        assert.equal(refused.result.body.state, "failed", JSON.stringify(refused.result.body));
        assert.equal(refused.result.body.result.reason, "revoked");
        assert.equal(hby.db.erpy.get([refused.presentation.said]), null, "no Admit answered it");

        // Custody holds both threads as a member of the group: the verifier's Apply, the group's
        // Offer, the verifier's Agree, the group's Grant, and the Admit of the first.
        yield* scoped(function* () {
          const custody = yield* world.custody.agentForTest(account);
          yield* until(
            () =>
              custody.runtime.exc.complete(shared.presentation.said) &&
              custody.runtime.exc.complete(refused.presentation.said),
            "both presentation Grants at custody",
          );
        });
        const status = yield* walletStatus(agent, device, group);
        assert.equal(status.presentations.length, 2, JSON.stringify(status.presentations));
        const thread = (grantSaid: string) =>
          status.presentations.find((t) => t.exchanges.some((e) => e.said === grantSaid))!;
        assert.deepEqual(routes(thread(shared.presentation.said)), [
          "/ipex/apply",
          "/ipex/offer",
          "/ipex/agree",
          "/ipex/grant",
          "/ipex/admit",
        ]);
        assert.deepEqual(routes(thread(refused.presentation.said)), [
          "/ipex/apply",
          "/ipex/offer",
          "/ipex/agree",
          "/ipex/grant",
        ]);
        assert.deepEqual(
          status.presentations.map((t) => t.apply),
          listApplyThreads(hby, runtime.exc, group).map((t) => t.apply),
        );
        // Criterion 4, push: custody loses one thread's answer; the first device's refill gives
        // it back, whole.
        const lost = thread(shared.presentation.said);
        const lostOffer = lost.exchanges[1].said;
        yield* scoped(function* () {
          const custody = yield* world.custody.agentForTest(account);
          custody.hby.db.erpy.rem([lost.apply]);
          custody.hby.db.exns.rem([lostOffer]);
        });
        const thinned = yield* walletStatus(agent, device, group);
        assert.deepEqual(
          thinned.presentations.map((t) => t.apply),
          [thread(refused.presentation.said).apply],
          "custody no longer lists the thread",
        );
        yield* call(() => refill(world, agent, device, wallet, group, thinned));
        assert.deepEqual(
          (yield* walletStatus(agent, device, group)).presentations,
          status.presentations,
          "custody lists the thread again with all its messages",
        );

        // The device is wiped; a new, empty store of the same edge re-joins the root.
        first = undefined;
        const wiped = second = yield* wipeAndRejoin(world, device, lane);
        const { hby: reborn, runtime: rebornRuntime } = wiped.role;
        const rebornWalletDb = yield* createWalletBaser({ name: crypto.randomUUID(), temp: true });
        try {
          const rebornWallet = new Wallet({
            hby: reborn,
            registry: rebornRuntime.acdc!.store,
            exc: rebornRuntime.exc,
            db: rebornWalletDb,
          });
          let restored = false;
          const session = answeringSession(world, second, rebornWallet, group, () => restored);
          yield* learnDirectory(world, second, serviceAccount.group);

          // The gate, before the refill: the verifier's Apply of `shared-2` reaches the wiped
          // store from its mailbox with no answer, and the wallet lists no open request.
          const mailboxApply = applyOf(reborn, group, "shared-2");
          yield* until(() => !!mailboxApply(), "the mailbox's Apply of shared-2 at the new store");
          const gated = yield* call(() => listRequests(session));
          assert.deepEqual(gated.filter((request) => !request.answered), []);
          const held = session.wallet.credentials.applies(group, { includeAnswered: true });
          const open = held.find((apply) => apply.apply === mailboxApply());
          assert.equal(open?.state === "answered", false, "keri-ts reads the request as open");

          // The refill restores the history: both requests read answered.
          const asked = yield* walletStatus(agent, second, group);
          const pulled = yield* call(() => refill(world, agent, wiped, rebornWallet, group, asked));
          restored = true;
          assert.deepEqual(
            pulled.presentations.sort(),
            asked.presentations.map((t) => t.apply).sort(),
            "the refill pulled each thread once",
          );
          const listed = yield* call(() => listRequests(session));
          assert.deepEqual(
            listed.map((request) => [request.requestId, request.answered]).sort(),
            [["shared-1", true], ["shared-2", true]],
          );

          // Criterion 2: answering either is refused before anything reaches keri-ts.
          const [credential] = listCredentials(session);
          for (const request of listed) {
            yield* call(() =>
              assert.rejects(
                presentCredential(session, request, credential),
                /already answered/,
              )
            );
          }

          // A second refill with a fresh status pulls nothing.
          const fresh = yield* walletStatus(agent, second, group);
          const again = yield* call(() => refill(world, agent, wiped, rebornWallet, group, fresh));
          assert.deepEqual(again, { grants: [], presentations: [], roots: [] });

          // Criterion 3: past the Apply's lifetime on this device's clock, both still read
          // answered.
          const time = yield* useShiftedTime();
          const applied = Date.parse(
            reborn.db.exns.get([thread(shared.presentation.said).apply])!.stamp!,
          );
          time.set(applied + second.config.kram.exchange_lifetime_ms + 60_000);
          const late = yield* call(() => listRequests(session));
          assert.deepEqual(
            late.map((request) => [request.requestId, request.answered]).sort(),
            [["shared-1", true], ["shared-2", true]],
          );
        } finally {
          yield* rebornWalletDb.close(true);
        }
      } finally {
        yield* walletDb.close(true);
        if (second) yield* second.close();
        if (first) yield* first.close();
        yield* serviceAccount.device.close();
      }
    });
  },
});

/**
 * Run `ask` while every POST to `{agent}/status` answers `status` with `body`, as a gateway could
 * forge it. Resolves with how many requests reached the stub and what `ask` rejected with.
 */
async function answeringWith(
  agent: string,
  status: number,
  body: Uint8Array,
  ask: () => Promise<unknown>,
): Promise<{ calls: number; failure: unknown }> {
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url !== `${agent}/status`) return realFetch(input, init);
    calls++;
    return Promise.resolve(new Response(body as BodyInit, { status }));
  };
  try {
    const failure = await ask().then(() => null, (error) => error);
    return { calls, failure };
  } finally {
    globalThis.fetch = realFetch;
  }
}

/** A rotation's deadline, which its opener supplies: an hour from now here. */
const inAnHour = () => new Date(Date.now() + 3_600_000);

Deno.test({
  name: "a refill completes after custody rotated its member behind the edge's back, and a " +
    "forged rotation answer is refused",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld();
      const serviceAccount = yield* enroll(world, "service");
      const lane = yield* receiveCredential(world, serviceAccount);
      const { device, account, groupHab, grant } = lane;
      const group = groupHab.pre;
      const agent = `${world.origin}/keri/custody/default/${lane.relay.aid}`;
      const walletDb = yield* createWalletBaser({ name: crypto.randomUUID(), temp: true });
      const next = yield* openDevice(world);
      try {
        // Custody rotates its member for a password change; the edge's copy of the custodian's
        // KEL stays one event behind the key that now opens what the edge seals.
        const custodian = custodianOf(device.role.hby, group);
        assert.equal(device.role.hby.db.getKever(custodian)!.sn, 0);
        yield* call(() => openRotationOn(world.sql, account, next.inception, inAnHour()));
        yield* untilAsync(async () => {
          return await run(() =>
            scoped(function* () {
              const custody = yield* world.custody.agentForTest(account);
              return custody.hby.db.getKever(custodian)!.sn > 0;
            })
          );
        }, "custody's rotated custodian");
        assert.equal(device.role.hby.db.getKever(custodian)!.sn, 0, "the edge's copy is stale");

        // A forged 409 is refused: a KEL that is not the custodian's is not ingested, and a
        // custodian's KEL that teaches nothing new is retried once, then it is an error.
        const stranger = yield* openDevice(world);
        try {
          const strangerKel = concatBytes(...stranger.edge.db.clonePreIter(stranger.edge.pre, 0));
          const forged = yield* call(() =>
            answeringWith(agent, 409, strangerKel, () => clientOf(agent, device, group).status())
          );
          assert.match(String(forged.failure), /not its custodian/);
          assert.equal(forged.calls, 1, "no retry on a forged answer");
          assert.equal(device.role.hby.db.getKever(stranger.edge.pre), null);
          const known = concatBytes(...device.role.hby.db.clonePreIter(custodian, 0));
          const looped = yield* call(() =>
            answeringWith(agent, 409, known, () => clientOf(agent, device, group).status())
          );
          assert.ok(looped.failure instanceof CustodyAnswerError, String(looped.failure));
          assert.equal(looped.failure.status, 409);
          assert.equal(looped.calls, 2, "exactly one retry");
        } finally {
          yield* stranger.close();
        }

        // The refill completes: custody answers 409 with the custodian's KEL, the edge ingests
        // it and asks again once, sealed to the new key.
        const { hby, runtime } = device.role;
        const wallet = new Wallet({
          hby,
          registry: runtime.acdc!.store,
          exc: runtime.exc,
          db: walletDb,
        });
        const status = yield* call(() => clientOf(agent, device, group).status());
        assert.equal(hby.db.getKever(custodian)!.sn, 1, "the edge learned the rotation");
        assert.equal(status.sn, hby.db.getKever(group)!.sn);
        yield* call(() => refill(world, agent, device, wallet, group, status));
        assert.deepEqual(status.disclosures.map((row) => row.grant), [grant]);
        // Pull and push go to the rotated key as well.
        const routes = clientOf(agent, device, group);
        const pulled = yield* call(() => routes.pullDisclosures([grant]));
        assert.ok(containsBytes(pulled, grant), "the pull opened after the rotation");
        const stream = yield* exportDisclosureStream(replaySources(runtime), device.edge, grant);
        yield* call(() => routes.push([stream]));
      } finally {
        yield* walletDb.close(true);
        yield* next.close();
        yield* device.close();
        yield* serviceAccount.device.close();
      }
    });
  },
});

/**
 * Run `ask` while every POST to `{agent}/status` is answered by `answer`, given the SAID of the
 * request's own message (`readSaid` reads it, as only custody's key can): a gateway's forgery of
 * an answer. Resolves with `{ value }` or `{ error }`, whichever `ask` ended in.
 */
async function answeredBy(
  agent: string,
  answer: (requestSaid: string) => Promise<Uint8Array>,
  ask: () => Promise<unknown>,
  readSaid: (request: Uint8Array) => Promise<string>,
): Promise<unknown> {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url !== `${agent}/status`) return await realFetch(input, init);
    const body = await answer(await readSaid(init!.body as Uint8Array));
    return new Response(body as BodyInit, { status: 200 });
  };
  try {
    return await ask().then((value) => ({ value }), (error) => ({ error }));
  } finally {
    globalThis.fetch = realFetch;
  }
}

Deno.test({
  name: "the edge accepts only custody's own answer to its request, and custody refuses a sealed " +
    "request whose box signer did not send the message inside",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld();
      const serviceAccount = yield* enroll(world, "service");
      const lane = yield* receiveCredential(world, serviceAccount);
      const { device, account, groupHab } = lane;
      const group = groupHab.pre;
      const agent = `${world.origin}/keri/custody/default/${lane.relay.aid}`;
      const stranger = yield* openDevice(world);
      try {
        const custodian = custodianOf(device.role.hby, group);
        const edgeKey = device.edge.pre;
        // The request's own SAID, read as custody reads it, and answers authored as custody.
        const readSaid = (request: Uint8Array) =>
          run(() =>
            scoped(function* () {
              const custody = yield* world.custody.agentForTest(account);
              const opened = yield* openEssr(custody.runtime, custody.state.custodian, request);
              return opened.inner.said!;
            })
          );
        const asCustodian = (route: string, request: string) =>
          run(() =>
            scoped(function* () {
              const custody = yield* world.custody.agentForTest(account);
              return sealEssr({
                sender: custody.state.custodian,
                recipient: edgeKey,
                recipientKey: edgeKey,
                route,
                attributes: { request, result: { ok: true } },
              }).wire;
            })
          );
        const asStranger = (request: string) =>
          Promise.resolve(
            sealEssr({
              sender: stranger.edge,
              recipient: edgeKey,
              recipientKey: edgeKey,
              route: REPLY_ROUTE,
              attributes: { request, result: { ok: true } },
            }).wire,
          );
        const ask = () => clientOf(agent, device, group).status();
        const outcome = (answer: (said: string) => Promise<Uint8Array>) =>
          answeredBy(agent, answer, ask, readSaid);

        // The positive control: custody's answer on the reply route citing the request.
        const control = yield* call(() => outcome((said) => asCustodian(REPLY_ROUTE, said)));
        assert.deepEqual(control, { value: { ok: true } });
        const refusals: [string, (said: string) => Promise<Uint8Array>][] = [
          ["cites another request", () => asCustodian(REPLY_ROUTE, device.edge.pre)],
          ["is not the custodian's", asStranger],
          ["is on another route", (said) => asCustodian(STATUS_ROUTE, said)],
        ];
        for (const [what, answer] of refusals) {
          const result = (yield* call(() => outcome(answer))) as { error?: Error };
          assert.match(String(result.error), /not its answer/, `an answer that ${what}`);
        }

        // A sealed request whose box signer (the stranger) is not the sender of the message
        // inside (the root's edge): the outer exchange and the box header name the stranger.
        const pairing = yield* readPairing(device);
        yield* settleRuntimeIngress(
          stranger.role.runtime,
          pairing.members.flatMap((m) => m.introduction ? [base64ToBytes(m.introduction)] : []),
        );
        const key = device.role.hby.db.getKever(custodian)!.verfers[0].qb64;
        const [inner] = exchange(STATUS_ROUTE, { root: group }, {
          sender: device.edge.pre,
          pvrsn: Vrsn_1_0,
        });
        const plain = concatBytes(
          new TextEncoder().encode(`XSCS${stranger.edge.pre}4AAA`),
          device.edge.endorse(inner, { pipelined: false, gvrsn: Vrsn_1_0 }),
        );
        const sealed = new Encrypter({ verkey: key }).encrypt({
          ser: plain,
          code: MtrDex.X25519_Cipher_L0,
        }).raw;
        const [outer] = exchange("/essr/req", {}, {
          sender: stranger.edge.pre,
          pvrsn: Vrsn_1_0,
          diger: new Diger({
            raw: Diger.digest(sealed, MtrDex.Blake3_256),
            code: MtrDex.Blake3_256,
          }),
          modifiers: { src: stranger.edge.pre, dest: custodian },
        });
        const wire = concatBytes(
          ...stranger.edge.db.clonePreIter(stranger.edge.pre, 0),
          stranger.edge.endorse(outer, { pipelined: false, gvrsn: Vrsn_1_0 }),
          ...essrChunks([new Texter({ raw: sealed, code: MtrDex.Bytes_L0 })], { gvrsn: Vrsn_1_0 }),
        );
        const crossed = yield* post(`${agent}/status`, wire);
        assert.equal(crossed.status, 400, "a box signer that is not the inner sender");

        // A replayed sealed request: the same bytes a second time.
        const capture = captureRefillWire(agent);
        try {
          yield* call(() => ask());
        } finally {
          capture.restore();
        }
        const replayed = yield* post(`${agent}/status`, capture.bodies[0]);
        // Pinned, not endorsed: custody keeps no memory of an answered sealed request, so the
        // same bytes are accepted and answered again (a replay of /push imports again, which is
        // idempotent). Whether KRAM's window bounds it is not checked here.
        assert.equal(replayed.status, 200, "a replayed sealed request is answered again");
      } finally {
        yield* stranger.close();
        yield* device.close();
        yield* serviceAccount.device.close();
      }
    });
  },
});

Deno.test({
  name: "a request whose thread failed to import still lists as answered, and is refused again",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld();
      const serviceAccount = yield* enroll(world, "service");
      const lane = yield* receiveCredential(world, serviceAccount);
      const { device, account, groupHab, grant, admit } = lane;
      const group = groupHab.pre;
      const agent = `${world.origin}/keri/custody/default/${lane.relay.aid}`;
      const walletDb = yield* createWalletBaser({ name: crypto.randomUUID(), temp: true });
      let second: Device | undefined;
      let first: Device | undefined = device;
      try {
        // The device shares the credential once; custody holds the whole thread.
        const { hby, runtime } = device.role;
        const wallet = new Wallet({
          hby,
          registry: runtime.acdc!.store,
          exc: runtime.exc,
          db: walletDb,
        });
        yield* call(() => wallet.recordAdmission(grant, admit, { consent: true }));
        const shared = yield* present(world, serviceAccount, device, wallet, lane, "shared-1");
        assert.equal(shared.result.body.state, "verified", JSON.stringify(shared.result.body));
        yield* scoped(function* () {
          const custody = yield* world.custody.agentForTest(account);
          yield* until(
            () => custody.runtime.exc.complete(shared.presentation.said),
            "the presentation Grant at custody",
          );
        });

        // The device is wiped. The verifier's Apply reaches the new store from its mailbox, and
        // the refill's thread import fails: the wallet holds the Apply and not the answer.
        first = undefined;
        const wiped = second = yield* wipeAndRejoin(world, device, lane);
        const { hby: reborn, runtime: rebornRuntime } = wiped.role;
        const rebornWalletDb = yield* createWalletBaser({ name: crypto.randomUUID(), temp: true });
        try {
          const rebornWallet = new Wallet({
            hby: reborn,
            registry: rebornRuntime.acdc!.store,
            exc: rebornRuntime.exc,
            db: rebornWalletDb,
          });
          let restored = false;
          let answered: ReadonlySet<string> = new Set();
          const session = answeringSession(
            world,
            wiped,
            rebornWallet,
            group,
            () => restored,
            () => answered,
          );
          yield* learnDirectory(world, wiped, serviceAccount.group);
          const mailboxApply = applyOf(reborn, group, "shared-1");
          yield* until(() => !!mailboxApply(), "the mailbox's Apply of shared-1 at the new store");

          const status = yield* walletStatus(agent, wiped, group);
          yield* call(() =>
            refill(world, agent, wiped, rebornWallet, group, status, { failThreadImport: true })
          );
          restored = true;
          answered = new Set(status.presentations.map((thread) => thread.apply));
          const held = session.wallet.credentials.applies(group, { includeAnswered: true });
          const apply = held.find((candidate) => candidate.apply === mailboxApply());
          assert.equal(apply?.state === "answered", false, "keri-ts reads the request as open");

          // custody's answer says otherwise: it lists as answered, and answering is refused.
          const listed = yield* call(() => listRequests(session));
          assert.deepEqual(
            listed.map((request) => [request.requestId, request.answered]),
            [["shared-1", true]],
          );
          const [credential] = listCredentials(session);
          yield* call(() =>
            assert.rejects(presentCredential(session, listed[0], credential), /already answered/)
          );
        } finally {
          yield* rebornWalletDb.close(true);
        }
      } finally {
        yield* walletDb.close(true);
        if (second) yield* second.close();
        if (first) yield* first.close();
        yield* serviceAccount.device.close();
      }
    });
  },
});
