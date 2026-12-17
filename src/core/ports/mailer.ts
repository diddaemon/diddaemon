import type { Operation } from "effection";

/** One email as the outbox opens it from its sealed envelope, ready for the provider. */
export interface EmailMessage {
  email: string;
  kind: "verification" | "recovery" | "password-change" | "manager-rotation";
  url: string;
  idempotencyKey?: string;
  requestBody?: string;
}

/** The email provider: delivers one message or throws. */
export interface Mailer {
  send(message: EmailMessage): Operation<void>;
}
