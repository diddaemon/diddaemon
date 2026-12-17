import type { InboxItem, InboxStore, NewInboxItem } from "../../../src/core/ports/inbox.ts";
import type { RoleMemoryState } from "./state.ts";

/** The inbox over the memory engine's state. */
export class MemoryInboxStore implements InboxStore {
  constructor(private readonly state: RoleMemoryState) {}

  // The methods are async to honor the port, as every memory store is.
  accept(item: NewInboxItem): Promise<boolean> {
    if (this.state.inbox.some((held) => held.operation === item.operation)) {
      return Promise.resolve(false);
    }
    const seq = this.state.inboxSeq++;
    this.state.inbox.push({ ...item, seq, endedAt: null });
    return Promise.resolve(true);
  }

  get(operation: string): Promise<InboxItem | undefined> {
    return Promise.resolve(this.state.inbox.find((item) => item.operation === operation));
  }

  open(): Promise<InboxItem[]> {
    return Promise.resolve(this.#open());
  }

  openFor(account: string): Promise<InboxItem[]> {
    return Promise.resolve(this.#open().filter((item) => item.account === account));
  }

  end(operation: string, at: Date): Promise<boolean> {
    const item = this.state.inbox.find((held) => held.operation === operation);
    if (!item || item.endedAt) return Promise.resolve(false);
    item.endedAt = at;
    return Promise.resolve(true);
  }

  prune(before: Date): Promise<number> {
    const kept = this.state.inbox.filter((item) => !item.endedAt || item.endedAt >= before);
    const pruned = this.state.inbox.length - kept.length;
    this.state.inbox = kept;
    return Promise.resolve(pruned);
  }

  #open(): InboxItem[] {
    return this.state.inbox.filter((item) => !item.endedAt);
  }
}
