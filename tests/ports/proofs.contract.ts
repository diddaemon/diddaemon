import { describe } from "@std/testing/bdd";
import { call, scoped } from "effection";
import { strict as assert } from "node:assert";
import { unitOfWork } from "../../src/core/ports/unit-of-work.ts";
import type { GatewayDatabase } from "../../src/core/ports/gateway-stores.ts";
import { contractCases, type MakeDatabase, newAccount, publicEdge, writeIn } from "./harness.ts";

const digest = (c: string) => c.repeat(64);

/** A new sign-up proof of `default`, issued and committed; what was issued. */
function* issuedSignup(db: GatewayDatabase) {
  const proof = {
    id: crypto.randomUUID(),
    operationId: crypto.randomUUID(),
    tenant: "default",
    email: "signup@example.test",
    digest: digest("a"),
    expiresAt: 1_700_000_000_000,
    edge: publicEdge(),
  };
  yield* writeIn(db, (s) => call(() => s.proofs.issueSignup(proof)));
  return proof;
}

/** A new recovery proof for a new account of `default`, issued and committed; what was issued. */
function* issuedRecovery(db: GatewayDatabase) {
  const account = yield* newAccount(db, "default", "recover@example.test");
  const edge = publicEdge();
  const proof = {
    digest: digest("b"),
    operationId: crypto.randomUUID(),
    account,
    email: "recover@example.test",
    edge: { aid: edge.aid, inceptionBase64: edge.inceptionBase64 },
    expiresAt: 1_700_000_000_000,
  };
  yield* writeIn(db, (s) => call(() => s.proofs.issueRecovery(proof)));
  return proof;
}

/** Sign-up and recovery email proofs: issued once, claimed and used once, whatever the engine. */
export function proofStoreContract(adapter: string, make: MakeDatabase) {
  describe(`${adapter}: ProofStore`, () => {
    const test = contractCases(make);

    test("a sign-up proof is found by its operation and claimed by its digest", function* (db) {
      const proof = yield* issuedSignup(db);
      const read = yield* writeIn(db, (s) =>
        call(async () => ({
          byOperation: await s.proofs.signupOf(proof.operationId),
          unknown: await s.proofs.signupOf(crypto.randomUUID()),
          claimed: await s.proofs.claimSignup(proof.digest),
          unclaimed: await s.proofs.claimSignup(digest("f")),
        })));
      const issued = { ...proof, usedOperation: null, account: null };
      assert.deepEqual(read, {
        byOperation: issued,
        unknown: undefined,
        claimed: issued,
        unclaimed: undefined,
      });
    });

    test("claimSignup is consumed once: a used proof claims as used", function* (db) {
      const proof = yield* issuedSignup(db);
      const verification = crypto.randomUUID();
      const account = yield* newAccount(db, "default");
      yield* writeIn(db, (s) =>
        call(async () => {
          const claimed = await s.proofs.claimSignup(proof.digest);
          assert.equal(claimed?.usedOperation, null);
          await s.proofs.useSignup(proof.id, verification, account);
        }));
      const again = yield* writeIn(db, (s) => call(() => s.proofs.claimSignup(proof.digest)));
      assert.deepEqual([again?.usedOperation, again?.account], [verification, account]);
    });

    test("a use that does not commit leaves the sign-up proof unused", function* (db) {
      const proof = yield* issuedSignup(db);
      const account = yield* newAccount(db, "default");
      yield* scoped(function* () {
        const s = yield* unitOfWork(db);
        yield* call(() => s.proofs.useSignup(proof.id, crypto.randomUUID(), account));
      });
      const again = yield* writeIn(db, (s) => call(() => s.proofs.claimSignup(proof.digest)));
      assert.equal(again?.usedOperation, null);
    });

    test("a recovery proof is claimed with its account's tenant and used once", function* (db) {
      const proof = yield* issuedRecovery(db);
      const rotation = crypto.randomUUID();
      const read = yield* writeIn(db, (s) =>
        call(async () => {
          const requested = await s.proofs.recoveryRequested(proof.operationId);
          const unknown = await s.proofs.recoveryRequested(crypto.randomUUID());
          const claimed = await s.proofs.claimRecovery(proof.digest);
          await s.proofs.useRecovery(proof.digest, rotation);
          return { requested, unknown, claimed };
        }));
      assert.deepEqual(read, {
        requested: true,
        unknown: false,
        claimed: { ...proof, rotation: null, tenant: "default" },
      });
      const again = yield* writeIn(db, (s) => call(() => s.proofs.claimRecovery(proof.digest)));
      assert.equal(again?.rotation, rotation);
      const missing = yield* writeIn(db, (s) => call(() => s.proofs.claimRecovery(digest("f"))));
      assert.equal(missing, undefined);
    });
  });
}
