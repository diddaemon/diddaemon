import { call, type Operation } from "effection";
import { type SigningIdentity, signInternal } from "../../core/app/internal.ts";
import type { Clock } from "../../core/ports/clock.ts";
import type { DeliveryRole } from "../../core/ports/deliveries.ts";
import { RoleRefused } from "../../core/ports/role-dispatch.ts";
import type { DispatchRequest, RoleDispatch } from "../../core/ports/role-dispatch.ts";

/** How long the gateway waits for a role to accept one request. */
const DISPATCH_TIMEOUT_MS = 5_000;

/** The internal base URLs of the role processes, as the gateway reaches them. */
export interface RoleBaseUrls {
  agent: string;
  custody: string;
  registry: string;
}

/**
 * The gateway's dispatch to a role over HTTP: one `POST {role}/internal/requests`, signed with the
 * gateway's service AID, outside every prefix the gateway forwards from the
 * internet. A role answers 202 once the request is in its inbox, and again for a repeat.
 */
export class HttpRoleDispatch implements RoleDispatch {
  constructor(
    private readonly urls: RoleBaseUrls,
    private readonly identity: SigningIdentity,
    private readonly clock: Clock,
  ) {}

  *send(role: DeliveryRole, request: DispatchRequest): Operation<void> {
    const url = this.urls[role];
    const response = yield* call(async () => {
      const signed = await signInternal(
        new Request(`${url}/internal/requests`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(request),
        }),
        this.identity,
        request.tenant,
        this.clock,
      );
      const answer = await fetch(signed, { signal: AbortSignal.timeout(DISPATCH_TIMEOUT_MS) });
      await answer.body?.cancel();
      return answer;
    });
    if (response.ok) return;
    const message = `The ${role} role answered HTTP ${response.status}`;
    // A 401 means the role has not pinned the gateway yet: the role, not the request.
    if (response.status >= 400 && response.status < 500 && response.status !== 401) {
      throw new RoleRefused(message);
    }
    throw new Error(message);
  }
}
