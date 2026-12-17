/**
 * The stages one account's CustodyAgent runs: named generator components over the role's
 * durable inbox and bounded in-process connections.
 *
 * ```
 * inbox -> intake -> proposals -> offers -> joins -> reports        (an enrollment)
 * inbox -> intake -> rotations -> rotationOffers -> settlements -> reports   (a rotation)
 * ```
 *
 * An enrollment's stages are in src/kernel/stages/custody-enroll.ts, a rotation's in
 * custody-rotate.ts. A restart feeds every open item from `intake`, and each passes the stages
 * that have nothing left to do.
 */
import { type Operation, spawn, suspend } from "effection";
import { type Connection, connection, type Outlet } from "../../core/flow/connection.ts";
import type { Wake } from "../../core/flow/wake.ts";
import {
  type CustodyNet,
  type CustodyWork,
  custodyWorkOf,
  joins,
  offers,
  proposals,
} from "./custody-enroll.ts";
import {
  type RotateWork,
  rotateWorkOf,
  rotationOffers,
  rotations,
  settlements,
} from "./custody-rotate.ts";
import { CAPACITY, failItem, openItems } from "./item.ts";

/** Take the account's open inbox items in accept order, each once, with one `switch` on the kind. */
function* intake(
  net: CustodyNet,
  wake: Wake,
  enrollments: Outlet<CustodyWork>,
  rotating: Outlet<RotateWork>,
): Operation<never> {
  const { account } = net.agent;
  while (true) {
    for (const item of yield* openItems(net.db, account)) {
      if (net.inFlight.has(item.operation)) continue;
      net.inFlight.add(item.operation);
      switch (item.kind) {
        case "enroll":
          yield* enrollments.send(custodyWorkOf(item));
          break;
        case "rotate":
          yield* rotating.send(rotateWorkOf(item));
          break;
        default:
          yield* failItem(net, custodyWorkOf(item), `Custody runs no ${item.kind} operation`);
      }
    }
    yield* wake.wait();
  }
}

/** The connections between a CustodyAgent's stages. */
interface Wires {
  enrollments: Connection<CustodyWork>;
  offered: Connection<CustodyWork>;
  joinable: Connection<CustodyWork>;
  rotations: Connection<RotateWork>;
  rotationOffered: Connection<RotateWork>;
  settleable: Connection<RotateWork>;
}

/**
 * Run the stages of `net`'s Agent until its scope ends; `wake` tells `intake` a request was
 * accepted. The connections are bounded and acyclic, so a full one holds its sender.
 */
export function* custodyNetwork(net: CustodyNet, wake: Wake): Operation<void> {
  const wires: Wires = {
    enrollments: connection(CAPACITY),
    offered: connection(CAPACITY),
    joinable: connection(CAPACITY),
    rotations: connection(CAPACITY),
    rotationOffered: connection(CAPACITY),
    settleable: connection(CAPACITY),
  };
  yield* spawn(() => intake(net, wake, wires.enrollments.outlet, wires.rotations.outlet));
  yield* spawn(() => proposals(net, wires.enrollments.inlet, wires.offered.outlet));
  yield* spawn(() => offers(net, wires.offered.inlet, wires.joinable.outlet));
  yield* spawn(() => joins(net, wires.joinable.inlet));
  yield* spawn(() => rotations(net, wires.rotations.inlet, wires.rotationOffered.outlet));
  yield* spawn(() => rotationOffers(net, wires.rotationOffered.inlet, wires.settleable.outlet));
  yield* spawn(() => settlements(net, wires.settleable.inlet));
  yield* suspend();
}
