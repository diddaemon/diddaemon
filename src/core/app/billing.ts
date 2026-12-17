/**
 * The billing use cases, through the host's `BillingPort`: an account's billing view, the hosted
 * checkout and portal it starts, and the provider's signed notifications. A host without billing
 * has no port: its view says billing is not enabled, and starting anything is refused.
 *
 * They take the ready account the caller's active edge authorizes (`activeAccount`), which the
 * driving adapter resolved, and throw only `CoreError`s.
 */
import type { Operation } from "effection";
import { BillingWebhookRejected } from "../../billing/service.ts";
import { BillingRefused } from "../errors.ts";
import type { Account } from "../ports/accounts.ts";
import type { BillingPort } from "../ports/billing.ts";
import { type AdmissionContext, billingReadAdmitted } from "./admission.ts";

/** What a host without billing answers for an account's billing view. */
export const BILLING_DISABLED = Object.freeze({ enabled: false });

/** `account` when it is a ready account; refused `billing_signed_out` otherwise. */
export function billingAccount(account: Account | undefined): Account {
  if (account?.status !== "ready") throw new BillingRefused("billing_signed_out");
  return account;
}

/** The host's billing port; refused `billing_unavailable` on a host without billing. */
export function requireBilling(port: BillingPort | undefined): BillingPort {
  if (!port) throw new BillingRefused("billing_unavailable");
  return port;
}

/**
 * The account's billing view: its access, its customer and its latest checkout and portal
 * session. Each read counts toward the account's per-minute billing reads, and one past them is
 * refused `billing_reads_exceeded`.
 */
export function* readBilling(
  admission: AdmissionContext,
  port: BillingPort | undefined,
  account: Account | undefined,
): Operation<unknown> {
  const reader = billingAccount(account);
  if (!port) return BILLING_DISABLED;
  if (!(yield* billingReadAdmitted(admission, reader.account_id))) {
    throw new BillingRefused("billing_reads_exceeded");
  }
  return yield* port.view(reader.account_id);
}

/** Start, or answer the account's open, hosted checkout under the caller's `operationId`. */
export function* startCheckout(
  port: BillingPort | undefined,
  account: Account | undefined,
  operationId: string,
): Operation<unknown> {
  const buyer = billingAccount(account);
  return yield* requireBilling(port).start(buyer.account_id, operationId);
}

/** Start, or answer the account's open, hosted billing portal under the caller's `operationId`. */
export function* startPortal(
  port: BillingPort | undefined,
  account: Account | undefined,
  operationId: string,
): Operation<unknown> {
  const customer = billingAccount(account);
  return yield* requireBilling(port).portal(customer.account_id, operationId);
}

/**
 * Accept one provider notification by its exact bytes and signature, once it is durable. Refused
 * `webhook_rejected` when the signature does not verify, and `webhook_unaccepted` when it could
 * not be recorded.
 */
export function* receiveBillingWebhook(
  port: BillingPort,
  raw: string,
  signature: string,
): Operation<void> {
  try {
    yield* port.webhook(raw, signature);
  } catch (error) {
    const rejected = error instanceof BillingWebhookRejected;
    throw new BillingRefused(rejected ? "webhook_rejected" : "webhook_unaccepted");
  }
}
