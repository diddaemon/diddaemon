import type { Sql } from "postgres";
import type { Capability } from "../../src/account-profile.ts";
import { validateEdgeEvidence } from "../../src/client/edge-evidence.ts";
import type { AccountLead } from "../../src/account-profile.ts";

/**
 * Insert a ready account of the tenant (`default` unless named) whose profile and edge association
 * are in the given states: an edge-led holder with no root AID unless the input says otherwise.
 */
export async function seedAccount(
  sql: Sql,
  input: {
    email: string;
    tenant?: string;
    edge: ReturnType<typeof validateEdgeEvidence>;
    status?: "pending" | "ready";
    association?: "pending" | "active" | "revoked";
    lead?: AccountLead;
    capabilities?: Capability[];
    displayName?: string;
    aid?: string;
  },
): Promise<string> {
  const accountId = crypto.randomUUID(), association = input.association ?? "active";
  const tenant = input.tenant ?? "default";
  await sql`INSERT INTO accounts(account_id,lead,capabilities,status,aid,tenant)
    VALUES(${accountId},${input.lead ?? "edge"},${input.capabilities ?? ["hold"]},
      ${input.status ?? "ready"},${input.aid ?? null},${tenant})`;
  await sql`INSERT INTO profiles(account_id,tenant,email,display_name)
    VALUES(${accountId},${tenant},${input.email},${input.displayName ?? null})`;
  await sql`INSERT INTO edge_associations(edge_aid,account_id,public_key,key_fingerprint,inception,
    status,activation_head,removal_head) VALUES(${input.edge.aid},${accountId},${input.edge.key},
    ${input.edge.keyFingerprint},${input.edge.inceptionBase64},${association},
    ${association === "pending" ? null : "E".repeat(44)},${
    association === "revoked" ? "E".repeat(44) : null
  })`;
  return accountId;
}
