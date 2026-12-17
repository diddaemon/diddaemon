import type { Operation } from "effection";
import type { OperationStatus } from "../../kernel/operations.ts";
import type { Member } from "../../kernel/members.ts";

/** An issuer a tenant pinned, as its observer follows it: its root AID and its OOBI. */
export interface IssuerSource {
  aid: string;
  oobi: string;
}

/** The root custody reported for an enrollment (src/core/app/reports.ts `readRoot`). */
export interface EnrollmentRoot {
  group: string;
  inception: string;
}

/**
 * A rotation as the gateway holds it, for the agent that runs it: whether the gateway ended it
 * (`done` when custody's countersigned rotation was applied, `failed` with its reason otherwise,
 * the deadline stage's among them), and the root and rotation custody reported once it has.
 */
export interface RotationView {
  status: OperationStatus;
  reason: string | null;
  /** Custody committed to countersign: the agent keeps the head of `rootWrites` until adopted. */
  settled: boolean;
  proposal?: {
    group: string;
    /** The SAID of the root's latest event, which the rotation follows. */
    prior: string;
    /** The SAID of the rotation the root must have next. */
    rotation: string;
    /** The members in key order after it. */
    members: Member[];
  };
}

/**
 * The gateway refused a signed read (401 or 403): the role's signature or pin is not accepted,
 * and asking again at once will not change it. The caller does not retry within the read.
 */
export class GatewayDenied extends Error {
  override name = "GatewayDenied";
}

/** The signed tenant of a read that is about no one tenant: the registry role's list of tenants. */
export const ALL_TENANTS = "*";

/** One tenant's service agent, as the registry role admits it to a registrar and an observer. */
export interface ServiceAgentRecord {
  account: string;
  aid: string;
}

/**
 * A role's driven port for what it cannot be handed in a request: a signed read of the
 * gateway, never a database read. The HTTP adapter signs a
 * `GET /internal/operations/{id}/root` or `.../rotation` between processes; an embedded wallet
 * wires an in-process adapter that calls the read use case directly.
 */
export interface GatewayReads {
  /**
   * The root custody reported for the service-led enrollment `operation` of `tenant`, or
   * undefined while there is none. Throws when the gateway did not answer.
   */
  root(tenant: string, operation: string): Operation<EnrollmentRoot | undefined>;
  /**
   * The rotation `operation` of `tenant`, or undefined when the gateway has no such rotation of
   * this agent. Throws when the gateway did not answer.
   */
  rotation(tenant: string, operation: string): Operation<RotationView | undefined>;
  /**
   * The names of every tenant (the registry role's read, signed with {@link ALL_TENANTS}). Throws
   * when the gateway did not answer.
   */
  tenants(): Operation<string[]>;
  /**
   * The service agents of `tenant`'s accounts (the registry role's allowlists). Throws when the
   * gateway did not answer.
   */
  serviceAgents(tenant: string): Operation<ServiceAgentRecord[]>;
  /**
   * The issuers `tenant` pinned, each by its root AID and the OOBI it is resolved from: the
   * registry role's observer follows each. Throws when the gateway did not answer.
   */
  pinnedIssuers(tenant: string): Operation<IssuerSource[]>;
  /**
   * The raw bytes of each schema `tenant` pinned, in the order it pinned them (the agent and
   * custody roles pin them in each keystore). Throws when the gateway did not answer.
   */
  schemas(tenant: string): Operation<Uint8Array[]>;
}
