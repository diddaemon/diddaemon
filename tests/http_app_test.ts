import { publicUrls } from "../src/core/public-urls.ts";
import { strict as assert } from "node:assert";
import { systemClock } from "../src/core/ports/clock.ts";
import { call, run } from "effection";
import type { Sql } from "postgres";
import { EmailOutbox } from "../src/email/outbox.ts";
import type { EmailMessage } from "../src/core/ports/mailer.ts";
import { type AppOptions, createApp } from "../src/adapters/http/app.ts";
import { validateEdgeEvidence } from "../src/client/edge-evidence.ts";
import { signHttpRequest } from "../src/signing/http.ts";
import { validateControllerEvidence } from "../src/tenancy/evidence.ts";
import { tenantStore } from "./helpers/unit-of-work.ts";
import type { GatewayDatabase } from "../src/core/ports/gateway-stores.ts";
import { useTestSchema } from "./fixtures/database.ts";
import { openFixture } from "./fixtures/lifecycle.ts";
import { initializeTestSchema } from "./fixtures/schema.ts";
import { seedAccount } from "./helpers/accounts.ts";
import { testEdge } from "./helpers/edge.ts";
import { ADDRESS, address } from "./helpers/schemas.ts";
import { MemoryDatabase } from "./support/memory/database.ts";
import { PostgresDatabase } from "../src/adapters/postgres/gateway/database.ts";
import type { Reads } from "../src/core/ports/gateway-stores.ts";

function options(
  origin = "http://127.0.0.1",
  testCapture?: EmailMessage[],
): AppOptions {
  const sql = Object.assign(
    () => Promise.resolve([{ ok: 1 }]),
    { begin: () => Promise.reject(new Error("business SQL is outside this routing test")) },
  ) as unknown as Sql;
  return {
    urls: publicUrls(origin),
    db: new MemoryDatabase(),
    clock: systemClock,
    emails: new EmailOutbox(new PostgresDatabase(sql), {
      key: new Uint8Array(32),
      origin,
      clock: systemClock,
    }),
    testCapture,
  };
}

Deno.test("mounted app reports health, bounded readiness and hardened response headers", async () => {
  const config = options();
  try {
    const health = await run(() => createApp(config)(new Request(config.urls.origin + "/healthz")));
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { status: "ok" });
    assert.equal(health.headers.get("cache-control"), "no-store");
    assert.equal(health.headers.get("x-frame-options"), "DENY");

    const starting = await run(() =>
      createApp({
        ...config,
        roles: { serving: () => Promise.resolve(false) },
      })(new Request(config.urls.origin + "/readyz"))
    );
    assert.equal(starting.status, 503);
    assert.deepEqual(await starting.json(), { status: "starting" });
  } finally {
    config.emails.close();
  }
});

Deno.test("test email capture is loopback-only and filters the public diagnostic projection", async () => {
  const messages: EmailMessage[] = [
    {
      email: "one@example.test",
      kind: "verification",
      url: "http://127.0.0.1/verify-email?token=one",
    },
    { email: "two@example.test", kind: "recovery", url: "http://127.0.0.1/recover?token=two" },
  ];
  const config = options("http://127.0.0.1", messages);
  try {
    const response = await run(() =>
      createApp(config)(
        new Request(
          config.urls.origin + "/__test/emails?email=" + encodeURIComponent("one@example.test"),
        ),
      )
    );
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { messages: [messages[0]] });
    const remote = options("https://app.example.test", []);
    try {
      assert.throws(() => createApp(remote), /loopback test origins/);
    } finally {
      remote.emails.close();
    }
  } finally {
    config.emails.close();
  }
});

Deno.test("operation status reports a signup request without exposing its email or edge", async () => {
  const operationId = crypto.randomUUID();
  const asked: string[] = [];
  // A sign-up that has its email requested and no account yet; nothing may be written.
  const db: GatewayDatabase = {
    // deno-lint-ignore require-yield
    *write() {
      throw new Error("mutation outside public projection test");
    },
    // deno-lint-ignore require-yield
    *view() {
      const signup = (id: string) => {
        asked.push(id);
        return Promise.resolve({ accountId: null, step: null, reason: null, failedStep: null });
      };
      return { operations: { signup } } as unknown as Reads;
    },
  };
  const config = { ...options(), db };
  try {
    const response = await run(() =>
      createApp(config)(new Request(`${config.urls.origin}/v1/operations/${operationId}`))
    );
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      operation_id: operationId,
      state: "email_requested",
      status_url: `/v1/operations/${operationId}`,
    });
    assert.deepEqual(asked, [operationId]);
  } finally {
    config.emails.close();
  }
});

Deno.test("all browser entry paths serve the public client before any edge is unlocked", async () => {
  const directory = await Deno.makeTempDir({ prefix: "diddaemon-static-" });
  const config = options();
  try {
    const html = "<!doctype html><title>Client edge</title>";
    await Deno.writeTextFile(directory + "/index.html", html);
    const app = createApp({ ...config, staticDirectory: directory });
    for (
      const path of [
        "/",
        "/signup",
        "/login",
        "/verify-email",
        "/account",
        "/t/acme/signup",
        "/t/acme/account",
      ]
    ) {
      const response = await run(() => app(new Request(config.urls.origin + path)));
      assert.equal(response.status, 200, path);
      assert.equal(response.headers.get("content-type"), "text/html", path);
      assert.equal(await response.text(), html, path);
      assert.equal(response.headers.has("set-cookie"), false, path);
    }
  } finally {
    config.emails.close();
    await Deno.remove(directory, { recursive: true });
  }
});

Deno.test("the landing page and hashed assets are served with their types and cache rules", async () => {
  const directory = await Deno.makeTempDir({ prefix: "diddaemon-static-" });
  const config = options();
  try {
    await Deno.mkdir(directory + "/landing");
    await Deno.mkdir(directory + "/assets");
    await Deno.writeTextFile(directory + "/index.html", "<!doctype html><title>App</title>");
    const landingHtml = "<!doctype html><title>Landing</title>";
    await Deno.writeTextFile(directory + "/landing/index.html", landingHtml);
    await Deno.writeFile(directory + "/assets/x.woff2", new Uint8Array([119, 79, 70, 50]));
    await Deno.writeTextFile(directory + "/assets/x.svg", "<svg/>");
    await Deno.writeTextFile(directory + "/assets/x.png", "png");
    const app = createApp({ ...config, staticDirectory: directory });
    const get = (path: string, method = "GET") =>
      run(() => app(new Request(config.urls.origin + path, { method })));

    const landing = await get("/landing");
    assert.equal(landing.status, 200);
    assert.equal(landing.headers.get("content-type"), "text/html");
    assert.equal(landing.headers.get("cache-control"), "no-cache");
    assert.match(landing.headers.get("content-security-policy") ?? "", /default-src 'self'/);
    assert.equal(landing.headers.get("x-frame-options"), "DENY");
    assert.equal(await landing.text(), landingHtml);

    const head = await get("/landing", "HEAD");
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("content-type"), "text/html");
    assert.equal(await head.text(), "");
    assert.equal((await get("/signup", "HEAD")).status, 200);

    for (
      const [path, type] of [["/assets/x.woff2", "font/woff2"], ["/assets/x.svg", "image/svg+xml"]]
    ) {
      const asset = await get(path);
      assert.equal(asset.status, 200, path);
      assert.equal(asset.headers.get("content-type"), type, path);
      assert.equal(asset.headers.get("cache-control"), "public, max-age=31536000, immutable", path);
      await asset.body?.cancel();
    }

    for (const path of ["/t/acme/landing", "/assets/x.png", "/landing/"]) {
      const missing = await get(path);
      assert.equal(missing.status, 404, path);
      await missing.body?.cancel();
    }
    assert.equal((await get("/v1/account", "HEAD")).status, 404);

    const signup = await get("/signup");
    assert.equal(signup.headers.get("cache-control"), "no-store");
    await signup.body?.cancel();

    // Not built: the 503 answer stays uncacheable.
    await Deno.remove(directory + "/landing", { recursive: true });
    const unbuilt = await get("/landing");
    assert.equal(unbuilt.status, 503);
    assert.equal(unbuilt.headers.get("cache-control"), "no-store");
    await unbuilt.body?.cancel();
  } finally {
    config.emails.close();
    await Deno.remove(directory, { recursive: true });
  }
});

Deno.test({
  sanitizeOps: false,
  sanitizeResources: false,
  name: "the gate: a signed request names a known tenant, an edge signs only in its own tenant, " +
    "the manager only on the Tenancy API and only fresh, and a suspended tenant is refused",
  fn: async () => {
    const origin = "http://127.0.0.1:8000";
    const fixture = await openFixture(function* () {
      const { sql } = yield* useTestSchema("http_app_gate", 4);
      yield* call(() => initializeTestSchema(sql));
      return sql;
    });
    const sql = fixture.value;
    const emails = new EmailOutbox(new PostgresDatabase(sql), {
      key: new Uint8Array(32),
      origin,
      clock: systemClock,
    });
    try {
      const app = createApp({
        urls: publicUrls(origin),
        db: new PostgresDatabase(sql),
        clock: systemClock,
        emails,
      });
      const manager = testEdge(),
        bound = validateControllerEvidence(
          validateEdgeEvidence(manager.wire).inceptionBase64,
        );
      await sql`INSERT INTO tenants(name,title,aid,signer_key,inception)
        VALUES('acme','Acme',${bound.aid},${bound.key},${bound.inceptionBase64})`;
      /** A ready holder with an active edge, in `tenant`. */
      const holder = async (email: string, tenant: string) => {
        const { signer, wire } = testEdge(), edge = validateEdgeEvidence(wire);
        const id = await seedAccount(sql, { email, edge });
        await sql`UPDATE accounts SET tenant=${tenant} WHERE account_id=${id}`;
        await sql`UPDATE profiles SET tenant=${tenant} WHERE account_id=${id}`;
        return { signer, aid: edge.aid };
      };
      const ours = await holder("ours@example.test", "acme");
      const theirs = await holder("theirs@example.test", "default");
      /** One GET signed as `as` in `tenant`; its status and code. */
      const get = async (
        path: string,
        as: { signer: typeof ours.signer; aid: string },
        tenant: string,
        created?: number,
      ) => {
        const request = await signHttpRequest(new Request(origin + path), {
          signer: as.signer,
          resource: as.aid,
          tenant,
          maxBodyBytes: 0,
          created,
        });
        const response = await run(() => app(request));
        return [response.status, (await response.json()).code];
      };

      const missing = await run(() => app(new Request(origin + "/v1/account")));
      assert.equal(missing.status, 400);
      assert.equal((await missing.json()).code, "tenant_required");
      assert.deepEqual(await get("/v1/account", ours, "Acme"), [400, "tenant_required"]);
      assert.deepEqual(await get("/v1/account", ours, "nobody"), [404, "unknown_tenant"]);

      assert.deepEqual(await get("/v1/account", ours, "acme"), [200, undefined]);
      assert.deepEqual(await get("/v1/account", ours, "default"), [401, undefined]);
      assert.deepEqual(await get("/v1/account", theirs, "acme"), [401, undefined]);
      assert.deepEqual(await get("/v1/tenants/acme", ours, "acme"), [403, "wrong_signer"]);

      const signer = { signer: manager.signer, aid: bound.aid };
      assert.deepEqual(await get("/v1/account", signer, "acme"), [403, "wrong_signer"]);
      assert.deepEqual(await get("/v1/tenants/acme", signer, "acme"), [200, undefined]);
      const stale = Math.floor(Date.now() / 1000) - 301;
      assert.deepEqual(await get("/v1/tenants/acme", signer, "acme", stale), [
        401,
        "stale_request",
      ]);
      // The tenant's AID with another key, or under another tenant's header, is no manager.
      const forged = { signer: testEdge().signer, aid: bound.aid };
      assert.deepEqual(await get("/v1/tenants/acme", forged, "acme"), [401, undefined]);
      assert.deepEqual(await get("/v1/tenants/acme", signer, "default"), [401, undefined]);

      // Each admitted request counts once for its tenant: the four above under `acme` that passed the
      // signature and freshness checks, routed or not.
      const [{ count }] = await sql`SELECT count FROM tenant_usage
        WHERE tenant='acme' AND metric='requests'`;
      assert.equal(Number(count), 4);
      await sql`UPDATE tenants SET status='suspended' WHERE name='acme'`;
      assert.deepEqual(await get("/v1/account", ours, "acme"), [403, "tenant_suspended"]);
      assert.deepEqual(await get("/v1/account", theirs, "default"), [200, undefined]);
    } finally {
      emails.close();
      await fixture.close();
    }
  },
});

Deno.test({
  sanitizeOps: false,
  sanitizeResources: false,
  name: "limits: a tenant stops at its own ceiling with Retry-After",
  fn: async () => {
    const origin = "http://127.0.0.1:8000";
    const fixture = await openFixture(function* () {
      const { sql } = yield* useTestSchema("http_app_limits", 4);
      yield* call(() => initializeTestSchema(sql));
      return sql;
    });
    const sql = fixture.value;
    const emails = new EmailOutbox(new PostgresDatabase(sql), {
      key: new Uint8Array(32),
      origin,
      clock: systemClock,
    });
    try {
      // One fixed minute: the requests cannot straddle a window boundary.
      const app = createApp({
        urls: publicUrls(origin),
        db: new PostgresDatabase(sql),
        emails,
        clock: { now: () => new Date(0) },
      });
      await sql`INSERT INTO tenants(name,title,aid,signer_key,inception,requests_per_minute)
        VALUES('tiny','Tiny','EAAA','DAAA','x',3)`;
      const holder = async (email: string, tenant: string) => {
        const { signer, wire } = testEdge(), edge = validateEdgeEvidence(wire);
        const id = await seedAccount(sql, { email, edge });
        await sql`UPDATE accounts SET tenant=${tenant} WHERE account_id=${id}`;
        await sql`UPDATE profiles SET tenant=${tenant} WHERE account_id=${id}`;
        return { signer, aid: edge.aid };
      };
      const get = async (as: Awaited<ReturnType<typeof holder>>, tenant: string) => {
        const request = await signHttpRequest(new Request(origin + "/v1/account"), {
          signer: as.signer,
          resource: as.aid,
          tenant,
          maxBodyBytes: 0,
        });
        return await run(() => app(request));
      };
      const small = await Promise.all([
        holder("a@example.test", "tiny"),
        holder("b@example.test", "tiny"),
      ]);
      for (let i = 0; i < 3; i++) assert.equal((await get(small[i % 2], "tiny")).status, 200);
      const refused = await get(small[0], "tiny");
      assert.equal(refused.status, 429);
      assert.equal((await refused.json()).code, "rate_limited");
      assert.ok(Number(refused.headers.get("retry-after")) >= 1);
    } finally {
      emails.close();
      await fixture.close();
    }
  },
});

Deno.test({
  sanitizeOps: false,
  sanitizeResources: false,
  name:
    "the directory lists a tenant's ready accounts that issue or verify and its pinned schemas; the tenant serves each",
  fn: async () => {
    const origin = "http://127.0.0.1:8000";
    const fixture = await openFixture(function* () {
      const { sql } = yield* useTestSchema("http_app_directory", 4);
      yield* call(() => initializeTestSchema(sql));
      return sql;
    });
    const sql = fixture.value;
    const emails = new EmailOutbox(new PostgresDatabase(sql), {
      key: new Uint8Array(32),
      origin,
      clock: systemClock,
    });
    try {
      const app = createApp({
        urls: publicUrls(origin),
        db: new PostgresDatabase(sql),
        clock: systemClock,
        emails,
      });
      /** A ready, enrolled service-led account in `tenant` with its agent and this profile. */
      const serviceAccount = async (
        email: string,
        tenant: string,
        aid: string,
        agent: string,
        capabilities: string[],
        name: string,
      ) => {
        const id = crypto.randomUUID();
        await sql`INSERT INTO accounts(account_id,lead,capabilities,status,aid,tenant)
          VALUES(${id},'service',${capabilities},'ready',${aid},${tenant})`;
        await sql`INSERT INTO profiles(account_id,email,tenant,display_name)
          VALUES(${id},${email},${tenant},${name})`;
        await sql`INSERT INTO operations(id,kind,account_id,status,payload,deadline)
          VALUES(${crypto.randomUUID()},'enroll',${id},'done','{}',${new Date()})`;
        await sql`INSERT INTO role_agents(role,account_id,agent_aid) VALUES('agent',${id},${agent})`;
      };
      const [rootA, agentA, rootB, agentB, rootC, agentC] = ["EA", "EB", "EC", "ED", "EE", "EF"]
        .map((p) => p.padEnd(44, "A"));
      await sql`INSERT INTO tenants(name,title) VALUES('acme','Acme')`;
      await serviceAccount("a@example.test", "default", rootA, agentA, ["issue"], "Default Org");
      await serviceAccount("b@example.test", "acme", rootB, agentB, ["verify"], "Acme Org");
      // A service-led account that neither issues nor verifies is no participant, named or not.
      await serviceAccount("c@example.test", "default", rootC, agentC, [], "Quiet Org");
      await tenantStore(sql).pin("acme", "address", address);

      const read = async (tenant: string) => {
        const response = await run(() =>
          app(new Request(`${origin}/v1/tenants/${tenant}/directory`))
        );
        return [response.status, await response.json()];
      };
      const [okDefault, own] = await read("default");
      assert.equal(okDefault, 200);
      assert.deepEqual(
        own.participants.map((o: { aid: string; name: string }) => [o.aid, o.name]),
        [
          [rootA, "Default Org"],
        ],
      );
      const [okAcme, theirs] = await read("acme");
      assert.equal(okAcme, 200);
      assert.deepEqual(theirs.participants, [{
        aid: rootB,
        name: "Acme Org",
        capabilities: ["verify"],
        oobi: theirs.participants[0].oobi,
      }]);
      assert.ok(theirs.participants[0].oobi.endsWith(
        `/keri/agent/acme/${agentB}/oobi/${rootB}/agent/${agentB}`,
      ));
      // Each tenant lists only the schemas it pinned, with the data OOBI it serves each at.
      assert.deepEqual(own.schemas, []);
      assert.deepEqual(theirs.schemas, [{
        said: ADDRESS,
        name: "address",
        title: "Address Credential (test)",
        fields: [
          "name",
          "mailingAddress.streetAddress",
          "mailingAddress.addressLocality",
          "mailingAddress.addressRegion",
          "mailingAddress.postalCode",
          "memberSince",
        ],
        oobi: `${origin}/v1/tenants/acme/oobi/${ADDRESS}`,
      }]);
      const served = await run(() => app(new Request(theirs.schemas[0].oobi)));
      assert.equal(served.status, 200);
      assert.equal(served.headers.get("content-type"), "application/schema+json");
      assert.deepEqual(new Uint8Array(await served.arrayBuffer()), address.raw);
      // Unsigned, and only by the tenant that pinned it.
      for (const tenant of ["default", "nobody"]) {
        const missing = await run(() =>
          app(new Request(`${origin}/v1/tenants/${tenant}/oobi/${ADDRESS}`))
        );
        assert.equal(missing.status, 404, tenant);
        await missing.body?.cancel();
      }
      assert.deepEqual(await read("nobody"), [404, {
        message: "Unknown tenant.",
        code: "unknown_tenant",
      }]);
    } finally {
      emails.close();
      await fixture.close();
    }
  },
});
