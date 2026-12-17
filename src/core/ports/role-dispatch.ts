import type { Operation } from "effection";
import type { OperationKind } from "../../kernel/operations.ts";
import type { DeliveryRole } from "./deliveries.ts";

/** A role that answered one request with a 4xx: that request's own refusal, not a role that is down. */
export class RoleRefused extends Error {
  override name = "RoleRefused";
}

/**
 * A request as the gateway hands it to a role: the operation, what to do, where it runs and
 * the deadline the gateway set for it. A role checks the deadline on its own clock.
 */
export interface DispatchRequest {
  operation: string;
  kind: OperationKind;
  tenant: string;
  account: string;
  /** ISO 8601. */
  deadline: string;
  /** What the kind's stages need, so no role reads the gateway's tables. */
  payload: unknown;
}

/**
 * The gateway's driven port to a role. The HTTP adapter signs a `POST /internal/requests`
 * between processes; an embedded wallet wires an in-process adapter that calls the role's
 * intake directly. Either way the role has put the request in its inbox, or already held it,
 * when `send` returns, and a request sent twice is one item.
 */
export interface RoleDispatch {
  /** Hand `request` to the `role` process; throws when the role did not accept it. */
  send(role: DeliveryRole, request: DispatchRequest): Operation<void>;
}
