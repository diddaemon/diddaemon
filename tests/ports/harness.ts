import { afterEach, beforeEach, it } from "@std/testing/bdd";
import { call, type Operation, scoped } from "effection";
import { DEFAULT_SIGNUP_PROFILE } from "../../src/account-profile.ts";
import { validateEdgeEvidence } from "../../src/client/edge-evidence.ts";
import type { PublicEdge } from "../../src/core/ports/accounts.ts";
import { testEdge } from "../helpers/edge.ts";
import { commit, type Database, readView, unitOfWork } from "../../src/core/ports/unit-of-work.ts";
import type { GatewayDatabase } from "../../src/core/ports/gateway-stores.ts";
import { openFixture, type TestFixture } from "../fixtures/lifecycle.ts";

/** A fresh, migrated store as a contract sees it: its engine. */
export interface ContractWorld<D = GatewayDatabase> {
  db: D;
}

/**
 * Acquires a {@link ContractWorld} inside a test fixture. Every port contract takes one, and every
 * adapter runs every contract with its own.
 */
export type MakeDatabase<D = GatewayDatabase> = () => Operation<ContractWorld<D>>;

/**
 * Register the hooks that give each case of the surrounding `describe` a fresh engine, and
 * return `test(name, body)`, which runs `body` with it inside the fixture's scope.
 */
export function contractCases<D = GatewayDatabase>(make: MakeDatabase<D>) {
  let fixture: TestFixture<ContractWorld<D>> | undefined;
  beforeEach(async () => {
    fixture = await openFixture(make);
  });
  afterEach(async () => {
    await fixture?.close();
    fixture = undefined;
  });
  return (name: string, body: (db: D) => Operation<void>) =>
    it(name, () => fixture!.run((world) => body(world.db)));
}

/** Test shorthand: `work` in one committed Unit of Work of its own scope. */
export function writeIn<S extends object, T>(
  db: Database<S, object>,
  work: (stores: S) => Operation<T>,
): Operation<T> {
  return scoped(function* () {
    const stores = yield* unitOfWork(db);
    const value = yield* work(stores);
    yield* commit(stores);
    return value;
  });
}

/** Test shorthand: `work` in one read view of its own scope. */
export function viewIn<R extends object, T>(
  db: Database<object, R>,
  work: (reads: R) => Operation<T>,
): Operation<T> {
  return scoped(function* () {
    return yield* work(yield* readView(db));
  });
}

/** A fresh edge's public evidence: a new signed inception every call. */
export function publicEdge(): PublicEdge {
  const evidence = validateEdgeEvidence(testEdge().wire);
  return {
    aid: evidence.aid,
    key: evidence.key,
    keyFingerprint: evidence.keyFingerprint,
    inceptionBase64: evidence.inceptionBase64,
  };
}

/** Test shorthand: a committed edge-led holder of `tenant` with a pending edge; its id. */
export function newAccount(
  db: GatewayDatabase,
  tenant: string,
  email = `${crypto.randomUUID()}@example.test`,
): Operation<string> {
  return writeIn(db, (s) =>
    call(async () => {
      const id = crypto.randomUUID();
      await s.accounts.create({
        id,
        tenant,
        email,
        profile: DEFAULT_SIGNUP_PROFILE,
        edge: publicEdge(),
      });
      return id;
    }));
}
