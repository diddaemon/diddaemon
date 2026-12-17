import { call, type Operation, scoped } from "effection";
import { CallerRefused, RateLimited } from "../errors.ts";
import type { Account, EdgeAssociation, PublicEdge } from "../ports/accounts.ts";
import { type Clock, utcDay } from "../ports/clock.ts";
import type { Tenant } from "../ports/tenants.ts";
import { commit, readView, unitOfWork } from "../ports/unit-of-work.ts";
import type { GatewayDatabase } from "../ports/gateway-stores.ts";
import { RequestCounts } from "../../tenancy/usage.ts";
import { Limits } from "./admission.ts";

/**
 * Who may sign a use case: the tenant's bound AID (`manager`), the edge the request proposes
 * (`proposed`: a new account's, or a recovery's new edge), an active edge of an account of the
 * tenant (`edge`), or that edge while its enrollment is still pending (`edge-or-pending`: the
 * pairing read, which is how an enrolling edge follows its account).
 */
export type Accepts = "manager" | "proposed" | "edge" | "edge-or-pending";

/** The class of signer a request is from. */
export type Signer = "manager" | "proposed" | "edge";

interface CallerOf<S extends Signer> {
  signer: S;
  tenant: Tenant;
  /** The AID that signed. */
  signerAid: string;
}

/** The tenant's manager. */
export type ManagerCaller = CallerOf<"manager">;
/** The edge the request proposes, which no account has revoked. */
export type ProposedCaller = CallerOf<"proposed"> & { edge: PublicEdge };
/**
 * An edge associated with an account of the tenant, and the ready account it currently
 * authorizes; none while the edge is only pending.
 */
export type EdgeCaller = CallerOf<"edge"> & { account: Account | undefined };

/** An authenticated caller of a use case: whoever the transport verified, as the core admits it. */
export type Caller = ManagerCaller | ProposedCaller | EdgeCaller;

/** What the transport resolved from a request before verifying its signature. */
export interface KeyRequest {
  /** The AID the request says signed it. */
  signerAid: string;
  /** The key it says signed it. */
  keyId: string;
  /** The edge the body proposes, when the transport could read one. */
  proposedEdge?: PublicEdge;
  /** The signer the requested use case takes. */
  accepts: Accepts;
}

/** The signer and key a request claims, decided from the request alone. */
export interface KeyClaim {
  signer: Signer;
  signerAid: string;
  keyId: string;
  accepts: Accepts;
  proposed?: PublicEdge;
}

/** How far a management request's `created` may be from the clock, in seconds. */
export const MANAGEMENT_FRESHNESS_SECONDS = 300;
/** How often the admitted request counts are added to the day's usage, in milliseconds. */
const USAGE_FLUSH_MS = 1000;

/** Whether `association` lets its edge sign with `keyId` in `tenant` for a use case taking `accepts`. */
function associationAuthorizes(
  association: EdgeAssociation | undefined,
  tenant: Tenant,
  keyId: string,
  accepts: Accepts,
): boolean {
  if (association?.tenant !== tenant.name) return false;
  const usable = association.status === "active" ||
    (accepts === "edge-or-pending" && association.status === "pending");
  return usable && association.public_key === keyId;
}

/**
 * Everything about a caller after the transport verified proof of possession over its own
 * framing: the tenant's bound AID and signer key, the proposed edge's match and revocation, the
 * edge's association, a manager's freshness, the tenant's suspension, per-tenant admission and
 * usage counting, and whether the signer is the one the use case takes.
 *
 * A key is resolved in two phases, so no connection is held while the transport reads the body:
 * {@link claim} decides from the request alone, and {@link authenticate} runs the account checks in
 * one short read view once the signature verified.
 */
export class Authenticator {
  readonly #limits = new Limits();
  // Admitted requests, written at most once a second and before any Tenancy API read.
  readonly #requests = new RequestCounts();
  #flushed = 0;

  constructor(private readonly db: GatewayDatabase, private readonly clock: Clock) {}

  /** The tenant a request names, read in a view of its own; refuses an unknown one. */
  *tenant(name: string): Operation<Tenant> {
    const db = this.db;
    const tenant = yield* scoped(function* () {
      const q = yield* readView(db);
      return yield* call(() => q.tenants.get(name));
    });
    if (!tenant) throw new CallerRefused("unknown_tenant");
    return tenant;
  }

  /**
   * The signer class and key `request` claims in `tenant`, or null when the key cannot be the
   * signer's: a manager's key other than the tenant's, or a proposed edge the body does not carry
   * with this AID and key. Reads nothing.
   */
  claim(tenant: Tenant, request: KeyRequest): KeyClaim | null {
    const { signerAid, keyId, accepts } = request;
    if (signerAid === tenant.aid) {
      if (keyId !== tenant.signer_key) return null;
      return { signer: "manager", signerAid, keyId, accepts };
    }
    if (accepts === "proposed") {
      const proposed = request.proposedEdge;
      if (proposed?.aid !== signerAid || proposed.key !== keyId) return null;
      return { signer: "proposed", signerAid, keyId, accepts, proposed };
    }
    return { signer: "edge", signerAid, keyId, accepts };
  }

  /**
   * The caller whose signature over `claim` the transport verified, created at `created` (seconds),
   * or null when the tenant does not authorize that key. Refuses a stale management request and
   * any request to a suspended tenant.
   */
  *authenticate(tenant: Tenant, claim: KeyClaim, created: number): Operation<Caller | null> {
    const caller = yield* this.#authorized(tenant, claim);
    if (!caller) return null;
    // A replayed re-bind or un-suspend would undo a newer one, so management requests are fresh.
    if (caller.signer === "manager" && this.#stale(created)) {
      throw new CallerRefused("stale_request");
    }
    if (tenant.status === "suspended") throw new CallerRefused("tenant_suspended");
    return caller;
  }

  /**
   * Admit one request of `caller` to a use case taking `accepts`: charge it to the signer's and
   * the tenant's per-minute limits, count it toward the tenant's usage, and refuse a signer the
   * use case does not take. A manager's request writes the counts first, so the Tenancy API reads
   * them.
   */
  *admit(caller: Caller, accepts: Accepts): Operation<void> {
    const now = this.clock.now().getTime();
    const wait = this.#limits.admit(caller.signerAid, caller.tenant, now);
    if (wait) throw new RateLimited(wait);
    this.#requests.add(caller.tenant.name);
    if (now - this.#flushed >= USAGE_FLUSH_MS) {
      this.#flushed = now;
      yield* this.#flushRequests();
    }
    const managerRoute = accepts === "manager";
    if (managerRoute !== (caller.signer === "manager")) throw new CallerRefused("wrong_signer");
    if (managerRoute) yield* this.#flushRequests();
  }

  *#authorized(tenant: Tenant, claim: KeyClaim): Operation<Caller | null> {
    const { signerAid } = claim;
    if (claim.signer === "manager") return { signer: "manager", tenant, signerAid };
    const db = this.db;
    return yield* scoped(function* () {
      const q = yield* readView(db);
      if (claim.signer === "proposed") {
        const edge = claim.proposed!;
        if (yield* call(() => q.accounts.keyRevoked(edge.keyFingerprint))) return null;
        return { signer: "proposed", tenant, signerAid, edge };
      }
      const standing = yield* call(() => q.accounts.edge(signerAid));
      if (!associationAuthorizes(standing?.association, tenant, claim.keyId, claim.accepts)) {
        return null;
      }
      return { signer: "edge", tenant, signerAid, account: standing!.account };
    });
  }

  #stale(created: number): boolean {
    const now = this.clock.now().getTime() / 1000;
    return Math.abs(now - created) > MANAGEMENT_FRESHNESS_SECONDS;
  }

  /** Add the requests counted so far to today's usage. */
  *#flushRequests(): Operation<void> {
    const { db, clock } = this, requests = this.#requests;
    yield* scoped(function* () {
      const s = yield* unitOfWork(db);
      yield* call(() => requests.flush(s.tenants, utcDay(clock.now())));
      yield* commit(s);
    });
  }
}

/** `caller` as the signer a use case takes; refuses any other. */
export function signedAs<S extends Signer>(
  caller: Caller,
  signer: S,
): Extract<Caller, { signer: S }> {
  if (caller.signer !== signer) throw new CallerRefused("wrong_signer");
  return caller as Extract<Caller, { signer: S }>;
}

/** The ready account an edge caller's active edge authorizes; refuses any other caller. */
export function activeAccount(caller: Caller): Account {
  const account = caller.signer === "edge" ? caller.account : undefined;
  if (!account) throw new CallerRefused("edge_inactive");
  return account;
}
