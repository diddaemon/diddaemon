import type {
  ClaimedRecovery,
  ProofStore,
  RecoveryProof,
  SignupProof,
} from "../../../src/core/ports/proofs.ts";
import type { MemoryState } from "./state.ts";

/** The emailed proofs. The engine has one writer, so a claim is exclusive by construction. */
export class MemoryProofStore implements ProofStore {
  constructor(private readonly state: MemoryState) {}

  signupOf(operationId: string): Promise<SignupProof | undefined> {
    const proof = this.state.signupProofs.find((p) => p.operationId === operationId);
    return Promise.resolve(proof && structuredClone(proof));
  }

  issueSignup(proof: Omit<SignupProof, "usedOperation" | "account">): Promise<void> {
    const taken = this.state.signupProofs.some((p) =>
      p.id === proof.id || p.operationId === proof.operationId || p.digest === proof.digest
    );
    if (taken || !this.state.tenants.has(proof.tenant)) {
      return Promise.reject(new Error("signup proof refused"));
    }
    this.state.signupProofs.push({ ...structuredClone(proof), usedOperation: null, account: null });
    return Promise.resolve();
  }

  claimSignup(digest: string): Promise<SignupProof | undefined> {
    const proof = this.state.signupProofs.find((p) => p.digest === digest);
    return Promise.resolve(proof && structuredClone(proof));
  }

  useSignup(id: string, operationId: string, account: string): Promise<void> {
    const proof = this.state.signupProofs.find((p) => p.id === id);
    if (proof) Object.assign(proof, { usedOperation: operationId, account });
    return Promise.resolve();
  }

  recoveryRequested(operationId: string): Promise<boolean> {
    return Promise.resolve(this.state.recoveryProofs.some((p) => p.operationId === operationId));
  }

  issueRecovery(proof: Omit<RecoveryProof, "rotation">): Promise<void> {
    const taken = this.state.recoveryProofs.some((p) =>
      p.digest === proof.digest || p.operationId === proof.operationId
    );
    if (taken || !this.state.accounts.has(proof.account)) {
      return Promise.reject(new Error("recovery proof refused"));
    }
    this.state.recoveryProofs.push({ ...structuredClone(proof), rotation: null });
    return Promise.resolve();
  }

  claimRecovery(digest: string): Promise<ClaimedRecovery | undefined> {
    const proof = this.state.recoveryProofs.find((p) => p.digest === digest);
    const account = proof && this.state.accounts.get(proof.account);
    return Promise.resolve(account && { ...structuredClone(proof), tenant: account.tenant });
  }

  useRecovery(digest: string, rotation: string): Promise<void> {
    const proof = this.state.recoveryProofs.find((p) => p.digest === digest);
    if (proof) proof.rotation = rotation;
    return Promise.resolve();
  }
}
