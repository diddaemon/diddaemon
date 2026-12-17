import type { BillingLinkEnvelope } from "../../billing/sealed-link.ts";
import type { SubscriptionState } from "../../billing/entitlements.ts";
import type { Operation } from "effection";

/** A verified provider notification: it names what to fetch and never carries state. */
export interface BillingNotice {
  eventId: string;
  customerId: string;
  subscriptionId: string;
}

/** An account's immutable provider customer and the price it was created for. */
export interface CustomerBinding {
  account_id: string;
  customer_id: string;
  price_id: string;
}

/** A durable checkout intent, as stored. Times are epoch milliseconds. */
export interface CheckoutRow {
  operation_id: string;
  account_id: string;
  price_id: string;
  customer_request_id: string;
  checkout_request_id: string;
  state: "queued" | "ready" | "expired" | "needs_review";
  created_at: string;
  session_id: string | null;
  envelope: BillingLinkEnvelope | null;
  expires_at: string | null;
}

/** A checkout whose provider session is awaiting reconciliation, with its customer. */
export interface ReconciliationRow {
  operation_id: string;
  account_id: string;
  session_id: string;
  customer_id: string;
  reconciled_at: string | null;
  reconciliation_after: string;
}

/** A durable portal intent, as stored. Times are epoch milliseconds. */
export interface PortalRow {
  operation_id: string;
  account_id: string;
  customer_id: string;
  provider_request_id: string;
  state: "queued" | "ready" | "expired";
  expires_at: string;
  envelope: BillingLinkEnvelope | null;
}

/** A received notification, as stored. */
export interface BillingEventRow {
  event_id: string;
  customer_id: string;
  subscription_id: string;
  complete: boolean;
}

/** The ledger's next due work: a notification, or a quiet subscription's refresh (no event). */
export interface LedgerWork {
  event_id: string | null;
  customer_id: string;
  subscription_id: string;
}

/** A recorded subscription state and when it was fetched. */
export interface SubscriptionCheck {
  state: SubscriptionState;
  checked_at: string;
}

/** A new checkout intent; the request identities are the provider idempotency keys. */
export interface QueuedCheckout {
  operationId: string;
  accountId: string;
  priceId: string;
  customerRequestId: string;
  checkoutRequestId: string;
  createdAt: number;
}

/** A new portal intent, replayable until `expiresAt`. */
export interface QueuedPortal {
  operationId: string;
  accountId: string;
  customerId: string;
  providerRequestId: string;
  createdAt: number;
  expiresAt: number;
}

/** What reads see of billing. Every time is a value the caller takes from its `Clock`. */
export interface BillingReads {
  /** Whether `account` exists and is ready. */
  authorized(account: string): Promise<boolean>;
  /** The customer bound to `account`, or undefined. */
  customer(account: string): Promise<CustomerBinding | undefined>;
  /** The customer whose provider id is `customerId`, or undefined. */
  customerById(customerId: string): Promise<CustomerBinding | undefined>;
  /** The subscription states of `customerId` checked in `(after, until]`. */
  checkedWithin(customerId: string, after: number, until: number): Promise<SubscriptionCheck[]>;
  /** The account's active checkout, else its newest one. */
  latestCheckout(account: string): Promise<CheckoutRow | undefined>;
  /** The account's newest portal. */
  latestPortal(account: string): Promise<PortalRow | undefined>;
  /** The checkout `operationId`, or undefined. */
  checkout(operationId: string): Promise<CheckoutRow | undefined>;
  /** The portal `operationId`, or undefined. */
  portal(operationId: string): Promise<PortalRow | undefined>;
  /** The notification `eventId`, or undefined. */
  event(eventId: string): Promise<BillingEventRow | undefined>;

  // The work queues, oldest due first.
  /** The oldest queued checkout due at `now`. */
  nextCheckout(now: number): Promise<CheckoutRow | undefined>;
  /** The oldest ready or expired provider session due for reconciliation at `now`. */
  nextReconciliation(now: number): Promise<ReconciliationRow | undefined>;
  /** The oldest queued portal due at `now`. */
  nextPortal(now: number): Promise<PortalRow | undefined>;
  /** The oldest due notification or subscription refresh at `now`. */
  nextLedgerWork(now: number): Promise<LedgerWork | undefined>;
}

/**
 * The billing tables (billing_customers, billing_events, billing_subscriptions,
 * billing_checkouts, billing_portals), and the account row billing admission serializes on.
 */
export interface BillingStore extends BillingReads {
  /**
   * Lock the account row until the Unit of Work ends: checkout and portal admission of one account
   * run one at a time. Whether there is such an account.
   */
  lockAccount(account: string): Promise<boolean>;

  // Checkout admission.
  /** Whether the account has a subscription that is not canceled or expired. */
  hasLiveSubscription(account: string): Promise<boolean>;
  /** Expire the account's ready checkouts whose link expired at `now`. */
  expireCheckouts(account: string, now: number): Promise<void>;
  /** Whether the account has a queued, ready or needs-review checkout. */
  hasActiveCheckout(account: string): Promise<boolean>;
  /**
   * Whether a provider session of the account is not yet reconciled (or its reconciliation's
   * notice is still pending), or the account has a live subscription.
   */
  hasUnresolvedCheckout(account: string): Promise<boolean>;
  queueCheckout(checkout: QueuedCheckout): Promise<void>;

  // Checkout work.
  /** Hold a queued checkout back until `retryAfter`. */
  deferCheckout(operationId: string, retryAfter: number): Promise<void>;
  markForReview(operationId: string): Promise<void>;
  /** Bind `account` to `customerId` unless it is bound already; the first binding stays. */
  bindCustomer(account: string, customerId: string, priceId: string): Promise<void>;
  /** Publish a queued checkout's sealed link. */
  publishCheckout(
    operationId: string,
    session: { sessionId: string; envelope: BillingLinkEnvelope; expiresAt: number },
  ): Promise<void>;

  // Checkout reconciliation.
  reconciliation(operationId: string): Promise<ReconciliationRow | undefined>;
  /**
   * Record the provider's checkout `status`: poll again after `after`; `reconciledAt` ends
   * polling (null keeps it); an expired session expires the checkout.
   */
  recordReconciliation(
    operationId: string,
    status: string,
    after: number,
    reconciledAt: number | null,
  ): Promise<void>;
  /** Hold an unreconciled checkout back until `after`. */
  deferReconciliation(operationId: string, after: number): Promise<void>;

  // Portal admission and work.
  /** Expire the account's queued or ready portals that expired at `now`. */
  expirePortals(account: string, now: number): Promise<void>;
  /** The account's queued or ready portal, or undefined. */
  activePortal(account: string): Promise<PortalRow | undefined>;
  queuePortal(portal: QueuedPortal): Promise<PortalRow>;
  /** Hold a queued portal back until `retryAfter`. */
  deferPortal(operationId: string, retryAfter: number): Promise<void>;
  /** Whether the account exists and is bound to `customerId`. */
  portalAuthorized(account: string, customerId: string): Promise<boolean>;
  expirePortal(operationId: string): Promise<void>;
  /**
   * Publish a queued portal's sealed link if, at `publishedAt`, it is unexpired; expire it
   * otherwise.
   */
  publishPortal(
    operationId: string,
    envelope: BillingLinkEnvelope,
    publishedAt: number,
  ): Promise<void>;

  // Subscription ledger.
  /** Record a notification received at `now` unless it was recorded already. */
  recordEvent(notice: BillingNotice, now: number): Promise<void>;
  /** Whether the subscription's refresh is due at `now`. */
  refreshDue(subscriptionId: string, now: number): Promise<boolean>;
  /** Hold an incomplete notification back until `retryAfter`. */
  deferEvent(eventId: string, retryAfter: number): Promise<void>;
  /** Hold the subscription's refresh back until `retryAfter`. */
  deferSubscription(subscriptionId: string, retryAfter: number): Promise<void>;
  /** Make the subscription due for refresh now: its recorded state is no longer fresh. */
  invalidateSubscription(subscriptionId: string): Promise<void>;
  /** The subscription's recorded state, or undefined. */
  subscription(subscriptionId: string): Promise<SubscriptionState | undefined>;
  /** Record the provider's current `state`, checked at `now`, and complete `eventId` if any. */
  acceptSubscription(state: SubscriptionState, now: number, eventId: string | null): Promise<void>;
}

/** One billing worker lease, named by its queue and keyed by the account or customer it covers. */
export type BillingLease = "ledger" | "checkout" | "portal" | "reconciliation";

/**
 * One session outside any Unit of Work, for billing work that waits on the provider. A lease it
 * holds excludes other workers from the same key until it unlocks or the session ends; what it
 * writes is durable at once, so a provider failure later cannot undo it.
 */
export interface BillingSession extends BillingStore {
  /** Take `lease` on `key` if no other session holds it; whether it was taken. */
  tryLock(lease: BillingLease, key: string): Promise<boolean>;
  unlock(lease: BillingLease, key: string): Promise<void>;
  /** End the session. Unlock first: releasing does not. */
  release(): void;
}

/** Where billing's provider-waiting work gets its sessions (section 4.4: leases, not locks). */
export interface BillingLeases {
  reserve(): Promise<BillingSession>;
}

/**
 * The billing service the billing use cases go through: an account's billing view, the hosted
 * checkout and portal it starts, and the provider's signed notifications.
 */
export interface BillingPort {
  portal(accountId: string, operationId: string): Operation<unknown>;
  ordinary(accountId: string): Operation<boolean>;
  view(accountId: string): Operation<unknown>;
  start(accountId: string, operationId: string): Operation<unknown>;
  webhook(raw: string, signature: string): Operation<void>;
}
