import { type Operation, sleep } from "effection";
import { Schemer } from "keri-ts/runtime";
import { retryAt } from "../core/flow/backoff.ts";
import { GatewayDenied } from "../core/ports/gateway-reads.ts";
import { pinSchemers } from "../keri/schemas.ts";
import type { AgentCore } from "./keystore.ts";

/** How many times one read asks the gateway for its tenant's schemas before it gives up. */
const ATTEMPTS = 5;

/**
 * Pin in the agent's keystore the schemas its tenant's issuers and verifiers use that it does not
 * hold yet. Every ServiceAgent pins its tenant's list when it opens, read from the gateway by a signed request (no database
 * read). A gateway that does not answer is asked again a few times with a growing pause, on the
 * role's clock; one that refuses the role's signature (401 or 403) is not, since asking again
 * changes nothing. Either way a failed read fails the opening, and the role's feed opens the
 * account again with its own backoff and no limit.
 */
export function* pinTenantSchemas(agent: AgentCore): Operation<void> {
  const raws = yield* schemasOf(agent);
  pinSchemers(agent.hby, raws.map((raw) => new Schemer({ raw })));
}

function* schemasOf(agent: AgentCore): Operation<Uint8Array[]> {
  for (let attempt = 1;; attempt++) {
    try {
      return yield* agent.gateway.schemas(agent.tenant);
    } catch (error) {
      if (error instanceof GatewayDenied || attempt >= ATTEMPTS) throw error;
      const now = agent.clock.now();
      yield* sleep(retryAt(now, attempt).getTime() - now.getTime());
    }
  }
}
