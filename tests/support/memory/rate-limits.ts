import type { RateLimitStore } from "../../../src/core/ports/rate-limits.ts";
import type { MemoryState } from "./state.ts";

export class MemoryRateLimitStore implements RateLimitStore {
  constructor(private readonly state: MemoryState) {}

  hit(minute: number, key: string): Promise<number> {
    const counts = this.state.rateLimits.get(minute) ?? new Map<string, number>();
    const attempts = (counts.get(key) ?? 0) + 1;
    counts.set(key, attempts);
    this.state.rateLimits.set(minute, counts);
    return Promise.resolve(attempts);
  }

  prune(minute: number): Promise<number> {
    let pruned = 0;
    for (const [held, counts] of [...this.state.rateLimits]) {
      if (held >= minute) continue;
      pruned += counts.size;
      this.state.rateLimits.delete(held);
    }
    return Promise.resolve(pruned);
  }
}
