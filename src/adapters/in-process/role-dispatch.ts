import type { Operation } from "effection";
import type { DeliveryRole } from "../../core/ports/deliveries.ts";
import type { DispatchRequest, RoleDispatch } from "../../core/ports/role-dispatch.ts";
import type { RoleIntake } from "../../core/app/role-intake.ts";

/** The intakes of the roles an embedded wallet runs in its own process. */
export interface RoleIntakes {
  agent: RoleIntake;
  custody: RoleIntake;
}

/**
 * Dispatch inside one process, for an embedded wallet: the same accepting use case the signed
 * HTTP route calls, with no network and no signature, because both ends are this process.
 */
export class InProcessRoleDispatch implements RoleDispatch {
  constructor(private readonly intakes: RoleIntakes) {}

  *send(role: DeliveryRole, request: DispatchRequest): Operation<void> {
    switch (role) {
      case "agent":
        return yield* this.intakes.agent.accept(request);
      case "custody":
        return yield* this.intakes.custody.accept(request);
      case "registry":
        throw new Error("The registry role takes no dispatch");
    }
  }
}
