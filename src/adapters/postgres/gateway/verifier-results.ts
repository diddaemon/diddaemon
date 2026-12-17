import type { VerifierResultStore } from "../../../core/ports/verifier-results.ts";
import type { Queryable } from "../queryable.ts";
import type { VerifierResult } from "../../../kernel/operations.ts";

/** The verifier_results table. */
export class PostgresVerifierResultStore implements VerifierResultStore {
  constructor(private readonly sql: Queryable) {}

  async get(account: string, requestId: string): Promise<{ credentialState: string } | undefined> {
    const [row] = await this.sql<{ credential_state: string }[]>`
      SELECT credential_state FROM verifier_results
      WHERE account_id=${account} AND request_id=${requestId}`;
    return row && { credentialState: row.credential_state };
  }

  async record(result: VerifierResult): Promise<void> {
    await this.sql`INSERT INTO verifier_results(account_id, request_id, status, reason,
      credential_state, credential, issuer, schema, attributes, grant_said, presented)
      VALUES(${result.account}, ${result.requestId}, ${result.status}, ${result.reason},
      ${result.credentialState}, ${result.credential}, ${result.issuer}, ${result.schema},
      ${this.sql.json(result.attributes as never)}, ${result.grant}, ${result.presented})
      ON CONFLICT DO NOTHING`;
  }
}
