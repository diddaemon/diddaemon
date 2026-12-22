/**
 * A verifier decides a credential's state from the issuer's registry as the tenant's observer
 * holds it, taken into its own keystore, and from the disclosures the holder gave it.
 * Two service-led accounts: the first issues to a holder's relaying edge (tests/helpers/relay.ts);
 * the second, which issued nothing, verifies. The world's observer pulls over HTTPS.
 *
 * - The holder is never sent the revocation, yet its presentation after it is not admitted: the
 *   verifier's Unblind asks it to open the revocation the observer answered with.
 * - The holder's wallet learns the revocation by itself when it reads the registry from the
 *   observer's open route (`refreshCredentialStates`): its list then reads `revoked`.
 * - A re-check (`verify`) holds the disclosed state while the registry's head stays where the
 *   verifier verified it, reads `unknown` once the head moved past it, and a fresh disclosure (a
 *   new presentation) decides.
 * - The observer down, stale (503) or not knowing the registry (404) is `unavailable`, and so is
 *   a 200 whose answer is empty, or stale behind the head the verifier already holds.
 */
import { strict as assert } from "node:assert";
import { concatBytes, Counter, Vrsn_2_0 } from "cesr";
import { call, type Operation, run, sleep } from "effection";
import { messagize } from "keri-ts/runtime";
import { Wallet } from "@keri-ts/wallet";
import { createWalletBaser } from "@keri-ts/wallet/lmdb";
import { listCredentials, refreshCredentialStates } from "../src/client/credentials.ts";
import type { Session } from "../src/client/session.ts";
import { type Device, enroll, openWorld, SERVICE_ACCOUNT_B, withAgent } from "./helpers/kernel.ts";
import { poll, present, receiveCredential, type Reply } from "./helpers/relay.ts";

/** A world whose observer pulls, with an issuer, a verifier and a holder holding a credential. */
function* evidenceWorld() {
  const world = yield* openWorld({ observe: true });
  const issuer = yield* enroll(world, "service");
  const verifier = yield* enroll(world, "service", SERVICE_ACCOUNT_B);
  const lane = yield* receiveCredential(world, issuer);
  const { device } = lane;
  const walletDb = yield* createWalletBaser({ name: crypto.randomUUID(), temp: true });
  const { hby, runtime } = device.role;
  const wallet = new Wallet({ hby, registry: runtime.acdc!.store, exc: runtime.exc, db: walletDb });
  yield* call(() => wallet.recordAdmission(lane.grant, lane.admit, { consent: true }));
  const session = {
    apiBase: world.origin,
    tenant: "default",
    wallet: { hby, runtime, credentials: { list: () => wallet.inventory() } },
  } as unknown as Session;
  return {
    world,
    issuer,
    verifier,
    lane,
    device,
    wallet,
    /** The wallet list's status of each held credential. */
    status: () => listCredentials(session).map((held) => held.status),
    /** Read each held credential's registry from the observer; the ones that gave no evidence. */
    refresh: () => call(() => refreshCredentialStates(session)),
    *close() {
      yield* walletDb.close(true);
      yield* device.close();
      yield* issuer.device.close();
      yield* verifier.device.close();
    },
  };
}
type Lane = ReturnType<typeof evidenceWorld> extends Operation<infer L> ? L : never;

/** Present the credential to the verifier; its recorded result. */
function* presentToVerifier(t: Lane, requestId: string) {
  const shared = yield* present(t.world, t.verifier, t.device, t.wallet, t.lane, requestId);
  return { said: shared.presentation.said, result: shared.result.body };
}

/** Re-check `presented` as `account`'s verifier. */
const verify = (account: { device: Device }, presented: string): Operation<Reply> =>
  account.device.request("/v1/verifier/verify", { presented });

/** Revoke the credential as its issuer, until the operation reads revoked (published). */
function* revoke(t: Lane) {
  const revoking = yield* t.issuer.device.request(
    `/v1/issuer/credentials/${t.lane.issueId}/revoke`,
    {},
  );
  assert.equal(revoking.status, 202, JSON.stringify(revoking.body));
  const revoked = yield* poll(
    () => t.issuer.device.request(revoking.body.status_url),
    (r) => r.body.state !== "pending",
    "revoked",
  );
  assert.equal(revoked.body.state, "revoked", JSON.stringify(revoked.body));
}

const options = { sanitizeOps: false, sanitizeResources: false };

Deno.test({
  ...options,
  name: "a revoked credential presented by a holder that does not know of it is not admitted; " +
    "a re-check reads unknown once the head moved, and a fresh disclosure decides",
  fn: async () => {
    await run(function* () {
      const t = yield* evidenceWorld();
      try {
        const first = yield* presentToVerifier(t, "evidence-first");
        assert.equal(first.result.state, "verified", JSON.stringify(first.result));
        assert.equal(first.result.result.credential_state, "issued");
        const presented = first.result.result.presented;
        // The head the verifier verified: the disclosed state holds.
        assert.deepEqual((yield* verify(t.verifier, presented)).body, { status: "valid" });

        yield* revoke(t);
        // Once the observer pulled the revocation, the head moved past what was disclosed.
        const moved = yield* poll(
          () => verify(t.verifier, presented),
          (r) => r.body.status !== "valid",
          "the observer to answer with the revocation",
        );
        assert.equal(moved.body.status, "unknown", JSON.stringify(moved.body));
        // The holder was never sent the revocation.
        assert.deepEqual(t.status(), ["issued"]);

        // It presents what it knows; the verifier's Unblind asks it to open the revocation.
        const second = yield* presentToVerifier(t, "evidence-second");
        assert.equal(second.result.state, "failed", JSON.stringify(second.result));
        assert.equal(second.result.result.reason, "revoked");
        assert.equal(second.result.result.credential_state, "revoked");
        assert.equal(second.result.result.admit, null);
        yield* withAgent(t.world, t.verifier.account, function* (agent) {
          for (const [, exn] of agent.hby.db.exns.getTopItemIter()) {
            assert.ok(
              !(exn.route === "/ipex/admit" && exn.sad!.p === second.said),
              "the verifier admitted a revoked credential",
            );
          }
        });
        // The fresh disclosure decides both re-checks: the verifier kept what it verified.
        assert.deepEqual((yield* verify(t.verifier, presented)).body, { status: "revoked" });
        const again = second.result.result.presented;
        assert.deepEqual((yield* verify(t.verifier, again)).body, { status: "revoked" });
      } finally {
        yield* t.close();
      }
    });
  },
});

Deno.test({
  ...options,
  name: "a re-check answers unavailable while the observer is down, stale (503), unknowing (404) " +
    "or answers with no current evidence",
  fn: async () => {
    await run(function* () {
      const t = yield* evidenceWorld();
      try {
        const first = yield* presentToVerifier(t, "evidence-observer");
        assert.equal(first.result.state, "verified", JSON.stringify(first.result));
        const presented = first.result.result.presented;
        assert.deepEqual((yield* verify(t.verifier, presented)).body, { status: "valid" });

        const front = t.world.registrarFront;
        front.scriptObserver({ kind: "answer", status: 503, body: "Cached observation is stale" });
        const pending = (yield* verify(t.verifier, presented)).body;
        assert.equal(pending.status, "unavailable", JSON.stringify(pending));
        assert.match(pending.reason, /answered 503/);

        front.scriptObserver({ kind: "answer", status: 404, body: "Unknown registry" });
        const unknown = (yield* verify(t.verifier, presented)).body;
        assert.equal(unknown.status, "unavailable", JSON.stringify(unknown));
        assert.match(unknown.reason, /answered 404/);

        // A 200 is evidence only when it is current: an empty answer, and one carrying the
        // registry's inception alone, behind the issued update this verifier already holds.
        const head = { "Observer-Registry-Head": t.lane.registry };
        front.scriptObserver({
          kind: "answer",
          status: 200,
          body: new Uint8Array(),
          headers: head,
        });
        const empty = (yield* verify(t.verifier, presented)).body;
        assert.equal(empty.status, "unavailable", JSON.stringify(empty));
        const stale = yield* withAgent(t.world, t.issuer.account, function* (agent) {
          const rip = agent.runtime.acdc!.store.seqEvent(t.lane.registry, 0)!;
          return concatBytes(
            Counter.makeGVC(Vrsn_2_0),
            ...agent.hby.db.clonePreIter(t.issuer.group, 0, Vrsn_2_0),
            messagize(rip, new Uint8Array(), { gvrsn: Vrsn_2_0 }),
          );
        });
        front.scriptObserver({ kind: "answer", status: 200, body: stale, headers: head });
        const behind = (yield* verify(t.verifier, presented)).body;
        assert.equal(behind.status, "unavailable", JSON.stringify(behind));
        assert.match(behind.reason, /not at the head/);

        yield* t.world.stopRegistry();
        const down = (yield* verify(t.verifier, presented)).body;
        assert.equal(down.status, "unavailable", JSON.stringify(down));

        // Back up: once the observer pulled again, the disclosed state holds.
        yield* t.world.startRegistry();
        const back = yield* poll(
          () => verify(t.verifier, presented),
          (r) => r.body.status !== "unavailable",
          "the observer to answer again",
        );
        assert.deepEqual(back.body, { status: "valid" });
      } finally {
        yield* t.close();
      }
    });
  },
});

Deno.test({
  ...options,
  name: "a holder's wallet that reads its registries from the observer lists a revoked " +
    "credential as revoked, with no verifier asking",
  fn: async () => {
    await run(function* () {
      const t = yield* evidenceWorld();
      try {
        // Issued: the observer's answer is the registry the wallet already holds.
        yield* observed(t, "issued");
        assert.deepEqual(yield* t.refresh(), []);
        assert.deepEqual(t.status(), ["issued"]);

        yield* revoke(t);
        // No one sent the wallet the revocation.
        assert.deepEqual(t.status(), ["issued"]);
        yield* observed(t, "revoked");

        // An observer that does not answer is named, and the wallet keeps what it learned.
        yield* t.world.stopRegistry();
        const [unread] = yield* t.refresh();
        assert.equal(unread.registry, t.lane.registry);
        assert.match(unread.reason, /^The observer /);
        assert.deepEqual(t.status(), ["revoked"]);
      } finally {
        yield* t.close();
      }
    });
  },
});

/** Refresh the wallet until its one credential reads `state`: the observer pulls on its cadence. */
function* observed(t: Lane, state: "issued" | "revoked"): Operation<void> {
  for (const start = Date.now(); Date.now() - start < 60_000; yield* sleep(250)) {
    const unread = yield* t.refresh();
    if (unread.length === 0 && t.status()[0] === state) return;
  }
  throw new Error(`timed out waiting for the wallet to read ${state}: ${t.status()}`);
}
