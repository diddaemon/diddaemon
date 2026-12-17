import { describe } from "@std/testing/bdd";
import { call } from "effection";
import { strict as assert } from "node:assert";
import type { PinReads, PinStore } from "../../src/core/ports/role-identities.ts";
import type { Database } from "../../src/core/ports/unit-of-work.ts";
import { contractCases, type MakeDatabase, viewIn, writeIn } from "./harness.ts";

const T0 = new Date("2030-01-01T00:00:00.000Z");
const T1 = new Date("2030-01-01T00:01:00.000Z");
const A = "D" + "a".repeat(43);
const B = "D" + "b".repeat(43);
const C = "D" + "c".repeat(43);

/** Where an engine keeps the pins of the process it serves: the gateway's or a role's. */
export interface PinAccess<S extends object, R extends object> {
  /** A slot the table accepts. */
  slots: [string, string];
  write(stores: S): PinStore;
  read(reads: R): PinReads;
}

/** A process's pinned AIDs, whatever the engine and whichever table holds them. */
export function pinStoreContract<S extends object, R extends object>(
  adapter: string,
  make: MakeDatabase<Database<S, R>>,
  access: PinAccess<S, R>,
) {
  const [first, second] = access.slots;
  describe(`${adapter}: PinStore (${first})`, () => {
    const test = contractCases(make);

    test("pin writes the AID and held reads it back", function* (db) {
      const held = yield* writeIn(db, (s) => call(() => access.write(s).pin(first, A, T0)));
      assert.equal(held, A);
      const read = yield* viewIn(db, (q) => call(() => access.read(q).held(first)));
      assert.equal(read, A);
      const unpinned = yield* viewIn(db, (q) => call(() => access.read(q).held("registry")));
      assert.equal(unpinned, undefined);
    });

    test("the first pin wins: another AID at a pinned slot changes nothing", function* (db) {
      const answers = yield* writeIn(db, (s) =>
        call(async () => [
          await access.write(s).pin(first, A, T0),
          await access.write(s).pin(first, B, T1),
        ]));
      assert.deepEqual(answers, [A, A]);
      const again = yield* writeIn(db, (s) => call(() => access.write(s).pin(first, C, T1)));
      assert.equal(again, A, "a later Unit of Work does not replace it either");
      const all = yield* viewIn(db, (q) => call(() => access.read(q).all()));
      assert.deepEqual(all, [{ slot: first, aid: A, pinnedAt: T0 }]);
    });

    // A role holds one slot, so only the gateway's table has two to list.
    if (first !== second) {
      test("all lists the pins by slot", function* (db) {
        yield* writeIn(db, (s) =>
          call(async () => {
            await access.write(s).pin(second, B, T1);
            await access.write(s).pin(first, A, T0);
          }));
        const all = yield* viewIn(db, (q) => call(() => access.read(q).all()));
        assert.deepEqual(all.map((pin) => [pin.slot, pin.aid]), [[first, A], [second, B]].sort());
      });
    }
  });
}
