import { useEffect, useState } from "react";
import { type Operation, sleep } from "effection";
import { request } from "./api";
import { useWorkflow } from "./useWorkflow";
interface Checkout {
  operation_id: string;
  state: string;
  url?: string;
  expires_at?: number;
}
interface BillingState {
  enabled: boolean;
  mode?: "test" | "live";
  access?: { ordinary: boolean; reason: string };
  checkout?: Checkout;
  portal?: Checkout;
  can_manage?: boolean;
}
/** The card owns polling. Navigation cancels waiting; persisted provider intent survives. */
export function Billing() {
  const workflow = useWorkflow();
  const [state, setState] = useState<BillingState>();
  function* load(): Operation<BillingState> {
    const value = yield* request<BillingState>("/v1/billing");
    setState(value);
    return value;
  }
  function* waitFor(
    kind: "checkout" | "portal",
    current: BillingState,
  ): Operation<BillingState> {
    const deadline = Date.now() + 90000;
    while (current[kind]?.state === "queued") {
      if (Date.now() >= deadline) {
        throw new Error(
          "Your request is saved and still being prepared. Refresh the payment status shortly.",
        );
      }
      yield* sleep(1500);
      current = yield* load();
    }
    return current;
  }
  useEffect(() => {
    workflow.start(function* () {
      let current = yield* load();
      if (current.enabled) {
        current = yield* waitFor("checkout", current);
        current = yield* waitFor("portal", current);
      }
      if (
        current.enabled &&
        new URLSearchParams(location.search).get("billing") === "confirming"
      ) {
        const deadline = Date.now() + 30000;
        workflow.setNotice("Confirming your payment.");
        while (!current.access?.ordinary && Date.now() < deadline) {
          yield* sleep(1500);
          current = yield* load();
        }
        workflow.setNotice(
          current.access?.ordinary
            ? "Your plan is active."
            : "Payment confirmation is still pending. You can refresh the status shortly.",
        );
      }
    });
  }, []);
  function* manage(): Operation<void> {
    yield* request<Checkout>("/v1/billing/portal", { operation_id: crypto.randomUUID() });
    workflow.setNotice("Preparing secure payment management.");
    const current = yield* waitFor("portal", yield* load());
    if (!current.portal?.url) {
      throw new Error("This payment link expired. Please try again.");
    }
    workflow.setNotice("Your secure payment link is ready.");
  }
  function* subscribe(): Operation<void> {
    yield* request<Checkout>("/v1/billing/checkout", { operation_id: crypto.randomUUID() });
    workflow.setNotice(
      "Preparing secure checkout. You can safely reload this page.",
    );
    const current = yield* waitFor("checkout", yield* load());
    if (current.checkout?.state === "needs_review") {
      throw new Error(
        "We are reconciling your earlier checkout. Please contact support before trying another payment.",
      );
    }
    if (!current.checkout?.url) {
      throw new Error("Checkout is not ready. Please try again.");
    }
    workflow.setNotice("Your secure checkout is ready.");
  }
  if (!state?.enabled) return null;
  const paid = state.access?.ordinary;
  return (
    <section className="card account" aria-labelledby="billing-heading">
      <h2 id="billing-heading">Your plan</h2>
      {state.mode === "test" && <p className="notice">Test billing. No real charges.</p>}
      <p>
        {paid
          ? (state.access?.reason === "payment_grace"
            ? "Your payment needs attention. Your recovery remains available."
            : "Your plan is active.")
          : "Choose your plan and review the price at secure checkout. Recovery remains available if a payment fails."}
      </p>
      {workflow.error && <p role="alert" className="error">{workflow.error}</p>}
      {workflow.notice && <p role="status" className="notice">{workflow.notice}</p>}
      {!paid && state.checkout?.url &&
          (state.checkout.expires_at ?? 0) > Date.now()
        ? (
          <a className="button" href={state.checkout.url} rel="noreferrer">
            Continue to secure checkout
          </a>
        )
        : !paid && (
          <button
            type="button"
            disabled={workflow.busy}
            onClick={() => workflow.start(subscribe)}
          >
            {workflow.busy ? "Preparing checkout…" : "Set up your plan"}
          </button>
        )}
      {state.can_manage &&
        (state.portal?.url && (state.portal.expires_at ?? 0) > Date.now()
          ? (
            <a className="button" href={state.portal.url} rel="noreferrer">
              Update payment or cancel plan
            </a>
          )
          : (
            <button
              type="button"
              disabled={workflow.busy}
              onClick={() => workflow.start(manage)}
            >
              Manage payment
            </button>
          ))}
      <button
        type="button"
        disabled={workflow.busy}
        onClick={() =>
          workflow.start(function* () {
            yield* load();
          })}
      >
        Refresh payment status
      </button>
    </section>
  );
}
