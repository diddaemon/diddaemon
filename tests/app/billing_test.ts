/**
 * The billing use cases called directly with an account and plain data, through a `BillingPort`
 * the test supplies: no request, no transport and no provider.
 */
import { strict as assert } from "node:assert";
import { call, run } from "effection";
import { BILLING_READS_PER_MINUTE } from "../../src/core/app/admission.ts";
import {
  readBilling,
  receiveBillingWebhook,
  startCheckout,
  startPortal,
} from "../../src/core/app/billing.ts";
import { BillingWebhookRejected } from "../../src/billing/service.ts";
import { CoreError } from "../../src/core/errors.ts";
import type { Account } from "../../src/core/ports/accounts.ts";
import type { BillingPort } from "../../src/core/ports/billing.ts";
import { MemoryDatabase } from "../support/memory/database.ts";
import { TestClock } from "./world.ts";

/** The code of the `CoreError` `operation` threw. */
async function refusal(operation: () => Promise<unknown>): Promise<string> {
  try {
    await operation();
  } catch (error) {
    if (error instanceof CoreError) return error.code;
    throw error;
  }
  assert.fail("expected a refusal");
}

const account: Account = {
  account_id: crypto.randomUUID(),
  tenant: "default",
  email: "billing@example.test",
  status: "ready",
  lead: "edge",
  capabilities: ["hold"],
  schemas: null,
  display_name: null,
  aid: null,
  head: null,
};

/** A port that records each call and answers what its name says. */
function recordingPort(webhook: () => void = () => {}) {
  const calls: string[] = [];
  const port: BillingPort = {
    *portal(id, operation) {
      calls.push(`portal ${id} ${operation}`);
      return yield* call(() => ({ state: "queued" }));
    },
    *ordinary() {
      return yield* call(() => false);
    },
    *view(id) {
      calls.push(`view ${id}`);
      return yield* call(() => ({ enabled: true }));
    },
    *start(id, operation) {
      calls.push(`start ${id} ${operation}`);
      return yield* call(() => ({ state: "queued" }));
    },
    *webhook(raw, signature) {
      calls.push(`webhook ${raw} ${signature}`);
      yield* call(webhook);
    },
  };
  return { port, calls };
}

Deno.test("an account reads its billing within its per-minute reads, and starts checkout and portal", async () => {
  const admission = { db: new MemoryDatabase(), clock: new TestClock(Date.UTC(2026, 10, 30)) };
  const { port, calls } = recordingPort();

  assert.deepEqual(await run(() => readBilling(admission, undefined, account)), { enabled: false });
  assert.equal(
    await refusal(() => run(() => readBilling(admission, port, undefined))),
    "billing_signed_out",
  );
  for (let read = 0; read < BILLING_READS_PER_MINUTE; read++) {
    await run(() => readBilling(admission, port, account));
  }
  assert.equal(
    await refusal(() => run(() => readBilling(admission, port, account))),
    "billing_reads_exceeded",
  );

  const operation = crypto.randomUUID();
  await run(() => startCheckout(port, account, operation));
  await run(() => startPortal(port, account, operation));
  assert.deepEqual(calls.slice(-2), [
    `start ${account.account_id} ${operation}`,
    `portal ${account.account_id} ${operation}`,
  ]);
  assert.equal(
    await refusal(() => run(() => startCheckout(undefined, account, operation))),
    "billing_unavailable",
  );
  assert.equal(
    await refusal(() => run(() => startPortal(port, { ...account, status: "pending" }, operation))),
    "billing_signed_out",
  );
});

Deno.test("a webhook is accepted once durable; a bad signature and a lost write are refused apart", async () => {
  let fail: Error | undefined;
  const { port, calls } = recordingPort(() => {
    if (fail) throw fail;
  });
  await run(() => receiveBillingWebhook(port, "{}", "signed"));
  assert.deepEqual(calls, ["webhook {} signed"]);
  fail = new BillingWebhookRejected("invalid billing webhook");
  assert.equal(
    await refusal(() => run(() => receiveBillingWebhook(port, "{}", "forged"))),
    "webhook_rejected",
  );
  fail = new Error("database unavailable");
  assert.equal(
    await refusal(() => run(() => receiveBillingWebhook(port, "{}", "signed"))),
    "webhook_unaccepted",
  );
});
