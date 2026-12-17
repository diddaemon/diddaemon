import type { DecisionStore } from "../../../src/core/ports/decisions.ts";
import type { Decision } from "../../../src/kernel/operations.ts";
import type { RoleMemoryState } from "./state.ts";

/** The decisions of a role's requests over the memory engine. */
export class MemoryDecisionStore implements DecisionStore {
  constructor(private readonly state: RoleMemoryState) {}

  get(operation: string): Promise<Decision | undefined> {
    return Promise.resolve(structuredClone(this.state.decisions.get(operation)));
  }

  put(operation: string, _account: string, decision: Decision): Promise<void> {
    if (!this.state.decisions.has(operation)) {
      this.state.decisions.set(operation, structuredClone(decision));
    }
    return Promise.resolve();
  }

  drop(operation: string): Promise<void> {
    this.state.decisions.delete(operation);
    return Promise.resolve();
  }
}
