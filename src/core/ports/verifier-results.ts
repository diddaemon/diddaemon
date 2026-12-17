import type { VerifierResult } from "../../kernel/operations.ts";
/** What a read view reaches of a verifier's recorded answers. */
export interface VerifierResultReads {
  /** The state of the credential the verifier recorded for its request, if it recorded one. */
  get(account: string, requestId: string): Promise<{ credentialState: string } | undefined>;
}

/** What a verifier recorded for its presentation requests (`verifier_results`). */
export interface VerifierResultStore extends VerifierResultReads {
  /** Record a verifier's answer once; a second record of the same request is ignored. */
  record(result: VerifierResult): Promise<void>;
}
