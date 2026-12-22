/**
 * Internal HTTP authentication: the gateway and the role processes take
 * KERI-signed requests only, from the AIDs they pinned. Real service identities, real OOBI
 * resolution and real listeners; the stores are the memory engines.
 */
import { publicUrls } from "../src/core/public-urls.ts";
import { strict as assert } from "node:assert";
import { call, type Operation, resource, run } from "effection";
import {
  authenticateInternal,
  healthResponse,
  signInternal,
  unauthenticated,
} from "../src/core/app/internal.ts";
import { createApp } from "../src/adapters/http/app.ts";
import { HttpAgentVerifier } from "../src/adapters/http/agent-verifier.ts";
import { HttpGatewayReports } from "../src/adapters/http/gateway-reports.ts";
import { HttpRoleDispatch } from "../src/adapters/http/role-dispatch.ts";
import { sendPending } from "../src/core/app/role-reports.ts";
import { connection } from "../src/core/flow/connection.ts";
import type { DispatchRequest } from "../src/core/ports/role-dispatch.ts";
import { HttpPeerAnnouncements } from "../src/adapters/http/internal.ts";
import { serveHttp } from "../src/adapters/http/server.ts";
import {
  InternalPeers,
  PeerRefused,
  REFRESH_INTERVAL_MS,
  SIGNATURE_WINDOW_SECONDS,
} from "../src/core/app/peers.ts";
import type { Clock } from "../src/core/ports/clock.ts";
import type { PeerKeys } from "../src/core/ports/peer-keys.ts";
import { useServiceAgents } from "../src/roles/agent.ts";
import { type ServiceIdentity, useServiceIdentity } from "../src/roles/identity.ts";
import { SERVER_KRAM } from "../src/keri/kram.ts";
import { roleKey } from "../src/runtime/secrets.ts";
import { signHttpRequest } from "../src/signing/http.ts";
import { useTempDirectory } from "./fixtures/directory.ts";
import { newAccount, viewIn, writeIn } from "./ports/harness.ts";
import { InProcessGatewayReads } from "../src/adapters/in-process/gateway-reads.ts";
import { MemoryDatabase, MemoryRoleDatabase } from "./support/memory/database.ts";
import { WatchedDatabase } from "./support/watched.ts";
import type { RoleDatabase } from "../src/core/ports/role-stores.ts";
import { emptyState } from "./support/memory/state.ts";
import { GatewayPins } from "../src/core/app/gateway-pins.ts";
import { RolePins } from "../src/core/app/role-pins.ts";
import { type AccountRef, RoleIntake } from "../src/core/app/role-intake.ts";
import { freePort } from "./helpers/ports.ts";

const START = Date.parse("2030-01-01T00:00:00.000Z");

/** A clock the test moves; every Peers and every signature in a test reads it. */
function manualClock(): Clock & { advance(seconds: number): void; at(seconds: number): Clock } {
  let now = START;
  return {
    now: () => new Date(now),
    advance: (seconds) => void (now += seconds * 1000),
    at: (seconds) => ({ now: () => new Date(now + seconds * 1000) }),
  };
}

/** A service identity of its own, answering at a free port that only its OOBI handler serves. */
function* standIn(dir: string, slot: string): Operation<ServiceIdentity & { url: string }> {
  const port = freePort();
  const url = `http://127.0.0.1:${port}`;
  const identity = yield* useServiceIdentity({
    directory: `${dir}/${crypto.randomUUID()}/identity`,
    key: crypto.getRandomValues(new Uint8Array(32)),
    slot,
    url,
  });
  yield* resource<void>(function* (provide) {
    const server = Deno.serve(
      { hostname: "127.0.0.1", port, onListen() {} },
      (request) =>
        run(function* () {
          return (yield* identity.serve(request)) ?? new Response("Not Found", { status: 404 });
        }),
    );
    try {
      yield* provide();
    } finally {
      yield* call(() => server.shutdown());
    }
  });
  return Object.assign(identity, { url });
}

/** `identity`'s signature on a JSON POST to `url`, at `clock`'s time. */
function signed(
  url: string,
  identity: ServiceIdentity,
  clock: Clock,
  body: unknown = { hello: "world" },
  tenant = "default",
): Promise<Request> {
  return signInternal(
    new Request(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    identity,
    tenant,
    clock,
  );
}

/** The error `operation` refuses with; fails when it does not. */
function* refusal(operation: Operation<unknown>): Operation<Error> {
  try {
    yield* operation;
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected a refusal");
}

async function statusOf(request: Request): Promise<number> {
  const response = await fetch(request);
  await response.body?.cancel();
  return response.status;
}

/** The gateway's identity and app, serving its OOBI and its internal surface at a free port. */
function* useGateway(dir: string, clock: Clock, specs: { slot: string; url: string }[]) {
  const port = freePort();
  const origin = `http://127.0.0.1:${port}`;
  const identity = yield* useServiceIdentity({
    directory: `${dir}/gateway/identity`,
    key: crypto.getRandomValues(new Uint8Array(32)),
    slot: "gateway",
    url: origin,
  });
  const db = new MemoryDatabase();
  const peers = new InternalPeers({
    specs,
    book: new GatewayPins(db),
    keys: identity,
    announcements: new HttpPeerAnnouncements(),
    clock,
  });
  yield* serveHttp({
    urls: publicUrls(origin),
    hostname: "127.0.0.1",
    port,
    clock,
    db,
    emails: {} as never,
    internal: { identity, peers, origin },
  });
  return { identity, peers, origin, db };
}

Deno.test("the gateway refuses an unsigned, forged, stale or replayed internal request", async () => {
  await run(function* () {
    const dir = yield* useTempDirectory("diddaemon-internal-");
    const clock = manualClock();
    const agent = yield* standIn(dir, "agent");
    const stranger = yield* standIn(dir, "agent");
    const gateway = yield* useGateway(dir, clock, [{ slot: "agent", url: agent.url }]);
    assert.equal(yield* gateway.peers.establish("agent"), "pinned");
    assert.equal(gateway.peers.ready(), true);
    const url = `${gateway.origin}/internal/operations/${crypto.randomUUID()}/report`;

    // No signature at all.
    assert.equal(
      yield* call(() => statusOf(new Request(url, { method: "POST", body: "{}" }))),
      401,
    );
    // A signature that verifies, by an AID the gateway never pinned.
    assert.equal(yield* call(async () => statusOf(await signed(url, stranger, clock))), 401);
    // A pinned AID's signature over one body, with another body.
    const original = yield* call(() => signed(url, agent, clock, { amount: 1 }));
    const swapped = new Request(url, {
      method: "POST",
      headers: original.headers,
      body: JSON.stringify({ amount: 1000000 }),
    });
    assert.equal(yield* call(() => statusOf(swapped)), 401);
    // Signed without a nonce.
    const nonceless = yield* call(() =>
      signHttpRequest(
        new Request(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        }),
        {
          signer: agent.signer,
          resource: agent.aid,
          tenant: "default",
          maxBodyBytes: 1024,
          created: Math.floor(clock.now().getTime() / 1000),
        },
      )
    );
    assert.equal(yield* call(() => statusOf(nonceless)), 401);
    // Outside the window, in either direction.
    const past = clock.at(-(SIGNATURE_WINDOW_SECONDS + 5));
    const future = clock.at(SIGNATURE_WINDOW_SECONDS + 5);
    for (const when of [past, future]) {
      assert.equal(yield* call(async () => statusOf(await signed(url, agent, when))), 401);
    }

    // A fresh request from the pinned AID passes the gate: the report route reads its body, finds
    // no report in it (400), and refuses nothing on the signature's account.
    const fresh = yield* call(() => signed(url, agent, clock));
    const replay = fresh.clone();
    assert.equal(yield* call(() => statusOf(fresh)), 400);
    // The same signed request again carries the same nonce.
    assert.equal(yield* call(() => statusOf(replay)), 401);
    // Even once its created time has left the window the nonce's memory is not needed: stale.
    clock.advance(SIGNATURE_WINDOW_SECONDS + 5);
    const older = yield* call(() => signed(url, agent, clock.at(-(SIGNATURE_WINDOW_SECONDS + 5))));
    assert.equal(yield* call(() => statusOf(older)), 401);
    // A new request, new nonce, is fine.
    assert.equal(yield* call(async () => statusOf(await signed(url, agent, clock))), 400);
  });
});

Deno.test("every path under /internal/ needs a signature, whatever route it names", async () => {
  await run(function* () {
    const dir = yield* useTempDirectory("diddaemon-internal-");
    const clock = manualClock();
    const gateway = yield* useGateway(dir, clock, []);
    for (
      const path of [
        "/internal/operations/x/report",
        "/internal/accounts/y/facts",
        "/internal/requests",
        "/internal/",
        "/internal/nothing",
      ]
    ) {
      for (const method of ["GET", "POST", "PUT", "DELETE"]) {
        const body = method === "GET" || method === "DELETE" ? undefined : "{}";
        const status = yield* call(() =>
          statusOf(new Request(`${gateway.origin}${path}`, { method, body }))
        );
        assert.equal(status, 401, `${method} ${path}`);
      }
    }
  });
});

Deno.test("a pinned slot refuses a different AID, and a configured AID that does not resolve pins nothing", async () => {
  await run(function* () {
    const dir = yield* useTempDirectory("diddaemon-internal-");
    const clock = manualClock();
    const original = yield* standIn(dir, "agent");
    const impostor = yield* standIn(dir, "agent");
    const db = new MemoryDatabase();
    const me = yield* standIn(dir, "gateway");

    // `agent` is pinned to the original AID; the process now answering at the slot's URL has
    // another.
    yield* new GatewayPins(db).pin("agent", original.aid, clock.now());
    const peers = new InternalPeers({
      specs: [{ slot: "agent", url: impostor.url }, { slot: "registry", url: original.url }],
      book: new GatewayPins(db),
      keys: me,
      announcements: new HttpPeerAnnouncements(),
      clock,
    });
    assert.equal(yield* peers.establish("agent"), "refused");
    assert.equal(peers.state("agent"), "refused");
    assert.equal(peers.ready(), false);
    const pins = yield* new GatewayPins(db).all();
    assert.deepEqual(pins.map((pin) => [pin.slot, pin.aid]), [["agent", original.aid]]);
    // The impostor's signature is no better than a stranger's.
    const request = yield* call(() => signed(`http://127.0.0.1:1/internal/x`, impostor, clock));
    yield* refusal(authenticateInternal(peers, request, "http://127.0.0.1:1"));

    // A configured AID wins over announcing, and one the URL does not serve resolves to nothing.
    const configured = new InternalPeers({
      specs: [{ slot: "registry", url: impostor.url, aid: original.aid }],
      book: new GatewayPins(db),
      keys: me,
      clock,
    });
    assert.equal(yield* configured.establish("registry"), "waiting");
    assert.equal((yield* new GatewayPins(db).all()).length, 1, "nothing was pinned");
  });
});

/** `keys` counting the resolutions it is asked for. */
function counting(keys: PeerKeys): PeerKeys & { resolutions: number } {
  const counter = {
    resolutions: 0,
    current: (aid: string) => keys.current(aid),
    *resolve(aid: string, url: string) {
      counter.resolutions++;
      return yield* keys.resolve(aid, url);
    },
  };
  return counter;
}

Deno.test("a role key rotation is accepted after one re-resolution, without a restart", async () => {
  await run(function* () {
    const dir = yield* useTempDirectory("diddaemon-internal-");
    const clock = manualClock();
    const agent = yield* standIn(dir, "agent");
    const me = yield* standIn(dir, "gateway");
    const keys = counting(me);
    const db = new MemoryDatabase();
    const peers = new InternalPeers({
      specs: [{ slot: "agent", url: agent.url }],
      book: new GatewayPins(db),
      keys,
      announcements: new HttpPeerAnnouncements(),
      clock,
    });
    assert.equal(yield* peers.establish("agent"), "pinned");
    const origin = "http://127.0.0.1:9";
    const url = `${origin}/internal/x`;
    const authenticate = function* () {
      return yield* authenticateInternal(
        peers,
        yield* call(() => signed(url, agent, clock)),
        origin,
      );
    };
    yield* authenticate();
    clock.advance(REFRESH_INTERVAL_MS / 1000 + 1);
    const resolved = keys.resolutions;

    const before = agent.signer.verfer.qb64;
    agent.rotate();
    assert.notEqual(agent.signer.verfer.qb64, before);
    const caller = yield* authenticate();
    assert.equal(caller.aid, agent.aid);
    assert.equal(keys.resolutions, resolved + 1, "one re-resolution");
    yield* authenticate();
    assert.equal(keys.resolutions, resolved + 1, "none for the next request");

    // A second rotation inside the refresh interval is not chased; after it, it is.
    agent.rotate();
    const waiting = yield* refusal(authenticate());
    assert.match(waiting.message, /unknown signing key/);
    assert.equal(keys.resolutions, resolved + 1, "rate limited");
    clock.advance(REFRESH_INTERVAL_MS / 1000 + 1);
    yield* authenticate();
    assert.equal(keys.resolutions, resolved + 2);
  });
});

Deno.test("a role takes the gateway's signature only, pins its AID, and follows its rotation", async () => {
  await run(function* () {
    const dir = yield* useTempDirectory("diddaemon-internal-");
    const clock = manualClock();
    const vaultKey = crypto.getRandomValues(new Uint8Array(32));
    const gateway = yield* useGateway(dir, clock, []);
    const stranger = yield* standIn(dir, "gateway");

    const rolePort = freePort();
    const roleUrl = `http://127.0.0.1:${rolePort}`;
    const identity = yield* useServiceIdentity({
      directory: `${dir}/agent/identity`,
      key: roleKey(vaultKey, "agent"),
      slot: "agent",
      url: roleUrl,
    });
    const roleDb = new MemoryRoleDatabase();
    const peers = new InternalPeers({
      specs: [{ slot: "gateway", url: gateway.origin }],
      book: new RolePins(roleDb),
      keys: identity,
      announcements: new HttpPeerAnnouncements(),
      clock,
    });
    const agent = yield* useServiceAgents({
      dataDir: dir,
      roleKey: roleKey(vaultKey, "agent"),
      gatewayReads: new InProcessGatewayReads(
        new MemoryDatabase({ ...emptyState(), tenants: new Map() }),
        "agent",
      ),
      roleDb,
      port: rolePort,
      publicUrl: `${roleUrl}/keri/agent`,
      kram: SERVER_KRAM,
      registry: `${roleUrl}/keri/registry`,
      clock,
      internal: { identity, peers },
    });
    const verify = `${agent.url}/internal/default/${crypto.randomUUID()}/verify`;

    // The role publishes its AID, unsigned.
    const announced = yield* call(() => fetch(`${agent.url}/identity`).then((r) => r.json()));
    assert.equal(announced.aid, identity.aid);

    // Unsigned, and signed by a stranger; before the gateway is pinned nothing is accepted.
    assert.equal(
      yield* call(() => statusOf(new Request(verify, { method: "POST", body: "{}" }))),
      401,
    );
    assert.equal(
      yield* call(async () =>
        statusOf(await signed(verify, stranger, clock, { presented: "AAAA" }))
      ),
      401,
    );
    const early = yield* call(() => signed(verify, gateway.identity, clock));
    assert.equal(yield* call(() => statusOf(early)), 401, "not pinned yet");
    assert.equal(peers.state("gateway"), "waiting", "a stranger pinned nothing");

    // The role learns the gateway's AID from its announcement, resolves it and pins it.
    assert.equal(yield* peers.establish("gateway"), "pinned");
    const held = yield* viewIn(roleDb, (q) => call(() => q.peers.held("gateway")));
    assert.equal(held, gateway.identity.aid);
    const first = yield* call(() => signed(verify, gateway.identity, clock, { presented: "AAAA" }));
    const replay = first.clone();
    assert.equal(yield* call(() => statusOf(first)), 404);
    // A replay, a stale request, and a request for another tenant than the one signed.
    assert.equal(yield* call(() => statusOf(replay)), 401);
    const stale = clock.at(-(SIGNATURE_WINDOW_SECONDS + 5));
    assert.equal(
      yield* call(async () => statusOf(await signed(verify, gateway.identity, stale))),
      401,
    );
    // A stranger is refused now that the gateway is pinned, even with a good signature.
    assert.equal(yield* call(async () => statusOf(await signed(verify, stranger, clock))), 401);

    // The gateway's own call, through the verifier the app uses, is admitted: the agent answers
    // 404 for an account it has no agent for.
    const verifier = new HttpAgentVerifier(agent.url, gateway.identity, clock);
    const unknown = yield* refusal(
      call(() => verifier.verify("default", crypto.randomUUID(), "AAAA")),
    );
    assert.match(unknown.message, /HTTP 404/);

    // The gateway rotates its key; the role re-resolves once and goes on.
    clock.advance(REFRESH_INTERVAL_MS / 1000 + 1);
    gateway.identity.rotate();
    assert.equal(
      yield* call(async () => statusOf(await signed(verify, gateway.identity, clock))),
      404,
    );
  });
});

Deno.test("nothing under /internal/ is reached through a forwarded prefix", async () => {
  await run(function* () {
    const dir = yield* useTempDirectory("diddaemon-internal-");
    const clock = manualClock();
    const seen: string[] = [];
    const role = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, (request) => {
      seen.push(new URL(request.url).pathname);
      return new Response("role", { status: 200 });
    });
    const roleUrl = `http://127.0.0.1:${(role.addr as Deno.NetAddr).port}`;
    try {
      const gateway = yield* useGateway(dir, clock, []);
      const handle = createApp({
        urls: publicUrls(gateway.origin),
        clock,
        db: new MemoryDatabase(),
        emails: {} as never,
        internal: { identity: gateway.identity, peers: gateway.peers, origin: gateway.origin },
        roleUrls: { agent: roleUrl, custody: roleUrl, registry: roleUrl },
        kram: SERVER_KRAM,
      });
      const account = crypto.randomUUID();
      const attempts = [
        `/keri/agent/../internal/default/${account}/verify`,
        `/keri/agent/%2e%2e/internal/default/${account}/verify`,
        `/keri/agent/default/internal/default/${account}/verify`,
        `/keri/custody/%2e%2e/%2e%2e/internal/requests`,
        `/keri/registry/../internal/operations/${account}/report`,
      ];
      for (const path of attempts) {
        const response = yield* handle(
          new Request(`${gateway.origin}${path}`, { method: "POST", body: "{}" }),
        );
        yield* call(() => response.body?.cancel());
        // A path that normalizes out of its prefix lands on the signed gate; one that stays in it
        // is the role's own business, and the role serves no /internal/ under it.
        const escaped = new URL(`${gateway.origin}${path}`).pathname.startsWith("/internal/");
        if (escaped) assert.equal(response.status, 401, path);
      }
      // What was forwarded stays under its role's prefix, and nothing arrived at /internal/.
      assert.ok(seen.every((path) => path.startsWith("/keri/")), seen.join(" "));
    } finally {
      yield* call(() => role.shutdown());
    }
  });
});

Deno.test("the gateway is ready only when every role identity is resolved and pinned", async () => {
  await run(function* () {
    const dir = yield* useTempDirectory("diddaemon-internal-");
    const clock = manualClock();
    const agent = yield* standIn(dir, "agent");
    const registry = yield* standIn(dir, "registry");
    const gateway = yield* useGateway(dir, clock, [
      { slot: "agent", url: agent.url },
      { slot: "registry", url: registry.url },
      // Nothing answers here yet.
      { slot: "custody", url: `http://127.0.0.1:${freePort()}` },
    ]);
    assert.equal(gateway.peers.ready(), false);
    assert.equal(yield* gateway.peers.establish("agent"), "pinned");
    assert.equal(yield* gateway.peers.establish("registry"), "pinned");
    assert.equal(yield* gateway.peers.establish("custody"), "waiting");
    assert.equal(gateway.peers.ready(), false);
  });
});

Deno.test("a flood of requests naming foreign AIDs neither delays nor blocks the gateway's first verified request", async () => {
  await run(function* () {
    const dir = yield* useTempDirectory("diddaemon-internal-");
    const clock = manualClock();
    const vaultKey = crypto.getRandomValues(new Uint8Array(32));
    const gateway = yield* useGateway(dir, clock, []);
    const strangers: ServiceIdentity[] = [];
    for (let i = 0; i < 3; i++) strangers.push(yield* standIn(dir, "gateway"));

    const rolePort = freePort();
    const roleUrl = `http://127.0.0.1:${rolePort}`;
    const identity = yield* useServiceIdentity({
      directory: `${dir}/agent/identity`,
      key: roleKey(vaultKey, "agent"),
      slot: "agent",
      url: roleUrl,
    });
    const resolutions = counting(identity);
    const roleDb = new MemoryRoleDatabase();
    const peers = new InternalPeers({
      specs: [{ slot: "gateway", url: gateway.origin }],
      book: new RolePins(roleDb),
      keys: resolutions,
      announcements: new HttpPeerAnnouncements(),
      clock,
    });
    const agent = yield* useServiceAgents({
      dataDir: dir,
      roleKey: roleKey(vaultKey, "agent"),
      gatewayReads: new InProcessGatewayReads(
        new MemoryDatabase({ ...emptyState(), tenants: new Map() }),
        "agent",
      ),
      roleDb,
      port: rolePort,
      publicUrl: `${roleUrl}/keri/agent`,
      kram: SERVER_KRAM,
      registry: `${roleUrl}/keri/registry`,
      clock,
      internal: { identity, peers },
    });
    const verify = `${agent.url}/internal/default/${crypto.randomUUID()}/verify`;

    // Junk naming foreign AIDs, again and again inside one refresh interval, and stale junk.
    const started = performance.now();
    for (let round = 0; round < 5; round++) {
      for (const stranger of strangers) {
        const status = yield* call(async () => statusOf(await signed(verify, stranger, clock)));
        assert.equal(status, 401);
      }
      const old = clock.at(-(SIGNATURE_WINDOW_SECONDS + 5));
      const status = yield* call(async () => statusOf(await signed(verify, strangers[0], old)));
      assert.equal(status, 401);
    }
    assert.equal(resolutions.resolutions, 0, "no foreign AID was resolved");
    assert.ok(performance.now() - started < 5000, "the flood cost no OOBI wait");

    // The real gateway pins at once and its first request is verified.
    assert.equal(yield* peers.establish("gateway"), "pinned");
    const first = yield* call(() => signed(verify, gateway.identity, clock));
    assert.equal(yield* call(() => statusOf(first)), 404);
  });
});

Deno.test("a role that finds the gateway announcing another AID than the one it pinned refuses it and reports unhealthy", async () => {
  await run(function* () {
    const dir = yield* useTempDirectory("diddaemon-internal-");
    const clock = manualClock();
    const original = yield* standIn(dir, "gateway");
    const replacement = yield* standIn(dir, "gateway");
    const roleDb = new MemoryRoleDatabase();
    const me = yield* standIn(dir, "agent");
    yield* new RolePins(roleDb).pin("gateway", original.aid, clock.now());
    const peers = new InternalPeers({
      specs: [{ slot: "gateway", url: replacement.url }],
      book: new RolePins(roleDb),
      keys: me,
      announcements: new HttpPeerAnnouncements(),
      clock,
    });
    assert.equal(yield* peers.establish("gateway"), "refused");
    assert.match(peers.refusal("gateway")!, /is pinned/);
    const health = healthResponse({ role: "agent" }, { identity: me, peers });
    assert.equal(health.status, 503);
    assert.equal((yield* call(() => health.json())).gateway, "refused");
  });
});

Deno.test("a store failure on the auth path is a 503, not a refusal and not a 500", async () => {
  await run(function* () {
    const dir = yield* useTempDirectory("diddaemon-internal-");
    const clock = manualClock();
    const agent = yield* standIn(dir, "agent");
    const peers = new InternalPeers({
      specs: [{ slot: "agent", url: agent.url }],
      book: {
        // deno-lint-ignore require-yield
        *all() {
          throw new Error("the database is down");
        },
        // deno-lint-ignore require-yield
        *pin() {
          throw new Error("the database is down");
        },
      },
      keys: agent,
      clock,
    });
    const request = yield* call(() => signed("http://127.0.0.1:1/internal/x", agent, clock));
    const failure = yield* refusal(authenticateInternal(peers, request, "http://127.0.0.1:1"));
    assert.equal(unauthenticated(failure).status, 503);
    assert.equal(unauthenticated(new PeerRefused("unknown signer")).status, 401);
  });
});

/** An open issuance of a new account in the gateway's store; its id. */
function* openIssue(db: MemoryDatabase): Operation<string> {
  const account = yield* newAccount(db, "default");
  const id = crypto.randomUUID();
  yield* writeIn(db, (s) =>
    call(async () => {
      await s.operations.open({
        id,
        kind: "issue",
        account,
        payload: {},
        deadline: new Date(START + 600_000),
      });
    }));
  return id;
}

Deno.test("the gateway applies a pinned agent's signed report once, and refuses custody's", async () => {
  await run(function* () {
    const dir = yield* useTempDirectory("diddaemon-internal-");
    const clock = manualClock();
    const agent = yield* standIn(dir, "agent");
    const custodyRole = yield* standIn(dir, "custody");
    const gateway = yield* useGateway(dir, clock, [
      { slot: "agent", url: agent.url },
      { slot: "custody", url: custodyRole.url },
    ]);
    assert.equal(yield* gateway.peers.establish("agent"), "pinned");
    assert.equal(yield* gateway.peers.establish("custody"), "pinned");
    const id = yield* openIssue(gateway.db);
    const reports = new HttpGatewayReports(gateway.origin, agent, clock);
    const progress = { type: "progress", tenant: "default", step: "registry" } as const;

    assert.equal(yield* reports.send({ operation: id, seq: 1, body: progress }), "applied");
    // The same report again (a fresh signature, as after a restart), and an older one: no-ops.
    assert.equal(yield* reports.send({ operation: id, seq: 1, body: progress }), "stale");
    const outcome = { type: "outcome", tenant: "default", status: "done", outcome: {} } as const;
    assert.equal(yield* reports.send({ operation: id, seq: 2, body: outcome }), "applied");
    assert.equal(yield* reports.send({ operation: id, seq: 3, body: progress }), "ended");
    const ended = yield* viewIn(gateway.db, (q) => call(() => q.operations.get(id)));
    assert.deepEqual([ended?.status, ended?.step, ended?.agent_seq], ["done", null, 2]);

    // Custody's valid signature may not report on a credential operation.
    const other = yield* openIssue(gateway.db);
    const custody = new HttpGatewayReports(gateway.origin, custodyRole, clock);
    const forbidden = yield* refusal(
      custody.send({ operation: other, seq: 1, body: progress }),
    );
    assert.match(forbidden.message, /HTTP 403/);
    // An operation of another tenant is not found, and a body naming another tenant than the
    // signature covers is forbidden.
    const mismatch = yield* refusal(
      new HttpGatewayReports(gateway.origin, agent, clock).send({
        operation: other,
        seq: 1,
        body: { ...progress, tenant: "other" },
      }),
    );
    assert.match(mismatch.message, /HTTP 404/);
    const route = `${gateway.origin}/internal/operations/${other}/report`;
    assert.equal(
      yield* call(async () =>
        statusOf(await signed(route, agent, clock, { seq: 1, ...progress, tenant: "other" }))
      ),
      403,
    );
    // An operation the gateway does not have, and a body that is no report.
    const unknown = yield* refusal(
      reports.send({ operation: crypto.randomUUID(), seq: 1, body: progress }),
    );
    assert.match(unknown.message, /HTTP 404/);
    // Sending it again would be answered the same, so the role's report stage drops it.
    const roleDb = new MemoryRoleDatabase();
    const orphan = { subject: crypto.randomUUID(), account: crypto.randomUUID() };
    yield* writeIn(
      roleDb,
      (s) => call(() => s.reports.put({ ...orphan, body: progress, terminal: false }, clock.now())),
    );
    assert.equal(yield* sendPending({ db: roleDb, clock, reports }), 0);
    assert.equal(
      yield* viewIn(roleDb, (q) => call(() => q.reports.get(orphan.subject))),
      undefined,
    );
    const url = `${gateway.origin}/internal/operations/${other}/report`;
    assert.equal(
      yield* call(async () => statusOf(await signed(url, agent, clock, { seq: 0 }))),
      400,
    );
    const untouched = yield* viewIn(gateway.db, (q) => call(() => q.operations.get(other)));
    assert.deepEqual([untouched?.status, untouched?.agent_seq], ["open", 0]);
  });
});

/**
 * An agent role with an inbox on `roleDb`, serving the gateway's signed dispatch at a free port,
 * and the gateway's dispatch to it.
 */
function* useIntakeRole(roleDb: RoleDatabase) {
  const dir = yield* useTempDirectory("diddaemon-internal-");
  const clock = manualClock();
  const vaultKey = crypto.getRandomValues(new Uint8Array(32));
  const gateway = yield* useGateway(dir, clock, []);
  const rolePort = freePort();
  const roleUrl = `http://127.0.0.1:${rolePort}`;
  const identity = yield* useServiceIdentity({
    directory: `${dir}/agent/identity`,
    key: roleKey(vaultKey, "agent"),
    slot: "agent",
    url: roleUrl,
  });
  const peers = new InternalPeers({
    specs: [{ slot: "gateway", url: gateway.origin }],
    book: new RolePins(roleDb),
    keys: identity,
    announcements: new HttpPeerAnnouncements(),
    clock,
  });
  const feed = connection<AccountRef>(8);
  const agent = yield* useServiceAgents({
    dataDir: dir,
    roleKey: roleKey(vaultKey, "agent"),
    gatewayReads: new InProcessGatewayReads(
      new MemoryDatabase({ ...emptyState(), tenants: new Map() }),
      "agent",
    ),
    roleDb,
    port: rolePort,
    publicUrl: `${roleUrl}/keri/agent`,
    kram: SERVER_KRAM,
    registry: `${roleUrl}/keri/registry`,
    clock,
    internal: { identity, peers },
    intake: new RoleIntake({ role: "agent", db: roleDb, feed: feed.outlet }),
  });
  const dispatch = new HttpRoleDispatch(
    { agent: agent.url, custody: "", registry: "" },
    gateway.identity,
    clock,
  );
  return { clock, gateway, peers, feed, agent, dispatch };
}

Deno.test("a role takes the gateway's signed dispatch into its inbox once, and refuses what it does not take", async () => {
  await run(function* () {
    const roleDb = new MemoryRoleDatabase();
    const { clock, gateway, peers, feed, agent, dispatch } = yield* useIntakeRole(roleDb);
    const account = crypto.randomUUID();
    const request: DispatchRequest = {
      operation: crypto.randomUUID(),
      kind: "issue",
      tenant: "default",
      account,
      deadline: new Date(START + 600_000).toISOString(),
      payload: { schema: "E" + "s".repeat(43) },
    };
    const target = "agent" as const;

    // Before the gateway is pinned nothing is accepted; unsigned never is.
    const early = yield* refusal(dispatch.send(target, request));
    assert.match(early.message, /HTTP 401/);
    assert.equal(yield* peers.establish("gateway"), "pinned");
    const unsigned = new Request(`${agent.url}/internal/requests`, {
      method: "POST",
      body: JSON.stringify(request),
    });
    assert.equal(yield* call(() => statusOf(unsigned)), 401);

    // Accepted, and the account is on the feed before the answer.
    yield* dispatch.send(target, request);
    assert.deepEqual(yield* feed.inlet.receive(), { tenant: "default", account, creates: false });
    // The same request again, as after the gateway's crash or a replay past a restart: still one.
    yield* dispatch.send(target, request);
    const items = yield* viewIn(roleDb, (q) => call(() => q.inbox.open()));
    assert.deepEqual(items.map((item) => item.operation), [request.operation]);

    // A kind this role does not take, a malformed body, and a tenant the signature does not cover.
    const refused = yield* refusal(
      dispatch.send(target, { ...request, kind: "bogus" as typeof request.kind }),
    );
    assert.match(refused.message, /HTTP 400/);
    const url = `${agent.url}/internal/requests`;
    assert.equal(
      yield* call(async () => statusOf(await signed(url, gateway.identity, clock, { x: 1 }))),
      400,
    );
    assert.equal(
      yield* call(async () =>
        statusOf(await signed(url, gateway.identity, clock, request, "other"))
      ),
      403,
    );
    assert.equal((yield* viewIn(roleDb, (q) => call(() => q.inbox.open()))).length, 1);
  });
});

Deno.test("a role whose store is down answers a dispatch 503 and takes it once the store is back", async () => {
  await run(function* () {
    const roleDb = new WatchedDatabase(new MemoryRoleDatabase());
    const { peers, agent, dispatch } = yield* useIntakeRole(roleDb);
    const account = crypto.randomUUID();
    const request: DispatchRequest = {
      operation: crypto.randomUUID(),
      kind: "issue",
      tenant: "default",
      account,
      deadline: new Date(START + 600_000).toISOString(),
      payload: { schema: "E" + "s".repeat(43) },
    };
    assert.equal(yield* peers.establish("gateway"), "pinned");

    // The request is held already, and a repeat of it meets a store that is down: the answer is a
    // 5xx the gateway's delivery backs off from, and the role keeps serving.
    yield* dispatch.send("agent", request);
    roleDb.failNext(1);
    const down = yield* refusal(dispatch.send("agent", request));
    assert.match(down.message, /HTTP 503/);
    assert.equal((yield* call(() => fetch(`${agent.url}/health`))).status, 200);

    yield* dispatch.send("agent", request);
    assert.equal((yield* viewIn(roleDb, (q) => call(() => q.inbox.open()))).length, 1);
  });
});
