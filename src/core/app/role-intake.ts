/**
 * A role's side of dispatch: {@link RoleIntake} puts a request the gateway sent in the
 * role's inbox in one Unit of Work and, before it answers, puts the account on the feed to the
 * Agency, which opens exactly the Agents that have work. Idempotent by operation id: the
 * in-memory nonce cache that guards the signed route forgets on a restart, so a request replayed
 * within its window is accepted again and is one inbox item, not two. The gateway's side is
 * `dispatch.ts`.
 */
import { call, type Operation, scoped, sleep } from "effection";
import type { Outlet } from "../flow/connection.ts";
import { errorText } from "../error-text.ts";
import { isLowercaseUuid } from "../ids.ts";
import type { Clock } from "../ports/clock.ts";
import type { DispatchRequest } from "../ports/role-dispatch.ts";
import type { RoleDatabase } from "../ports/role-stores.ts";
import { commit, unitOfWork } from "../ports/unit-of-work.ts";
import type { RoleName } from "../public-urls.ts";
import type { OperationKind } from "../../kernel/operations.ts";
import { TENANT_NAME } from "../../tenancy/name.ts";

/** A request this role does not take, or one that is not admissible. */
export class DispatchRefused extends Error {
  override name = "DispatchRefused";
}

/**
 * The account an accepted request puts on the feed: the Agency opens its Agent. `creates` is for
 * an enrollment's request, which makes the account's Agent in this role (or finds the one an
 * earlier run left); any other request names an Agent that exists.
 */
export interface AccountRef {
  tenant: string;
  account: string;
  creates: boolean;
}

/** Whether a request of `kind` makes the account's Agent in the role that takes it. */
export const createsAgent = (kind: OperationKind): boolean => kind === "enroll";

const AGENT_KINDS: readonly OperationKind[] = ["enroll", "rotate", "issue", "revoke", "request"];

/**
 * Whether a role takes requests of `kind`: one `switch` per role, written out. The agent role
 * takes every kind (an enrollment's and a rotation's of a service-led account, and the credential
 * kinds); custody takes enrollments and rotations.
 */
export function takesKind(role: RoleName, kind: OperationKind): boolean {
  switch (role) {
    case "agent":
      return AGENT_KINDS.includes(kind);
    case "custody":
      return kind === "enroll" || kind === "rotate";
    case "registry":
      return false;
  }
}

/**
 * The request in `body`, a signed request's exact bytes: one JSON object with exactly the fields
 * of a {@link DispatchRequest}. Refuses anything else.
 */
export function parseRequest(body: Uint8Array): DispatchRequest {
  let value: Record<string, unknown>;
  try {
    value = JSON.parse(new TextDecoder().decode(body));
  } catch {
    throw new DispatchRefused("The request is not JSON.");
  }
  const fields = ["account", "deadline", "kind", "operation", "payload", "tenant"];
  if (!value || typeof value !== "object" || Object.keys(value).sort().join() !== fields.join()) {
    throw new DispatchRefused("The request's fields do not match a dispatch.");
  }
  const { operation, kind, tenant, account, deadline, payload } = value;
  const whole = typeof deadline === "string" && !Number.isNaN(Date.parse(deadline));
  if (
    !isLowercaseUuid(operation) || !isLowercaseUuid(account) || typeof kind !== "string" ||
    typeof tenant !== "string" || !TENANT_NAME.test(tenant) || !whole || !payload ||
    typeof payload !== "object"
  ) throw new DispatchRefused("The request is malformed.");
  return { operation, kind: kind as OperationKind, tenant, account, deadline, payload };
}

/** The AID of the edge an enrollment's or a rotation's request names, if it names one. */
function edgeNamedBy(kind: OperationKind, payload: unknown): string | undefined {
  if (kind !== "enroll" && kind !== "rotate") return undefined;
  const { edge_aid: edge } = payload as { edge_aid?: unknown };
  return typeof edge === "string" && /^[A-Za-z0-9_-]{44}$/.test(edge) ? edge : undefined;
}

/** What a role's intake works with. */
export interface IntakeOptions {
  role: RoleName;
  db: RoleDatabase;
  /** The feed to the Agency: the account of every request, new or repeated. */
  feed: Outlet<AccountRef>;
}

/**
 * A role's side of dispatch: its inbox in front of its Agents. The accepting use case of both the
 * signed `POST /internal/requests` route and an embedded wallet's in-process adapter.
 */
export class RoleIntake {
  constructor(private readonly options: IntakeOptions) {}

  /**
   * Put `request` last in the inbox, in a Unit of Work of its own, and its account on the feed
   * (which holds this call while it is full), whether the request is new or repeated: a repeat
   * writes nothing, and its feed entry finds an Agent that is open already or opens the one a
   * crash left unopened. Refuses a kind the role does not take.
   */
  *accept(request: DispatchRequest): Operation<void> {
    const { role, db, feed } = this.options;
    if (!takesKind(role, request.kind)) {
      throw new DispatchRefused(`The ${role} role takes no ${request.kind} request.`);
    }
    const { operation, kind, tenant, account, payload } = request;
    const deadline = new Date(request.deadline);
    yield* scoped(function* () {
      const s = yield* unitOfWork(db);
      yield* call(() => s.inbox.accept({ operation, kind, account, tenant, payload, deadline }));
      const edge = edgeNamedBy(kind, payload);
      if (edge) yield* call(() => s.agents.knowEdge(account, edge));
      yield* commit(s);
    });
    yield* feed.send({ tenant, account, creates: createsAgent(kind) });
  }
}

/** How long an ended inbox item stays as a tombstone, so a request delivered again is held. */
const TOMBSTONE_MS = 24 * 3_600_000;
/** How often a role prunes its tombstones. */
const PRUNE_EVERY_MS = 3_600_000;

/** The role's pruning stage: delete the tombstones older than a day, once an hour. */
export function* pruneEnded(db: RoleDatabase, clock: Clock): Operation<never> {
  while (true) {
    try {
      yield* scoped(function* () {
        const s = yield* unitOfWork(db);
        yield* call(() => s.inbox.prune(new Date(clock.now().getTime() - TOMBSTONE_MS)));
        yield* commit(s);
      });
    } catch (error) {
      console.error("pruning the inbox failed", errorText(error));
    }
    yield* sleep(PRUNE_EVERY_MS);
  }
}
