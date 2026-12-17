import type { PublicEdge } from "./accounts.ts";

/** A sign-up's emailed proof: the edge that asked, its tenant and email, and its use. */
export interface SignupProof {
  id: string;
  /** The sign-up request's operation. */
  operationId: string;
  tenant: string;
  email: string;
  /** The digest of the emailed token (`registrationDigest`). */
  digest: string;
  /** Epoch milliseconds. */
  expiresAt: number;
  edge: PublicEdge;
  /** The verification that used the proof; null while unused. */
  usedOperation: string | null;
  /** The account the verification created; null while unused. */
  account: string | null;
}

/** A recovery's emailed proof: the account, the new edge that asked, and the rotation it opened. */
export interface RecoveryProof {
  /** The digest of the emailed token (`recoveryProofDigest`). */
  digest: string;
  /** The recovery request's operation. */
  operationId: string;
  account: string;
  email: string;
  edge: Pick<PublicEdge, "aid" | "inceptionBase64">;
  /** Epoch milliseconds. */
  expiresAt: number;
  /** The rotation a confirmation opened; null while unused. */
  rotation: string | null;
}

/** A recovery proof as a confirmation claims it, with the tenant of its account. */
export interface ClaimedRecovery extends RecoveryProof {
  tenant: string;
}

/**
 * The emailed proofs of sign-up and recovery. A proof is issued in the Unit of Work that records
 * its email, and used at most once: a claim holds it until the claiming Unit of Work ends.
 */
export interface ProofStore {
  /** The sign-up proof `operationId` requested, if any. */
  signupOf(operationId: string): Promise<SignupProof | undefined>;
  /** Store a new, unused sign-up proof. */
  issueSignup(proof: Omit<SignupProof, "usedOperation" | "account">): Promise<void>;
  /** The sign-up proof of `digest`, held exclusively until this Unit of Work ends. */
  claimSignup(digest: string): Promise<SignupProof | undefined>;
  /** Mark the sign-up proof `id` used by the verification `operationId`, which made `account`. */
  useSignup(id: string, operationId: string, account: string): Promise<void>;

  /** Whether a recovery proof was issued for `operationId`. */
  recoveryRequested(operationId: string): Promise<boolean>;
  /** Store a new, unused recovery proof. */
  issueRecovery(proof: Omit<RecoveryProof, "rotation">): Promise<void>;
  /** The recovery proof of `digest`, held exclusively until this Unit of Work ends. */
  claimRecovery(digest: string): Promise<ClaimedRecovery | undefined>;
  /** Mark the recovery proof of `digest` used by `rotation`. */
  useRecovery(digest: string, rotation: string): Promise<void>;
}
