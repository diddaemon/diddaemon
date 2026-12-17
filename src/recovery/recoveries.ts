import { RecoveryRejected } from "../core/errors.ts";
import type { EmailOutbox } from "../email/outbox.ts";
import type { PublicEdge } from "../core/ports/accounts.ts";
import type { Clock } from "../core/ports/clock.ts";
import type { ClaimedRecovery } from "../core/ports/proofs.ts";
import type { Tenant } from "../core/ports/tenants.ts";
import { newProofToken, PROOF_LIFETIME_MS, recoveryProofDigest } from "./proof.ts";
import { openRotation } from "../core/app/open-rotation.ts";
import type { Stores } from "../core/ports/gateway-stores.ts";

/** Whether a recovery proof was asked for by this operation, as this edge, in this tenant. */
const provesRecovery = (
  proof: ClaimedRecovery | undefined,
  tenant: string,
  edgeAid: string,
  operationId: string,
): proof is ClaimedRecovery =>
  proof !== undefined && proof.tenant === tenant && proof.edge.aid === edgeAid &&
  proof.operationId === operationId;

/**
 * Recovery after a forgotten password: an emailed proof, confirmed as the new edge that asked for
 * it, opens a rotation of the account's root to that edge. The gateway checks the proof; custody
 * checks only the event. Each method works in the caller's Unit of Work, so a proof or rotation
 * and the email that tells of it commit together.
 */
export class Recoveries {
  constructor(private readonly emails: EmailOutbox, private readonly clock: Clock) {}

  /** The clock's time in milliseconds, as proof expiries are stored. */
  #now(): number {
    return this.clock.now().getTime();
  }

  /**
   * Issue a recovery email proof for the account `email` names in the tenant, asked for by the
   * new edge `edge`, and record the email that carries it. Nothing is stored, and nothing is said,
   * when the email has no ready account there: the caller answers the same either way. Repeating
   * the operation is a no-op.
   */
  async request(
    stores: Stores,
    tenant: string,
    email: string,
    edge: PublicEdge,
    operationId: string,
  ): Promise<void> {
    // A repeat sends nothing more, and a reused reference with other values is ignored as
    // silently: refusing it would say the first email has an account.
    if (await stores.proofs.recoveryRequested(operationId)) return;
    const account = await stores.accounts.byEmail(tenant, email);
    if (account?.status !== "ready") return;
    const token = newProofToken(), digest = recoveryProofDigest(token);
    const expires = this.#now() + PROOF_LIFETIME_MS;
    await stores.proofs.issueRecovery({
      digest,
      operationId,
      account: account.account_id,
      email,
      edge: { aid: edge.aid, inceptionBase64: edge.inceptionBase64 },
      expiresAt: expires,
    });
    await this.emails.recordRecovery(stores, account, digest, expires, { token, operationId });
  }

  /**
   * Check that the emailed token is this operation's proof, asked for by this edge for an account
   * of this tenant, unexpired and unused; then open the rotation (bounded by the proof's expiry)
   * and mark the proof used by it. Confirming the used proof again for the same operation and edge
   * returns the same rotation. `openRotation`'s refusals (`RotationRefused`) leave the proof unused.
   */
  async confirm(
    stores: Stores,
    tenant: string,
    token: string,
    edgeAid: string,
    operationId: string,
  ): Promise<string> {
    const proof = await stores.proofs.claimRecovery(recoveryProofDigest(token));
    if (!provesRecovery(proof, tenant, edgeAid, operationId)) {
      throw new RecoveryRejected("proof_mismatch");
    }
    if (proof.rotation) return proof.rotation;
    if (proof.expiresAt <= this.#now()) throw new RecoveryRejected("proof_expired");
    const rotation = await openRotation(stores, proof.account, proof.edge.inceptionBase64, {
      id: operationId,
      deadline: new Date(proof.expiresAt),
    });
    await stores.proofs.useRecovery(proof.digest, rotation);
    return rotation;
  }

  /**
   * Open the rotation of a ready account's root that the account's current edge signed for (a
   * password change), bounded by the lifetime of a proof, and record the owner's notice, once per
   * operation. The same operation and edge again answers the same.
   */
  async changePassword(
    stores: Stores,
    account: string,
    edge: string,
    operationId: string,
  ): Promise<void> {
    await openRotation(stores, account, edge, {
      id: operationId,
      deadline: new Date(this.#now() + PROOF_LIFETIME_MS),
    });
    const owner = await stores.accounts.byId(account);
    await this.emails.recordPasswordNotice(stores, owner!, operationId);
  }

  /**
   * Open the rotation of the root of the tenant's ready account of `email` to `edge`, which the
   * tenant's manager signed for, and record the notice to the account's owner, once per
   * operation. False when the tenant has no ready account of the email.
   */
  async startManagerRotation(
    stores: Stores,
    manager: Pick<Tenant, "name" | "title">,
    email: string,
    edge: Pick<PublicEdge, "inceptionBase64">,
    operationId: string,
  ): Promise<boolean> {
    const account = await stores.accounts.byEmail(manager.name, email);
    if (account?.status !== "ready") return false;
    await openRotation(stores, account.account_id, edge.inceptionBase64, {
      id: operationId,
      deadline: new Date(this.#now() + PROOF_LIFETIME_MS),
    });
    await this.emails.recordManagerRotationNotice(
      stores,
      account,
      operationId,
      manager.title,
    );
    return true;
  }
}
