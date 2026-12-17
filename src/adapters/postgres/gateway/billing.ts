import type { ReservedSql, Sql } from "postgres";
import type { BillingLinkEnvelope } from "../../../billing/sealed-link.ts";
import type { SubscriptionState } from "../../../billing/entitlements.ts";
import type {
  BillingEventRow,
  BillingLease,
  BillingLeases,
  BillingNotice,
  BillingSession,
  BillingStore,
  CheckoutRow,
  CustomerBinding,
  LedgerWork,
  PortalRow,
  QueuedCheckout,
  QueuedPortal,
  ReconciliationRow,
  SubscriptionCheck,
} from "../../../core/ports/billing.ts";
import type { Queryable } from "../queryable.ts";

/** The billing tables, on one transaction's connection or on a billing session's. */
export class PostgresBillingStore implements BillingStore {
  constructor(protected readonly sql: Queryable) {}

  async authorized(account: string): Promise<boolean> {
    const [row] = await this
      .sql`SELECT 1 FROM accounts WHERE account_id=${account} AND status='ready'`;
    return !!row;
  }

  async customer(account: string): Promise<CustomerBinding | undefined> {
    const [row] = await this.sql<
      CustomerBinding[]
    >`SELECT * FROM billing_customers WHERE account_id=${account}`;
    return row;
  }

  async customerById(customerId: string): Promise<CustomerBinding | undefined> {
    const [row] = await this.sql<
      CustomerBinding[]
    >`SELECT * FROM billing_customers WHERE customer_id=${customerId}`;
    return row;
  }

  async checkedWithin(
    customerId: string,
    after: number,
    until: number,
  ): Promise<SubscriptionCheck[]> {
    return await this.sql<SubscriptionCheck[]>`SELECT state,checked_at FROM billing_subscriptions
      WHERE customer_id=${customerId} AND checked_at>${after} AND checked_at<=${until}`;
  }

  async latestCheckout(account: string): Promise<CheckoutRow | undefined> {
    const [row] = await this.sql<
      CheckoutRow[]
    >`SELECT * FROM billing_checkouts WHERE account_id=${account} ORDER BY (state IN ('queued','ready','needs_review')) DESC, created_at DESC LIMIT 1`;
    return row;
  }

  async latestPortal(account: string): Promise<PortalRow | undefined> {
    const [row] = await this.sql<PortalRow[]>`SELECT * FROM billing_portals
      WHERE account_id=${account} ORDER BY created_at DESC LIMIT 1`;
    return row;
  }

  async checkout(operationId: string): Promise<CheckoutRow | undefined> {
    const [row] = await this.sql<
      CheckoutRow[]
    >`SELECT * FROM billing_checkouts WHERE operation_id=${operationId}`;
    return row;
  }

  async portal(operationId: string): Promise<PortalRow | undefined> {
    const [row] = await this.sql<
      PortalRow[]
    >`SELECT * FROM billing_portals WHERE operation_id=${operationId}`;
    return row;
  }

  async event(eventId: string): Promise<BillingEventRow | undefined> {
    const [row] = await this.sql<
      BillingEventRow[]
    >`SELECT * FROM billing_events WHERE event_id=${eventId}`;
    return row;
  }

  async lockAccount(account: string): Promise<boolean> {
    const rows = await this.sql`SELECT 1 FROM accounts WHERE account_id=${account} FOR UPDATE`;
    return rows.length === 1;
  }

  async hasLiveSubscription(account: string): Promise<boolean> {
    const [row] = await this
      .sql`SELECT 1 FROM billing_subscriptions s JOIN billing_customers c USING(customer_id)
        WHERE c.account_id=${account} AND s.state->>'status' NOT IN ('canceled','incomplete_expired') LIMIT 1`;
    return !!row;
  }

  async expireCheckouts(account: string, now: number): Promise<void> {
    await this
      .sql`UPDATE billing_checkouts SET state='expired' WHERE account_id=${account} AND state='ready' AND expires_at<=${now}`;
  }

  async hasActiveCheckout(account: string): Promise<boolean> {
    const [row] = await this
      .sql`SELECT operation_id FROM billing_checkouts WHERE account_id=${account} AND state IN ('queued','ready','needs_review')`;
    return !!row;
  }

  async hasUnresolvedCheckout(account: string): Promise<boolean> {
    const [row] = await this.sql`SELECT 1 FROM billing_checkouts c
        WHERE c.account_id=${account} AND c.session_id IS NOT NULL AND (
          c.reconciled_at IS NULL OR EXISTS(SELECT 1 FROM billing_events e
            WHERE e.event_id='checkout-reconcile:' || c.session_id AND NOT e.complete)
        )
        UNION ALL SELECT 1 FROM billing_subscriptions s JOIN billing_customers b USING(customer_id)
          WHERE b.account_id=${account} AND s.state->>'status' NOT IN ('canceled','incomplete_expired')
        LIMIT 1`;
    return !!row;
  }

  async queueCheckout(checkout: QueuedCheckout): Promise<void> {
    await this
      .sql`INSERT INTO billing_checkouts(operation_id,account_id,price_id,customer_request_id,checkout_request_id,state,created_at)
        VALUES(${checkout.operationId},${checkout.accountId},${checkout.priceId},${checkout.customerRequestId},${checkout.checkoutRequestId},'queued',${checkout.createdAt})`;
  }

  async nextCheckout(now: number): Promise<CheckoutRow | undefined> {
    const [row] = await this.sql<
      CheckoutRow[]
    >`SELECT * FROM billing_checkouts WHERE state='queued' AND retry_after<=${now} ORDER BY created_at LIMIT 1`;
    return row;
  }

  async deferCheckout(operationId: string, retryAfter: number): Promise<void> {
    await this
      .sql`UPDATE billing_checkouts SET retry_after=${retryAfter} WHERE operation_id=${operationId} AND state='queued'`;
  }

  async markForReview(operationId: string): Promise<void> {
    await this
      .sql`UPDATE billing_checkouts SET state='needs_review' WHERE operation_id=${operationId}`;
  }

  async bindCustomer(account: string, customerId: string, priceId: string): Promise<void> {
    await this.sql`INSERT INTO billing_customers(account_id,customer_id,price_id)
      VALUES(${account},${customerId},${priceId}) ON CONFLICT(account_id) DO NOTHING`;
  }

  async publishCheckout(
    operationId: string,
    session: { sessionId: string; envelope: BillingLinkEnvelope; expiresAt: number },
  ): Promise<void> {
    await this
      .sql`UPDATE billing_checkouts SET state='ready',session_id=${session.sessionId},envelope=${
      this.sql.json({ ...session.envelope })
    },expires_at=${session.expiresAt} WHERE operation_id=${operationId} AND state='queued'`;
  }

  async nextReconciliation(now: number): Promise<ReconciliationRow | undefined> {
    const [row] = await this.sql<ReconciliationRow[]>`SELECT c.*, b.customer_id
      FROM billing_checkouts c JOIN billing_customers b ON b.account_id=c.account_id
      WHERE c.session_id IS NOT NULL AND c.state IN ('ready','expired')
        AND c.reconciled_at IS NULL AND c.reconciliation_after<=${now}
      ORDER BY c.reconciliation_after,c.created_at LIMIT 1`;
    return row;
  }

  async reconciliation(operationId: string): Promise<ReconciliationRow | undefined> {
    const [row] = await this.sql<ReconciliationRow[]>`SELECT c.*,b.customer_id
      FROM billing_checkouts c JOIN billing_customers b ON b.account_id=c.account_id
      WHERE c.operation_id=${operationId}`;
    return row;
  }

  async recordReconciliation(
    operationId: string,
    status: string,
    after: number,
    reconciledAt: number | null,
  ): Promise<void> {
    await this.sql`UPDATE billing_checkouts SET reconciliation_after=${after},
      reconciled_at=${reconciledAt},
      state=CASE WHEN ${status}='expired' THEN 'expired' ELSE state END
      WHERE operation_id=${operationId}`;
  }

  async deferReconciliation(operationId: string, after: number): Promise<void> {
    await this.sql`UPDATE billing_checkouts SET reconciliation_after=${after}
      WHERE operation_id=${operationId} AND reconciled_at IS NULL`;
  }

  async expirePortals(account: string, now: number): Promise<void> {
    await this
      .sql`UPDATE billing_portals SET state='expired',envelope=NULL WHERE account_id=${account}
      AND state IN ('queued','ready') AND expires_at<=${now}`;
  }

  async activePortal(account: string): Promise<PortalRow | undefined> {
    const [row] = await this.sql<
      PortalRow[]
    >`SELECT * FROM billing_portals WHERE account_id=${account} AND state IN ('queued','ready')`;
    return row;
  }

  async queuePortal(portal: QueuedPortal): Promise<PortalRow> {
    const [row] = await this.sql<PortalRow[]>`INSERT INTO billing_portals
      (operation_id,account_id,customer_id,provider_request_id,state,created_at,expires_at)
      VALUES(${portal.operationId},${portal.accountId},${portal.customerId},${portal.providerRequestId},'queued',${portal.createdAt},${portal.expiresAt}) RETURNING *`;
    return row;
  }

  async nextPortal(now: number): Promise<PortalRow | undefined> {
    const [row] = await this.sql<PortalRow[]>`SELECT * FROM billing_portals
      WHERE state='queued' AND retry_after<=${now} ORDER BY created_at LIMIT 1`;
    return row;
  }

  async deferPortal(operationId: string, retryAfter: number): Promise<void> {
    await this
      .sql`UPDATE billing_portals SET retry_after=${retryAfter} WHERE operation_id=${operationId} AND state='queued'`;
  }

  async portalAuthorized(account: string, customerId: string): Promise<boolean> {
    const [row] = await this
      .sql`SELECT 1 FROM accounts a JOIN billing_customers c ON c.account_id=a.account_id
      WHERE a.account_id=${account} AND c.customer_id=${customerId}`;
    return !!row;
  }

  async expirePortal(operationId: string): Promise<void> {
    await this
      .sql`UPDATE billing_portals SET state='expired',envelope=NULL WHERE operation_id=${operationId}`;
  }

  async publishPortal(
    operationId: string,
    envelope: BillingLinkEnvelope,
    publishedAt: number,
  ): Promise<void> {
    await this.sql`UPDATE billing_portals p SET
      state=CASE WHEN p.expires_at>${publishedAt} THEN 'ready' ELSE 'expired' END,
      envelope=CASE WHEN p.expires_at>${publishedAt} THEN ${
      this.sql.json({ ...envelope })
    } ELSE NULL END
      WHERE p.operation_id=${operationId} AND p.state='queued'`;
  }

  async recordEvent(notice: BillingNotice, now: number): Promise<void> {
    await this.sql`INSERT INTO billing_events(event_id,customer_id,subscription_id,received_at)
      VALUES(${notice.eventId},${notice.customerId},${notice.subscriptionId},${now}) ON CONFLICT(event_id) DO NOTHING`;
  }

  async nextLedgerWork(now: number): Promise<LedgerWork | undefined> {
    // One durable oldest-due ordering covers both sources. Notifications arriving
    // continuously cannot jump ahead of an already-due quiet account refresh;
    // successful refresh moves that account forward and gives events their turn.
    const [row] = await this.sql<LedgerWork[]>`
      SELECT event_id,customer_id,subscription_id FROM (
        SELECT event_id,customer_id,subscription_id,GREATEST(received_at,retry_after) AS due_at
          FROM billing_events WHERE NOT complete AND retry_after<=${now}
        UNION ALL
        SELECT NULL::text AS event_id,customer_id,subscription_id,GREATEST(checked_at+60000,retry_after) AS due_at
          FROM billing_subscriptions WHERE checked_at+60000<=${now} AND retry_after<=${now}
      ) AS due ORDER BY due_at,customer_id,subscription_id,event_id NULLS FIRST LIMIT 1`;
    return row;
  }

  async refreshDue(subscriptionId: string, now: number): Promise<boolean> {
    const [row] = await this.sql`SELECT 1 FROM billing_subscriptions
      WHERE subscription_id=${subscriptionId} AND checked_at+60000<=${now}
        AND retry_after<=${now}`;
    return !!row;
  }

  async deferEvent(eventId: string, retryAfter: number): Promise<void> {
    await this
      .sql`UPDATE billing_events SET retry_after=${retryAfter} WHERE event_id=${eventId} AND NOT complete`;
  }

  async deferSubscription(subscriptionId: string, retryAfter: number): Promise<void> {
    await this
      .sql`UPDATE billing_subscriptions SET retry_after=${retryAfter} WHERE subscription_id=${subscriptionId}`;
  }

  async invalidateSubscription(subscriptionId: string): Promise<void> {
    await this
      .sql`UPDATE billing_subscriptions SET checked_at=0 WHERE subscription_id=${subscriptionId}`;
  }

  async subscription(subscriptionId: string): Promise<SubscriptionState | undefined> {
    const [row] = await this.sql<
      { state: SubscriptionState }[]
    >`SELECT state FROM billing_subscriptions WHERE subscription_id=${subscriptionId}`;
    return row?.state;
  }

  async acceptSubscription(
    state: SubscriptionState,
    now: number,
    eventId: string | null,
  ): Promise<void> {
    await this.sql`WITH accepted AS (
        INSERT INTO billing_subscriptions(subscription_id,customer_id,state,checked_at)
        VALUES(${state.subscriptionId},${state.customerId},${this.sql.json({ ...state })},${now})
        ON CONFLICT(subscription_id) DO UPDATE SET state=EXCLUDED.state,checked_at=EXCLUDED.checked_at,retry_after=0
        RETURNING subscription_id
      ) UPDATE billing_events SET complete=true WHERE event_id=${eventId} AND EXISTS(SELECT 1 FROM accepted)`;
  }
}

/** The advisory-lock namespace of each billing lease. */
const LEASE_NAMESPACES: Readonly<Record<BillingLease, number>> = {
  ledger: 710,
  checkout: 711,
  portal: 712,
  reconciliation: 713,
};

/**
 * A reserved connection outside any transaction: each statement commits on its own. Its leases
 * are session advisory locks, which outlive a statement and must be unlocked before release.
 */
class PostgresBillingSession extends PostgresBillingStore implements BillingSession {
  constructor(private readonly connection: ReservedSql) {
    super(connection);
  }

  async tryLock(lease: BillingLease, key: string): Promise<boolean> {
    const [lock] = await this.connection<
      { acquired: boolean }[]
    >`SELECT pg_try_advisory_lock(hashtextextended(${key},${LEASE_NAMESPACES[lease]})) AS acquired`;
    return lock.acquired;
  }

  async unlock(lease: BillingLease, key: string): Promise<void> {
    await this.connection`SELECT pg_advisory_unlock(hashtextextended(${key},${
      LEASE_NAMESPACES[lease]
    }))`;
  }

  release(): void {
    this.connection.release();
  }
}

/** Billing sessions from the pool. */
export class PostgresBillingLeases implements BillingLeases {
  constructor(private readonly sql: Sql) {}

  async reserve(): Promise<BillingSession> {
    return new PostgresBillingSession(await this.sql.reserve());
  }
}
