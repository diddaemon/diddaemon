import { publicUrls } from "../src/core/public-urls.ts";
import { strict as assert } from "node:assert";
import { systemClock } from "../src/core/ports/clock.ts";
import { call, type Operation, run } from "effection";
import { createHabery } from "keri-ts/db/lmdb";
import { EmailOutbox } from "../src/email/outbox.ts";
import { pinnedRoles, useGatewayIdentity, useRoleInternal } from "./helpers/internal.ts";
import { serveHttp } from "../src/adapters/http/server.ts";
import { useServiceAgents } from "../src/roles/agent.ts";
import { type KramWindows, SERVER_KRAM } from "../src/keri/kram.ts";
import { useCustody } from "../src/roles/custody.ts";
import { rolePorts } from "../src/runtime/settings.ts";
import { roleKey } from "../src/runtime/secrets.ts";
import { useTempDirectory } from "./fixtures/directory.ts";
import { InProcessGatewayReads } from "../src/adapters/in-process/gateway-reads.ts";
import { MemoryDatabase, MemoryRoleDatabase } from "./support/memory/database.ts";
import { emptyState } from "./support/memory/state.ts";

const cesr = { "content-type": "application/cesr" };

function freePort(): number {
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const { port } = listener.addr as Deno.NetAddr;
  listener.close();
  return port;
}

/** Open the two roles on ephemeral ports with the main app forwarding to them. */
function* openWorld(
  dataDir: string,
  vaultKey: Uint8Array,
  allowedOrigins: string[] = [],
  kram: KramWindows = SERVER_KRAM,
) {
  const appPort = freePort();
  const origin = `http://127.0.0.1:${appPort}`;
  const gateway = yield* useGatewayIdentity(dataDir, vaultKey, origin);
  const agentPort = freePort();
  const custodyPort = freePort();
  const internal = (role: string, port: number) =>
    useRoleInternal({
      dataDir,
      vaultKey,
      role,
      directory: role,
      slot: role,
      url: `http://127.0.0.1:${port}`,
      gatewayUrl: origin,
    });
  const db = new MemoryDatabase({ ...emptyState(), tenants: new Map() });
  const agent = yield* useServiceAgents({
    dataDir,
    roleKey: roleKey(vaultKey, "agent"),
    gatewayReads: new InProcessGatewayReads(db, "agent"),
    roleDb: new MemoryRoleDatabase(),
    port: agentPort,
    publicUrl: `${origin}/keri/agent`,
    internal: yield* internal("agent", agentPort),
    kram,
    registry: `${origin}/keri/registry`,
  });
  const custody = yield* useCustody({
    dataDir,
    roleKey: roleKey(vaultKey, "custody"),
    gatewayReads: new InProcessGatewayReads(db, "custody"),
    roleDb: new MemoryRoleDatabase(),
    port: custodyPort,
    publicUrl: `${origin}/keri/custody`,
    internal: yield* internal("custody", custodyPort),
    kram,
  });
  const peers = yield* pinnedRoles(gateway, db, [
    { slot: "agent", url: agent.url },
    { slot: "custody", url: custody.url },
  ]);
  yield* serveHttp({
    urls: publicUrls(origin),
    internal: { identity: gateway, peers, origin },
    hostname: "127.0.0.1",
    port: appPort,
    clock: systemClock,
    db,
    emails: new EmailOutbox(db, { key: new Uint8Array(32), origin, clock: systemClock }),
    roleUrls: { agent: agent.url, custody: custody.url },
    kram,
    allowedOrigins: new Set(allowedOrigins),
  });
  return { origin, agent, custody };
}

const fetchJson = async (url: string) => {
  const response = await fetch(url);
  return { status: response.status, body: await response.json() };
};

/** A fresh controller's inception, as the wire a client would POST. */
function* inception(): Operation<{ wire: Uint8Array; close: () => Operation<void> }> {
  const hby = yield* createHabery({
    name: crypto.randomUUID(),
    temp: true,
    skipConfig: true,
    bran: "throwawayBran01234567",
  });
  const hab = hby.makeHab("controller");
  const wire = new Uint8Array(
    [...hby.db.clonePreIter(hab.pre, 0)].flatMap((event) => [...event]),
  );
  return { wire, close: () => hby.close(true) };
}

Deno.test("each role answers /health and reports its agents", async () => {
  await run(function* () {
    const dir = yield* useTempDirectory("diddaemon-roles-");
    const world = yield* openWorld(dir, crypto.getRandomValues(new Uint8Array(32)));
    const agent = yield* call(() => fetchJson(`${world.agent.url}/health`));
    const custody = yield* call(() => fetchJson(`${world.custody.url}/health`));
    assert.deepEqual(agent, {
      status: 200,
      body: { role: "agent", tenants: 0, known: 0, open: 0 },
    });
    assert.deepEqual(custody, {
      status: 200,
      body: { role: "custody", tenants: 0, known: 0, open: 0 },
    });
  });
});

Deno.test("/v1/config names the agents' exchange lifetime", async () => {
  await run(function* () {
    const dir = yield* useTempDirectory("diddaemon-roles-");
    const kram = { ...SERVER_KRAM, exchangeLifetimeMs: 120_000 };
    const world = yield* openWorld(dir, crypto.getRandomValues(new Uint8Array(32)), [], kram);
    const config = yield* call(() => fetchJson(`${world.origin}/v1/config`));
    assert.deepEqual(config, {
      status: 200,
      body: {
        // What the browser wallet opens its exchange rows with (src/keri/kram.ts).
        kram: { exchange_lifetime_ms: 120_000 },
      },
    });
  });
});

Deno.test("custody and agent have no ingress at their bare URLs", async () => {
  await run(function* () {
    const dir = yield* useTempDirectory("diddaemon-roles-");
    const world = yield* openWorld(dir, crypto.getRandomValues(new Uint8Array(32)));
    const { wire, close } = yield* inception();
    try {
      // Each is reached only at an agent's path, `/keri/{role}/{tenant}/{agent AID}`.
      for (
        const url of [
          `${world.agent.url}/keri/agent`,
          `${world.origin}/keri/agent`,
          `${world.custody.url}/keri/custody`,
          `${world.origin}/keri/custody`,
        ]
      ) {
        const response = yield* call(() =>
          fetch(url, { method: "POST", headers: cesr, body: wire as BodyInit })
        );
        yield* call(() => response.body?.cancel());
        assert.equal(response.status, 404, url);
      }
    } finally {
      yield* close();
    }
  });
});

Deno.test("the app forwards the public prefixes and applies CORS to them", async () => {
  await run(function* () {
    const dir = yield* useTempDirectory("diddaemon-roles-");
    const world = yield* openWorld(dir, crypto.getRandomValues(new Uint8Array(32)), [
      "https://wallet.example.test",
    ]);
    const asked = (origin: string) =>
      fetch(`${world.origin}/keri/agent`, {
        method: "OPTIONS",
        headers: { origin, "access-control-request-method": "POST" },
      });
    const allowed = yield* call(() => asked("https://wallet.example.test"));
    assert.equal(allowed.status, 204);
    assert.equal(allowed.headers.get("access-control-allow-origin"), "https://wallet.example.test");
    for (const header of ["Content-Type", "CESR-Genus", "Authorization"]) {
      assert.match(allowed.headers.get("access-control-allow-headers")!, new RegExp(header));
    }
    const own = yield* call(() => asked(world.origin));
    assert.equal(own.status, 204);
    const refused = yield* call(() => asked("https://evil.example.test"));
    assert.equal(refused.status, 403);
    assert.equal(refused.headers.get("access-control-allow-origin"), null);

    // The custody and agent listeners refuse what is not addressed to a known agent's path.
    for (const role of ["custody", "agent"]) {
      const response = yield* call(() => fetch(`${world.origin}/keri/${role}/oobi/x`));
      yield* call(() => response.body?.cancel());
      assert.equal(response.status, 404, `${role} serves no reads outside an agent`);
    }
  });
});

Deno.test("no mailbox role is served: /keri/mailbox answers 404", async () => {
  await run(function* () {
    const dir = yield* useTempDirectory("diddaemon-roles-");
    const world = yield* openWorld(dir, crypto.getRandomValues(new Uint8Array(32)));
    const aid = `B${"A".repeat(43)}`;
    for (
      const path of [
        "/keri/mailbox",
        `/keri/mailbox/${aid}`,
        `/keri/mailbox/${aid}/oobi/${aid}/controller`,
      ]
    ) {
      for (const method of ["GET", "PUT"]) {
        const response = yield* call(() =>
          fetch(`${world.origin}${path}`, {
            method,
            headers: method === "PUT" ? cesr : {},
            body: method === "PUT" ? new Uint8Array(1) : undefined,
          })
        );
        yield* call(() => response.body?.cancel());
        assert.equal(response.status, 404, `${method} ${path}`);
      }
    }
  });
});

Deno.test("role ports are one per role, and roles on one port refuse to load", () => {
  const names = ["DIDDAEMON_AGENT_PORT", "DIDDAEMON_REGISTRY_PORT", "DIDDAEMON_CUSTODY_PORT"];
  const saved = names.map((name) => Deno.env.get(name));
  try {
    for (const name of names) Deno.env.delete(name);
    assert.deepEqual(rolePorts(), { agent: 8101, registry: 8100, custody: 8102 });
    // The registry on custody's port, and custody on the agent's.
    Deno.env.set("DIDDAEMON_REGISTRY_PORT", "8102");
    assert.throws(() => rolePorts(), /Role ports overlap/);
    Deno.env.set("DIDDAEMON_REGISTRY_PORT", "8100");
    Deno.env.set("DIDDAEMON_CUSTODY_PORT", "8101");
    assert.throws(() => rolePorts(), /Role ports overlap/);
  } finally {
    names.forEach((name, i) => {
      const value = saved[i];
      if (value === undefined) Deno.env.delete(name);
      else Deno.env.set(name, value);
    });
  }
});

Deno.test("the agent role refuses to start without the registry role's URL", async () => {
  await run(function* () {
    const dataDir = yield* useTempDirectory("diddaemon-roles-");
    const db = new MemoryDatabase({ ...emptyState(), tenants: new Map() });
    const start = () =>
      useServiceAgents({
        dataDir,
        roleKey: new Uint8Array(32),
        gatewayReads: new InProcessGatewayReads(db, "agent"),
        roleDb: new MemoryRoleDatabase(),
        port: 0,
        publicUrl: "http://127.0.0.1/keri/agent",
        kram: SERVER_KRAM,
        registry: "",
      });
    assert.throws(start, /registry role's URL/);
  });
});
