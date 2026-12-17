import type { Operation } from "effection";
import type {
  EnrollmentRoot,
  GatewayReads,
  IssuerSource,
  RotationView,
  ServiceAgentRecord,
} from "../../src/core/ports/gateway-reads.ts";

/**
 * A role's reads of the gateway that a test can close: while closed, the read of a tenant's
 * service agents fails as a gateway that does not answer does, and counts the refusal, which is
 * the evidence the role asked. Everything else is the reads it wraps.
 */
export class GatedReads implements GatewayReads {
  /** Whether the service-agent read fails now. */
  closed = false;
  /** How many service-agent reads it failed. */
  refused = 0;
  /** How many service-agent reads were asked of it, answered or not. */
  asked = 0;

  /** The reads this one wraps, set when the role starts and has its identity. */
  inner!: GatewayReads;

  root(tenant: string, operation: string): Operation<EnrollmentRoot | undefined> {
    return this.inner.root(tenant, operation);
  }

  rotation(tenant: string, operation: string): Operation<RotationView | undefined> {
    return this.inner.rotation(tenant, operation);
  }

  tenants(): Operation<string[]> {
    return this.inner.tenants();
  }

  schemas(tenant: string): Operation<Uint8Array[]> {
    return this.inner.schemas(tenant);
  }

  pinnedIssuers(tenant: string): Operation<IssuerSource[]> {
    return this.inner.pinnedIssuers(tenant);
  }

  *serviceAgents(tenant: string): Operation<ServiceAgentRecord[]> {
    this.asked++;
    if (this.closed) {
      this.refused++;
      throw new Error("The gateway did not answer");
    }
    return yield* this.inner.serviceAgents(tenant);
  }
}
