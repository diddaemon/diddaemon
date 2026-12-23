/**
 * The custodian-held wallet's central claim, end to end: a holder's edge whose runtime runs
 * keri-ts relay mode, with its CustodyAgent as the relay, enrolls (the root's inception reaches the
 * custodian as a `/fwd` through the agent), receives a credential from a service-led account's agent on
 * this host, presents it to the service-led account as verifier with its Unblind, and, once the
 * service-led account revokes, presents again and sees the revocation. Afterwards the custodian's store
 * holds what reconstitution reads (the disclosure, the registry state and the registry root).
 *
 * Every agent on this host shares one origin, and keri-ts's relay boundary is an origin: the edge
 * fetches same-host OOBIs (the service-led account's, the schemas') directly, and its egress guard admits
 * the whole origin. So the relay learns the service-led account from the introduction the
 * service-led account's agent delivers to the holder's CustodyAgent, and the test asserts that, not
 * that every request went to the agent's path. The edge and the lane are tests/helpers/relay.ts.
 */
import { strict as assert } from "node:assert";
import { call, run } from "effection";
import { Wallet } from "@keri-ts/wallet";
import { createWalletBaser } from "@keri-ts/wallet/lmdb";
import { Roles, waitForUnblinding } from "keri-ts/runtime";
import { enroll, openWorld, withAgent } from "./helpers/kernel.ts";
import { poll, present, receiveCredential } from "./helpers/relay.ts";

Deno.test({
  name: "a holder's edge enrolls, receives, presents and sees a revocation through its agent",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld();
      const serviceAccount = yield* enroll(world, "service");
      const lane = yield* receiveCredential(world, serviceAccount);
      const { device, relay, groupHab, grant, admit, credential, registry, issueId } = lane;
      const { hby, runtime } = device.role;
      const group = groupHab.pre;
      const walletDb = yield* createWalletBaser({ name: crypto.randomUUID(), temp: true });
      try {
        // Present: the service-led account as verifier asks, the edge offers, the verifier agrees, the
        // edge grants and consents to answer the verifier's Unblind.
        const wallet = new Wallet({
          hby,
          registry: runtime.acdc!.store,
          exc: runtime.exc,
          db: walletDb,
        });
        yield* call(() => wallet.recordAdmission(grant, admit, { consent: true }));
        const first = yield* present(world, serviceAccount, device, wallet, lane, "relay-1");
        assert.equal(first.result.body.state, "verified", JSON.stringify(first.result.body));
        assert.equal(first.result.body.result.credential, credential);
        assert.equal(first.result.body.result.credential_state, "issued");
        assert.ok(first.result.body.result.admit);

        // Revoke, then ask again: the verifier knows the revocation and queries; the edge opens it
        // from the registry root it holds, and the verifier records it.
        const revoke = yield* serviceAccount.device.request(
          `/v1/issuer/credentials/${issueId}/revoke`,
          {},
        );
        assert.equal(revoke.status, 202, JSON.stringify(revoke.body));
        const revoked = yield* poll(
          () => serviceAccount.device.request(revoke.body.status_url),
          (r) => r.body.state !== "pending",
          "revoked",
        );
        assert.equal(revoked.body.state, "revoked", JSON.stringify(revoked.body));
        const second = yield* present(world, serviceAccount, device, wallet, lane, "relay-2");
        assert.deepEqual(
          (yield* waitForUnblinding(
            runtime.results,
            runtime.operations!.unblinding,
            second.presentation.said,
            {
              timeoutMs: 10_000,
              role: "responder",
            },
          )).status,
          { state: "done", role: "responder" },
        );
        assert.equal(second.result.body.state, "failed", JSON.stringify(second.result.body));
        assert.equal(second.result.body.result.reason, "revoked");
        assert.equal(second.result.body.result.credential_state, "revoked");
        const revokedHead = yield* withAgent(world, serviceAccount.account, function* (agent) {
          return agent.runtime.acdc!.store.headEvent(registry)!.said;
        });
        assert.notEqual(revokedHead, lane.issuerHead);
        assert.equal(
          runtime.acdc!.store.headEvent(registry)?.said,
          revokedHead,
          "the edge holds the revocation",
        );

        // The edge authorized its agent at the agent's own mailboxes route, and the group names it.
        const path = `${world.origin}/keri/custody/default/${relay.aid}`;
        assert.ok(
          device.sent.some(({ url }) => url === `${path}/mailboxes`),
          "the edge authorized its agent at the agent's mailboxes route",
        );
        assert.ok(
          hby.db.ends.get([group, Roles.mailbox, relay.aid])?.allowed,
          "the group names its agent mailbox",
        );
      } finally {
        yield* walletDb.close(true);
        yield* device.close();
        yield* serviceAccount.device.close();
      }
    });
  },
});
