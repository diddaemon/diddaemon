import type { VerifyResult } from "../../kernel/operations.ts";

/**
 * Where the core asks an account's own ServiceAgent to re-check presented bytes: one synchronous
 * read on the agent role, outside the KERI prefixes a gateway forwards. The adapter answers the
 * agent's result, or throws when the agent did not answer it in time.
 */
export interface AgentVerifier {
  verify(tenant: string, account: string, presented: string): Promise<VerifyResult>;
}
