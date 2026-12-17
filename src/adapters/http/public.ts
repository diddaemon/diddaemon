import type { Operation } from "effection";
import { billingWebhookAdmitted } from "../../core/app/admission.ts";
import { signupOperationStatus } from "../../core/app/account.ts";
import { health, readConfig, readDirectory, schemaBytes } from "../../core/app/public.ts";
import type { Services } from "../../core/app/services.ts";
import type { BillingPort } from "../../core/ports/billing.ts";
import type { EmailMessage } from "../../core/ports/mailer.ts";
import type { RoleHealth } from "../../core/ports/role-health.ts";
import type { KramWindows } from "../../keri/kram.ts";
import { billingWebhook } from "./billing.ts";
import { HttpError } from "./errors.ts";
import { jsonReply } from "./reply.ts";
import type { PublicUseCase } from "./routes.ts";

/** One request to an unsigned route. */
export interface PublicRequest {
  request: Request;
  url: URL;
  /** The route's path parameters. */
  params: string[];
  services: Services;
  /** The response's headers: the security headers, and CORS's when it applied. */
  headers: Headers;
  billing?: BillingPort;
  testCapture?: EmailMessage[];
  roles?: RoleHealth;
  /** The KERI roles' configuration, when this host forwards to them. */
  kram?: KramWindows;
}

/**
 * The unsigned routes: health and readiness, the test email capture, the billing provider's
 * webhook, the browser wallets' configuration, a tenant's directory and pinned schemas, and a
 * sign-up's status.
 */
export function* publicRoute(useCase: PublicUseCase, input: PublicRequest): Operation<Response> {
  const { services, headers, params } = input;
  const json = (value: unknown, status = 200) => jsonReply(headers, value, status);
  switch (useCase) {
    case "health":
    case "readiness": {
      const roles = useCase === "readiness" ? input.roles : undefined;
      if ((yield* health(services.db, roles)) === "starting") {
        return json({ status: "starting" }, 503);
      }
      return json({ status: "ok" });
    }
    case "testEmails": {
      if (!input.testCapture) return json({ message: "Not found." }, 404);
      const email = input.url.searchParams.get("email");
      return json({ messages: input.testCapture.filter((m) => m.email === email) });
    }
    case "billingWebhook": {
      if (!input.billing) return json({ message: "Not found." }, 404);
      const admitted = yield* billingWebhookAdmitted(services);
      return yield* billingWebhook(input.request, input.billing, admitted);
    }
    case "readConfig": {
      const config = readConfig(input.kram);
      if (!config) return json({ message: "Not found." }, 404);
      return json({ kram: { exchange_lifetime_ms: config.exchangeLifetimeMs } });
    }
    case "readDirectory":
      return json(yield* readDirectory(services, params[0]));
    case "schemaBytes": {
      const schema = yield* schemaBytes(services, params[0], params[1]);
      if (!schema) throw new HttpError(404, "Not found.");
      headers.set("content-type", "application/schema+json");
      return new Response(schema as BodyInit, { headers });
    }
    case "signupOperationStatus": {
      const id = params[0];
      const status = yield* signupOperationStatus(services, id);
      if (!status) return json({ message: "Operation not found." }, 404);
      return json({ operation_id: id, ...status, status_url: `/v1/operations/${id}` });
    }
  }
}
