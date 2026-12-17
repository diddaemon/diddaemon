import { call, type Operation, scoped } from "effection";
import type { Pin } from "../ports/role-identities.ts";
import type { RoleDatabase } from "../ports/role-stores.ts";
import { commit, readView, unitOfWork } from "../ports/unit-of-work.ts";
import type { PinBook } from "./peers.ts";

/** A role's pins: its own `peers`. */
export class RolePins implements PinBook {
  constructor(private readonly db: RoleDatabase) {}

  *all(): Operation<Pin[]> {
    const db = this.db;
    return yield* scoped(function* () {
      const q = yield* readView(db);
      return yield* call(() => q.peers.all());
    });
  }

  *pin(slot: string, aid: string, at: Date): Operation<string> {
    const db = this.db;
    return yield* scoped(function* () {
      const s = yield* unitOfWork(db);
      const held = yield* call(() => s.peers.pin(slot, aid, at));
      yield* commit(s);
      return held;
    });
  }
}
