import { describe } from "@std/testing/bdd";
import { call, scoped, spawn, suspend } from "effection";
import { strict as assert } from "node:assert";
import { NestedUnitOfWork, UnitOfWorkClosed } from "../../src/core/errors.ts";
import { commit, readView, unitOfWork } from "../../src/core/ports/unit-of-work.ts";
import { address } from "../helpers/schemas.ts";
import { testEdge } from "../helpers/edge.ts";
import { validateEdgeEvidence } from "../../src/client/edge-evidence.ts";
import { validateControllerEvidence } from "../../src/tenancy/evidence.ts";
import { contractCases, type MakeDatabase, viewIn } from "./harness.ts";

const failed = new Error("the work failed");

/** A tenant's registration, as its manager sends it. */
function acme() {
  const evidence = validateControllerEvidence(
    validateEdgeEvidence(testEdge().wire).inceptionBase64,
  );
  return { name: "acme", title: "Acme", evidence };
}

/** U1, U2, U5 and the read view: what every Unit of Work guarantees whatever its stores. */
export function unitOfWorkContract(adapter: string, make: MakeDatabase) {
  describe(`${adapter}: UnitOfWork`, () => {
    const test = contractCases(make);
    const acmeSeen = (db: Parameters<Parameters<typeof test>[1]>[0]) =>
      viewIn(db, (q) => call(() => q.tenants.get("acme")));

    test("U1: a scope that throws rolls back every write it made", function* (db) {
      let thrown: unknown;
      try {
        yield* scoped(function* () {
          const s = yield* unitOfWork(db);
          yield* call(async () => {
            await s.tenants.register(acme());
            await s.tenants.pin("acme", "address", address);
            await s.rateLimits.hit(1, "bucket");
          });
          throw failed;
        });
      } catch (error) {
        thrown = error;
      }
      assert.equal(thrown, failed);
      assert.equal(yield* acmeSeen(db), undefined);
      assert.deepEqual(yield* viewIn(db, (q) => call(() => q.tenants.schemas("acme"))), []);
      const hits = yield* scoped(function* () {
        const s = yield* unitOfWork(db);
        return yield* call(() => s.rateLimits.hit(1, "bucket"));
      });
      assert.equal(hits, 1);
    });

    test("U1: a scope that ends without its commit rolls back", function* (db) {
      yield* scoped(function* () {
        const s = yield* unitOfWork(db);
        yield* call(() => s.tenants.register(acme()));
      });
      assert.equal(yield* acmeSeen(db), undefined);
      yield* scoped(function* () {
        const s = yield* unitOfWork(db);
        yield* call(() => s.tenants.register(acme()));
        yield* commit(s);
      });
      assert.equal((yield* acmeSeen(db))?.title, "Acme");
    });

    test("U2: a Unit of Work reads its own writes", function* (db) {
      const seen = yield* scoped(function* () {
        const s = yield* unitOfWork(db);
        yield* call(() => s.tenants.register(acme()));
        return (yield* call(() => s.tenants.get("acme")))?.title;
      });
      assert.equal(seen, "Acme");
    });

    test("U5: a Unit of Work opened in a scope that has one rejects", function* (db) {
      const nested: unknown[] = [];
      yield* scoped(function* () {
        yield* unitOfWork(db);
        for (const open of [() => unitOfWork(db), () => readView(db)]) {
          try {
            yield* open();
          } catch (error) {
            nested.push(error);
          }
        }
        // A child scope is part of the scope: it may not open one either.
        try {
          yield* scoped(() => readView(db));
        } catch (error) {
          nested.push(error);
        }
      });
      yield* scoped(function* () {
        yield* readView(db);
        try {
          yield* unitOfWork(db);
        } catch (error) {
          nested.push(error);
        }
      });
      assert.equal(nested.length, 4);
      for (const error of nested) assert.ok(error instanceof NestedUnitOfWork);
    });

    test("a store reached after commit or after its scope rejects", function* (db) {
      const closed: unknown[] = [];
      const kept = yield* scoped(function* () {
        const s = yield* unitOfWork(db);
        yield* commit(s);
        try {
          yield* call(() => s.tenants.count());
        } catch (error) {
          closed.push(error);
        }
        try {
          yield* commit(s);
        } catch (error) {
          closed.push(error);
        }
        return s;
      });
      try {
        yield* call(() => kept.tenants.count());
      } catch (error) {
        closed.push(error);
      }
      const view = yield* scoped(() => readView(db));
      try {
        yield* call(() => view.tenants.count());
      } catch (error) {
        closed.push(error);
      }
      assert.equal(closed.length, 4);
      for (const error of closed) assert.ok(error instanceof UnitOfWorkClosed);
    });

    test("a view sees the committed state, not an open Unit of Work's writes", function* (db) {
      const written = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
      const writer = yield* spawn(function* () {
        const s = yield* unitOfWork(db);
        yield* call(() => s.tenants.register(acme()));
        written.resolve();
        yield* call(() => finish.promise);
        yield* commit(s);
      });
      yield* call(() => written.promise);
      assert.equal(yield* acmeSeen(db), undefined);
      finish.resolve();
      yield* writer;
      assert.equal((yield* acmeSeen(db))?.title, "Acme");
    });

    test("halting a Unit of Work's scope rolls it back", function* (db) {
      const written = Promise.withResolvers<void>();
      const writer = yield* spawn(function* () {
        const s = yield* unitOfWork(db);
        yield* call(() => s.tenants.register(acme()));
        written.resolve();
        yield* suspend();
      });
      yield* call(() => written.promise);
      yield* writer.halt();
      assert.equal(yield* acmeSeen(db), undefined);
    });
  });
}
