/**
 * A holder's edge through its CustodyAgent, for the end-to-end tests of the custodian-held
 * wallet (tests/kernel_relay_test.ts, tests/kernel_refill_test.ts): an edge store whose runtime runs
 * keri-ts relay mode with the agent as the relay, the credential lane that gives it a credential
 * from a service-led account on this host, and the presentation to that service-led account as verifier with
 * the edge's Unblind.
 *
 * The service-led account's administrator edge enrolls as today's device (tests/helpers/kernel.ts); a
 * second store of it relays through the service-led account's agent (tests/kernel_credentials_test.ts). The issuance and the verifier's request are written as the issuer and
 * verifier routes write them, with the holder OOBI the routes name:
 * `{custody URL}/{agent AID}/oobi/{root}/mailbox/{agent AID}`.
 */
import { strict as assert } from "node:assert";
import { type Siger, Signer } from "cesr";
import { call, type Operation, run, scoped, sleep, spawn } from "effection";
import { Wallet } from "@keri-ts/wallet";
import { createHabery } from "keri-ts/db/lmdb";
import {
  addMailbox,
  answerUnblind,
  approveGroupIssuanceExchange,
  completeGroupMailbox,
  createAgentRuntime,
  endpointRoleAccepted,
  FetchHttpClient,
  type Hab,
  type HttpClient,
  issuanceStatus,
  listGroupDisclosures,
  messagize,
  posterDelivery,
  proposeGroupAdmit,
  proposeGroupMailbox,
  proposeGroupNegotiation,
  proposeGroupPresentation,
  Receiptor,
  type Relay,
  resolveOobi,
  Roles,
  runAgentRuntime,
  systemClock,
  unblindingStatus,
  waitForGroupIpex,
} from "keri-ts/runtime";
import { edgeInception } from "../../src/client/edge-evidence.ts";
import { walletKramConfig } from "../../src/keri/kram.ts";
import { signHttpRequest } from "../../src/signing/http.ts";
import { bytesToBase64 } from "../../src/keri/bytes.ts";
import { ADDRESS } from "./schemas.ts";
import {
  adoptRoot,
  authorAsEdge,
  type Device,
  type enroll,
  openIssuance,
  operation,
  pendingGrants,
  readPairing,
  signUp,
  until,
  untilAsync,
  withAgent,
  type World,
} from "./kernel.ts";

// deno-lint-ignore no-explicit-any
export type Reply = { status: number; body: any };
type ServiceAccount = ReturnType<typeof enroll> extends Operation<infer O> ? O : never;

export const HOLDER = "holder@example.test";
export const ATTRIBUTES = {
  name: "Alex Holder",
  mailingAddress: {
    streetAddress: "123 Main St",
    addressLocality: "Springfield",
    addressRegion: "EX",
    postalCode: "00101",
  },
};
const FAST = { tockMs: 10, sweepTocks: 50 };

/** Read a signed route once a second (the app allows 120 requests a minute) until `done`. */
export function* poll(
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
  throw new Error(`timed out waiting for ${what}`);
}

/**
 * An edge store as the custodian-held wallet opens one, before it knows its relay: a held
 * non-transferable key (`key`, or a new one), the edge adopted from its signed inception, and
 * requests to the product API signed by the edge.
 */
function* openEdgeStore(
  world: World,
  key: Uint8Array = crypto.getRandomValues(new Uint8Array(32)),
) {
  const config = yield* call(() => fetch(`${world.origin}/v1/config`).then((r) => r.json()));
  const signer = new Signer({ code: "A", raw: key, transferable: false });
  const hby = yield* createHabery({
    name: crypto.randomUUID(),
    temp: true,
    skipConfig: true,
    bran: "relayEdgeBran0123456789",
    heldSigners: [signer],
  });
  const event = edgeInception(signer.verfer.qb64);
  const sigers = [signer.sign(event.raw, { index: 0 }) as Siger];
  const edge = hby.makeSignedHab("edge", undefined, { serder: event, sigers });
  const inception = bytesToBase64(messagize(event, { sigers, pipelined: false }));
  function* request(path: string, body?: unknown) {
    const unsigned = new Request(`${world.origin}${path}`, {
      method: body === undefined ? "GET" : "POST",
      ...(body === undefined
        ? {}
        : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    });
    return yield* call(async () => {
      const signed = await signHttpRequest(unsigned, {
        signer,
        resource: edge.pre,
        tenant: "default",
        maxBodyBytes: body === undefined ? 0 : 16384,
      });
      const response = await fetch(signed);
      return { status: response.status, body: await response.json() };
    });
  }
  return { config, key, signer, hby, edge, inception, request };
}

/**
 * Start the store's runtime in relay mode with `relay` as its relay, onboarded in keri-ts's order
 * (the agent's OOBI, then the edge's `mailbox` reply posted to `{agent path}/mailboxes`). Returns a
 * {@link Device} over that runtime and the dependencies keri-ts's mailbox steps take.
 */
function* startRelayRuntime(
  store: ReturnType<typeof openEdgeStore> extends Operation<infer S> ? S : never,
  relay: Relay,
) {
  const { config, hby, edge } = store;
  // Every request the runtime makes, as method and URL. keri-ts's egress guard sits outside this
  // client, so a request to another origin fails before it is recorded.
  const sent: { method: string; url: string }[] = [];
  const fetcher = new FetchHttpClient();
  const http: HttpClient = {
    request(url, init) {
      sent.push({ method: init?.method ?? "GET", url });
      return fetcher.request(url, init);
    },
    open(url, init) {
      sent.push({ method: init?.method ?? "GET", url });
      return fetcher.open(url, init);
    },
  };
  const runtime = yield* createAgentRuntime(hby, http, systemClock, {
    relay,
    kram: walletKramConfig(config.kram.exchange_lifetime_ms),
    ownerPacing: FAST,
    publisherPacing: FAST,
    protocolPacing: FAST,
    pollerPacing: FAST,
    mailboxPolling: {
      maxPollDurationMs: 200,
      readIdleTimeoutMs: 200,
      refusalInitialMs: 100,
      refusalMaxMs: 400,
    },
  });
  let worker = yield* spawn(() => runAgentRuntime(runtime, { hab: edge, pollMailbox: true }));
  yield* until(() => hby.db.roobi.get(relay.oobi)?.state === "resolved", "the agent's OOBI");
  const deps = {
    hby,
    http: runtime.http,
    reactor: runtime.reactor,
    protocol: runtime.protocol,
    publisher: runtime.kelPublisher,
  };
  assert.equal((yield* addMailbox(deps, edge, relay.aid)).state, "authorized");
  const device: Device = {
    role: { hby, runtime },
    sent,
    edge,
    key: store.key,
    signer: store.signer,
    config,
    tenant: "default",
    inception: store.inception,
    request: store.request,
    *restart(hab, pollMailbox = true) {
      yield* worker.halt();
      worker = yield* spawn(() => runAgentRuntime(runtime, { hab, pollMailbox }));
    },
    *close() {
      yield* worker.halt();
      yield* runtime.close();
      yield* hby.close(true);
    },
  };
  return { device, deps };
}

/**
 * A holder's edge signed up through the product API, then relaying through the CustodyAgent the
 * pairing read names. Returns the {@link Device}, the relay, and the sign-up's operation id.
 */
export function* openRelayEdge(world: World) {
  const store = yield* openEdgeStore(world);
  const operationId = yield* signUp(world, store, HOLDER);
  let relay: Relay | null | undefined;
  yield* untilAsync(async () => {
    const pairing = await run(() => readPairing(store));
    if (pairing.enrollment.expected) relay = pairing.agent;
    return !!relay;
  }, "custody to name the root and its agent");
  return { ...(yield* startRelayRuntime(store, relay!)), relay: relay!, operationId };
}

/** Another store of an enrolled edge (a wiped browser, a second device): the same key, empty. */
export function* openSecondStore(world: World, device: Device, relay: Relay) {
  const store = yield* openEdgeStore(world, device.key);
  assert.equal(store.edge.pre, device.edge.pre);
  return yield* startRelayRuntime(store, relay);
}

/**
 * The service-led account's directory as the holder's store learns it: the service-led account's
 * OOBI, resolved through the agent. No schema: the store resolves the schema of a Grant from its
 * own agent ({@link resolveEscrowedSchemas}). Returns the service-led account's OOBI.
 */
export function* learnDirectory(
  world: World,
  device: Device,
  serviceAccount: string,
  tenant = "default",
): Operation<string> {
  const { hby, runtime } = device.role;
  const directory = yield* call(() =>
    fetch(`${world.origin}/v1/tenants/${tenant}/directory`).then((r) => r.json())
  );
  const { oobi } = directory.participants.find((p: { aid: string }) => p.aid === serviceAccount);
  const resolved = yield* resolveOobi({ oobiery: runtime.oobiery, db: hby.db }, oobi);
  assert.equal(resolved.status.state, "resolved", JSON.stringify(resolved.status));
  return oobi;
}

/**
 * Enroll a holder through a relaying edge and give it a credential from `serviceAccount`, through its agent:
 * the edge authors the root and delivers it to the custodian through its Poster (one `/fwd` to the
 * agent), the group names its agent `mailbox`, the service-led account issues to the root at its agent,
 * the edge approves the key exchange and admits. Returns once the custodian holds what
 * reconstitution reads: the disclosure, the issuer's registry state and the registry root the
 * edge's replicator sealed to it.
 */
export function* receiveCredential(
  world: World,
  serviceAccount: ServiceAccount,
  {
    tenant = "default",
    issuerWorld = world,
    issue,
  }: {
    /** The issuer's tenant; the holder's is always `default`. */
    tenant?: string;
    /** The host the issuer is on: by default the holder's own. */
    issuerWorld?: World;
    /**
     * Open the issuance to the holder root `group`, whose OOBI is `holderOobi`, and return its
     * operation id; by default as the issuer route writes it.
     */
    issue?: (group: string, holderOobi: string) => Operation<string>;
  } = {},
) {
  const { device, relay, deps, operationId } = yield* openRelayEdge(world);
  try {
    const { hby, runtime } = device.role;
    const ops = runtime.operations!;
    yield* authorAsEdge(device);
    yield* untilAsync(
      async () => (await run(() => operation(world, operationId))).state === "account_ready",
      "the holder's enrollment",
    );
    const pairing = yield* readPairing(device);
    const account = pairing.account.id;
    assert.equal(world.custody.aidOf(account), relay.aid);
    const groupHab = yield* adoptRoot(device, pairing);
    const group = groupHab.pre;

    // The group names its agent `mailbox`: the edge's signature alone completes the reply, the
    // proposal reaches the custodian through the agent, and the reply is posted to it.
    yield* proposeGroupMailbox(hby, runtime.protocol, runtime.postman, groupHab, relay.aid);
    assert.equal((yield* completeGroupMailbox(deps, groupHab, relay.aid)).state, "authorized");

    const serviceOobi = yield* learnDirectory(issuerWorld, device, serviceAccount.group, tenant);
    // Issue, as `POST /v1/issuer/credentials` writes it, to the root at its agent.
    const holderOobi =
      `${world.origin}/keri/custody/default/${relay.aid}/oobi/${group}/mailbox/${relay.aid}`;
    const issueId = issue ? yield* issue(group, holderOobi) : yield* openIssuance(
      issuerWorld,
      serviceAccount,
      { holder: group, oobi: holderOobi },
      ATTRIBUTES,
    );
    let grant: string | undefined;
    yield* until(
      () => {
        grant = pendingGrants(device.role, groupHab)[0]?.grant;
        return !!grant;
      },
      "the Grant at the edge",
      120_000,
    );
    // The issuer's agent introduced the account to the CustodyAgent before the Grant: it holds the
    // service-led account root's route, so it can forward the edge's key-exchange reply.
    yield* scoped(function* () {
      const custody = yield* world.custody.agentForTest(account);
      assert.ok(
        endpointRoleAccepted(custody.hby, serviceAccount.group, Roles.agent, serviceAccount.agent!),
        "the CustodyAgent holds the service-led account root's agent end role",
      );
    });
    approveGroupIssuanceExchange(ops.issuance, grant!);
    yield* until(
      () => {
        const read = issuanceStatus(ops.issuance, grant!);
        return read.state === "active" && read.needs === "admit";
      },
      "the edge's turn to admit",
      120_000,
    );
    const admit = yield* proposeGroupAdmit(ops.groupIpex, {
      hab: groupHab,
      grant: grant!,
      message: "",
    });
    assert.equal(
      (yield* waitForGroupIpex(ops.groupIpex, admit.said, { timeoutMs: 30_000 })).status.state,
      "done",
    );
    const issued = yield* poll(
      () => serviceAccount.device.request(`/v1/credential-operations/${issueId}`),
      (r) => r.body.state !== "pending",
      "issued",
    );
    assert.equal(issued.body.state, "issued", JSON.stringify(issued.body));
    const credential: string = issued.body.credential.said;
    const [{ registry }] = yield* call(() =>
      issuerWorld.sql<{ registry: string }[]>`SELECT outcome->>'registry' AS registry
        FROM operations WHERE id=${issueId}`
    );
    const issuerHead = yield* withAgent(issuerWorld, serviceAccount.account, function* (agent) {
      return agent.runtime.acdc!.store.headEvent(registry)!.said;
    }, tenant);
    yield* scoped(function* () {
      const custody = yield* world.custody.agentForTest(account);
      yield* until(() => custody.runtime.exc.complete(admit.said), "the custodian's Admit");
      assert.deepEqual(
        listGroupDisclosures(custody.hby, custody.runtime.exc, group).map((
          row,
        ) => [row.grant, row.admit, row.role]),
        [[grant, admit.said, "holder"]],
      );
      assert.equal(custody.runtime.acdc!.store.headEvent(registry)?.said, issuerHead);
      yield* until(
        () => custody.runtime.registryRoot!.held(group).includes(registry),
        "the custodian to hold the registry root",
      );
    });
    return {
      device,
      relay,
      account,
      groupHab,
      grant: grant!,
      admit: admit.said,
      credential,
      registry,
      issueId,
      issuerHead,
      holderOobi,
      serviceOobi,
    };
  } catch (error) {
    yield* device.close();
    throw error;
  }
}

/**
 * The service-led account as verifier asks the root, by its OOBI through the request route, for
 * the credential of `grant`, the edge of `device`
 * offers it, the verifier agrees, the edge grants and consents to answer the verifier's Unblind.
 * `wallet` is the edge's wallet over the store, which holds the admission. Returns the
 * presentation and the verifier's result.
 */
export function* present(
  world: World,
  serviceAccount: ServiceAccount,
  device: Device,
  wallet: Wallet,
  lane: { groupHab: Hab; grant: string; holderOobi: string },
  request_id: string,
  /** Whether the verifier's Unblind is still live to read: false across a restart of its agent. */
  unblindLive = true,
  /** The verifier's tenant. */
  tenant = "default",
) {
  const { hby, runtime } = device.role;
  const ops = runtime.operations!;
  const { groupHab } = lane;
  const group = groupHab.pre;
  const presenting = {
    hby,
    rgy: runtime.acdc!,
    exc: runtime.exc,
    receiptor: new Receiptor(hby, runtime.protocol, runtime.http, runtime.clock),
    reactor: runtime.reactor,
    protocol: runtime.protocol,
    delivery: posterDelivery(runtime.postman),
    clock: runtime.clock,
    views: wallet,
  };
  const selection = { fromGrant: lane.grant, presenterAuthorized: true };
  // The verifier names the holder by its OOBI, as any verifier may.
  const asked = yield* serviceAccount.device.request("/v1/verifier/requests", {
    schema: ADDRESS,
    holder: { oobi: lane.holderOobi },
    request_id,
  });
  assert.equal(asked.status, 202, JSON.stringify(asked.body));
  assert.equal(asked.body.holder, group);
  const exchanged = (route: string, match: (sad: Record<string, unknown>) => boolean) => {
    for (const [, exn] of hby.db.exns.getTopItemIter()) {
      if (exn.route === route && match(exn.sad!) && runtime.exc.complete(exn.said!)) {
        return exn.said!;
      }
    }
  };
  let apply: string | undefined;
  yield* until(
    () =>
      !!(apply = exchanged(
        "/ipex/apply",
        (sad) => sad.ri === group && (sad.a as { request?: string }).request === request_id,
      )),
    "the Apply at the edge",
    120_000,
  );
  const offer = yield* proposeGroupNegotiation(presenting, ops.groupIpex, {
    verb: "offer",
    hab: groupHab,
    selection,
    options: { recipient: serviceAccount.group, message: "", priorSaid: apply! },
  });
  let agree: string | undefined;
  yield* until(
    () => !!(agree = exchanged("/ipex/agree", (sad) => sad.p === offer.said)),
    "the verifier's Agree at the edge",
    120_000,
  );
  const presentation = yield* proposeGroupPresentation(presenting, ops.groupIpex, {
    hab: groupHab,
    selection,
    options: { recipient: serviceAccount.group, message: "", priorSaid: agree! },
  });
  yield* until(
    () => runtime.exc.retainedInput(presentation.said) !== null,
    "the presentation Grant at the edge",
  );
  answerUnblind(ops.unblinding, presentation.said, {
    states: ["issued", "revoked", ""],
    proposer: device.edge.pre,
  });
  const result = yield* poll(
    () => serviceAccount.device.request(`/v1/verifier/requests/${request_id}`),
    (r) => r.body.result !== null,
    "the verifier's result",
  );
  if (!unblindLive) return { presentation, result };
  yield* withAgent(world, serviceAccount.account, function* (agent) {
    assert.deepEqual(
      unblindingStatus(agent.runtime.operations!.unblinding, presentation.said, {
        role: "requester",
      }),
      { role: "requester", state: "done" },
    );
  }, tenant);
  return { presentation, result };
}
