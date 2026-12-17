import { validateEdgeEvidence } from "../../client/edge-evidence.ts";
import { ROOT_WRITING_KINDS, type RotatePayload } from "../../kernel/operations.ts";
import { RotationRefused } from "../errors.ts";
import { openOperation } from "./open-operation.ts";
import type { Stores } from "../ports/gateway-stores.ts";

/**
 * Open a rotation of a ready account's root to a new edge, given its signed inception (base64
 * CESR), in the caller's Unit of Work: the new edge's association `pending` and a `rotate` operation
 * with the deliveries that put it in custody's inbox and, for a service-led account, the agent's.
 * The caller has already proven the request (an email link
 * confirmed as the new edge, or a call the current edge signs) and commits with it whatever goes
 * with that proof; custody checks the event, not the proof. `id` is the operation's id, the caller's
 * operation id when it has one: asked again for the same account and edge it returns that id,
 * whatever the rotation's state. `deadline` is when the rotation gives up waiting for the new
 * lead's signed rotation: the expiry of the proof that opened it, which only the opener knows.
 * Returns the operation's id.
 *
 * Refused while the account has an open rotation, or an open issuance or revocation
 * (`ROOT_WRITING_KINDS`), so nothing is anchored on the root while its keys change, and the other
 * way round (`startOperation`); on the agent's side its rotate item holds the head of `rootWrites`
 * until it has adopted the rotation. A verifier's request or a
 * re-check anchors nothing and does not delay a rotation. Refused for a key that is or was an edge
 * anywhere, except the same new edge asking again after its rotation failed. The new edge of an
 * abandoned rotation never became active, so its pending association is replaced.
 */
export async function openRotation(
  stores: Stores,
  account: string,
  edge: string,
  { id = crypto.randomUUID(), deadline }: { id?: string; deadline: Date },
): Promise<string> {
  let evidence;
  try {
    evidence = validateEdgeEvidence(edge);
  } catch {
    throw new RotationRefused("invalid_edge");
  }
  if (await stores.accounts.lockForRotation(account) !== "ready") {
    throw new RotationRefused("account_not_ready");
  }
  const same = await stores.operations.get(id);
  if (same) {
    if (
      same.account_id === account && same.kind === "rotate" &&
      (same.payload as RotatePayload).edge_aid === evidence.aid
    ) return id;
    throw new RotationRefused("operation_conflict");
  }
  const open = await stores.operations.openOf(account, ["rotate", ...ROOT_WRITING_KINDS]);
  if (open === "rotate") throw new RotationRefused("rotation_open");
  if (open) {
    throw new RotationRefused("root_busy");
  }
  const holder = await stores.accounts.keyHolder(evidence.keyFingerprint);
  if (holder && !(holder.account === account && holder.status === "pending")) {
    throw new RotationRefused("edge_taken");
  }
  await stores.accounts.pendEdge(account, evidence);
  const root = (await stores.accounts.byId(account))!.aid!;
  const members = (await stores.accounts.members(account)).map(({ role, aid }) => ({ role, aid }));
  const payload: RotatePayload = {
    edge_aid: evidence.aid,
    edge: evidence.inceptionBase64,
    root,
    head: (await stores.accounts.head(account))!,
    members,
  };
  await openOperation(stores, { id, kind: "rotate", account, payload, deadline });
  return id;
}
