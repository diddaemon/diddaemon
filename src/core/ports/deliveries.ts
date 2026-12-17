import type { RoleName } from "../public-urls.ts";
/** The roles that take requests from the gateway. */
export type DeliveryRole = RoleName;

/** A request the gateway owes a role. */
export interface NewDelivery {
  operation: string;
  role: DeliveryRole;
  /** The request body (4.8: `{operation, kind, tenant, account, deadline, payload}`). */
  body: unknown;
  /** The earliest the first send may start. */
  notBefore: Date;
}

/** A delivery as the gateway keeps it. */
export interface Delivery extends NewDelivery {
  /** Written order. */
  seq: number;
  attempts: number;
  lastError: string | null;
}

/** What reads see of the deliveries outbox. */
export interface DeliveryReads {
  /** The deliveries whose `notBefore` has passed at `now`, earliest first, at most `limit`. */
  due(now: Date, limit: number): Promise<Delivery[]>;
  /** Every delivery `operation` still owes. */
  of(operation: string): Promise<Delivery[]>;
}

/**
 * The gateway's outbox of requests to roles: a row is written in the Unit of Work that opens its
 * operation, survives every failed send, and goes when the role answers 2xx or the operation ends.
 */
export interface DeliveryStore extends DeliveryReads {
  /** Write `delivery`. False, writing nothing, when the operation already owes that role one. */
  enqueue(delivery: NewDelivery): Promise<boolean>;
  /**
   * Record a failed send: one more attempt, `error` kept, and no new send before `notBefore`,
   * which puts the row behind the due ones. False when the row is gone.
   */
  failed(operation: string, role: DeliveryRole, error: string, notBefore: Date): Promise<boolean>;
  /** Delete the delivery a role accepted. False when it is gone. */
  delivered(operation: string, role: DeliveryRole): Promise<boolean>;
  /** Delete every delivery of an operation that ended; how many went. */
  dropFor(operation: string): Promise<number>;
}
