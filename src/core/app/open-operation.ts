import type { DeliveryRole } from "../ports/deliveries.ts";
import type { DispatchRequest } from "../ports/role-dispatch.ts";
import type { AccountLead } from "../../account-profile.ts";
import type {
  EnrollPayload,
  EnrollRequest,
  OperationKind,
  Payloads,
  RotatePayload,
  RotateRequest,
} from "../../kernel/operations.ts";
import type { Stores } from "../ports/gateway-stores.ts";

/**
 * Open an operation, and write the deliveries it owes the roles that run it in the same Unit of
 * Work. The one place operations are inserted; the row is also its tenant's usage record
 * (`readUsage`). Returns the new operation's id, or undefined when a unique index (a repeated
 * revocation or request id) already holds it.
 */
export async function openOperation<K extends OperationKind>(
  stores: Stores,
  { id = crypto.randomUUID(), kind, account, payload, deadline }: {
    id?: string;
    kind: K;
    account: string;
    payload: Payloads[K];
    deadline: Date;
  },
): Promise<{ id: string } | undefined> {
  const lead = (await stores.accounts.lead(account))!;
  const opened = await stores.operations.open({ id, kind, account, payload, deadline });
  if (opened) await owe(stores, { id, kind, account, lead, payload, deadline });
  return opened;
}

/** The request a role is sent for an operation. */
interface Owed {
  role: DeliveryRole;
  payload: unknown;
}

/**
 * The requests an operation's first deliveries carry, one `switch` on the kind: an issuance, a
 * revocation and a request go to the agent as they are; an enrollment starts where its lead's
 * root is made: a service-led account's at its agent, which introduces the service signer, an
 * edge-led account's at custody, and carries the account's lead; a rotation goes to custody and,
 * for a service-led account, to its agent at once, each carrying the account's lead.
 */
function requestsOf(
  op: { kind: OperationKind; lead: AccountLead; payload: unknown },
): Owed[] {
  switch (op.kind) {
    case "enroll": {
      const role = op.lead === "service" ? "agent" : "custody";
      const request: EnrollRequest = { ...(op.payload as EnrollPayload), lead: op.lead };
      return [{ role, payload: request }];
    }
    case "rotate": {
      const request: RotateRequest = { ...(op.payload as RotatePayload), lead: op.lead };
      const agent: Owed[] = op.lead === "service" ? [{ role: "agent", payload: request }] : [];
      return [{ role: "custody", payload: request }, ...agent];
    }
    default:
      return [{ role: "agent", payload: op.payload }];
  }
}

/**
 * Write the deliveries an operation owes its roles, in the Unit of Work that opened it: the
 * request each role takes into its inbox, due at once. They are sent by the gateway's delivery
 * stage, and the operation ends them (a report that ends the operation, or the deadline stage) by
 * deleting them.
 */
async function owe(
  stores: Stores,
  op: {
    id: string;
    kind: OperationKind;
    account: string;
    lead: AccountLead;
    payload: unknown;
    deadline: Date;
  },
): Promise<void> {
  const { tenant } = (await stores.operations.get(op.id))!;
  for (const { role, payload } of requestsOf(op)) {
    const body: DispatchRequest = {
      operation: op.id,
      kind: op.kind,
      tenant,
      account: op.account,
      deadline: op.deadline.toISOString(),
      payload,
    };
    await stores.deliveries.enqueue({ operation: op.id, role, body, notBefore: new Date(0) });
  }
}
