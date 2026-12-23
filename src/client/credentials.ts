/**
 * Credentials in diddaemon's browser client. A holder's wallet holds them for its account root
 * (the group under {@link ACCOUNT_ALIAS}, whose only acting member is this wallet's edge): it
 * accepts the Grants issuers send, lists what it holds, and answers a verifier's Apply with
 * an Offer, then, once the verifier agrees, a Grant. A participant's issuer and verifier work
 * goes through the signed routes, which its agent carries out. Framework-free.
 */
import type { SerderACDC } from "cesr";
import { run, sleep } from "effection";
import { envelopeFromFrame, type Hab } from "keri-ts/runtime";
import type { Capability } from "../account-profile.ts";
import { readCredentialState, rootOpenings } from "../keri/credential-state.ts";
import { observedChain } from "../keri/observation.ts";
import { approvableProposals, type ConsentedGrant } from "../keri/round-approval.ts";
import {
  ACCOUNT_ALIAS,
  apiCall,
  OperationFailedError,
  reconcile,
  resolveSchemas,
  type Session,
} from "./session.ts";

/**
 * A participant of the tenant, as the public directory lists it: a ready account that issues or
 * verifies, with the display name its tenant's manager granted it.
 */
export interface Participant {
  aid: string;
  name: string;
  capabilities: Capability[];
  /**
   * The participant root's OOBI, served by the participant's own agent:
   * `{agent URL}/{agent AID}/oobi/{root}/agent/{agent AID}`.
   */
  oobi: string;
  /**
   * A participant that issues: its root's OOBI carrying every end role it published,
   * `{agent URL}/{agent AID}/oobi/{root}`, which a relying party of another tenant pins.
   */
  registry_oobi?: string;
}

/** An issuer the tenant pinned: its root AID, name and the OOBI it is resolved from. */
export interface PinnedIssuer {
  aid: string;
  name: string;
  oobi: string;
}

/** A credential schema the tenant pinned: one its issuers issue and its verifiers request. */
export interface CredentialSchema {
  said: string;
  name: string;
  title: string;
  /** The attribute fields a form asks for: dot paths of string leaves. */
  fields: string[];
  /** The tenant's data OOBI serving the schema's bytes. */
  oobi: string;
}

export interface Directory {
  participants: Participant[];
  schemas: CredentialSchema[];
  /** The issuers outside the tenant's participants that it trusts. */
  issuers: PinnedIssuer[];
  /**
   * The tenant's observer: `GET {observer}/registries/{registry}` answers anyone with the
   * issuer's KEL and the registry's TEL as the observer holds them.
   */
  observer: string;
}

/** What a credential discloses, for display. */
export interface Disclosed {
  credential: string;
  issuer: string;
  schema: string;
  /** The schema's own attributes, without `d`, `i` and `dt`. */
  attributes: Record<string, unknown>;
  /** When the issuer issued it (`dt`). */
  issuedAt: string;
}

/** A Grant waiting for this wallet's consent. */
export interface Offer extends Disclosed {
  grant: string;
  /**
   * Until when it can be accepted (ISO 8601): the Grant's date plus the exchange lifetime, the
   * moment the issuer's agent stops listening. Compared with this device's clock.
   */
  deadline: string;
}

/** A credential in the wallet's inventory. */
export interface HeldCredential extends Disclosed {
  grant: string;
  admit: string;
  admittedAt: string;
  /**
   * The state the registry evidence this wallet holds opens to: what its latest update binding the
   * credential says, never how many updates the registry has. `unknown` when the wallet holds an
   * update it cannot open or that does not verify. No one sends the wallet a revocation: it
   * learns one when it reads the registry ({@link refreshCredentialStates}) or a verifier asks it
   * to open it, so `issued` is the last state the wallet learned.
   */
  status: "issued" | "revoked" | "unknown";
}

/** A verifier's Apply addressed to the account root. */
export interface PresentationRequest {
  apply: string;
  verifier: string;
  schema: string;
  requestId: string;
  /** Whether this wallet has answered it. */
  answered: boolean;
  /**
   * Until when it can be answered (ISO 8601): the Apply's date plus the exchange lifetime, the
   * moment the verifier's agent stops listening; null for an answered one whose record keri-ts has
   * pruned, or that this wallet restored from custody (restored history has no lifetime). Compared
   * with this device's clock.
   */
  deadline: string | null;
}

/** The public directory of a tenant: its participants, the schemas and the issuers it pinned. */
export async function readDirectory(apiBase: string, tenant: string): Promise<Directory> {
  const response = await fetch(new URL(`/v1/tenants/${tenant}/directory`, apiBase));
  if (!response.ok) throw new Error("The tenant's directory is unavailable");
  return await response.json();
}

/** The account root. */
function accountGroup(session: Session): Hab {
  const hab = session.wallet.hby.habByName(ACCOUNT_ALIAS);
  if (!hab) throw new Error("This wallet holds no account root");
  return hab;
}

/** The locations of the agents the account root names its `mailbox`, as the wallet accepted them. */
function mailboxUrls(group: Hab): string[] {
  return Object.values(group.endsFor(group.pre).mailbox ?? {}).flatMap((urls) => {
    const url = urls.https ?? urls.http;
    return url ? [url] : [];
  });
}

/**
 * Resolve the OOBI of each participant and pinned issuer whose key state this wallet lacks,
 * through the wallet's OOBI resolver (which goes through the account's agent), so their Grants and
 * Applies are accepted. No schema is taken from the directory: the wallet resolves the schema of
 * a Grant from the account's agent ({@link resolveSchemas}).
 */
async function learnDirectory(session: Session): Promise<void> {
  const { hby, oobis } = session.wallet;
  const directory = await readDirectory(session.apiBase, session.tenant);
  const pending = [...directory.participants, ...directory.issuers ?? []]
    .flatMap((p) => hby.db.getKever(p.aid) ? [] : [[p.name, p.oobi]]);
  for (const [name, oobi] of pending) {
    const resolved = await oobis.resolve(oobi);
    if (resolved.outcome !== "resolved") throw new Error(`The OOBI of ${name} ${resolved.outcome}`);
  }
}

/**
 * An offer or a request answered after its deadline: the issuer's agent no longer listens,
 * and its KRAM would refuse the answer as dated past the exchange's lifetime, so nothing is sent.
 * `reason` is keri-ts's: `lifetime` (KRAM's refusal of a message dated past its exchange's
 * deadline) when the deadline passed before the answer began or while it waited on the
 * issuer, or keri-ts's own text when keri-ts ended the exchange expired during the answer.
 */
export class ExchangeExpiredError extends OperationFailedError {
  constructor(readonly deadline: string, reason = "lifetime") {
    super(reason);
    this.name = "ExchangeExpiredError";
    this.message = `The exchange expired at ${deadline}: ${reason}`;
  }
}

/** Whether `deadline` is still ahead on this device's clock. */
const open = (deadline: string | null): deadline is string =>
  deadline !== null && Date.now() < Date.parse(deadline);

/** Throw {@link ExchangeExpiredError} once `deadline` has passed. */
function requireOpen(deadline: string | null): asserts deadline is string {
  if (!open(deadline)) throw new ExchangeExpiredError(deadline ?? "an unknown time");
}

/** The error for an exchange keri-ts ended, with its reason. */
function ended(
  what: string,
  status: { state: string; reason?: string },
  deadline: string,
): OperationFailedError {
  if (status.state === "expired") return new ExchangeExpiredError(deadline, status.reason);
  return new OperationFailedError(`${what} ${status.state}: ${status.reason ?? "no reason given"}`);
}

/** The exchange `said` as this wallet accepted it. */
function retained(session: Session, said: string) {
  const input = session.wallet.runtime.exc.retainedInput(said);
  if (!input) throw new Error("The exchange is not in this wallet");
  return input;
}

/** The credential a Grant discloses. */
function grantedNode(session: Session, grant: string): SerderACDC {
  return retained(session, grant).nests![0].body as SerderACDC;
}

function disclosed(node: SerderACDC): Disclosed {
  const { d: _d, i: _i, dt, ...attributes } = node.sad!.a as Record<string, unknown>;
  return {
    credential: node.said!,
    issuer: node.issuer!,
    schema: node.schema as string,
    attributes,
    issuedAt: dt as string,
  };
}

/**
 * The Grants issuers sent the account root that wait for this wallet's consent and can still
 * be accepted: each until its `deadline`, when it leaves this list.
 */
export async function listOffers(session: Session): Promise<Offer[]> {
  const group = accountGroup(session);
  await learnDirectory(session);
  // A Grant whose schema the wallet lacks waits in keri-ts's missing-schema escrow until the
  // schema is resolved from the account's agent; one that does not resolve stays unlisted.
  for (const agentUrl of mailboxUrls(group)) {
    for (const { url, reason } of await resolveSchemas(session, agentUrl)) {
      console.error(`The schema OOBI ${url} did not resolve: ${reason}`);
    }
  }
  return session.wallet.credentials.pending(group.pre).filter((pending) => open(pending.deadline))
    .map((pending) => ({
      grant: pending.grant,
      deadline: pending.deadline,
      ...disclosed(grantedNode(session, pending.grant)),
    }));
}

/**
 * Accept an offered credential: approve the DH exchange, and with it the group's reply in it
 * ({@link approveOwnReply}), wait for the issuer to finish it, admit as the group, and record the
 * admission. Resolves once the credential is in the inventory and a
 * holder's wallet has reconciled with custody ({@link reconcile}), which pushes the disclosure,
 * so custody holds it before any rotation wipes this browser's store. Rejects at once with
 * {@link ExchangeExpiredError} past the offer's deadline.
 */
export async function acceptCredential(session: Session, offer: Offer): Promise<HeldCredential> {
  const consented = { grant: offer.grant, group: accountGroup(session).pre };
  requireOpen(offer.deadline);
  let received;
  try {
    received = await session.wallet.credentials.receive(offer.grant);
    while (received.outcome === "needs-approval") {
      await approveOwnReply(session, consented);
      received = await session.wallet.credentials.receive(offer.grant);
    }
  } catch (error) {
    // keri-ts drops a Grant from its escrow at the deadline; it then refuses it as unknown.
    requireOpen(offer.deadline);
    throw error;
  }
  if (received.outcome === "ended") {
    throw ended("Accepting the credential", received.status, offer.deadline);
  }
  if (received.outcome !== "admitted") {
    throw new Error(`Accepting the credential ended ${received.outcome}`);
  }
  await reconcile(session);
  return listCredentials(session).find((held) => held.grant === offer.grant)!;
}

/**
 * Approve, as the edge, what the round of the accepted offer asks it to sign: the account root's
 * reply in the key exchange. The person accepted this offer, which is the consent the approval
 * policy needs (src/keri/round-approval.ts).
 */
async function approveOwnReply(session: Session, consented: ConsentedGrant): Promise<void> {
  const { runtime, proposals } = session.wallet;
  for (const { id } of approvableProposals(runtime.operations!.issuance, consented)) {
    const approval = await proposals.approve(id);
    if (approval.outcome === "refused") {
      throw new OperationFailedError(`The wallet did not sign its reply: ${approval.reason}`);
    }
  }
}

/** The wallet's inventory of held credentials, with the state its registry evidence opens to. */
export function listCredentials(session: Session): HeldCredential[] {
  const group = accountGroup(session);
  return session.wallet.credentials.list().held.map((held) => {
    const node = grantedNode(session, held.grant);
    return {
      ...disclosed(node),
      grant: held.grant,
      admit: held.admit,
      admittedAt: held.admitted,
      status: heldState(session, group, held.grant, node),
    };
  });
}

/** A held credential whose registry the tenant's observer gave no evidence of, and why. */
export interface UnreadRegistry {
  credential: string;
  registry: string;
  reason: string;
}

/**
 * Read the registry of each held credential from the tenant's observer and take what it answers,
 * the issuer's KEL and the registry's TEL, into the wallet's own store, which verifies it there.
 * A revocation the issuer published is then in the wallet, and {@link listCredentials} reads
 * `revoked`: the wallet opens the update from the registry root it holds. Call it before
 * listing, as often as the list should follow the issuer.
 *
 * Resolves with the registries that gave no evidence (the observer did not answer, does not hold
 * the registry yet, holds a stale observation, or answered with no chain); their credentials keep
 * the state the wallet last learned. Rejects only when the tenant's directory cannot be read.
 */
export async function refreshCredentialStates(session: Session): Promise<UnreadRegistry[]> {
  accountGroup(session);
  const { observer } = await readDirectory(session.apiBase, session.tenant);
  const unread: UnreadRegistry[] = [];
  for (const held of session.wallet.credentials.list().held) {
    const node = grantedNode(session, held.grant);
    const registry = node.regid!;
    const evidence = await observedRegistry(observer, node.issuer!, registry);
    if (evidence.kind === "refused") {
      unread.push({ credential: node.said!, registry, reason: evidence.reason });
      continue;
    }
    await run(() => session.wallet.runtime.reactor.processBytes(evidence.stream));
  }
  return unread;
}

/** One read of `registry` from the observer, narrowed to the issuer's KEL and its own events. */
async function observedRegistry(observer: string, issuer: string, registry: string) {
  const refused = (reason: string) => ({ kind: "refused" as const, reason });
  let response: Response;
  try {
    response = await fetch(`${observer}/registries/${registry}`);
  } catch (error) {
    return refused(`The observer did not answer: ${(error as Error).message}`);
  }
  if (!response.ok) {
    const text = (await response.text()).slice(0, 200);
    return refused(`The observer answered ${response.status}: ${text}`);
  }
  return observedChain(new Uint8Array(await response.arrayBuffer()), issuer, registry);
}

/**
 * The state of a held credential: the openings the issuer's Grant carried, and those the wallet
 * derives from the registry root it received in the issuance's key exchange, read over the
 * registry evidence in the wallet's own store.
 */
function heldState(
  session: Session,
  group: Hab,
  grant: string,
  node: SerderACDC,
): HeldCredential["status"] {
  const store = session.wallet.runtime.acdc!.store;
  const { bsqs, bsss } = envelopeFromFrame(retained(session, grant).nests![0]);
  const openings = [...bsqs, ...bsss, ...rootOpenings(group, store, node)];
  const read = readCredentialState(group, store, node, openings);
  if (read.state === "issued" || read.state === "revoked") return read.state;
  return "unknown"; // an update it cannot open, an anchor it lacks, or evidence that is rejected
}

/**
 * The verifiers' Applies addressed to the account root: the answered ones, and the unanswered ones
 * that can still be answered, each until its `deadline`, when it leaves this list. A request is
 * answered when the wallet holds its answer or custody's last status listed it as answered
 * ({@link Session.custodyAnswered}), so a thread that failed to import stays answered. No
 * unanswered request is listed until a reconcile has run ({@link Session.reconciled}): the wallet
 * may hold the Apply from its mailbox without the answer it already gave. An answered request
 * restored from custody has a null deadline, since keri-ts gives restored history no lifetime.
 * The request id is the Apply's own attribute, which the
 * wallet's listing does not carry, so it is read from the accepted exchange.
 */
export async function listRequests(session: Session): Promise<PresentationRequest[]> {
  const group = accountGroup(session).pre;
  await learnDirectory(session);
  const reconciled = session.reconciled;
  const custodyAnswered = session.custodyAnswered;
  const isAnswered = (apply: { apply: string; state: string }) =>
    apply.state === "answered" || custodyAnswered.has(apply.apply);
  return session.wallet.credentials.applies(group, { includeAnswered: true })
    .filter((apply) => {
      const answered = isAnswered(apply);
      // keri-ts lists an unanswered Apply whose KRAM record is pruned with no deadline: long past.
      const answerable = reconciled && open(apply.deadline);
      return answered || answerable;
    })
    .map((apply) => ({
      apply: apply.apply,
      verifier: apply.applicant,
      schema: apply.plan[0][0],
      requestId: (retained(session, apply.apply).serder.sad!.a as { request: string }).request,
      answered: isAnswered(apply),
      deadline: apply.deadline,
    }));
}

export interface PresentOptions {
  /** Budget of each wait: the group's Offer, the verifier's Agree, the group's Grant. */
  timeoutMs?: number;
  /**
   * How long to watch the Unblind answer after the Grant is sent. The runtime keeps answering
   * after this; the bound only keeps the share from blocking.
   */
  unblindMs?: number;
}

/**
 * Answer a verifier's Apply with a held credential: offer it, wait for the verifier's Agree, then
 * grant it in answer to the Agree. Then consent to answer the verifier's Unblind, so a verifier
 * that knows a newer registry state (a revocation) learns it from this wallet, which holds the
 * registry root. The edge is the group's only acting member, and so the proposer of each message.
 * A request already answered, here or on another device (the wallet restored its history, or
 * custody's last status listed it: {@link Session.custodyAnswered}), rejects with
 * {@link OperationFailedError} before anything is signed (one that expired and is no
 * longer listed rejects as expired). The whole answer belongs to the Apply's exchange: it rejects
 * with {@link ExchangeExpiredError} at once past the request's deadline, and when the deadline
 * passes before the verifier agrees.
 */
export async function presentCredential(
  session: Session,
  request: PresentationRequest,
  credential: HeldCredential,
  { timeoutMs = 60_000, unblindMs = 10_000 }: PresentOptions = {},
): Promise<void> {
  const hab = accountGroup(session);
  const { credentials, runtime } = session.wallet;
  // Read from the stores, not from `request`, and before the deadline: a request restored from
  // custody has no deadline and would otherwise read as expired.
  const current = credentials.applies(hab.pre, { includeAnswered: true }).find((apply) =>
    apply.apply === request.apply
  );
  if (!current) {
    // keri-ts stops listing an unanswered request once it expired: that is the expiry's error.
    const hadDeadline = request.deadline !== null;
    if (hadDeadline) requireOpen(request.deadline);
    throw new OperationFailedError("The request is not in this wallet");
  }
  if (current.state === "answered" || session.custodyAnswered.has(current.apply)) {
    throw new OperationFailedError("This request was already answered");
  }
  const { deadline } = request;
  requireOpen(deadline);
  const selection = { fromGrant: credential.grant, presenterAuthorized: true };
  const offered = await credentials.present({
    verb: "offer",
    pre: hab.pre,
    selection,
    options: { recipient: request.verifier, message: "", priorSaid: request.apply },
  }, { timeoutMs });
  if (offered.outcome === "ended") throw ended("The offer", offered.status, deadline);
  if (offered.outcome !== "accepted") throw new Error(`The offer ended ${offered.outcome}`);
  const agree = await run(function* () {
    for (const until = Date.now() + timeoutMs; Date.now() < until; yield* sleep(250)) {
      const found = credentials.agreeFor(offered.said);
      if (found?.accepted) return found.answer;
      requireOpen(deadline);
    }
    throw new Error("The verifier did not agree to the offer in time");
  });
  const granted = await credentials.present({
    verb: "grant",
    pre: hab.pre,
    selection,
    options: { recipient: request.verifier, message: "", priorSaid: agree },
  }, { timeoutMs });
  if (granted.outcome === "ended") throw ended("Sharing", granted.status, deadline);
  if (granted.outcome !== "accepted") throw new Error(`Sharing ended ${granted.outcome}`);
  await run(function* () {
    for (const deadline = Date.now() + timeoutMs; Date.now() < deadline; yield* sleep(100)) {
      if (runtime.exc.retainedInput(granted.said)) break;
    }
  });
  const answered = await credentials.unblind(granted.said, { timeoutMs: unblindMs });
  // Unneeded: the Grant carried the current state and the verifier's Admit closed it.
  if (
    !(answered.outcome === "unblinded" ||
      answered.outcome === "timed-out" && answered.status.state === "active" ||
      answered.outcome === "ended" && answered.status.state === "unneeded")
  ) throw ended("Answering the verifier", answered.status, deadline);
}

// --- participants: thin wrappers over the signed issuer and verifier routes -------------------

/** An issue or revoke operation the participant's agent carries out. */
export interface CredentialOperation {
  operation_id: string;
  kind: "issue" | "revoke";
  state: "pending" | "issued" | "failed" | "revoked";
  /** Why the operation failed; present only when `state` is `failed`. */
  reason?: string;
  /**
   * keri-ts's own phase of the workflow the agent last waited on (the registry anchor, the
   * holder's OOBI, the issuance), for display; null before it began one. Not a stable enumeration.
   */
  step: string | null;
  credential?: {
    schema: string;
    holder: string;
    attributes: Record<string, unknown>;
    said: string | null;
    registry: string | null;
  };
  /**
   * The issuance as the agent last read it from keri-ts; `deadline` is until when the holder may
   * accept, while it is open.
   */
  exchange?: {
    state: string;
    phase?: string;
    needs?: string;
    reason?: string;
    deadline?: string;
  } | null;
  credential_operation?: string;
  status_url: string;
}

/** An issued credential as the issuer lists it. */
export interface IssuedCredential extends Omit<CredentialOperation, "state"> {
  state: CredentialOperation["state"] | "revoking";
  revocation: string | null;
  issued_at: string;
}

/**
 * Who a credential goes to, or a presentation is asked of: a holder root by any OOBI of it, from
 * any host, or by an AID the account's agent already resolved or this host serves. No tenant or
 * grant is involved; {@link discoverRecipient} finds the OOBI of a holder by email.
 */
export type Recipient = { oobi: string } | { aid: string };

/** A holder found by email: its root AID and the OOBI of that root. */
export interface DiscoveredRecipient {
  aid: string;
  oobi: string;
}

/**
 * Find the root and OOBI of the holder with `email`, in the issuer's own tenant or in `tenant`,
 * which must have granted the issuer's root (its manager's recipient grant). Without the grant the
 * answer is the one an unknown email gets: 404 `no_holder`. Issuing to the OOBI needs no grant.
 */
export function discoverRecipient(
  session: Session,
  by: { email: string; tenant?: string },
): Promise<DiscoveredRecipient> {
  return apiCall(session, "/v1/issuer/recipients/discover", by);
}

export interface IssueInput {
  schema: string;
  recipient: Recipient;
  attributes: Record<string, unknown>;
  /** The caller's UUID: the same id again answers the same issuance. */
  operationId?: string;
}

export interface PresentationResult {
  status: "verified" | "failed";
  reason: string | null;
  credential_state: "issued" | "revoked" | "unavailable" | "unknown";
  credential: string;
  issuer: string;
  schema: string;
  attributes: Record<string, unknown>;
  grant: string;
  /** The presented Grant's bytes, base64 CESR, for {@link verifyStored}. */
  presented: string;
  admit: string | null;
  admit_error: string | null;
}

/** A verifier's request as the verifier reads it. */
export interface VerifierRequest {
  request_id: string;
  holder: string;
  schema: string;
  state: "requested" | "awaiting_offer" | "awaiting_presentation" | "verified" | "failed";
  /** keri-ts's own phase of the workflow the verifier's agent last waited on, for display. */
  step?: string | null;
  apply?: string | null;
  /** Until when the holder may answer: the exchange's KRAM deadline, once the Apply is made. */
  deadline?: string | null;
  offer?: string | null;
  agree?: string | null;
  result?: PresentationResult | null;
  /** Why the request failed without a presentation; null otherwise. */
  reason?: string | null;
  status_url?: string;
}

export interface VerifyResult {
  status: "valid" | "revoked" | "unknown" | "invalid" | "unavailable";
  reason?: string;
}

export function issueCredential(session: Session, input: IssueInput): Promise<CredentialOperation> {
  const { operationId, ...rest } = input;
  return apiCall(session, "/v1/issuer/credentials", {
    ...rest,
    ...(operationId ? { operation_id: operationId } : {}),
  });
}

/** Poll every `everyMs` until `settled` holds; rejects when `timeoutMs` passes. */
async function pollUntil<T>(
  read: () => Promise<T>,
  settled: (value: T) => boolean,
  what: string,
  { timeoutMs = 180_000, everyMs = 1000 }: WaitOptions,
): Promise<T> {
  for (const deadline = Date.now() + timeoutMs;; await new Promise((r) => setTimeout(r, everyMs))) {
    const value = await read();
    if (settled(value)) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
  }
}

export interface WaitOptions {
  timeoutMs?: number;
  everyMs?: number;
}

/**
 * Wait for an issue or revoke operation to leave `pending`. Resolves with it when issued or
 * revoked; rejects with {@link OperationFailedError} carrying the reason when it failed.
 */
export async function waitForOperation(
  session: Session,
  operationId: string,
  options: WaitOptions = {},
): Promise<CredentialOperation> {
  const done = await pollUntil(
    () => apiCall<CredentialOperation>(session, `/v1/credential-operations/${operationId}`),
    (operation) => operation.state !== "pending",
    "the credential operation",
    options,
  );
  if (done.state === "failed") throw new OperationFailedError(done.reason ?? "no reason given");
  return done;
}

/**
 * Wait for a verifier request to reach a verdict. Resolves with it once the holder has presented
 * (`verified`, or `failed` with a `result.reason`); rejects with {@link OperationFailedError}
 * when the request itself failed, that is, no presentation came.
 */
export async function waitForPresentation(
  session: Session,
  requestId: string,
  options: WaitOptions = {},
): Promise<VerifierRequest> {
  const done = await pollUntil(
    () => readPresentation(session, requestId),
    (request) => request.state === "verified" || request.state === "failed",
    "the presentation",
    options,
  );
  if (done.state === "failed" && !done.result) {
    throw new OperationFailedError(done.reason ?? "no reason given");
  }
  return done;
}

export function revokeCredential(
  session: Session,
  operationId: string,
): Promise<CredentialOperation> {
  return apiCall(session, `/v1/issuer/credentials/${operationId}/revoke`, {});
}

export async function listIssued(session: Session): Promise<IssuedCredential[]> {
  return (await apiCall<{ credentials: IssuedCredential[] }>(session, "/v1/issuer/credentials"))
    .credentials;
}

export interface RequestInput {
  schema: string;
  /** The holder root: its AID, or as a {@link Recipient}. */
  holder: string | Recipient;
  /** The verifier's own id for the request, up to 128 URL-safe characters. */
  requestId: string;
}

export function requestPresentation(
  session: Session,
  input: RequestInput,
): Promise<VerifierRequest> {
  return apiCall(session, "/v1/verifier/requests", {
    schema: input.schema,
    holder: input.holder,
    request_id: input.requestId,
  });
}

export function readPresentation(session: Session, requestId: string): Promise<VerifierRequest> {
  return apiCall(session, `/v1/verifier/requests/${encodeURIComponent(requestId)}`);
}

/** Re-check presented bytes against the verifier's current state. */
export function verifyStored(session: Session, presented: string): Promise<VerifyResult> {
  return apiCall(session, "/v1/verifier/verify", { presented });
}
