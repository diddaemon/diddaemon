import type { AccountProfile } from "../account-profile.ts";
import { ProfileRefused, RegistrationRejected } from "../core/errors.ts";
import type { PublicEdge } from "../core/ports/accounts.ts";
import type { Clock } from "../core/ports/clock.ts";
import type { SignupProof } from "../core/ports/proofs.ts";
import type { EmailOutbox } from "../email/outbox.ts";
import { type EnrollPayload } from "../kernel/operations.ts";
import { checkTenantProfile } from "../tenancy/profiles.ts";
import { signupProfile } from "../tenancy/signup-grants.ts";
import { newProofToken, PROOF_LIFETIME_MS } from "../recovery/proof.ts";
import { registrationDigest } from "./proof.ts";
import { openOperation } from "../core/app/open-operation.ts";
import type { Stores } from "../core/ports/gateway-stores.ts";

/** Whether a sign-up proof was asked for by this operation, as this edge, in this tenant. */
const provesSignup = (
  proof: SignupProof | undefined,
  tenant: string,
  edgeAid: string,
  operationId: string,
): proof is SignupProof =>
  proof !== undefined && proof.tenant === tenant && proof.edge.aid === edgeAid &&
  proof.operationId === operationId;

/** Whether an earlier sign-up request of `operationId` asked for the same email as this one. */
const sameSignup = (prior: SignupProof, tenant: string, email: string, edge: PublicEdge) =>
  prior.tenant === tenant && prior.email === email &&
  prior.edge.inceptionBase64 === edge.inceptionBase64;

/** One-time email proof for a signup request. A verified proof creates the account. */
export class Registrations {
  constructor(private readonly emails: EmailOutbox, private readonly clock: Clock) {}
  /**
   * In the caller's Unit of Work, issue a sign-up's expiring email proof in the tenant for the
   * edge `edge`, and record the email that carries it. Nothing is stored when the email already
   * has an account in the tenant, unless its enrollment failed: then this is a retry and gets a
   * proof like any sign-up. Repeating the operation is a no-op; reusing its reference with
   * other values is refused.
   */
  async request(
    stores: Stores,
    tenant: string,
    email: string,
    edge: PublicEdge,
    operationId: string,
  ): Promise<void> {
    const prior = await stores.proofs.signupOf(operationId);
    if (prior) {
      if (!sameSignup(prior, tenant, email, edge)) {
        throw new RegistrationRejected("operation_conflict");
      }
      return;
    }
    const held = await stores.accounts.enrollmentOf(tenant, email);
    if (held && held.enrollment !== "failed") return;
    const id = crypto.randomUUID(), expires = this.clock.now().getTime() + PROOF_LIFETIME_MS;
    const token = newProofToken();
    const digest = registrationDigest(token);
    await stores.proofs.issueSignup({
      id,
      operationId,
      tenant,
      email,
      digest,
      expiresAt: expires,
      edge,
    });
    await this.emails.recordSignup(stores, { registration: id, tenant, email }, digest, expires, {
      token,
      operationId,
    });
  }
  /**
   * In the caller's Unit of Work, check that the emailed token belongs to this signup operation,
   * edge and tenant and has not expired, and that neither the email (in the tenant) nor the edge
   * key (on the host) is already enrolled; then create the pending account with the profile its
   * tenant's signup grant for the email gives (or the default), its pending edge association,
   * consume the proof and write the enroll operation the kernel roles advance, due by the proof's
   * expiry. Repeating the accepted verification returns the same account.
   */
  async enroll(
    stores: Stores,
    tenant: string,
    token: string,
    edgeAid: string,
    operationId: string,
  ): Promise<string> {
    const r = await stores.proofs.claimSignup(registrationDigest(token));
    if (!provesSignup(r, tenant, edgeAid, operationId)) {
      throw new RegistrationRejected("proof_mismatch");
    }
    if (r.usedOperation) return this.#acceptedAccount(stores, r);
    if (r.expiresAt <= this.clock.now().getTime()) throw new RegistrationRejected("proof_expired");
    const accountId = await openEnrollment(stores, {
      tenant: r.tenant,
      email: r.email,
      profile: await signupProfile(stores.tenants, r.tenant, r.email),
      edge: r.edge,
      // The sign-up is over when its email proof expires: an enrollment whose lead has not
      // delivered the root's inception by then fails (src/kernel/README.md, Failure).
      deadline: new Date(r.expiresAt),
    }).catch((error) => {
      throw grantRefused(error);
    });
    await stores.proofs.useSignup(r.id, operationId, accountId);
    return accountId;
  }

  /**
   * The account an accepted verification made, for its repeat. A later sign-up of the email may
   * have released that account (its enrollment failed): the repeat then proves nothing, and the
   * email's new account is not its to return.
   */
  async #acceptedAccount(stores: Stores, used: SignupProof): Promise<string> {
    const holder = await stores.accounts.byEmail(used.tenant, used.email);
    if (holder?.account_id !== used.account) throw new RegistrationRejected("proof_mismatch");
    return used.account!;
  }
}

/**
 * A sign-up's profile is its tenant's grant, not anything the client sent: when the tenant can no
 * longer store it, the refusal is the grant's (`signup_grant_refused`, a conflict), not the
 * client's.
 */
function grantRefused(error: unknown): unknown {
  const fromGrant = error instanceof ProfileRefused && error.code === "invalid_profile";
  return fromGrant ? new ProfileRefused(error.message, "signup_grant_refused") : error;
}

/**
 * One account to enroll in a tenant: its email, its profile, its first edge, and when enrollment
 * gives up.
 */
export interface Enrollment {
  tenant: string;
  email: string;
  profile: AccountProfile;
  edge: PublicEdge;
  deadline: Date;
  /** The enroll operation's id; the tenant manager's operation id, or a new one. */
  id?: string;
}

/**
 * In the caller's Unit of Work, refuse when the email already has an account in the tenant, the
 * edge key is enrolled on the host, or the tenant may not store `profile` (`checkTenantProfile`,
 * which throws `ProfileRefused`); otherwise create the pending account with `profile`, which is the
 * one place an account gets its profile, its profile row and pending edge association, and the
 * enroll operation the kernel roles advance. An account of the email whose enrollment failed is
 * released first, for sign-up and manager alike: its profile and never-activated edge association
 * are deleted, so the email and edge key may enroll again as a new account; what the failed run
 * left (its pending account, its operation and its agents) stays unused (src/kernel/README.md,
 * Failure). An open or done enrollment is never released.
 */
export async function openEnrollment(stores: Stores, enrollment: Enrollment): Promise<string> {
  const { tenant, email, edge, deadline } = enrollment;
  const taken = await stores.accounts.lockEmail(tenant, email);
  if (taken?.enrollment === "failed") {
    await stores.accounts.releaseEnrollment(taken.account);
  } else if (taken?.enrollment && taken.enrollment !== "done") {
    throw new RegistrationRejected("enrolling");
  } else if (taken) {
    throw new RegistrationRejected("account_exists");
  }
  if (await stores.accounts.keyHolder(edge.keyFingerprint)) {
    throw new RegistrationRejected("edge_taken");
  }
  const profile = await checkTenantProfile(stores, tenant, email, enrollment.profile);
  const accountId = crypto.randomUUID();
  const payload: EnrollPayload = { edge_aid: edge.aid, edge: edge.inceptionBase64 };
  await stores.accounts.create({ id: accountId, tenant, email, profile, edge });
  await openOperation(stores, {
    id: enrollment.id,
    kind: "enroll",
    account: accountId,
    payload,
    deadline,
  });
  return accountId;
}
