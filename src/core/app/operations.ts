import { call, type Operation, scoped } from "effection";
import {
  enrollmentStep,
  type OperationKind,
  type OperationStatus,
  ROOT_WRITING_KINDS,
  rotationStepLabel,
} from "../../kernel/operations.ts";
import type { ExpiredWait } from "../../keri/issuance-expiry.ts";
import { RotationRefused } from "../errors.ts";
import type { CredentialOperation, ManagedOperation } from "../ports/queries.ts";
import { commit, unitOfWork } from "../ports/unit-of-work.ts";
import type { GatewayDatabase } from "../ports/gateway-stores.ts";
import { openOperation } from "./open-operation.ts";

/**
 * The state a caller reads for an operation, by what the operation is and its status: the one
 * place an operation's status becomes the word the API answers.
 */
const PUBLIC_STATES = {
  /** A manager's enrollment of an account. */
  enroll: { open: "enrolling", done: "done", failed: "failed" },
  /** A rotation of an account's root to a new edge, by its manager. */
  rotate: { open: "rotating", done: "done", failed: "failed" },
  /** A self-service sign-up, once its email proof made the account. */
  signup: { open: "enrolling", done: "account_ready", failed: "failed" },
  /** An issuance. */
  issue: { open: "pending", done: "issued", failed: "failed" },
  /** A revocation. */
  revoke: { open: "pending", done: "revoked", failed: "failed" },
  /** An issued credential once a revocation of it exists, by the revocation's status. */
  revocation: { open: "revoking", done: "revoked", failed: "failed" },
} as const satisfies Record<string, Record<OperationStatus, string>>;

/** The state of a manager's enrollment or rotation, or of an issuance or a revocation. */
export function publicState(
  kind: "enroll" | "rotate" | "issue" | "revoke" | "signup" | "revocation",
  status: OperationStatus,
): string {
  return PUBLIC_STATES[kind][status];
}

/**
 * Whether a manager's operation is done but its service-led account cannot do credential work
 * yet: its active edge must still name the account's agent its mailbox
 * (src/agency/openings.ts `reportAuthorizedEdges`).
 */
function awaitingEdge(operation: ManagedOperation): boolean {
  if (operation.status !== "done" || operation.lead !== "service") return false;
  return operation.edgeStatus === "active" && !operation.agentAuthorized;
}

/** A manager's enrollment or rotation, as its manager reads it (see `managedOperation`). */
export interface ManagedOperationView {
  operation_id: string;
  state: string;
  step: string;
  reason?: string | null;
  account: { id: string; email: string | null; aid: string | null };
  edge: { aid: string; status?: string; agent_authorized?: boolean };
}

/**
 * A manager's enrollment or rotation `id`: whether it is under way, done (or awaiting its edge)
 * or failed (with why), the step it is at or failed in, its account, and its edge. The edge's
 * status is absent once the association is gone, and whether it authorized the agent is shown
 * only for a service-led account's edge that has a status.
 */
export function managedOperationView(
  kind: "enroll" | "rotate",
  id: string,
  operation: ManagedOperation,
): ManagedOperationView {
  const serviceLed = operation.lead === "service";
  const edgeStatus = operation.edgeStatus;
  return {
    operation_id: id,
    state: awaitingEdge(operation) ? "awaiting_edge" : publicState(kind, operation.status),
    step: kind === "enroll"
      ? enrollmentStep(operation.status, operation.step, operation.lead)
      : rotationStepLabel(operation.status, operation.step),
    ...(operation.status === "failed" ? { reason: operation.reason } : {}),
    account: { id: operation.accountId, email: operation.email, aid: operation.aid },
    edge: {
      aid: operation.edgeAid,
      ...(edgeStatus ? { status: edgeStatus } : {}),
      ...(serviceLed && edgeStatus ? { agent_authorized: operation.agentAuthorized } : {}),
    },
  };
}

/** An issuance or a revocation, as its account reads it (see {@link credentialOperationView}). */
export type CredentialOperationView =
  & {
    operation_id: string;
    kind: "issue" | "revoke";
    state: string;
    reason?: string | null;
    step: string | null;
  }
  & (
    | {
      credential: {
        schema: string;
        holder: string;
        attributes: Record<string, unknown>;
        said: string | null;
        registry: string | null;
      };
      exchange: unknown;
      /** What an expired issuance still waited for; null for any other. */
      expired_phase: ExpiredWait | null;
    }
    | { credential_operation: string }
  );

/**
 * The product view of an issuance or a revocation. `failed` is final: `reason` says why. `step`
 * is the step its role last reported (null before any), keri-ts's own phase where it has one.
 * An issuance carries its credential and its exchange; a revocation the issuance it revokes.
 */
export function credentialOperationView(operation: CredentialOperation): CredentialOperationView {
  const head = {
    operation_id: operation.id,
    kind: operation.kind,
    state: publicState(operation.kind, operation.status),
    ...(operation.status === "failed" ? { reason: operation.reason } : {}),
    step: operation.step,
  };
  if (operation.kind === "revoke") {
    return { ...head, credential_operation: operation.payload.issue };
  }
  const { payload, outcome } = operation;
  return {
    ...head,
    credential: {
      schema: payload.schema,
      holder: payload.holder,
      attributes: payload.attributes,
      said: outcome?.credential ?? null,
      registry: outcome?.registry ?? null,
    },
    exchange: outcome?.status ?? null,
    expired_phase: outcome?.expired_phase ?? null,
  };
}

/**
 * Open one operation in a Unit of Work of its own and commit it: the turn of a route that only asks
 * the kernel for work. An issuance or a revocation is refused while a rotation of the account is
 * open. Returns the new operation's id, or undefined when a unique index (a repeated
 * revocation or request id) already holds it.
 */
export function* startOperation<K extends OperationKind>(
  db: GatewayDatabase,
  operation: Parameters<typeof openOperation<K>>[1],
): Operation<{ id: string } | undefined> {
  return yield* scoped(function* () {
    const s = yield* unitOfWork(db);
    // An operation that anchors on the root opens only while no rotation is open, under the same
    // lock a rotation takes (`openRotation` refuses the other direction), so none is anchored
    // while the root's keys change. A repeat of an operation that exists (a second revocation of
    // one issuance) opens nothing and answers the first, rotation or not.
    const rootWriting = ROOT_WRITING_KINDS.includes(operation.kind);
    if (rootWriting) {
      if ((yield* call(() => s.accounts.lockForRotation(operation.account))) !== "ready") {
        throw new RotationRefused("account_not_ready");
      }
    }
    const opened = yield* call(() => openOperation(s, operation));
    if (
      opened && rootWriting &&
      (yield* call(() => s.operations.openOf(operation.account, ["rotate"])))
    ) {
      throw new RotationRefused("rotation_open");
    }
    yield* commit(s);
    return opened;
  });
}
