import type { Decision } from "../../kernel/operations.ts";

/** What a read view reaches of the decisions a role's requests made. */
export interface DecisionReads {
  /** The decision of the request `operation`, if it made one. */
  get(operation: string): Promise<Decision | undefined>;
}

/**
 * The verifier's decisions on its requests in the role's own store: the whole result,
 * the Grant's bytes the Admit needs among it, kept until the request ends. A report carries only a
 * summary, because a report that cannot be sent would hold the rest behind it. Written in the
 * Unit of Work that records the decision, so a restart never decides a presentation twice.
 */
export interface DecisionStore extends DecisionReads {
  /** Keep the decision of `operation`; a second one for the same operation is ignored. */
  put(operation: string, account: string, decision: Decision): Promise<void>;
  /** Forget the decision of `operation`, once the request has ended. */
  drop(operation: string): Promise<void>;
}
