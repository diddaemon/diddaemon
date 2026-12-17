import type { Operation } from "effection";
import type { AdmissionContext } from "../../core/app/admission.ts";
import {
  billingAccount,
  readBilling,
  receiveBillingWebhook,
  requireBilling,
  startCheckout,
  startPortal,
} from "../../core/app/billing.ts";
import { CoreError } from "../../core/errors.ts";
import { isUuid } from "../../core/ids.ts";
import type { Account } from "../../core/ports/accounts.ts";
import type { BillingPort } from "../../core/ports/billing.ts";
import { coreErrorReply } from "./errors.ts";
import { boundedTextOperation } from "../../runtime/owned-body.ts";
import { jsonReply } from "./reply.ts";
import { type BillingUseCase, findRoute } from "./routes.ts";
import { securityHeaders } from "./security.ts";

function json(value: unknown, status = 200) {
  return jsonReply(securityHeaders(), value, status);
}

/** A core refusal as this route family answers it. */
function refusal(error: CoreError): Response {
  const { status, body } = coreErrorReply(error);
  return json(body, status);
}

/** Whether a start's request carries a valid reference and an otherwise empty body. */
function isStartRequest(operationId: string | undefined, body?: Record<string, unknown>) {
  if (!isUuid(operationId)) return false;
  return body !== undefined && Object.keys(body).length === 0;
}

/** Whether a request reads the billing view: its route, or any GET where no provider runs. */
function isBillingRead(useCase: BillingUseCase, method: string, port: BillingPort | undefined) {
  if (useCase === "readBilling") return true;
  return method === "GET" && !port;
}

/** Whether a use case starts a hosted provider page. */
const isStart = (useCase: BillingUseCase): useCase is "startCheckout" | "startPortal" =>
  useCase === "startCheckout" || useCase === "startPortal";

/** The hosted page a start's use case opens. */
function* start(
  useCase: "startCheckout" | "startPortal",
  port: BillingPort | undefined,
  account: Account,
  operationId: string,
) {
  switch (useCase) {
    case "startCheckout":
      return yield* startCheckout(port, account, operationId);
    case "startPortal":
      return yield* startPortal(port, account, operationId);
  }
}

/**
 * An account's billing routes: its view, and the hosted checkout and portal it starts (the use
 * cases are src/core/app/billing.ts). Returns undefined for a path no billing route lists.
 */
export function* billingRoute(
  input: {
    method: string;
    path: string;
    account?: Account;
    port?: BillingPort;
    operationId?: string;
    body?: Record<string, unknown>;
    /** Where a billing read is admitted, counted before the read reaches the port. */
    admission: AdmissionContext;
  },
): Operation<Response | undefined> {
  const { method, port } = input;
  const route = findRoute(method, input.path)?.route;
  if (route?.family !== "billing") return undefined;
  try {
    const account = billingAccount(input.account);
    if (isBillingRead(route.useCase, method, port)) {
      return json(yield* readBilling(input.admission, port, account));
    }
    requireBilling(port);
    if (!isStart(route.useCase)) return json({ message: "Not found." }, 404);
    if (!isStartRequest(input.operationId, input.body)) {
      return json(
        { message: "A valid request reference and empty checkout request are required." },
        400,
      );
    }
    return json(yield* start(route.useCase, port, account, input.operationId!), 202);
  } catch (error) {
    if (error instanceof CoreError) return refusal(error);
    throw error;
  }
}

/** The provider's signed notification: its signature header and exact bytes, bounded. */
export function* billingWebhook(
  request: Request,
  port: BillingPort,
  /** Whether admission let this delivery in. */
  admitted: boolean,
): Operation<Response> {
  if (!admitted) return json({ message: "Please retry later." }, 429);
  const signature = request.headers.get("stripe-signature");
  if (!signature || signature.length > 4096) {
    return json({ message: "Invalid billing webhook." }, 400);
  }
  let raw: string;
  try {
    raw = yield* boundedTextOperation(request, 262144);
  } catch {
    return json({ message: "Invalid billing webhook body." }, 400);
  }
  try {
    yield* receiveBillingWebhook(port, raw, signature);
  } catch (error) {
    if (error instanceof CoreError) return refusal(error);
    throw error;
  }
  return json({ received: true });
}
