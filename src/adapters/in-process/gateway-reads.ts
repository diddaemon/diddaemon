import type { Operation } from "effection";
import { readRoot, readRotation, ReportRefused } from "../../core/app/reports.ts";
import {
  readPinnedIssuers,
  readSchemas,
  readServiceAgents,
  readTenants,
} from "../../core/app/tenant-reads.ts";
import {
  ALL_TENANTS,
  type EnrollmentRoot,
  type GatewayReads,
  type IssuerSource,
  type RotationView,
  type ServiceAgentRecord,
} from "../../core/ports/gateway-reads.ts";
import type { GatewayDatabase } from "../../core/ports/gateway-stores.ts";

/**
 * The gateway's reads inside one process, for an embedded wallet: the read use case the signed
 * HTTP route calls, for the role at `slot`, with no network and no signature.
 */
export class InProcessGatewayReads implements GatewayReads {
  constructor(private readonly db: GatewayDatabase, private readonly slot: string) {}

  *root(tenant: string, operation: string): Operation<EnrollmentRoot | undefined> {
    try {
      return yield* readRoot({ db: this.db }, { slot: this.slot, tenant }, operation);
    } catch (error) {
      if (error instanceof ReportRefused && error.refusal === "unknown") return undefined;
      throw error;
    }
  }

  *rotation(tenant: string, operation: string): Operation<RotationView | undefined> {
    try {
      return yield* readRotation({ db: this.db }, { slot: this.slot, tenant }, operation);
    } catch (error) {
      if (error instanceof ReportRefused && error.refusal === "unknown") return undefined;
      throw error;
    }
  }

  *tenants(): Operation<string[]> {
    return yield* readTenants({ db: this.db }, { slot: this.slot, tenant: ALL_TENANTS });
  }

  *serviceAgents(tenant: string): Operation<ServiceAgentRecord[]> {
    return yield* readServiceAgents({ db: this.db }, { slot: this.slot, tenant }, tenant);
  }

  *pinnedIssuers(tenant: string): Operation<IssuerSource[]> {
    return yield* readPinnedIssuers({ db: this.db }, { slot: this.slot, tenant }, tenant);
  }

  *schemas(tenant: string): Operation<Uint8Array[]> {
    return yield* readSchemas({ db: this.db }, { slot: this.slot, tenant }, tenant);
  }
}
