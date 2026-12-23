/**
 * A credential's state comes only from the content of its registry's accepted TEL events, read
 * by each party from its own store. A service-led account issues to a holder's relaying
 * edge (tests/helpers/relay.ts), then adds a vacuous update to the credential's registry, an update
 * that changes no state: the issuer's re-check and the holder's wallet list both still read
 * `issued`. A second service-led account re-checking the same presented bytes never reads the
 * issuer's keystore: it reads the issuer's registry only from the tenant's observer, which in this
 * world has no HTTPS source and answers 503, so it reads `unavailable`, before and after the issuer
 * revokes (tests/kernel_verifier_evidence_test.ts reads it from an observer that pulls). The holder
 * reads the revocation once it holds it.
 */
import { strict as assert } from "node:assert";
import { concatBytes } from "cesr";
import { call, type Operation, run } from "effection";
import { Wallet } from "@keri-ts/wallet";
import { createWalletBaser } from "@keri-ts/wallet/lmdb";
import {
  type Hab,
  importCredentialStream,
  proposeRegistryEvent,
  resolveOobi,
  waitForGroupEvent,
} from "keri-ts/runtime";
import { listCredentials } from "../src/client/credentials.ts";
import type { Session } from "../src/client/session.ts";
import {
  type Device,
  enroll,
  openWorld,
  SERVICE_ACCOUNT_B,
  withAgent,
  type World,
} from "./helpers/kernel.ts";
import { poll, present, receiveCredential, type Reply } from "./helpers/relay.ts";
import type { ServiceAgent } from "../src/agency/agent.ts";

/** The client's session over the holder's store, enough for `listCredentials`. */
function walletSession(device: Device, wallet: Wallet): Session {
  const { hby, runtime } = device.role;
  return {
    wallet: { hby, runtime, credentials: { list: () => wallet.inventory() } },
  } as unknown as Session;
}

/**
 * Add an update that binds no credential and no state (keri-ts's `vacate`) to the registry of
 * issuance `issueId`, blinded from the registry root as the issuer's own updates are, and anchor
 * it in the account's group.
 */
function* vacate(agent: ServiceAgent, group: string, issueId: string) {
  const { hby, runtime } = agent;
  const acdc = runtime.acdc!;
  const hab: Hab = hby.habs.get(group)!;
  const registry = acdc.registryByName(`credential-${issueId}`)!;
  const root = hby.mgr.getRegistryRoot(hab.pre, registry.regk!)!;
  const [opening, event] = registry.vacate({ salt: root.qb64, tier: "low" });
  const deps = {
    hby,
    protocol: runtime.protocol,
    postman: runtime.postman,
    counselor: runtime.counselor,
    registryStore: acdc.store,
  };
  const proposed = yield* proposeRegistryEvent(deps, hab, event, opening);
  const waited = yield* waitForGroupEvent(runtime.results, runtime.counselor, proposed.event, {
    timeoutMs: 30_000,
  });
  assert.equal(waited.status.state, "complete", JSON.stringify(waited.status));
}

/** Give the holder's store the issuer group's KEL and the credential registry's TEL. */
function* learnRegistry(
  world: World,
  issuer: { account: string; group: string },
  registry: string,
  device: Device,
) {
  const evidence = yield* withAgent(world, issuer.account, function* (agent) {
    return concatBytes(
      ...agent.hby.db.clonePreIter(issuer.group, 0),
      agent.runtime.acdc!.store.cloneTel(registry),
    );
  });
  const { runtime } = device.role;
  const imported = yield* importCredentialStream(
    runtime.results,
    runtime.protocol,
    runtime.vdr!.reger,
    evidence,
  );
  assert.equal(imported.complete, true, JSON.stringify(imported));
}

/** A world with two service-led accounts and a holder's edge holding a credential of the first. */
function* credentialWorld() {
  const world = yield* openWorld();
  const issuer = yield* enroll(world, "service");
  const other = yield* enroll(world, "service", SERVICE_ACCOUNT_B);
  const lane = yield* receiveCredential(world, issuer);
  const { device } = lane;
  const walletDb = yield* createWalletBaser({ name: crypto.randomUUID(), temp: true });
  const { hby, runtime } = device.role;
  const wallet = new Wallet({ hby, registry: runtime.acdc!.store, exc: runtime.exc, db: walletDb });
  yield* call(() => wallet.recordAdmission(lane.grant, lane.admit, { consent: true }));
  const session = walletSession(device, wallet);
  const close = function* () {
    yield* walletDb.close(true);
    yield* device.close();
    yield* issuer.device.close();
    yield* other.device.close();
  };
  return {
    world,
    issuer,
    other,
    lane,
    device,
    wallet,
    close,
    /** The wallet list's status of each held credential. */
    status: () => listCredentials(session).map((held) => held.status),
  };
}

/** Present the credential to the issuer as verifier; the bytes it recorded. */
function* presentToIssuer(t: Lane, requestId: string): Operation<string> {
  const shared = yield* present(t.world, t.issuer, t.device, t.wallet, t.lane, requestId);
  assert.equal(shared.result.body.state, "verified", JSON.stringify(shared.result.body));
  return shared.result.body.result.presented;
}

type Lane = ReturnType<typeof credentialWorld> extends Operation<infer L> ? L : never;

/** Re-check `presented` as `account`'s verifier. */
const verify = (account: { device: Device }, presented: string): Operation<Reply> =>
  account.device.request("/v1/verifier/verify", { presented });

Deno.test({
  name: "a vacuous registry update leaves the issuer's re-check at valid",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await run(function* () {
      const t = yield* credentialWorld();
      try {
        const presented = yield* presentToIssuer(t, "vacate-issuer");
        assert.deepEqual((yield* verify(t.issuer, presented)).body, { status: "valid" });
        yield* withAgent(
          t.world,
          t.issuer.account,
          (agent) => vacate(agent, t.issuer.group, t.lane.issueId),
        );
        assert.deepEqual((yield* verify(t.issuer, presented)).body, { status: "valid" });
      } finally {
        yield* t.close();
      }
    });
  },
});

Deno.test({
  name: "a vacuous registry update leaves the holder's wallet listing issued",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await run(function* () {
      const t = yield* credentialWorld();
      try {
        assert.deepEqual(t.status(), ["issued"]);
        yield* withAgent(
          t.world,
          t.issuer.account,
          (agent) => vacate(agent, t.issuer.group, t.lane.issueId),
        );
        yield* learnRegistry(t.world, t.issuer, t.lane.registry, t.device);
        assert.deepEqual(t.status(), ["issued"]);
      } finally {
        yield* t.close();
      }
    });
  },
});

Deno.test({
  name:
    "another account's revocation is not read from its keystore; the wallet reads what it holds",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await run(function* () {
      const t = yield* credentialWorld();
      try {
        const presented = yield* presentToIssuer(t, "revoke-other");
        // The other account knows the holder's key state, so the Grant's signatures verify there,
        // but it holds none of the issuer's registry, and its observer has none to give.
        yield* withAgent(t.world, t.other.account, function* (agent) {
          const resolved = yield* resolveOobi(
            agent.runtime.results,
            { oobiery: agent.runtime.oobiery, db: agent.hby.db },
            t.lane.holderOobi,
          );
          assert.equal(resolved.status.state, "resolved", JSON.stringify(resolved.status));
        });
        const before = (yield* verify(t.other, presented)).body;
        assert.equal(before.status, "unavailable", JSON.stringify(before));
        assert.match(before.reason, /^The observer answered 503/);

        const revoke = yield* t.issuer.device.request(
          `/v1/issuer/credentials/${t.lane.issueId}/revoke`,
          {},
        );
        assert.equal(revoke.status, 202, JSON.stringify(revoke.body));
        const revoked = yield* poll(
          () => t.issuer.device.request(revoke.body.status_url),
          (r) => r.body.state !== "pending",
          "revoked",
        );
        assert.equal(revoked.body.state, "revoked", JSON.stringify(revoked.body));
        assert.deepEqual((yield* verify(t.issuer, presented)).body, { status: "revoked" });
        const after = (yield* verify(t.other, presented)).body;
        assert.equal(after.status, "unavailable", JSON.stringify(after));
        assert.match(after.reason, /^The observer answered 503/);

        // The wallet holds only what it was told: issued until it holds the revocation.
        assert.deepEqual(t.status(), ["issued"]);
        yield* learnRegistry(t.world, t.issuer, t.lane.registry, t.device);
        assert.deepEqual(t.status(), ["revoked"]);
      } finally {
        yield* t.close();
      }
    });
  },
});
