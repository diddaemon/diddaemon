/**
 * A holder's wallet, through the client library a relying party's page runs (`openSession`,
 * `listOffers`, `acceptCredential`, `listRequests`, `presentCredential` over keri-ts's web wallet),
 * holds credentials of an issuer in another tenant while that issuer goes on working, and presents
 * them to a verifier of its own tenant, which decides them from the issuer's registrar.
 *
 * After the holder accepted credential A, each case changes what the issuer has done since, then
 * presents A and a credential accepted afterwards.
 */
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { strict as assert } from "node:assert";
import { call, type Operation, run, sleep } from "effection";
import {
  acceptCredential,
  type HeldCredential,
  listCredentials,
  listOffers,
  listRequests,
  presentCredential,
} from "../src/client/credentials.ts";
import {
  completeEnrollment,
  openSession,
  signIn,
  signOut,
  signUp,
  verifyEmail,
} from "../src/client/session.ts";
import type { EmailMessage } from "../src/core/ports/mailer.ts";
import {
  adoptRoot,
  discovered,
  enroll,
  meetAgent,
  obtainSeed,
  openDevice,
  openWorld,
  readPairing,
  SERVICE_ACCOUNT,
  untilAsync,
  withAgent,
  type World,
} from "./helpers/kernel.ts";
import { ATTRIBUTES } from "./helpers/relay.ts";
import { mapStorage } from "./helpers/storage.ts";
import { openRotationOn, writing } from "./helpers/unit-of-work.ts";
import { putSignupGrant } from "../src/tenancy/signup-grants.ts";
import { ADDRESS, address } from "./helpers/schemas.ts";

const options = { sanitizeOps: false, sanitizeResources: false };
const PASSWORD = "correct horse battery staple";
type Account = ReturnType<typeof enroll> extends Operation<infer A> ? A : never;

/**
 * Tenant `state` with its issuer, granted discovery by `default` and pinned there by the root OOBI
 * its own directory gives, and a verifier of `default`.
 */
function* openTenants(world: World) {
  yield* call(() => world.sql`INSERT INTO tenants(name,title) VALUES('state','State')`);
  yield* writing(world.sql, (s) =>
    putSignupGrant(s, "state", "issuer@state.example", {
      lead: "service",
      capabilities: ["issue", "verify"],
      schemas: null,
      displayName: "State Issuer",
    }));
  yield* writing(world.sql, (s) => s.tenants.pin("state", "address", address));
  const issuer = yield* enroll(world, "service", "issuer@state.example", "state");
  yield* writing(world.sql, (s) => s.tenants.putRecipientGrant("default", issuer.group));
  const directory = yield* call(() =>
    fetch(`${world.origin}/v1/tenants/state/directory`).then((r) => r.json())
  );
  const oobi = directory.participants.find((p: { aid: string }) => p.aid === issuer.group)
    .registry_oobi;
  yield* writing(
    world.sql,
    (s) => s.tenants.pinIssuer("default", { aid: issuer.group, name: "State", oobi }),
  );
  const verifier = yield* enroll(world, "service", SERVICE_ACCOUNT);
  yield* call(async () => {
    while (world.registry.tenant("default")?.observer.pulled?.sources.length !== 2) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  });
  return { issuer, verifier };
}

/** A holder of `default` signed up and enrolled through the client, its wallet open. */
function* clientHolder(world: World, email: string) {
  const session = yield* call(() =>
    openSession({
      apiBase: world.origin,
      tenant: "default",
      email,
      password: PASSWORD,
      storage: mapStorage(),
    })
  );
  const operationId = yield* call(() => signUp(session));
  let delivered: EmailMessage | undefined;
  yield* world.emails.processOne({
    *send(message) {
      delivered = message;
      yield* sleep(0);
    },
  });
  const token = new URL(delivered!.url).searchParams.get("token")!;
  yield* call(() => verifyEmail(session, { token, operationId }));
  const account = yield* call(() => completeEnrollment(session));
  return { session, group: account.group, email };
}
type Holder = ReturnType<typeof clientHolder> extends Operation<infer H> ? H : never;

/** The issuer discovers `email` of `default` and issues to its OOBI; the operation id. */
function* issue(issuer: Account, email: string) {
  const issued = yield* issuer.device.request("/v1/issuer/credentials", {
    schema: ADDRESS,
    recipient: yield* discovered(issuer.device, email, "default"),
    attributes: ATTRIBUTES,
  });
  assert.equal(issued.status, 202, JSON.stringify(issued.body));
  return issued.body.operation_id as string;
}

/** Wait until the issuance `id` is done. */
function* issued(issuer: Account, id: string) {
  for (const start = Date.now(); Date.now() - start < 120_000; yield* sleep(500)) {
    const read = yield* issuer.device.request(`/v1/credential-operations/${id}`);
    if (read.body.state === "issued") return read.body;
    assert.notEqual(read.body.state, "failed", JSON.stringify(read.body));
  }
  throw new Error(`issuance ${id} did not finish`);
}

/** Accept the holder's next offer through the client; the held credential. */
function* accept(holder: Holder, known = new Set<string>()): Operation<HeldCredential> {
  for (const start = Date.now(); Date.now() - start < 120_000; yield* sleep(250)) {
    const offers = yield* call(() => listOffers(holder.session));
    const offer = offers.find((o) => !known.has(o.grant));
    if (offer) return yield* call(() => acceptCredential(holder.session, offer));
  }
  throw new Error("no offer reached the wallet");
}

/** Issue to the holder and accept it; the held credential. */
function* issueAndAccept(issuer: Account, holder: Holder) {
  const known = new Set(listCredentials(holder.session).map((c) => c.grant));
  const id = yield* issue(issuer, holder.email);
  const held = yield* accept(holder, known);
  yield* issued(issuer, id);
  return { held, id };
}

/**
 * The verifier asks for the holder's credential and the client presents `held`; the verifier's
 * result.
 */
function* present(verifier: Account, holder: Holder, held: HeldCredential, requestId: string) {
  const asked = yield* verifier.device.request("/v1/verifier/requests", {
    schema: ADDRESS,
    holder: holder.group,
    request_id: requestId,
  });
  assert.equal(asked.status, 202, JSON.stringify(asked.body));
  let request;
  for (const start = Date.now(); !request && Date.now() - start < 120_000; yield* sleep(250)) {
    request = (yield* call(() => listRequests(holder.session))).find((r) =>
      r.requestId === requestId && !r.answered
    );
  }
  assert.ok(request, `the request ${requestId} reached the wallet`);
  yield* call(() => presentCredential(holder.session, request, held));
  for (const start = Date.now(); Date.now() - start < 120_000; yield* sleep(500)) {
    const read = yield* verifier.device.request(`/v1/verifier/requests/${requestId}`);
    if (read.body.state === "verified" || read.body.state === "failed") return read.body;
  }
  throw new Error(`the verifier did not decide ${requestId}`);
}

/** Present `held` and require it verified and issued. */
function* presentsIssued(verifier: Account, holder: Holder, held: HeldCredential, id: string) {
  const result = yield* present(verifier, holder, held, id);
  assert.equal(result.state, "verified", JSON.stringify(result));
  assert.equal(result.result.credential_state, "issued", JSON.stringify(result));
}

/** A world with the tenants, the holder and its credential A accepted. */
function* withA(
  body: (t: {
    world: World;
    issuer: Account;
    verifier: Account;
    holder: Holder;
    a: HeldCredential;
  }) => Operation<void>,
) {
  const world = yield* openWorld({ observe: true });
  const { issuer, verifier } = yield* openTenants(world);
  const holder = yield* clientHolder(world, "holder@example.test");
  try {
    const { held: a } = yield* issueAndAccept(issuer, holder);
    yield* body({ world, issuer, verifier, holder, a });
  } finally {
    // A case may have signed this device out already, to open the holder's second device.
    yield* call(() => signOut(holder.session).catch(() => {}));
    yield* issuer.device.close();
    yield* verifier.device.close();
  }
}

Deno.test({
  ...options,
  name: "a held credential still presents after its issuer issued to other holders",
  fn: () =>
    run(() =>
      withA(function* ({ world, issuer, verifier, holder, a }) {
        const other = yield* clientHolder(world, "other@example.test");
        try {
          for (let i = 0; i < 3; i++) yield* issueAndAccept(issuer, other);
          yield* presentsIssued(verifier, holder, a, "a-after-others");
          const { held: b } = yield* issueAndAccept(issuer, holder);
          yield* presentsIssued(verifier, holder, b, "b-after-others");
        } finally {
          yield* call(() => signOut(other.session));
        }
      })
    ),
});

Deno.test({
  ...options,
  name: "credentials issued back to back to one holder each present, one while another arrives",
  fn: () =>
    run(() =>
      withA(function* ({ issuer, verifier, holder, a }) {
        const known = new Set(listCredentials(holder.session).map((c) => c.grant));
        const ids = [];
        for (let i = 0; i < 3; i++) ids.push(yield* issue(issuer, holder.email));
        const b = yield* accept(holder, known);
        known.add(b.grant);
        const c = yield* accept(holder, known);
        known.add(c.grant);
        // The third issuance is still arriving: its Grant may or may not be in the wallet yet.
        yield* presentsIssued(verifier, holder, a, "a-while-third-arrives");
        yield* presentsIssued(verifier, holder, b, "b-while-third-arrives");
        const d = yield* accept(holder, known);
        for (const id of ids) yield* issued(issuer, id);
        yield* presentsIssued(verifier, holder, c, "c-after-all");
        yield* presentsIssued(verifier, holder, d, "d-after-all");
        yield* presentsIssued(verifier, holder, a, "a-after-all");
      })
    ),
});

Deno.test({
  ...options,
  name: "a held credential still presents after its issuer revoked another holder's",
  fn: () =>
    run(() =>
      withA(function* ({ world, issuer, verifier, holder, a }) {
        const other = yield* clientHolder(world, "other@example.test");
        try {
          const { id } = yield* issueAndAccept(issuer, other);
          const revoking = yield* issuer.device.request(
            `/v1/issuer/credentials/${id}/revoke`,
            {},
          );
          assert.equal(revoking.status, 202, JSON.stringify(revoking.body));
          for (let state = "pending"; state === "pending"; yield* sleep(500)) {
            state = (yield* issuer.device.request(revoking.body.status_url)).body.state;
            assert.notEqual(state, "failed");
          }
          yield* presentsIssued(verifier, holder, a, "a-after-revocation");
          const { held: b } = yield* issueAndAccept(issuer, holder);
          yield* presentsIssued(verifier, holder, b, "b-after-revocation");
        } finally {
          yield* call(() => signOut(other.session));
        }
      })
    ),
});

Deno.test({
  ...options,
  name: "a held credential still presents after its issuer's root rotated",
  fn: () =>
    run(() =>
      withA(function* ({ world, issuer, verifier, holder, a }) {
        const device = yield* openDevice(world, undefined, "state");
        try {
          const id = yield* call(() =>
            openRotationOn(
              world.sql,
              issuer.account,
              device.inception,
              new Date(Date.now() + 3_600_000),
            )
          );
          yield* untilAsync(async () => {
            const [row] = await world.sql`SELECT status, reason FROM operations WHERE id=${id}`;
            if (row.status === "failed") throw new Error(`the rotation failed: ${row.reason}`);
            return row.status === "done";
          }, "the issuer's rotation");
          const sn = yield* withAgent(world, issuer.account, function* (agent) {
            return agent.hby.db.getKever(issuer.group)!.sn;
          }, "state");
          const pairing = yield* readPairing(device);
          yield* obtainSeed(device, pairing);
          yield* adoptRoot(device, pairing);
          yield* meetAgent(world, device, pairing.agent!);
          const rotated = { ...issuer, device };
          console.log(
            "issuer root at sn",
            sn,
            "the holder's copy at",
            holder.session.wallet.hby.db.getKever(issuer.group)?.sn,
          );
          yield* presentsIssued(verifier, holder, a, "a-after-rotation");
          const { held: b } = yield* issueAndAccept(rotated, holder);
          yield* presentsIssued(verifier, holder, b, "b-after-rotation");
          yield* presentsIssued(verifier, holder, a, "a-after-b");
        } finally {
          yield* device.close();
        }
      })
    ),
});

/**
 * The holder's second device: a browser of its own (its own IndexedDB and storage), signed in
 * with the same email and password, which obtains the seed and restores the wallet from custody.
 */
function* secondDevice(world: World, holder: Holder): Operation<Holder> {
  globalThis.indexedDB = new IDBFactory();
  const session = yield* call(() =>
    openSession({
      apiBase: world.origin,
      tenant: "default",
      email: holder.email,
      password: PASSWORD,
      storage: mapStorage(),
    })
  );
  yield* call(() => signIn(session));
  return { ...holder, session };
}

/** The issuer does what it does all day: issues to someone else, once. */
function* busyIssuer(issuer: Account, other: Holder) {
  yield* issueAndAccept(issuer, other);
}

Deno.test({
  ...options,
  name: "a second device that learned the issuer after A, or before later events, presents A",
  fn: () =>
    run(() =>
      withA(function* ({ world, issuer, verifier, holder, a }) {
        const other = yield* clientHolder(world, "other@example.test");
        const devices: Holder[] = [];
        try {
          yield* busyIssuer(issuer, other);
          // Learned later than A was issued. One process holds keri-ts's per-store lock for every
          // "browser" in it, so the first device signs out first, as a phone put away does.
          yield* call(() => signOut(holder.session));
          const late = yield* secondDevice(world, holder);
          devices.push(late);
          const restored = listCredentials(late.session).find((c) => c.credential === a.credential);
          assert.ok(restored, "the second device restored A");
          yield* presentsIssued(verifier, late, restored, "a-from-late-device");
          // That device learned the issuer before these later events.
          yield* busyIssuer(issuer, other);
          yield* presentsIssued(verifier, late, restored, "a-from-late-device-after-more");
          const { held: b } = yield* issueAndAccept(issuer, late);
          yield* presentsIssued(verifier, late, b, "b-from-late-device");
        } finally {
          for (const device of devices) yield* call(() => signOut(device.session));
          yield* call(() => signOut(other.session));
        }
      })
    ),
});

Deno.test({
  ...options,
  name: "a wallet whose tenant pins no schema accepts another tenant's credential, and a fresh " +
    "browser restores it from custody and presents it",
  fn: () =>
    run(function* () {
      const world = yield* openWorld({ observe: true });
      yield* call(() => world.sql`DELETE FROM tenant_schemas WHERE tenant='default'`);
      const { issuer, verifier } = yield* openTenants(world);
      const holder = yield* clientHolder(world, "holder@example.test");
      const devices: Holder[] = [];
      try {
        const { held: a } = yield* issueAndAccept(issuer, holder);
        assert.equal(a.schema, ADDRESS);
        yield* call(() => signOut(holder.session));
        const fresh = yield* secondDevice(world, holder);
        devices.push(fresh);
        // Restored while its tenant still lists no schema: resolved from the account's agent.
        const restored = listCredentials(fresh.session).find((c) => c.credential === a.credential);
        assert.ok(restored, "the fresh browser restored A");
        // The tenant's verifier requests by a schema its tenant lists for its verifiers.
        yield* writing(world.sql, (s) => s.tenants.pin("default", "address", address));
        yield* presentsIssued(verifier, fresh, restored, "a-from-fresh-browser");
      } finally {
        for (const device of devices) yield* call(() => signOut(device.session));
        yield* issuer.device.close();
        yield* verifier.device.close();
      }
    }),
});
