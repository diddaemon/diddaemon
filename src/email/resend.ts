import { call, type Operation } from "effection";
import type { EmailMessage, Mailer } from "../core/ports/mailer.ts";

/** The Resend email provider: posts each sealed request body under its idempotency key. */
export class ResendMailer implements Mailer {
  constructor(private apiKey: string) {
    if (!apiKey) throw new Error("Resend API key required");
  }
  *send(message: EmailMessage): Operation<void> {
    if (!message.requestBody || !message.idempotencyKey) {
      throw new Error("durable email request required");
    }
    const controller = new AbortController();
    try {
      const requestBody = message.requestBody;
      const idempotencyKey = message.idempotencyKey;
      const response = yield* call(() =>
        fetch("https://api.resend.com/emails", {
          method: "POST",
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
          headers: {
            authorization: `Bearer ${this.apiKey}`,
            "content-type": "application/json",
            "idempotency-key": idempotencyKey,
          },
          body: requestBody,
        })
      );
      if (!response.ok) throw new Error("email delivery provider rejected request");
    } finally {
      controller.abort();
    }
  }
}
