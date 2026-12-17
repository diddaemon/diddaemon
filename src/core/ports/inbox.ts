import type { OperationKind } from "../../kernel/operations.ts";

/** A request as a role is handed it: the gateway's dispatch, before it has a place in line. */
export interface NewInboxItem {
  /** The operation's id: the key, so a request delivered twice is one item. */
  operation: string;
  kind: OperationKind;
  account: string;
  tenant: string;
  payload: unknown;
  /** The gateway's deadline for the operation; the role checks it on its own clock. */
  deadline: Date;
}

/** An accepted request. */
export interface InboxItem extends NewInboxItem {
  /**
   * Accept order: the FIFO a role reads its open items in. It orders items among themselves and
   * is not a cursor over commit order: two accepts in flight at once may commit in either order.
   */
  seq: number;
  /** When the item ended, or null while it is open. An ended item is a tombstone until pruned. */
  endedAt: Date | null;
}

/** What reads see of a role's inbox. */
export interface InboxReads {
  /** One item, open or ended, by its operation id. */
  get(operation: string): Promise<InboxItem | undefined>;
  /** The open items, oldest first. */
  open(): Promise<InboxItem[]>;
  /** The open items of one account, oldest first. */
  openFor(account: string): Promise<InboxItem[]>;
}

/**
 * A role's durable FIFO of the requests it accepted. It has no phase, stage, state or queue
 * column: an item stays until its outcome, and a stage re-derives where it is from its keystore.
 */
export interface InboxStore extends InboxReads {
  /**
   * Put `item` last in line. False, writing nothing, when the operation is already there: open,
   * or ended and not yet pruned.
   */
  accept(item: NewInboxItem): Promise<boolean>;
  /**
   * End the open item of `operation` at `at`, leaving its tombstone. False, writing nothing, when
   * there is no open item. Called in the Unit of Work that writes the outcome report.
   */
  end(operation: string, at: Date): Promise<boolean>;
  /** Delete the tombstones that ended before `before`; how many went. */
  prune(before: Date): Promise<number>;
}
