/**
 * Issuance and verification across tenants: an issuer in tenant `state` issues by email to a
 * holder in tenant `default`, and a verifier in `default` decides the credential's state from the
 * issuer's registry, found through the issuer's own signed `registrar` end role and the location
 * that registrar signed.
 *
 * - The issue route's recipient may name another tenant; without that tenant's grant to the
 *   issuer's root the answer is the same `no_holder` as an unknown email.
 * - The issuer's root names its tenant's registrar as its `registrar` at enrolment.
 * - The verifying tenant pins the issuer by AID and OOBI (data). Its observer resolves that OOBI in
 *   its own runtime, introduces itself to the registrar the issuer's role names, and adds the URL
 *   that registrar's signed location names as a source. A service account enrolled after that
 *   reads the rebuilt observer as any other does.
 * - Unpinned, pinned by an OOBI that carries no `registrar` role, or unpinned again, the verifier
 *   reads `unavailable`, never `issued`: nothing reaches the issuer's registry by deployment.
 * - A registrar takes introductions only within its bounds: CESR, at most 32 KiB, one AID's KEL
 *   and nothing else, and 60 a minute.
 */
import { strict as assert } from "node:assert";
import { call, type Operation, run, scoped, sleep } from "effection";
import { Roles } from "keri-ts/runtime";
import { Wallet } from "@keri-ts/wallet";
import { createWalletBaser } from "@keri-ts/wallet/lmdb";
import {
  enroll,
  openWorld,
  SERVICE_ACCOUNT,
  SERVICE_ACCOUNT_B,
  until,
  withAgent,
  type World,
} from "./helpers/kernel.ts";
import { ATTRIBUTES, HOLDER, poll, present, receiveCredential } from "./helpers/relay.ts";
import { writing } from "./helpers/unit-of-work.ts";
import { putSignupGrant } from "../src/tenancy/signup-grants.ts";
import { ADDRESS, address, membership } from "./helpers/schemas.ts";
import { kel } from "../src/kernel/keri.ts";
import { observationRequest } from "../src/keri/observation.ts";
import { concatBytes } from "cesr";
import {
  Introductions,
  INTRODUCTIONS_PER_MINUTE,
  MAX_INTRODUCED,
  MAX_INTRODUCTION_BYTES,
} from "../src/roles/introductions.ts";

const ISSUER = "issuer@state.example";
type ServiceAccount = ReturnType<typeof enroll> extends Operation<infer O> ? O : never;
const options = { sanitizeOps: false, sanitizeResources: false };

/** Tenant `state`, its issuer's signup grant and the address schema pinned there. */
function* openState(world: World) {
  yield* call(() => world.sql`INSERT INTO tenants(name,title) VALUES('state','State')`);
  yield* writing(world.sql, (s) =>
    putSignupGrant(s, "state", ISSUER, {
      lead: "service",
      capabilities: ["issue", "verify"],
      schemas: null,
      displayName: "State Issuer",
    }));
  yield* writing(world.sql, (s) => s.tenants.pin("state", "address", address));
}

/** The `default` observer's sources, by URL. */
function observerSources(world: World): string[] {
  return world.registry.tenant("default")?.observer.pulled?.sources ?? [];
}

Deno.test({
  ...options,
  name: "a state issuer issues by OOBI to a default holder with no grant, and a default verifier " +
    "decides issued then revoked from the issuer's own registrar role; unpinned it is unavailable",
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld({ observe: true });
      yield* openState(world);
      const issuer = yield* enroll(world, "service", ISSUER, "state");
      const verifier = yield* enroll(world, "service", SERVICE_ACCOUNT);
      const registrar = world.registry.tenant("state")!.registrar;

      // The root names its tenant's registrar at enrolment, on the agent's signature.
      const located = registrar.hab.fetchUrls(registrar.hab.pre, "https").https;
      assert.equal(located, registrar.located);
      assert.ok(located?.endsWith("/state/registrar/"), located);
      const named = yield* withAgent(world, issuer.account, function* (agent) {
        return agent.hby.db.ends.get([issuer.group, Roles.registrar, registrar.hab.pre]);
      }, "state");
      assert.ok(named?.allowed, "the issuer's root names its registrar");

      const discover = (email: string, tenant = "default") =>
        issuer.device.request("/v1/issuer/recipients/discover", { tenant, email });
      const issueRoute = (recipient: Record<string, string>) =>
        issuer.device.request("/v1/issuer/credentials", {
          schema: ADDRESS,
          recipient,
          attributes: ATTRIBUTES,
        });
      let refusal: { status: number; body: unknown } | undefined;
      const lane = yield* receiveCredential(world, issuer, {
        tenant: "state",
        *issue(group, holderOobi) {
          // Email names no recipient: it is only a way to discover one.
          const byEmail = yield* issueRoute({ tenant: "default", email: HOLDER });
          assert.equal(byEmail.status, 400, JSON.stringify(byEmail.body));
          // Without the tenant's grant, discovery answers as for an email no one holds, or a
          // tenant that is not.
          refusal = yield* discover(HOLDER);
          const unknown = yield* discover("nobody@example.test");
          const nowhere = yield* discover(HOLDER, "nowhere");
          assert.equal(refusal.status, 404, JSON.stringify(refusal.body));
          assert.deepEqual(refusal.body, unknown.body);
          assert.deepEqual(refusal.body, nowhere.body);
          // With the grant it names the holder's root and OOBI.
          yield* writing(world.sql, (s) => s.tenants.putRecipientGrant("default", issuer.group));
          const found = yield* discover(HOLDER);
          assert.equal(found.status, 200, JSON.stringify(found.body));
          assert.deepEqual(found.body, { aid: group, oobi: holderOobi });
          yield* writing(world.sql, (s) => s.tenants.deleteRecipientGrant("default", issuer.group));
          // Issuing needs no grant and no tenant: the holder's OOBI is enough.
          const issued = yield* issueRoute({ oobi: holderOobi });
          assert.equal(issued.status, 202, JSON.stringify(issued.body));
          assert.equal(issued.body.credential.holder, group);
          return issued.body.operation_id as string;
        },
      });
      const { device } = lane;
      assert.equal((refusal!.body as { code?: string }).code, "no_holder");
      const walletDb = yield* createWalletBaser({ name: crypto.randomUUID(), temp: true });
      const { hby, runtime } = device.role;
      const wallet = new Wallet({
        hby,
        registry: runtime.acdc!.store,
        exc: runtime.exc,
        db: walletDb,
      });
      yield* call(() => wallet.recordAdmission(lane.grant, lane.admit, { consent: true }));
      const presentToVerifier = function* (requestId: string, by: ServiceAccount = verifier) {
        const shared = yield* present(world, by, device, wallet, lane, requestId);
        return shared.result.body;
      };
      const verify = (presented: string) =>
        verifier.device.request("/v1/verifier/verify", { presented });
      const pin = (oobi: string) =>
        writing(
          world.sql,
          (s) => s.tenants.pinIssuer("default", { aid: issuer.group, name: "State", oobi }),
        );
      const agentPath = `${world.origin}/keri/agent/state/${issuer.agent}`;
      let second: ServiceAccount | undefined;
      try {
        const ownSource = observerSources(world);
        assert.equal(ownSource.length, 1, JSON.stringify(ownSource));

        // Not pinned: the verifier reaches no evidence of the issuer's registry.
        const unpinned = yield* presentToVerifier("cross-unpinned");
        assert.equal(unpinned.result.credential_state, "unavailable", JSON.stringify(unpinned));
        assert.notEqual(unpinned.state, "verified");

        // Pinned by an OOBI that carries no registrar role (the root's agent OOBI): the observer
        // resolves the issuer, finds no registrar, adds no source.
        yield* pin(`${agentPath}/oobi/${issuer.group}/agent/${issuer.agent}`);
        const observer = world.registry.tenant("default")!.observer;
        yield* until(
          () => !!observer.hby.db.getKever(issuer.group),
          "the observer to resolve the pinned agent OOBI",
        );
        const noRole = yield* presentToVerifier("cross-no-role");
        assert.equal(noRole.result.credential_state, "unavailable", JSON.stringify(noRole));
        assert.deepEqual(observerSources(world), ownSource);

        // Pinned by the root's OOBI, as the issuer's directory gives it: the registrar role and its
        // location reach the observer, which introduces itself there and adds that URL.
        const directory = yield* call(() =>
          fetch(`${world.origin}/v1/tenants/state/directory`).then((r) => r.json())
        );
        const participant = directory.participants.find(
          (p: { aid: string }) => p.aid === issuer.group,
        );
        assert.equal(participant?.registry_oobi, `${agentPath}/oobi/${issuer.group}`);
        yield* pin(participant.registry_oobi);
        yield* until(() => observerSources(world).length === 2, "the issuer's registrar source");
        assert.deepEqual(observerSources(world), [...ownSource, located]);
        assert.ok(
          observer.hby.db.ends.get([issuer.group, Roles.registrar, registrar.hab.pre])?.allowed,
          "the observer holds the issuer's registrar end role",
        );
        assert.ok(
          registrar.introductions.has(observer.hab.pre),
          "the default observer introduced itself to the state registrar",
        );
        const listed = yield* call(() =>
          fetch(`${world.origin}/v1/tenants/default/directory`).then((r) => r.json())
        );
        assert.deepEqual(listed.issuers, [{
          aid: issuer.group,
          name: "State",
          oobi: participant.registry_oobi,
        }]);

        const first = yield* presentToVerifier("cross-first");
        assert.equal(first.state, "verified", JSON.stringify(first));
        assert.equal(first.result.credential_state, "issued");
        const presented = first.result.presented;
        assert.deepEqual((yield* verify(presented)).body, { status: "valid" });

        // The issuer revokes: the re-check stops being valid, and a fresh presentation fails.
        const revoking = yield* issuer.device.request(
          `/v1/issuer/credentials/${lane.issueId}/revoke`,
          {},
        );
        assert.equal(revoking.status, 202, JSON.stringify(revoking.body));
        const revoked = yield* poll(
          () => issuer.device.request(revoking.body.status_url),
          (r) => r.body.state !== "pending",
          "revoked",
        );
        assert.equal(revoked.body.state, "revoked", JSON.stringify(revoked.body));
        const moved = yield* poll(
          () => verify(presented),
          (r) => r.body.status !== "valid",
          "the observer to answer with the revocation",
        );
        assert.notEqual(moved.body.status, "valid");
        const fresh = yield* presentToVerifier("cross-second");
        assert.equal(fresh.state, "failed", JSON.stringify(fresh));
        assert.equal(fresh.result.credential_state, "revoked");

        // A service account enrolled after the observer was rebuilt for the new source is one of
        // its readers too: its agent reads the issuer's registry there. (Enrolled last: an edge's
        // retained Grant is only good for a presentation for a short while.)
        second = yield* enroll(world, "service", SERVICE_ACCOUNT_B);
        const observerUrl = `${world.origin}/keri/registry/default/observer/`;
        const read = (account: ServiceAccount) =>
          withAgent(world, account.account, function* (agent) {
            const response = yield* call(() =>
              fetch(observerUrl, observationRequest(agent.endpoint, lane.registry))
            );
            yield* call(() => response.body!.cancel());
            return response.status;
          });
        // The registry role learns the new agent on its enrolment tock.
        let status = 0;
        for (const start = Date.now(); status !== 200 && Date.now() - start < 30_000;) {
          status = yield* read(second);
          if (status !== 200) yield* sleep(100);
        }
        assert.equal(status, 200, "the late account's agent reads the rebuilt observer");

        // Unpinned again: the observer stops pulling the issuer's registrar.
        yield* writing(world.sql, (s) => s.tenants.unpinIssuer("default", issuer.group));
        yield* until(() => observerSources(world).length === 1, "the observer to drop the source");
        assert.deepEqual(observerSources(world), ownSource);
        assert.notEqual(yield* read(second), 200, "the observer no longer serves the registry");
      } finally {
        yield* walletDb.close(true);
        yield* device.close();
        yield* issuer.device.close();
        yield* verifier.device.close();
        if (second) yield* second.device.close();
      }
    });
  },
});

Deno.test({
  ...options,
  name: "a holder whose tenant pins no schema takes, holds and presents a credential of another " +
    "tenant's issuer, and the verifier reads it valid",
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld({ observe: true });
      yield* call(() => world.sql`DELETE FROM tenant_schemas WHERE tenant='default'`);
      yield* openState(world);
      const issuer = yield* enroll(world, "service", ISSUER, "state");
      const lane = yield* receiveCredential(world, issuer, {
        tenant: "state",
        *issue(_group, holderOobi) {
          const issued = yield* issuer.device.request("/v1/issuer/credentials", {
            schema: ADDRESS,
            recipient: { oobi: holderOobi },
            attributes: ATTRIBUTES,
          });
          assert.equal(issued.status, 202, JSON.stringify(issued.body));
          return issued.body.operation_id as string;
        },
      });
      const { device } = lane;
      const walletDb = yield* createWalletBaser({ name: crypto.randomUUID(), temp: true });
      try {
        const listed = yield* call(() =>
          fetch(`${world.origin}/v1/tenants/default/directory`).then((r) => r.json())
        );
        assert.deepEqual(listed.schemas, [], "the holder's tenant pins no schema");
        // The holder's CustodyAgent and its edge each resolved the schema by its OOBI.
        yield* scoped(function* () {
          const custody = yield* world.custody.agentForTest(lane.account);
          assert.ok(custody.hby.db.schema.get(ADDRESS), "the CustodyAgent resolved the schema");
        });
        const { hby, runtime } = device.role;
        assert.ok(hby.db.schema.get(ADDRESS), "the edge resolved the schema");
        const wallet = new Wallet({
          hby,
          registry: runtime.acdc!.store,
          exc: runtime.exc,
          db: walletDb,
        });
        yield* call(() => wallet.recordAdmission(lane.grant, lane.admit, { consent: true }));
        // The issuer verifies too: its tenant pins the schema its verifiers use.
        const shared = yield* present(
          world,
          issuer,
          device,
          wallet,
          lane,
          "no-schemas",
          true,
          "state",
        );
        assert.equal(shared.result.body.state, "verified", JSON.stringify(shared.result.body));
        assert.equal(shared.result.body.result.credential_state, "issued");
        const recheck = yield* issuer.device.request("/v1/verifier/verify", {
          presented: shared.result.body.result.presented,
        });
        assert.deepEqual(recheck.body, { status: "valid" });
      } finally {
        yield* walletDb.close(true);
        yield* device.close();
        yield* issuer.device.close();
      }
    });
  },
});

Deno.test({
  ...options,
  name: "a schema the issuer's tenant adds after the holder's agents opened is still taken",
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld();
      yield* openState(world);
      const issuer = yield* enroll(world, "service", ISSUER, "state");
      const lane = yield* receiveCredential(world, issuer, {
        tenant: "state",
        *issue(_group, holderOobi) {
          // The holder's CustodyAgent and edge are open; only now does `state` add the schema.
          yield* writing(world.sql, (s) => s.tenants.pin("state", "membership", membership));
          const issued = yield* issuer.device.request("/v1/issuer/credentials", {
            schema: membership.said,
            recipient: { oobi: holderOobi },
            attributes: { memberName: "Alex" },
          });
          assert.equal(issued.status, 202, JSON.stringify(issued.body));
          return issued.body.operation_id as string;
        },
      });
      try {
        assert.ok(lane.device.role.hby.db.schema.get(membership.said!), "the edge resolved it");
        const issued = yield* poll(
          () => issuer.device.request(`/v1/credential-operations/${lane.issueId}`),
          (r) => r.body.state !== "pending",
          "issued",
        );
        assert.equal(issued.body.credential.schema, membership.said);
      } finally {
        yield* lane.device.close();
        yield* issuer.device.close();
      }
    });
  },
});

Deno.test({
  ...options,
  name: "a registrar takes an introduction only as one AID's KEL in CESR, at most 32 KiB, and " +
    "at most 60 a minute",
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld({ observe: true });
      const account = yield* enroll(world, "service", SERVICE_ACCOUNT);
      const registrar = world.registry.tenant("default")!.registrar;
      const url = `${world.origin}/keri/registry/default/registrar/introductions`;
      const post = (bytes: Uint8Array, type = "application/cesr") =>
        call(async () => {
          const response = await fetch(url, {
            method: "POST",
            headers: { "Content-Type": type },
            body: bytes.slice().buffer,
          });
          return { status: response.status, text: await response.text() };
        });
      try {
        const events = kel(account.device.role.hby, account.group);
        const bytes = concatBytes(...events);
        let spent = 0;
        // Each refusal below but the first is counted against the minute, as an accepted one is.
        assert.equal((yield* post(bytes, "application/json")).status, 415);
        assert.equal((yield* post(new Uint8Array(MAX_INTRODUCTION_BYTES + 1))).status, 413);
        spent++;
        assert.equal((yield* post(new TextEncoder().encode("not cesr"))).status, 400);
        spent++;
        // The KEL without its inception, and the KEL followed by a non-event, are not a KEL.
        if (events.length > 1) {
          assert.equal((yield* post(concatBytes(...events.slice(1)))).status, 400);
          spent++;
        }
        const observer = world.registry.tenant("default")!.observer;
        const other = kel(observer.hby, observer.hab.pre);
        assert.ok(other.length > 0);
        assert.equal((yield* post(concatBytes(bytes, ...other))).status, 400);
        spent++;
        const accepted = yield* post(bytes);
        spent++;
        assert.equal(accepted.status, 200, accepted.text);
        assert.deepEqual(JSON.parse(accepted.text), { observer: account.group });
        assert.ok(registrar.introductions.has(account.group));
        // Any stranger reads the registrar's OOBI.
        const oobi = yield* call(() =>
          fetch(
            `${world.origin}/keri/registry/default/registrar/oobi/${registrar.hab.pre}/controller`,
          )
        );
        assert.equal(oobi.status, 200);
        assert.equal(oobi.headers.get("oobi-aid"), registrar.hab.pre);
        yield* call(() => oobi.body!.cancel());
        // Spend the minute: a refusal comes within two minutes' worth, whenever the minute turns.
        let status = 200;
        for (let i = spent; i <= 2 * INTRODUCTIONS_PER_MINUTE && status === 200; i++) {
          status = (yield* post(bytes)).status;
        }
        assert.equal(status, 429);
      } finally {
        yield* account.device.close();
      }
    });
  },
});

Deno.test("a registrar counts introductions by the minute and forgets the oldest past its bound", () => {
  const introductions = new Introductions();
  const minute = 60_000 * 1000;
  for (let i = 0; i < INTRODUCTIONS_PER_MINUTE; i++) introductions.admit(minute + i);
  assert.throws(() => introductions.admit(minute + 59_999), { status: 429 });
  introductions.admit(minute + 60_000);
  for (let i = 0; i < MAX_INTRODUCED; i++) {
    assert.deepEqual(introductions.introduce(`E${i}`), []);
  }
  // Introduced again, E0 is the newest; E1 is now the oldest and goes first.
  assert.deepEqual(introductions.introduce("E0"), []);
  assert.deepEqual(introductions.introduce("Enew"), ["E1"]);
  assert.equal(introductions.size, MAX_INTRODUCED);
  assert.ok(introductions.has("E0") && !introductions.has("E1"));
});
