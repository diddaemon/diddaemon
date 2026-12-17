import { call, type Operation, scoped } from "effection";
import type { Pin } from "../ports/role-identities.ts";
import { commit, readView, unitOfWork } from "../ports/unit-of-work.ts";
import type { GatewayDatabase } from "../ports/gateway-stores.ts";
import type { PinBook } from "./peers.ts";

/** The gateway's pins: `role_identities`. */
export class GatewayPins implements PinBook {
  constructor(private readonly db: GatewayDatabase) {}

  *all(): Operation<Pin[]> {
    const db = this.db;
    return yield* scoped(function* () {
      const q = yield* readView(db);
      return yield* call(() => q.roleIdentities.all());
    });
  }

  *pin(slot: string, aid: string, at: Date): Operation<string> {
    const db = this.db;
    return yield* scoped(function* () {
      const s = yield* unitOfWork(db);
      const held = yield* call(() => s.roleIdentities.pin(slot, aid, at));
      yield* commit(s);
      return held;
    });
  }
}
