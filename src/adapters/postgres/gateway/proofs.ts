import type {
  ClaimedRecovery,
  ProofStore,
  RecoveryProof,
  SignupProof,
} from "../../../core/ports/proofs.ts";
import type { Queryable } from "../queryable.ts";

/** A `signup_requests` row. */
interface SignupRow {
  id: string;
  operation_id: string;
  tenant: string;
  email: string;
  token_digest: string;
  expires_at: string;
  used_operation: string | null;
  account_id: string | null;
  edge_aid: string;
  edge_key: string;
  edge_fingerprint: string;
  edge_inception: string;
}

/** A `recovery_proofs` row, with its account's tenant. */
interface RecoveryRow {
  digest: string;
  operation_id: string;
  account_id: string;
  email: string;
  edge_aid: string;
  edge_inception: string;
  expires_at: string;
  rotation: string | null;
  tenant: string;
}

const signupProof = (row: SignupRow): SignupProof => ({
  id: row.id,
  operationId: row.operation_id,
  tenant: row.tenant,
  email: row.email,
  digest: row.token_digest,
  expiresAt: Number(row.expires_at),
  edge: {
    aid: row.edge_aid,
    key: row.edge_key,
    keyFingerprint: row.edge_fingerprint,
    inceptionBase64: row.edge_inception,
  },
  usedOperation: row.used_operation,
  account: row.account_id,
});

const claimedRecovery = (row: RecoveryRow): ClaimedRecovery => ({
  digest: row.digest,
  operationId: row.operation_id,
  account: row.account_id,
  email: row.email,
  edge: { aid: row.edge_aid, inceptionBase64: row.edge_inception },
  expiresAt: Number(row.expires_at),
  rotation: row.rotation,
  tenant: row.tenant,
});

/** The signup_requests and recovery_proofs tables; a claim is a row lock. */
export class PostgresProofStore implements ProofStore {
  constructor(private readonly sql: Queryable) {}

  async signupOf(operationId: string): Promise<SignupProof | undefined> {
    const [row] = await this.sql<SignupRow[]>`SELECT * FROM signup_requests
      WHERE operation_id=${operationId}`;
    return row && signupProof(row);
  }

  async issueSignup(proof: Omit<SignupProof, "usedOperation" | "account">): Promise<void> {
    const { edge } = proof;
    await this.sql`INSERT INTO signup_requests(id,operation_id,tenant,email,token_digest,expires_at,
      edge_aid,edge_key,edge_fingerprint,edge_inception)
      VALUES(${proof.id},${proof.operationId},${proof.tenant},${proof.email},${proof.digest},
      ${proof.expiresAt},${edge.aid},${edge.key},${edge.keyFingerprint},${edge.inceptionBase64})`;
  }

  async claimSignup(digest: string): Promise<SignupProof | undefined> {
    const [row] = await this.sql<SignupRow[]>`SELECT * FROM signup_requests
      WHERE token_digest=${digest} FOR UPDATE`;
    return row && signupProof(row);
  }

  async useSignup(id: string, operationId: string, account: string): Promise<void> {
    await this.sql`UPDATE signup_requests SET used_operation=${operationId},account_id=${account}
      WHERE id=${id}`;
  }

  async recoveryRequested(operationId: string): Promise<boolean> {
    const [row] = await this.sql`SELECT 1 FROM recovery_proofs WHERE operation_id=${operationId}`;
    return !!row;
  }

  async issueRecovery(proof: Omit<RecoveryProof, "rotation">): Promise<void> {
    await this.sql`INSERT INTO recovery_proofs(digest,operation_id,account_id,email,edge_aid,
      edge_inception,expires_at) VALUES(${proof.digest},${proof.operationId},${proof.account},
      ${proof.email},${proof.edge.aid},${proof.edge.inceptionBase64},${proof.expiresAt})`;
  }

  async claimRecovery(digest: string): Promise<ClaimedRecovery | undefined> {
    const [row] = await this.sql<RecoveryRow[]>`SELECT r.*,a.tenant FROM recovery_proofs r
      JOIN accounts a USING(account_id) WHERE r.digest=${digest} FOR UPDATE OF r`;
    return row && claimedRecovery(row);
  }

  async useRecovery(digest: string, rotation: string): Promise<void> {
    await this.sql`UPDATE recovery_proofs SET rotation=${rotation} WHERE digest=${digest}`;
  }
}
