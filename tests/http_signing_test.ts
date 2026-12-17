import { publicUrls } from "../src/core/public-urls.ts";
import { strict as assert } from "node:assert";
import { systemClock } from "../src/core/ports/clock.ts";
import { Signer } from "cesr";
import fixtures from "./fixtures/http-signing-reference.json" with { type: "json" };
import {
  createReferenceSignature,
  HttpSignatureError,
  signHttpRequest,
  verifyHttpRequest,
} from "../src/signing/http.ts";
import { MemoryDatabase } from "./support/memory/database.ts";
import type { Stores } from "../src/core/ports/gateway-stores.ts";

const signer = new Signer({
  raw: Uint8Array.from(fixtures.seedHex.match(/../g)!.map((byte) => Number.parseInt(byte, 16))),
  code: "A",
  transferable: false,
});

function fixtureHeaders(values: Record<string, string>): Headers {
  return new Headers(Object.entries(values));
}

function verifier() {
  return signer.verfer;
}

Deno.test("pinned KERIpy codec reproduces Signify client and KERIA emitter baseline bytes", () => {
  assert.deepEqual(fixtures.sourcePins, {
    keripy: "bab95c16e949b61398129a3e41a8f68bad84c94f",
    keria: "86e21cbdf98dcc75817e16708879c3c5a9b41cb8",
    signifyTs: "eb753fbf1cd96be527c6f0e3f47b3387e2e671f2",
  });
  assert.equal(signer.verfer.qb64, fixtures.verifier);

  for (const fixture of [fixtures.baselineClient, fixtures.baselineKeriaEmitter]) {
    const result = createReferenceSignature({
      method: fixture.method,
      path: fixture.path,
      headers: fixtureHeaders(fixture.headers),
      fields: fixture.fields,
      signer,
      parameters: { created: fixture.created },
    });
    assert.equal(result.signatureBase, fixture.signatureBase);
    assert.equal(result.signatureInput, fixture.signatureInput);
    assert.equal(result.signature, fixture.signature);
  }
});

/** The pinned extended request exactly as KERIpy signed it, with no tenant header. */
function fixtureRequest(extra: Record<string, string> = {}): Request {
  const fixture = fixtures.extended;
  return new Request(fixture.url, {
    method: fixture.method,
    headers: {
      ...fixture.headers,
      "signature-input": fixture.signatureInput,
      "signature": fixture.signature,
      ...extra,
    },
    body: fixture.bodyUtf8,
  });
}

Deno.test("extended profile verifies independently generated KERIpy bytes and old repeats", async () => {
  const fixture = fixtures.extended;
  let resolverBytes: Uint8Array | undefined;
  const resolveVerifier = (resource: string, keyid: string, rawBody: Uint8Array) => {
    assert.equal(resource, fixtures.verifier);
    assert.equal(keyid, fixtures.verifier);
    resolverBytes = rawBody;
    return verifier();
  };
  const first = await verifyHttpRequest(fixtureRequest(), {
    expectedDestination: "https://api.diddaemon.example:8443/proxy/internal/path",
    maxBodyBytes: 1024,
    resolveVerifier,
    requiredCoveredHeaders: ["content-type", "idempotency-key"],
  });
  const second = await verifyHttpRequest(fixtureRequest(), {
    expectedDestination: "https://api.diddaemon.example:8443",
    maxBodyBytes: 1024,
    resolveVerifier,
  });

  assert.equal(new TextDecoder().decode(first.rawBody), fixture.bodyUtf8);
  assert.equal(new TextDecoder().decode(resolverBytes), fixture.bodyUtf8);
  assert.equal(await first.request.text(), fixture.bodyUtf8);
  assert.equal(first.signatureBase, fixture.signatureBase);
  assert.equal(first.tenant, undefined);
  assert.equal(second.created, 1609459200);
});

Deno.test("the signer sends the tenant covered, last, in the KERIpy signature base", async () => {
  const fixture = fixtures.extended;
  const signed = await signHttpRequest(
    new Request(fixture.url, {
      method: fixture.method,
      headers: {
        "content-type": fixture.headers["Content-Type"],
        "idempotency-key": fixture.headers["Idempotency-Key"],
      },
      body: fixture.bodyUtf8,
    }),
    {
      signer,
      resource: fixtures.verifier,
      tenant: "acme",
      maxBodyBytes: 1024,
      created: fixture.created,
      timestamp: fixture.headers["Signify-Timestamp"],
    },
  );
  for (const [name, value] of Object.entries(fixture.headers)) {
    assert.equal(signed.headers.get(name), value);
  }
  assert.equal(signed.headers.get("diddaemon-tenant"), "acme");

  // The pinned base, with the tenant appended as one more covered header.
  const fields = [...fixture.fields, "diddaemon-tenant"];
  const lines = fixture.signatureBase.split("\n");
  const expectedBase = [
    ...lines.slice(0, -1),
    '"diddaemon-tenant": acme',
    lines.at(-1)!.replace("idempotency-key)", "idempotency-key diddaemon-tenant)"),
  ].join("\n");
  const verified = await verifyHttpRequest(signed.clone(), {
    expectedDestination: "https://api.diddaemon.example:8443",
    maxBodyBytes: 1024,
    resolveVerifier: () => verifier(),
    requiredCoveredHeaders: ["content-type", "idempotency-key", "diddaemon-tenant"],
  });
  assert.deepEqual(verified.fields, fields);
  assert.equal(verified.signatureBase, expectedBase);
  assert.equal(verified.tenant, "acme");
  assert.equal(
    signed.headers.get("signature-input"),
    fixture.signatureInput.replace('"idempotency-key")', '"idempotency-key" "diddaemon-tenant")'),
  );
  assert.equal(
    signed.headers.get("signature"),
    createReferenceSignature({
      method: fixture.method,
      path: new URL(fixture.url).pathname,
      headers: signed.headers,
      fields,
      signer,
      parameters: { created: fixture.created },
    }).signature,
  );
});

Deno.test("the tenant cannot be added, removed or changed after signing", async () => {
  const fixture = fixtures.extended;
  const signed = await signHttpRequest(
    new Request(fixture.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: fixture.bodyUtf8,
    }),
    { signer, resource: fixtures.verifier, tenant: "acme", maxBodyBytes: 1024 },
  );
  const options = {
    expectedDestination: "https://api.diddaemon.example:8443",
    maxBodyBytes: 1024,
    resolveVerifier: () => verifier(),
  };
  const withHeaders = (change: (headers: Headers) => void) => {
    const headers = new Headers(signed.headers);
    change(headers);
    return new Request(signed.url, { method: "POST", headers, body: fixture.bodyUtf8 });
  };

  await assert.rejects(
    () => verifyHttpRequest(withHeaders((h) => h.set("diddaemon-tenant", "other")), options),
    /signature is invalid/,
  );
  await assert.rejects(
    () => verifyHttpRequest(withHeaders((h) => h.delete("diddaemon-tenant")), options),
    /exact required fields/,
  );
  await assert.rejects(
    () => verifyHttpRequest(fixtureRequest({ "diddaemon-tenant": "acme" }), options),
    /exact required fields/,
  );
  await assert.rejects(
    () =>
      verifyHttpRequest(fixtureRequest(), {
        ...options,
        requiredCoveredHeaders: ["diddaemon-tenant"],
      }),
    /missing required diddaemon-tenant header/,
  );
});

Deno.test("verification rejects changed query, body, destination, coverage and CESR signage", async () => {
  const fixture = fixtures.extended;
  const signed = await signHttpRequest(
    new Request(fixture.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "idempotency-key": fixture.headers["Idempotency-Key"],
      },
      body: fixture.bodyUtf8,
    }),
    {
      signer,
      resource: fixtures.verifier,
      tenant: "default",
      maxBodyBytes: 1024,
      created: fixture.created,
      timestamp: fixture.headers["Signify-Timestamp"],
    },
  );
  const options = {
    expectedDestination: "https://api.diddaemon.example:8443",
    maxBodyBytes: 1024,
    resolveVerifier: () => verifier(),
  };
  const mutated = (
    url = signed.url,
    headers = new Headers(signed.headers),
    body = fixture.bodyUtf8,
  ) => new Request(url, { method: "POST", headers, body });

  await assert.rejects(
    () =>
      verifyHttpRequest(
        mutated(signed.url.replace("empty=", "empty=x")),
        options,
      ),
    /query does not match/,
  );
  await assert.rejects(
    () => verifyHttpRequest(mutated(signed.url, undefined, fixture.bodyUtf8 + " "), options),
    /digest does not match/,
  );
  await assert.rejects(
    () =>
      verifyHttpRequest(mutated(), {
        ...options,
        expectedDestination: "https://internal.diddaemon.example",
      }),
    /destination does not match/,
  );

  const uncovered = new Headers(signed.headers);
  uncovered.set(
    "signature-input",
    uncovered.get("signature-input")!.replace(' "idempotency-key"', ""),
  );
  await assert.rejects(
    () => verifyHttpRequest(mutated(signed.url, uncovered), options),
    /exact required fields/,
  );

  const missing = new Headers(signed.headers);
  missing.delete("content-digest");
  await assert.rejects(
    () => verifyHttpRequest(mutated(signed.url, missing), options),
    /missing content-digest header/,
  );

  const conflicting = new Headers(signed.headers);
  conflicting.append("content-digest", fixture.headers["Content-Digest"]);
  await assert.rejects(
    () => verifyHttpRequest(mutated(signed.url, conflicting), options),
    /digest does not match/,
  );

  const altered = new Headers(signed.headers);
  const signature = altered.get("signature")!;
  const markerEnd = signature.length - 1;
  altered.set(
    "signature",
    signature.slice(0, markerEnd - 1) +
      (signature[markerEnd - 1] === "A" ? "B" : "A") +
      signature.slice(markerEnd),
  );
  await assert.rejects(
    () => verifyHttpRequest(mutated(signed.url, altered), options),
    /signature is invalid/,
  );

  const multiple = new Headers(signed.headers);
  multiple.append("signature", signed.headers.get("signature")!);
  await assert.rejects(
    () => verifyHttpRequest(mutated(signed.url, multiple), options),
    /malformed CESR signature/,
  );
});

Deno.test("empty bodies, empty queries and default ports remain exactly bound without freshness gates", async () => {
  const signed = await signHttpRequest(
    new Request("https://EXAMPLE.com:443/v1/a%2Fb"),
    {
      signer,
      resource: fixtures.verifier,
      tenant: "default",
      maxBodyBytes: 0,
      created: 0,
      expires: 1,
      nonce: "old-reference-request",
      timestamp: "1970-01-01T00:00:00.000000+00:00",
    },
  );
  assert.equal(signed.headers.get("signify-query"), "");
  assert.equal(
    signed.headers.get("content-digest"),
    "sha-256=:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=:",
  );
  assert.equal(signed.headers.get("signify-destination"), "https://example.com");

  for (let repeat = 0; repeat < 2; repeat++) {
    const verified = await verifyHttpRequest(signed.clone(), {
      expectedDestination: "https://example.com:443",
      maxBodyBytes: 0,
      resolveVerifier: () => verifier(),
    });
    assert.equal(verified.rawBody.byteLength, 0);
    assert.equal(verified.created, 0);
  }
});

Deno.test("request body admission is bounded before signing or resolving a verifier", async () => {
  await assert.rejects(
    () =>
      signHttpRequest(
        new Request("https://api.diddaemon.example/v1/signup", {
          method: "POST",
          body: "12345",
        }),
        { signer, resource: fixtures.verifier, tenant: "default", maxBodyBytes: 4 },
      ),
    HttpSignatureError,
  );

  let resolved = false;
  const headers = new Headers({
    "content-length": "5",
    "signature-input": "invalid",
    "signature": "invalid",
  });
  await assert.rejects(
    () =>
      verifyHttpRequest(
        new Request("https://api.diddaemon.example/v1/signup", {
          method: "POST",
          headers,
          body: "12345",
        }),
        {
          expectedDestination: "https://api.diddaemon.example",
          maxBodyBytes: 4,
          resolveVerifier: () => {
            resolved = true;
            return verifier();
          },
        },
      ),
    /body is too large/,
  );
  assert.equal(resolved, false);
});

Deno.test("application signup admits only a body-bound request signed by its proposed edge", async () => {
  const [{ run }, { createApp }, { testEdge }, { validateEdgeEvidence }] = await Promise.all([
    import("effection"),
    import("../src/adapters/http/app.ts"),
    import("./helpers/edge.ts"),
    import("../src/client/edge-evidence.ts"),
  ]);
  const proposed = testEdge();
  const evidence = validateEdgeEvidence(proposed.wire);
  const operation = crypto.randomUUID();
  const payload = {
    email: "signed@example.test",
    edge: evidence.inceptionBase64,
    operation_id: operation,
  };
  const enqueued: unknown[][] = [];
  // Each sign-up email recorded: its tenant, address, the edge its proof binds and its operation.
  const emails = {
    async recordSignup(
      stores: Stores,
      signup: { tenant: string; email: string },
      _proof: string,
      _expires: number,
      link: { operationId: string },
    ) {
      const proof = await stores.proofs.signupOf(link.operationId);
      enqueued.push([signup.tenant, signup.email, proof?.edge, link.operationId]);
    },
  };
  const handle = createApp({
    clock: systemClock,
    urls: publicUrls("https://api.diddaemon.example"),
    db: new MemoryDatabase(),
    emails: emails as never,
  });
  const unsigned = () =>
    new Request("https://api.diddaemon.example/v1/auth/signup", {
      method: "POST",
      headers: { "content-type": "application/json", "diddaemon-tenant": "default" },
      body: JSON.stringify(payload),
    });
  const signed = await signHttpRequest(unsigned(), {
    signer: proposed.signer,
    resource: evidence.aid,
    tenant: "default",
    maxBodyBytes: 16384,
  });

  const accepted = await run(() => handle(signed.clone(), "127.0.0.1"));
  assert.equal(accepted.status, 202);
  assert.deepEqual(await accepted.json(), {
    operation_id: operation,
    state: "email_requested",
    status_url: `/v1/operations/${operation}`,
  });
  assert.equal(enqueued.length, 1);
  assert.equal(enqueued[0][0], "default");
  assert.equal(enqueued[0][1], "signed@example.test");
  assert.deepEqual(enqueued[0][2], {
    aid: evidence.aid,
    key: evidence.key,
    keyFingerprint: evidence.keyFingerprint,
    inceptionBase64: evidence.inceptionBase64,
  });
  // The sign-up request carries no profile: the email proof resolves it when it makes the account.
  assert.equal(enqueued[0].length, 4);

  assert.equal((await run(() => handle(unsigned(), "127.0.0.1"))).status, 401);
  const changed = new Request(signed.url, {
    method: signed.method,
    headers: signed.headers,
    body: JSON.stringify({ ...payload, email: "other@example.test" }),
  });
  assert.equal((await run(() => handle(changed, "127.0.0.1"))).status, 401);
  assert.equal(enqueued.length, 1);

  // The client never chooses the account's profile; only its tenant's signup grant does.
  const signedBody = (body: unknown) =>
    signHttpRequest(
      new Request("https://api.diddaemon.example/v1/auth/signup", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      { signer: proposed.signer, resource: evidence.aid, tenant: "default", maxBodyBytes: 16384 },
    );
  for (const chosen of [{ lead: "service" }, { capabilities: ["issue"] }]) {
    const request = await signedBody({ ...payload, ...chosen });
    assert.equal((await run(() => handle(request, "127.0.0.1"))).status, 400);
  }
  assert.equal(enqueued.length, 1);
});

Deno.test("a custody path goes to the custody role for an AID no account has, and the role's 404 comes back", async () => {
  const [{ run }, { createApp }, { SERVER_KRAM }] = await Promise.all([
    import("effection"),
    import("../src/adapters/http/app.ts"),
    import("../src/keri/kram.ts"),
  ]);
  const seen: string[] = [];
  const custody = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen: () => {} }, (request) => {
    seen.push(new URL(request.url).pathname);
    return new Response("the custody role holds no such agent", { status: 404 });
  });
  try {
    const forwarding = createApp({
      clock: systemClock,
      urls: publicUrls("https://api.diddaemon.example"),
      db: new MemoryDatabase(),
      emails: {} as never,
      allowedOrigins: new Set(),
      roleUrls: { agent: "http://127.0.0.1:9", custody: `http://127.0.0.1:${custody.addr.port}` },
      kram: SERVER_KRAM,
    });
    const path = `/keri/custody/default/${"B".repeat(44)}/oobi/${"E".repeat(44)}/mailbox`;
    const answer = await run(() => forwarding(new Request(`https://api.diddaemon.example${path}`)));
    assert.equal(answer.status, 404);
    assert.equal(await answer.text(), "the custody role holds no such agent");
    assert.deepEqual(seen, [path]);
  } finally {
    await custody.shutdown();
  }
});

Deno.test("the API and service-led account OOBIs answer allowed browser origins with CORS", async () => {
  const [{ run }, { createApp }, { SERVER_KRAM }] = await Promise.all([
    import("effection"),
    import("../src/adapters/http/app.ts"),
    import("../src/keri/kram.ts"),
  ]);
  const handle = createApp({
    clock: systemClock,
    urls: publicUrls("https://api.diddaemon.example"),
    db: new MemoryDatabase(),
    emails: {} as never,
    allowedOrigins: new Set(["https://app.example"]),
  });
  const preflight = (origin: string) =>
    run(() =>
      handle(
        new Request("https://api.diddaemon.example/v1/auth/signup", {
          method: "OPTIONS",
          headers: { origin, "access-control-request-method": "POST" },
        }),
      )
    );
  const allowed = await preflight("https://app.example");
  assert.equal(allowed.status, 204);
  assert.equal(allowed.headers.get("access-control-allow-origin"), "https://app.example");
  assert.equal(allowed.headers.get("access-control-allow-methods"), "GET, POST");
  const headers = allowed.headers.get("access-control-allow-headers")!.toLowerCase().split(", ");
  for (
    const name of [
      "content-type",
      "signature",
      "signature-input",
      "content-digest",
      "diddaemon-tenant",
    ]
  ) {
    assert.ok(headers.includes(name), name);
  }
  assert.equal((await preflight("https://other.example")).status, 403);

  // An actual call from the allowed origin carries the CORS answer, even when it is refused.
  const unsigned = await run(() =>
    handle(
      new Request("https://api.diddaemon.example/v1/account", {
        headers: { origin: "https://app.example", "diddaemon-tenant": "default" },
      }),
    )
  );
  assert.equal(unsigned.status, 401);
  assert.equal(unsigned.headers.get("access-control-allow-origin"), "https://app.example");
  assert.equal(unsigned.headers.get("access-control-expose-headers"), "Retry-After");

  // The service-led account OOBIs the directory lists are served by each service-led account's agent under
  // /keri/agent/{agent AID}, and answer the same origins.
  const agent = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen: () => {} },
    () => new Response("not found", { status: 404 }),
  );
  try {
    const forwarding = createApp({
      clock: systemClock,
      urls: publicUrls("https://api.diddaemon.example"),
      db: new MemoryDatabase(),
      emails: {} as never,
      allowedOrigins: new Set(["https://app.example"]),
      roleUrls: {
        agent: `http://127.0.0.1:${agent.addr.port}`,
        custody: "http://127.0.0.1:9",
      },
      kram: SERVER_KRAM,
    });
    const oobi = (origin: string) =>
      run(() =>
        forwarding(
          new Request(
            `https://api.diddaemon.example/keri/agent/${"B".repeat(44)}/oobi/${
              "E".repeat(44)
            }/agent/${"B".repeat(44)}`,
            { headers: { origin } },
          ),
        )
      );
    const found = await oobi("https://app.example");
    assert.equal(found.status, 404);
    assert.equal(found.headers.get("access-control-allow-origin"), "https://app.example");
    await found.body?.cancel();
    const other = await oobi("https://other.example");
    assert.equal(other.status, 403);
    assert.equal(other.headers.get("access-control-allow-origin"), null);
    await other.body?.cancel();
    // The old app-served path is gone and is not a CORS route.
    const legacy = await run(() =>
      handle(
        new Request(
          `https://api.diddaemon.example/oobi/${"E".repeat(44)}/agent/${"E".repeat(44)}`,
          {
            headers: { origin: "https://app.example" },
          },
        ),
      )
    );
    assert.equal(legacy.status, 404);
    await legacy.body?.cancel();
  } finally {
    await agent.shutdown();
  }
});
