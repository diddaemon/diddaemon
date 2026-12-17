import { call, type Operation } from "effection";
import { type SigningIdentity, signInternal } from "../../core/app/internal.ts";
import type { Clock } from "../../core/ports/clock.ts";
import {
  ALL_TENANTS,
  type EnrollmentRoot,
  GatewayDenied,
  type GatewayReads,
  type IssuerSource,
  type RotationView,
  type ServiceAgentRecord,
} from "../../core/ports/gateway-reads.ts";
import { base64ToBytes } from "../../keri/bytes.ts";

/** How long a role waits for the gateway to answer one read. */
const READ_TIMEOUT_MS = 5_000;

/**
 * A role's reads of the gateway over HTTP: `GET {gateway}/internal/operations/{id}/root` and
 * `.../rotation`, signed with the role's service AID. 200 is the answer; 404 is none
 * yet; anything else is a failed read the caller tries again.
 */
export class HttpGatewayReads implements GatewayReads {
  constructor(
    private readonly gatewayUrl: string,
    private readonly identity: SigningIdentity,
    private readonly clock: Clock,
  ) {}

  *root(tenant: string, operation: string): Operation<EnrollmentRoot | undefined> {
    const text = yield* this.#read(tenant, `${operation}/root`);
    if (text === undefined) return undefined;
    const { group, inception } = JSON.parse(text) as Partial<EnrollmentRoot>;
    if (typeof group !== "string" || typeof inception !== "string") {
      throw new Error("The gateway's answer is unreadable");
    }
    return { group, inception };
  }

  *rotation(tenant: string, operation: string): Operation<RotationView | undefined> {
    const text = yield* this.#read(tenant, `${operation}/rotation`);
    if (text === undefined) return undefined;
    const view = JSON.parse(text) as Partial<RotationView>;
    if (typeof view.status !== "string") throw new Error("The gateway's answer is unreadable");
    return view as RotationView;
  }

  *tenants(): Operation<string[]> {
    const names = JSON.parse(yield* this.#readAll(ALL_TENANTS, "/internal/tenants"));
    if (!Array.isArray(names) || !names.every((name) => typeof name === "string")) {
      throw new Error("The gateway's answer is unreadable");
    }
    return names;
  }

  *serviceAgents(tenant: string): Operation<ServiceAgentRecord[]> {
    const agents = JSON.parse(yield* this.#readAll(tenant, `/internal/tenants/${tenant}/agents`));
    const shaped = Array.isArray(agents) &&
      agents.every((agent) => typeof agent?.account === "string" && typeof agent?.aid === "string");
    if (!shaped) throw new Error("The gateway's answer is unreadable");
    return agents.map(({ account, aid }) => ({ account, aid }));
  }

  *pinnedIssuers(tenant: string): Operation<IssuerSource[]> {
    const path = `/internal/tenants/${tenant}/issuers`;
    const pinned = JSON.parse(yield* this.#readAll(tenant, path));
    const shaped = Array.isArray(pinned) &&
      pinned.every((issuer) => typeof issuer?.aid === "string" && typeof issuer?.oobi === "string");
    if (!shaped) throw new Error("The gateway's answer is unreadable");
    return pinned.map(({ aid, oobi }) => ({ aid, oobi }));
  }

  *schemas(tenant: string): Operation<Uint8Array[]> {
    const schemas = JSON.parse(yield* this.#readAll(tenant, `/internal/tenants/${tenant}/schemas`));
    if (!Array.isArray(schemas) || !schemas.every((raw) => typeof raw === "string")) {
      throw new Error("The gateway's answer is unreadable");
    }
    return schemas.map(base64ToBytes);
  }

  /** The body of a signed GET of `{gateway}/internal/operations/{path}`; undefined on a 404. */
  *#read(tenant: string, path: string): Operation<string | undefined> {
    return yield* this.#get(tenant, `/internal/operations/${path}`);
  }

  /** The body of a signed GET of `{gateway}{path}`; any status but 200 is a failed read. */
  *#readAll(tenant: string, path: string): Operation<string> {
    const text = yield* this.#get(tenant, path);
    if (text === undefined) throw new Error("The gateway answered HTTP 404");
    return text;
  }

  *#get(tenant: string, path: string): Operation<string | undefined> {
    const response = yield* call(async () => {
      const signed = await signInternal(
        new Request(`${this.gatewayUrl}${path}`),
        this.identity,
        tenant,
        this.clock,
      );
      const answer = await fetch(signed, { signal: AbortSignal.timeout(READ_TIMEOUT_MS) });
      return { status: answer.status, text: await answer.text() };
    });
    if (response.status === 404) return undefined;
    if (response.status === 401 || response.status === 403) {
      throw new GatewayDenied(`The gateway refused the read: HTTP ${response.status}`);
    }
    if (response.status !== 200) throw new Error(`The gateway answered HTTP ${response.status}`);
    return response.text;
  }
}
