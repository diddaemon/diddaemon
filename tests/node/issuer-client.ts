/**
 * An issuer's Node 24 server runs `@diddaemon/client/issuer` and the Tenancy caller's recipient
 * grant and issuer pin calls, with no Deno or browser API. A stand-in host verifies every signed
 * request exactly as the gateway does and answers as the API does:
 *
 * - the issuer signs in with the edge derived from its tenant, email and password, learns its
 *   root AID, discovers a holder of another tenant by `{ tenant, email }`, issues to the OOBI it
 *   found under its own operation id, lists, and revokes, waiting until the revocation is done;
 * - a refusal is one `DiddaemonError` carrying the status and the service's code, an unreachable
 *   host status 0 `unreachable`, and a wrong password the gate's 401;
 * - a tenant's manager grants, reads, lists and deletes recipient grants, and pins, lists and
 *   unpins issuers, each a signed request of the route and body docs/integration.md names.
 *
 *   node tests/node/issuer-client.ts
 *
 * The repository names cesr-ts `cesr` (Deno's import map); the published package does not. This
 * script, run in place, maps it with a resolve hook before importing anything that needs it.
 */
import { strict as assert } from "node:assert";
import { registerHooks } from "node:module";

registerHooks({
  resolve: (specifier, context, next) =>
    next(specifier === "cesr" ? "cesr-ts" : specifier, context),
});

const { run } = await import("effection");
const { Signer, Verfer } = await import("cesr-ts");
const { verifyHttpRequest } = await import("../../src/signing/http.ts");
const { deriveEdge } = await import("../../src/client/edge.ts");
const { createIssuerClient, DiddaemonError } = await import("../../src/client/issuer.ts");
const tenancy = await import("../../src/tenancy/client.ts");

assert.match(process.versions.node, /^24\./, `Node 24 required, this is ${process.version}`);

const origin = "https://diddaemon.example";
const login = {
  origin,
  tenant: "state",
  email: "office@state.example",
  password: "correct horse battery",
};
const edge = await deriveEdge(login);
const EXPIRED_ID = "22222222-2222-4222-8222-222222222222";
const ROOT = "E" + "r".repeat(43), HOLDER = "E" + "h".repeat(43), ISSUE_ID = crypto.randomUUID();
const SCHEMA = "E" + "s".repeat(43);
const HOLDER_OOBI = `${origin}/keri/custody/residents/${
  "B" + "a".repeat(43)
}/oobi/${HOLDER}/mailbox`;

/** One signed request the stand-in host verified, with its JSON body. */
interface Seen {
  method: string;
  path: string;
  tenant: string;
  resource: string;
  body: unknown;
}
const seen: Seen[] = [];

/** Verify `input` as the gateway does, for the signers it knows: the edge and the manager. */
async function verified(input: Request, keys: Map<string, string>): Promise<Seen> {
  const copy = input.clone();
  const proof = await verifyHttpRequest(input, {
    expectedDestination: origin,
    maxBodyBytes: 16_384,
    requiredCoveredHeaders: ["diddaemon-tenant"],
    resolveVerifier: (resource, keyid) =>
      keys.get(resource) === keyid ? new Verfer({ qb64: keyid }) : null,
  });
  const text = await copy.text();
  const url = new URL(input.url);
  const request = {
    method: input.method,
    path: url.pathname,
    tenant: proof.tenant!,
    resource: proof.resource,
    body: text ? JSON.parse(text) : undefined,
  };
  seen.push(request);
  return request;
}

const json = (body: unknown, status = 200) => Response.json(body, { status });
const credential = {
  schema: SCHEMA,
  holder: HOLDER,
  attributes: { name: "Alex" },
  said: null,
  registry: null,
};
let revocationReads = 0;

const manager = new Signer({
  code: "A",
  raw: crypto.getRandomValues(new Uint8Array(32)),
  transferable: true,
});
const MANAGER_AID = "E" + "m".repeat(43);
const keys = new Map([
  [edge.evidence.aid, edge.evidence.key],
  [MANAGER_AID, manager.verfer.qb64],
]);

globalThis.fetch = async (input) => {
  const request = await verified(input as Request, keys).catch(() => undefined);
  if (!request) return json({ message: "The request signature does not verify." }, 401);
  const { method, path } = request;
  if (method === "GET" && path === "/v1/account") {
    return json({
      email: login.email,
      identity: { id: crypto.randomUUID(), aid: ROOT, status: "ready", head: null },
      edge: { aid: request.resource },
    });
  }
  if (method === "POST" && path === "/v1/issuer/recipients/discover") {
    const body = request.body as { tenant?: string; email: string };
    if (body.tenant === "nowhere") {
      return json(
        { message: "No ready holder account matches the recipient.", code: "no_holder" },
        404,
      );
    }
    return json({ aid: HOLDER, oobi: HOLDER_OOBI });
  }
  if (method === "POST" && path === "/v1/issuer/credentials") {
    return json({
      operation_id: ISSUE_ID,
      kind: "issue",
      state: "pending",
      step: null,
      credential,
      exchange: null,
      expired_phase: null,
      status_url: `/v1/credential-operations/${ISSUE_ID}`,
    }, 202);
  }
  if (method === "GET" && path === "/v1/issuer/credentials") {
    return json({
      credentials: [{
        operation_id: ISSUE_ID,
        kind: "issue",
        state: "revoking",
        step: "issued",
        credential: { ...credential, said: "E" + "c".repeat(43), registry: "E" + "g".repeat(43) },
        exchange: null,
        expired_phase: null,
        revocation: "11111111-1111-4111-8111-111111111111",
        issued_at: "2026-12-16T00:00:00.000Z",
        status_url: `/v1/credential-operations/${ISSUE_ID}`,
      }, {
        operation_id: EXPIRED_ID,
        kind: "issue",
        state: "failed",
        step: "expired",
        credential,
        exchange: null,
        expired_phase: "holder_key_exchange",
        status_url: `/v1/credential-operations/${EXPIRED_ID}`,
      }],
    });
  }
  const revocation = {
    operation_id: "11111111-1111-4111-8111-111111111111",
    kind: "revoke",
    step: null,
    credential_operation: ISSUE_ID,
    status_url: "/v1/credential-operations/11111111-1111-4111-8111-111111111111",
  };
  if (method === "POST" && path === `/v1/issuer/credentials/${ISSUE_ID}/revoke`) {
    return json({ ...revocation, state: "pending" }, 202);
  }
  if (method === "GET" && path === revocation.status_url) {
    revocationReads++;
    return json({ ...revocation, state: revocationReads < 2 ? "pending" : "revoked" });
  }
  // The Tenancy API, as the tenant's manager.
  const grant = /^\/v1\/tenants\/residents\/recipient-grants(?:\/([^/]+))?$/.exec(path);
  if (grant) {
    const view = { issuer_aid: grant[1] ?? ROOT, granted_at: "2026-12-16T00:00:00.000Z" };
    if (method === "GET" && !grant[1]) return json({ grants: [view] });
    if (method === "GET" || method === "PUT") return json(view);
    if (method === "DELETE") return json({ issuer_aid: grant[1], deleted: true });
  }
  const issuer = /^\/v1\/tenants\/residents\/issuers(?:\/([^/]+))?$/.exec(path);
  if (issuer) {
    const body = request.body as { name: string; oobi: string } | undefined;
    const view = {
      aid: issuer[1] ?? ROOT,
      name: body?.name ?? "State",
      oobi: body?.oobi ?? `${origin}/oobi/${ROOT}`,
      pinned_at: "2026-12-16T00:00:00.000Z",
    };
    if (method === "GET" && !issuer[1]) return json({ issuers: [view] });
    if (method === "GET" || method === "PUT") return json(view);
    if (method === "DELETE") return json({ aid: issuer[1], deleted: true });
  }
  return json({ message: "Not found." }, 404);
};

await run(function* () {
  const client = yield* createIssuerClient(login);
  assert.equal(client.aid, ROOT);
  assert.ok(!JSON.stringify(client).includes(login.password), "the password is not kept");
  assert.equal(seen.at(-1)?.tenant, "state");
  assert.equal(seen.at(-1)?.resource, edge.evidence.aid);

  const found = yield* client.discover({ tenant: "residents", email: "alex@example.test" });
  assert.deepEqual(seen.at(-1)?.body, { tenant: "residents", email: "alex@example.test" });
  assert.deepEqual(found, { aid: HOLDER, oobi: HOLDER_OOBI });
  const recipient = { oobi: found.oobi };
  const issued = yield* client.issue({
    schema: SCHEMA,
    recipient,
    attributes: { name: "Alex" },
    operationId: ISSUE_ID,
  });
  assert.deepEqual(seen.at(-1)?.body, {
    schema: SCHEMA,
    recipient,
    attributes: { name: "Alex" },
    operation_id: ISSUE_ID,
  });
  assert.deepEqual(issued, {
    operationId: ISSUE_ID,
    state: "pending",
    reason: null,
    expiredPhase: null,
    ...credential,
  });

  const refused = yield* captured(() =>
    client.discover({ tenant: "nowhere", email: "alex@example.test" })
  );
  assert.ok(refused instanceof DiddaemonError);
  assert.deepEqual([refused.status, refused.code], [404, "no_holder"]);

  const [listed, lapsed] = yield* client.list();
  assert.equal(listed.state, "revoking");
  assert.equal(listed.revocation, "11111111-1111-4111-8111-111111111111");
  assert.equal(listed.issuedAt, "2026-12-16T00:00:00.000Z");
  assert.equal(listed.expiredPhase, null);
  assert.equal(lapsed.state, "failed");
  assert.equal(lapsed.expiredPhase, "holder_key_exchange");

  yield* client.revoke(ISSUE_ID);
  assert.equal(revocationReads, 2, "revoke reads its revocation until it is done");

  const wrong = yield* captured(() =>
    createIssuerClient({ ...login, password: "wrong horse battery" })
  );
  assert.ok(wrong instanceof DiddaemonError);
  assert.equal(wrong.status, 401);
  const short = yield* captured(() => createIssuerClient({ ...login, password: "short" }));
  assert.ok(short instanceof DiddaemonError);
  assert.deepEqual([short.status, short.code], [400, "invalid_login"]);

  const realFetch = globalThis.fetch;
  globalThis.fetch = () => Promise.reject(new TypeError("connection refused"));
  const down = yield* captured(() => client.list());
  globalThis.fetch = realFetch;
  assert.ok(down instanceof DiddaemonError);
  assert.deepEqual([down.status, down.code], [0, "unreachable"]);
});

// The manager of `residents` grants the state's root lookups and pins it.
const residents = tenancy.tenantClient({
  origin,
  tenant: "residents",
  aid: MANAGER_AID,
  signer: { verfer: manager.verfer, sign: (ser: Uint8Array) => manager.sign(ser) },
});
const oobi = `${origin}/keri/agent/state/B${"a".repeat(43)}/oobi/${ROOT}`;
const granted = await tenancy.grantRecipient(residents, ROOT);
assert.deepEqual([seen.at(-1)?.method, seen.at(-1)?.path, seen.at(-1)?.body], [
  "PUT",
  `/v1/tenants/residents/recipient-grants/${ROOT}`,
  {},
]);
assert.equal(granted.issuer_aid, ROOT);
assert.equal((await tenancy.readRecipientGrant(residents, ROOT)).issuer_aid, ROOT);
assert.deepEqual((await tenancy.listRecipientGrants(residents)).map((g) => g.issuer_aid), [ROOT]);
assert.equal(await tenancy.deleteRecipientGrant(residents, ROOT), true);
assert.equal(seen.at(-1)?.method, "DELETE");

const pinned = await tenancy.pinIssuer(residents, { aid: ROOT, name: "State", oobi });
assert.deepEqual([seen.at(-1)?.method, seen.at(-1)?.path, seen.at(-1)?.body], [
  "PUT",
  `/v1/tenants/residents/issuers/${ROOT}`,
  { name: "State", oobi },
]);
assert.deepEqual([pinned.aid, pinned.name, pinned.oobi], [ROOT, "State", oobi]);
assert.equal((await tenancy.readPinnedIssuer(residents, ROOT)).aid, ROOT);
assert.equal((await tenancy.listPinnedIssuers(residents)).length, 1);
assert.equal(await tenancy.unpinIssuer(residents, ROOT), true);
assert.ok(seen.every((request) => request.resource !== undefined));
console.log(`ok: Node ${process.version}, issuer ${ROOT}, ${seen.length} signed requests verified`);

/** The error `body` throws, or a failure when it returns. */
function* captured<T>(body: () => import("effection").Operation<T>) {
  try {
    yield* body();
  } catch (error) {
    return error as InstanceType<typeof DiddaemonError> | Error;
  }
  throw new Error("Expected a refusal");
}
