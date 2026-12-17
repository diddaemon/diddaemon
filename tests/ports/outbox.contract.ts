import { describe } from "@std/testing/bdd";
import { call, scoped } from "effection";
import { strict as assert } from "node:assert";
import type { LeaseTerms, SealedNotice } from "../../src/core/ports/outbox.ts";
import { unitOfWork } from "../../src/core/ports/unit-of-work.ts";
import type { GatewayDatabase } from "../../src/core/ports/gateway-stores.ts";
import { contractCases, type MakeDatabase, newAccount, writeIn } from "./harness.ts";

const NOW = 1_700_000_000_000;

/** A queued password-change notice to `account`, available at `NOW`, expiring an hour later. */
function notice(account: string, proof = crypto.randomUUID()): SealedNotice {
  return {
    id: crypto.randomUUID(),
    account_id: account,
    kind: "password-change",
    proof_digest: proof,
    expires_at: NOW + 3_600_000,
    envelope: { version: 1, nonce: "AAAAAAAAAAAAAAAA", ciphertext: "AAAA" },
    available_at: NOW,
    created_at: NOW,
  };
}

/** Lease terms at `now` under a new lease. */
const terms = (now = NOW): LeaseTerms => ({
  lease: crypto.randomUUID(),
  now,
  until: now + 30_000,
  liveUntil: now + 10_000,
  maxAttempts: 8,
});

const lease = (db: GatewayDatabase, at: LeaseTerms) =>
  writeIn(db, (s) => call(() => s.outbox.lease(at)));

/**
 * The email outbox. It runs on PostgreSQL only: the memory engine has no outbox (a known gap,
 * tests/support/memory/database.ts).
 */
export function outboxStoreContract(adapter: string, make: MakeDatabase) {
  describe(`${adapter}: OutboxStore`, () => {
    const test = contractCases(make);

    test("U1: a notice recorded in a scope that ends without its commit is gone", function* (db) {
      const account = yield* newAccount(db, "default");
      yield* scoped(function* () {
        const s = yield* unitOfWork(db);
        yield* call(() => s.outbox.record(notice(account)));
      });
      assert.equal(yield* lease(db, terms()), undefined);
      const recorded = notice(account);
      yield* writeIn(db, (s) => call(() => s.outbox.record(recorded)));
      assert.equal((yield* lease(db, terms()))?.id, recorded.id);
    });

    test("recordOnce records one notice per proof", function* (db) {
      const account = yield* newAccount(db, "default");
      const proof = crypto.randomUUID(), first = notice(account, proof);
      yield* writeIn(db, (s) =>
        call(async () => {
          await s.outbox.recordOnce(first);
          await s.outbox.recordOnce(notice(account, proof));
        }));
      assert.equal((yield* lease(db, terms()))?.id, first.id);
      assert.equal(yield* lease(db, terms()), undefined, "the one notice is held");
    });

    test("a lease holds its notice; only its holder settles it", function* (db) {
      const account = yield* newAccount(db, "default");
      const recorded = notice(account);
      yield* writeIn(db, (s) => call(() => s.outbox.record(recorded)));
      const first = terms();
      const held = yield* lease(db, first);
      assert.deepEqual([held?.id, held?.attempts, held?.lease_id], [recorded.id, 1, first.lease]);
      assert.equal(yield* lease(db, terms()), undefined, "held until the lease lapses");
      const second = terms(NOW + 30_000);
      const retaken = yield* lease(db, second);
      assert.deepEqual([retaken?.id, retaken?.attempts], [recorded.id, 2]);
      // The lapsed lease writes nothing; the current one accepts the notice.
      yield* writeIn(db, (s) => call(() => s.outbox.accept(recorded.id, first.lease)));
      assert.equal((yield* lease(db, terms(NOW + 60_000)))?.attempts, 3);
      const third = terms(NOW + 90_000);
      assert.equal((yield* lease(db, third))?.attempts, 4);
      yield* writeIn(db, (s) => call(() => s.outbox.accept(recorded.id, third.lease)));
      assert.equal(yield* lease(db, terms(NOW + 200_000)), undefined, "accepted");
    });

    test("a notice that expires or exhausts its deliveries is not leased", function* (db) {
      const account = yield* newAccount(db, "default");
      const expiring = { ...notice(account), expires_at: NOW + 5_000 };
      yield* writeIn(db, (s) => call(() => s.outbox.record(expiring)));
      assert.equal(yield* lease(db, terms()), undefined, "expires within the margin");
      const retried = notice(account);
      yield* writeIn(db, (s) => call(() => s.outbox.record(retried)));
      const held = terms();
      assert.equal((yield* lease(db, { ...held, maxAttempts: 1 }))?.id, retried.id);
      yield* writeIn(db, (s) => call(() => s.outbox.retry(retried.id, held.lease, NOW)));
      assert.equal(yield* lease(db, { ...terms(), maxAttempts: 1 }), undefined, "exhausted");
    });
  });
}
