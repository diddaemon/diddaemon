/**
 * The credential use cases of a service-led account: issuing, listing and revoking credentials and
 * reading an operation, asking a holder for a presentation and reading the request, and having the
 * account's agent re-check presented bytes. Each opens or reads operations the account's agent
 * runs (src/kernel/credentials.ts), or asks that agent; none touches KERI state itself.
 *
 * A caller is first admitted to one use case ({@link admitCredentialWork}), which a driving
 * adapter does before it reads the request's fields; the use case then takes the admitted
 * {@link CredentialActor} and plain data, and throws only `CoreError`s.
 */
import { call, type Operation, scoped } from "effection";
import { acdcmap } from "keri-ts/runtime";
import { type AccountProfile, type Capability } from "../../account-profile.ts";
import {
  credentialDeadline,
  type Holder,
  type IssuePayload,
  type RequestOutcome,
  type RequestPayload,
  type VerifyResult,
} from "../../kernel/operations.ts";
import { bytesToBase64 } from "../../keri/bytes.ts";
import type { Member } from "../../kernel/members.ts";
import { controllerOobi, mailboxOobi } from "../public-urls.ts";
import { CredentialRefused, NotFound, RateLimited } from "../errors.ts";
import { isSaid } from "../ids.ts";
import type { Account } from "../ports/accounts.ts";
import type { PresentationRequest, RecipientAccount } from "../ports/queries.ts";
import type { TenantSchema } from "../ports/tenants.ts";
import { utcDay } from "../ports/clock.ts";
import { commit, readView, unitOfWork } from "../ports/unit-of-work.ts";
import { activeAccount, type Caller } from "./authenticator.ts";
import {
  type CredentialOperationView,
  credentialOperationView,
  publicState,
  startOperation,
} from "./operations.ts";
import type { Services } from "./services.ts";
import { profileOf } from "../../tenancy/profiles.ts";
import { admitted } from "./admission.ts";

/** The credential use cases, by name. */
export type CredentialUseCase =
  | "issue"
  | "listIssued"
  | "revoke"
  | "credentialOperation"
  | "requestPresentation"
  | "readRequest"
  | "verify";

/** What admits an account to a credential use case. */
interface CredentialAccess {
  /** The side of credential work it is on, and the capability new work on that side needs. */
  side: Extract<Capability, "issue" | "verify">;
  /**
   * Whether it starts new work, which needs the side's capability. Acting on the account's own
   * past work needs only a service-led account, whose agent does it, whatever its capabilities
   * now: removing a capability stops new work, never the revocation of what it already issued.
   */
  newWork: boolean;
  /**
   * Whether it sends group messages to every member: they reach the root's edge only once the
   * edge named the agent its mailbox (src/agency/openings.ts `reportAuthorizedEdges`).
   */
  groupMessages: boolean;
}

/** What admits an account to each credential use case. */
export const CREDENTIAL_ACCESS: Readonly<Record<CredentialUseCase, CredentialAccess>> = {
  issue: { side: "issue", newWork: true, groupMessages: true },
  listIssued: { side: "issue", newWork: false, groupMessages: false },
  revoke: { side: "issue", newWork: false, groupMessages: true },
  credentialOperation: { side: "issue", newWork: false, groupMessages: false },
  requestPresentation: { side: "verify", newWork: true, groupMessages: true },
  readRequest: { side: "verify", newWork: false, groupMessages: false },
  verify: { side: "verify", newWork: true, groupMessages: false },
};

/** The account a credential use case acts for, admitted to `useCase`. */
export interface CredentialActor<U extends CredentialUseCase = CredentialUseCase> {
  useCase: U;
  account: Account & { aid: string };
  profile: AccountProfile;
}

/** Whether an account of `profile` may do what `access` describes. */
function mayAct(profile: AccountProfile, access: CredentialAccess): boolean {
  if (access.newWork) return profile.capabilities.includes(access.side);
  return profile.lead === "service";
}

/**
 * Admit the ready account `caller`'s active edge authorizes to `useCase` (see
 * {@link CREDENTIAL_ACCESS}): refused `capability_required` when it may not do that work or has
 * no root, and `edge_not_authorized` when the use case sends group messages its edge cannot yet
 * receive.
 */
export function* admitCredentialWork<U extends CredentialUseCase>(
  services: Pick<Services, "db">,
  caller: Caller,
  useCase: U,
): Operation<CredentialActor<U>> {
  const account = activeAccount(caller), profile = profileOf(account);
  const access = CREDENTIAL_ACCESS[useCase];
  const aid = account.aid;
  if (!mayAct(profile, access) || !aid) {
    throw new CredentialRefused(
      "capability_required",
      `This account does not have the ${access.side} capability.`,
    );
  }
  if (access.groupMessages) {
    const authorized = yield* scoped(function* () {
      const q = yield* readView(services.db);
      return yield* call(() => q.credentials.agentAuthorized(account.account_id));
    });
    if (!authorized) throw new CredentialRefused("edge_not_authorized");
  }
  return { useCase, account: { ...account, aid }, profile };
}

/**
 * The schema `said` names, which the account's tenant pinned (else `schema_not_pinned`) and the
 * account may use (else `schema_not_granted`). `said` is whatever the request named.
 */
export function* usableSchema(
  services: Pick<Services, "db">,
  actor: CredentialActor<"issue" | "requestPresentation">,
  said: unknown,
): Operation<TenantSchema> {
  const tenant = actor.account.tenant;
  const schema = isSaid(said)
    ? yield* scoped(function* () {
      const q = yield* readView(services.db);
      return yield* call(() => q.tenants.schema(tenant, said));
    })
    : undefined;
  if (!schema) throw new CredentialRefused("schema_not_pinned");
  const allowed = actor.profile.schemas;
  if (allowed && !allowed.includes(schema.said)) {
    throw new CredentialRefused("schema_not_granted");
  }
  return schema;
}

/**
 * Who a credential goes to or a presentation is asked of: an account of the actor's tenant by its
 * email, or by its root or edge AID; or an account of another tenant by its email
 * (`{tenant, email}`), which that tenant's recipient grant to the actor's root must allow.
 */
export type Recipient = { email: string } | { aid: string } | { tenant: string; email: string };

/**
 * Lookups one issuer root may make into one other tenant a minute, counted whether or not that
 * tenant granted it and whether or not the email has an account, so the limit says nothing of
 * either.
 */
export const CROSS_TENANT_LOOKUPS_PER_MINUTE = 60;

/** Whether `account` is a ready account that holds credentials, with a root. */
export function isReadyHolder(
  account: RecipientAccount | undefined,
): account is RecipientAccount & { aid: string } {
  if (!account?.aid) return false;
  return account.status === "ready" && account.capabilities.includes("hold");
}

/**
 * The root of the ready holder account that `recipient` names: in the actor's own tenant by its
 * email, its root AID or an edge AID of it; in another tenant by its email, only when that tenant
 * granted the actor's root (`recipient_grants`). Without the grant, for an unknown tenant, an
 * unknown email or an account that is not a ready holder, the refusal is the same `no_holder`.
 * Lookups into another tenant are rate limited ({@link CROSS_TENANT_LOOKUPS_PER_MINUTE}) before
 * anything is read, so the limit says nothing of the grant or the email either.
 */
function* holderRoot(
  services: Pick<Services, "db" | "clock">,
  actor: CredentialActor,
  recipient: Recipient,
): Operation<{ aid: string; tenant: string }> {
  const own = actor.account.tenant, issuer = actor.account.aid;
  const tenant = "tenant" in recipient ? recipient.tenant : own;
  const by = "email" in recipient ? { email: recipient.email } : { aid: recipient.aid };
  if (tenant !== own) {
    const key = `recipient-lookup:${issuer}:${tenant}`;
    if (!(yield* admitted(services, key, CROSS_TENANT_LOOKUPS_PER_MINUTE))) {
      throw new RateLimited(60 - services.clock.now().getUTCSeconds());
    }
  }
  const account = yield* scoped(function* () {
    const q = yield* readView(services.db);
    if (tenant !== own && !(yield* call(() => q.tenants.recipientGrant(tenant, issuer)))) {
      return undefined;
    }
    return yield* call(() => q.credentials.recipient(tenant, by));
  });
  if (!isReadyHolder(account)) throw new CredentialRefused("no_holder");
  return { aid: account.aid, tenant };
}

/**
 * Refuse a credential of `schema` to a holder of `tenant` unless that tenant pinned it
 * (`holder_schema_not_pinned`): the holder's tenant decides which schemas its wallets take, and its
 * CustodyAgents hold only those, so a Grant of any other escrows there until it expires. Asked
 * only once the holder resolved, so an issuer without the tenant's grant still reads `no_holder`.
 */
function* holderTakes(
  services: Pick<Services, "db">,
  tenant: string,
  schema: TenantSchema,
): Operation<void> {
  const pinned = yield* scoped(function* () {
    const q = yield* readView(services.db);
    return yield* call(() => q.tenants.schema(tenant, schema.said));
  });
  if (!pinned) throw new CredentialRefused("holder_schema_not_pinned");
}

/**
 * A holder root as the issuing or verifying agent reaches it: the root's public OOBI, served by
 * its CustodyAgent, and that agent's own OOBI, where the agent delivers its introduction.
 */
function* holderOf(services: Pick<Services, "db" | "urls">, root: string): Operation<Holder> {
  const agent = yield* scoped(function* () {
    const q = yield* readView(services.db);
    return yield* call(() => q.agents.ofRoot("custody", root));
  });
  if (!agent) throw new Error(`No CustodyAgent for root ${root}`);
  return {
    holder: root,
    oobi: mailboxOobi(services.urls, agent.tenant, root, agent.aid),
    agent: {
      aid: agent.aid,
      oobi: controllerOobi(services.urls, "custody", agent.tenant, agent.aid),
    },
  };
}

/** The account's root members by role: what its agent needs to name an unreachable one. */
function* rootMembers(services: Pick<Services, "db">, account: string): Operation<Member[]> {
  const stored = yield* scoped(function* () {
    const q = yield* readView(services.db);
    return yield* call(() => q.accounts.members(account));
  });
  return stored.map(({ role, aid }) => ({ role, aid }));
}

/** A credential to issue: its schema, who receives it and its own attributes. */
export interface Issuance {
  schema: TenantSchema;
  recipient: Recipient;
  /** The schema's attributes; the service sets `d`, `i` and `dt`. */
  attributes: Record<string, unknown>;
  /** The caller's UUID for the issuance; the service picks one when absent. */
  operationId?: string;
}

/**
 * Issue a credential of `schema` to the ready holder `recipient` names. The credential the agent
 * will build is checked against its schema before anything is owed; then the issue operation
 * opens, and its view is returned. An `operationId` the account already used for an issuance
 * answers that issuance as it is, whatever this request names, so a retry after a lost answer
 * issues once; one used by any other operation is refused `operation_id_taken`.
 */
export function* issue(
  services: Pick<Services, "db" | "urls" | "clock">,
  actor: CredentialActor<"issue">,
  issuance: Issuance,
): Operation<CredentialOperationView> {
  const { account } = actor, { schema, operationId } = issuance;
  if (operationId) {
    const prior = yield* issuanceOf(services, account, operationId);
    if (prior) return credentialOperationView(prior);
  }
  const recipient = yield* holderRoot(services, actor, issuance.recipient);
  yield* holderTakes(services, recipient.tenant, schema);
  const holder = recipient.aid;
  const now = services.clock.now();
  const payload: IssuePayload = {
    schema: schema.said,
    schema_raw: bytesToBase64(schema.schemer.raw),
    root: account.aid,
    members: yield* rootMembers(services, account.account_id),
    ...(yield* holderOf(services, holder)),
    attributes: issuance.attributes,
    dt: now.toISOString(),
  };
  try {
    schema.schemer.verify(
      acdcmap(account.aid, {
        regid: account.aid,
        schema: schema.said,
        attribute: { d: "", i: holder, dt: payload.dt, ...payload.attributes },
      }).sad,
    );
  } catch (error) {
    throw new CredentialRefused("invalid_credential", (error as Error).message);
  }
  const opened = yield* startOperation(services.db, {
    ...(operationId ? { id: operationId } : {}),
    kind: "issue",
    account: account.account_id,
    payload,
    deadline: credentialDeadline(now),
  });
  // Taken: by this account's issuance opened since the read above, or by another operation.
  const view = yield* issuanceOf(services, account, opened?.id ?? operationId!);
  if (!view) throw new CredentialRefused("operation_id_taken");
  return credentialOperationView(view);
}

/** An issued credential as its issuer lists it: its issuance, and its revocation if any. */
export type IssuedView = CredentialOperationView & {
  revocation: string | null;
  issued_at: Date;
};

/**
 * The account's issuances in the order it made them. Once a revocation of one exists, its state is
 * the revocation's; a revocation that failed leaves the credential in doubt, and its reason says so.
 */
export function* listIssued(
  services: Pick<Services, "db">,
  actor: CredentialActor<"listIssued">,
): Operation<IssuedView[]> {
  const account = actor.account.account_id;
  const issued = yield* scoped(function* () {
    const q = yield* readView(services.db);
    return yield* call(() => q.credentials.issued(account));
  });
  return issued.map(({ issue, revocation }) => {
    const view = credentialOperationView(issue);
    const revocationFailed = revocation?.status === "failed";
    return {
      ...view,
      ...(revocationFailed ? { reason: `Revocation failed: ${revocation.reason}` } : {}),
      state: revocation ? publicState("revocation", revocation.status) : view.state,
      revocation: revocation?.id ?? null,
      issued_at: issue.created_at,
    };
  });
}

/**
 * Revoke the credential the account's issuance `issueId` made, once it is issued. A second
 * revocation of it answers the first.
 */
export function* revoke(
  services: Pick<Services, "db" | "clock">,
  actor: CredentialActor<"revoke">,
  issueId: string,
): Operation<CredentialOperationView> {
  const { account } = actor;
  const issued = yield* issuanceOf(services, account, issueId);
  if (!issued) throw new NotFound("Credential not found.");
  if (publicState("issue", issued.status) !== "issued") throw new CredentialRefused("not_issued");
  yield* startOperation(services.db, {
    kind: "revoke",
    account: account.account_id,
    payload: {
      issue: issued.id,
      issue_payload: issued.payload,
      root: account.aid,
      members: yield* rootMembers(services, account.account_id),
    },
    deadline: credentialDeadline(services.clock.now()),
  });
  const revocation = yield* scoped(function* () {
    const q = yield* readView(services.db);
    return yield* call(() => q.credentials.revocationOf(issued.id));
  });
  return credentialOperationView(revocation!);
}

/** The account's issuance or revocation `id`. */
export function* credentialOperation(
  services: Pick<Services, "db">,
  actor: CredentialActor<"credentialOperation">,
  id: string,
): Operation<CredentialOperationView> {
  const operation = yield* operationOf(services, actor.account, id);
  if (!operation) throw new NotFound("Operation not found.");
  return credentialOperationView(operation);
}

/** The account's issuance `id`, or undefined when it has none by that id. */
function* issuanceOf(services: Pick<Services, "db">, account: Account, id: string) {
  const operation = yield* operationOf(services, account, id);
  return operation?.kind === "issue" ? operation : undefined;
}

function* operationOf(services: Pick<Services, "db">, account: Account, id: string) {
  return yield* scoped(function* () {
    const q = yield* readView(services.db);
    return yield* call(() => q.credentials.operation(account.account_id, id));
  });
}

/** A presentation to ask a holder for: of `schema`, from the holder root `holder`. */
export interface PresentationAsk {
  schema: TenantSchema;
  holder: string;
  /** The caller's own id for the request, unique per account. */
  requestId: string;
}

/** A presentation request as it opened. */
export interface RequestedView {
  request_id: string;
  holder: string;
  schema: string;
  state: "requested";
}

/**
 * Ask the ready holder whose root is `holder` for a presentation of `schema`, under the caller's
 * request id. Refused when `holder` names an account but not its root, and when the request id is
 * already used.
 */
export function* requestPresentation(
  services: Pick<Services, "db" | "urls" | "clock">,
  actor: CredentialActor<"requestPresentation">,
  ask: PresentationAsk,
): Operation<RequestedView> {
  const holder = (yield* holderRoot(services, actor, { aid: ask.holder })).aid;
  if (holder !== ask.holder) throw new CredentialRefused("holder_not_root");
  const payload: RequestPayload = {
    schema: ask.schema.said,
    schema_raw: bytesToBase64(ask.schema.schemer.raw),
    root: actor.account.aid,
    members: yield* rootMembers(services, actor.account.account_id),
    ...(yield* holderOf(services, holder)),
    request_id: ask.requestId,
  };
  const opened = yield* startOperation(services.db, {
    kind: "request",
    account: actor.account.account_id,
    payload,
    deadline: credentialDeadline(services.clock.now()),
  });
  if (!opened) throw new CredentialRefused("request_id_taken");
  return { request_id: payload.request_id, holder, schema: payload.schema, state: "requested" };
}

/** A presentation request as its verifier reads it (see {@link readRequest}). */
export interface RequestView {
  request_id: string;
  holder: string;
  schema: string;
  state: string;
  step: string | null;
  /** Why the request itself failed (not the presentation verdict, which is `result.reason`). */
  reason: string | null;
  apply: string | null;
  /** Until when the holder may answer: the exchange's KRAM deadline, once the Apply is made. */
  deadline: string | null;
  offer: string | null;
  agree: string | null;
  result: Record<string, unknown> | null;
}

/** The account's presentation request `requestId`: how far it is, and its verdict once recorded. */
export function* readRequest(
  services: Pick<Services, "db">,
  actor: CredentialActor<"readRequest">,
  requestId: string,
): Operation<RequestView> {
  const account = actor.account.account_id;
  const request = yield* scoped(function* () {
    const q = yield* readView(services.db);
    return yield* call(() => q.credentials.request(account, requestId));
  });
  if (!request) throw new NotFound("Request not found.");
  const { verdict } = request;
  const outcome: RequestOutcome = request.outcome ?? {};
  return {
    request_id: requestId,
    holder: request.payload.holder,
    schema: request.payload.schema,
    state: verdict?.status ?? requestState(request),
    step: request.step,
    reason: request.reason ?? null,
    apply: outcome.apply ?? null,
    deadline: outcome.deadline ?? null,
    offer: outcome.offer ?? null,
    agree: outcome.agree ?? null,
    result: verdict
      ? {
        status: verdict.status,
        reason: verdict.reason,
        credential_state: verdict.credentialState,
        credential: verdict.credential,
        issuer: verdict.issuer,
        schema: verdict.schema,
        attributes: verdict.attributes,
        grant: verdict.grant,
        presented: verdict.presented,
        admit: outcome.admit ?? null,
        admit_error: outcome.admit_error ?? null,
      }
      : null,
  };
}

/**
 * A request's state before the verifier records a result: failed when the operation did, else how
 * far the exchange is, from what its role reported.
 */
function requestState(request: PresentationRequest): string {
  const outcome: RequestOutcome = request.outcome ?? {};
  if (request.status === "failed") return "failed";
  if (outcome.agree) return "awaiting_presentation";
  if (outcome.apply) return "awaiting_offer";
  return "requested";
}

/**
 * Re-check presented bytes (base64 CESR) on the account's own ServiceAgent: a pure read, which the
 * gateway counts in the tenant's usage once the agent answered it. Refused when this host reaches
 * no agent, or the agent did not answer.
 */
export function* verify(
  services: Pick<Services, "db" | "clock" | "verifier">,
  actor: CredentialActor<"verify">,
  presented: string,
): Operation<VerifyResult> {
  const { verifier } = services, { account } = actor;
  if (!verifier) throw new CredentialRefused("verify_unavailable");
  let checked: VerifyResult;
  try {
    checked = yield* call(() => verifier.verify(account.tenant, account.account_id, presented));
  } catch {
    throw new CredentialRefused("verify_unanswered");
  }
  yield* scoped(function* () {
    const s = yield* unitOfWork(services.db);
    yield* call(() =>
      s.tenants.addUsage(account.tenant, utcDay(services.clock.now()), "verify", 1)
    );
    yield* commit(s);
  });
  return checked;
}
