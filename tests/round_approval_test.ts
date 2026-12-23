/**
 * What diddaemon's approval policy signs for a member it hosts, and nothing else
 * (src/keri/round-approval.ts). `kernel_round_approval_test.ts` runs it over real issuances.
 */
import { strict as assert } from "node:assert";
import type { GroupRoundProposal, IssuanceOperations } from "keri-ts/runtime";
import { isPlaceFree, policyApproves } from "../src/keri/round-approval.ts";
import { noteRefusal } from "../src/kernel/stages/issue.ts";
import { type Work, workOf } from "../src/kernel/stages/work.ts";
import type { InboxItem } from "../src/core/ports/inbox.ts";

const consented = { grant: "E-grant", group: "E-group" };
const proposal = (over: Partial<GroupRoundProposal> = {}): GroupRoundProposal => ({
  id: "E-proposal",
  kind: "qry",
  ...consented,
  proposer: "E-member",
  approved: false,
  ...over,
});

Deno.test("a query, a reply and an update of a consented Grant are approved", () => {
  for (const kind of ["qry", "rpy", "bup"] as const) {
    assert.equal(policyApproves(proposal({ kind }), consented), true, kind);
  }
});

Deno.test("another Grant, another group and another kind are not approved", () => {
  assert.equal(policyApproves(proposal({ grant: "E-other" }), consented), false);
  assert.equal(policyApproves(proposal({ group: "E-other" }), consented), false);
  // A kind a later keri-ts might add.
  const unknown = proposal({ kind: "admit" as unknown as GroupRoundProposal["kind"] });
  assert.equal(policyApproves(unknown, consented), false);
});

Deno.test("a proposal already approved or refused is not approved again", () => {
  assert.equal(policyApproves(proposal({ approved: true }), consented), false);
  const refused = proposal({ kind: "bup", refusal: "updateMismatch" });
  assert.equal(policyApproves(refused, consented), false);
});

Deno.test("an update waits while another event of the group is pending at its anchor's place", () => {
  const event = { pre: "E-group", sn: 3, said: "E-anchor" } as GroupRoundProposal["event"];
  const update = proposal({ kind: "bup", event });
  const pending = (said: string | null) => {
    const getLast = (pre: string, sn: number) => pre === "E-group" && sn === 3 ? said : null;
    return { deps: { hby: { db: { pses: { getLast } } } } } as unknown as IssuanceOperations;
  };
  assert.equal(isPlaceFree(pending("E-rotation"), update), false);
  assert.equal(isPlaceFree(pending("E-anchor"), update), true);
  assert.equal(isPlaceFree(pending(null), update), true);
  assert.equal(isPlaceFree(pending("E-rotation"), proposal()), true, "a query anchors nothing");
});

Deno.test("a refusal is recorded with its reason, and cleared once nothing is refused", () => {
  const work: Work = workOf({ deadline: new Date(0) } as InboxItem);
  const refusal = { id: "E-anchor", kind: "bup", reason: "updateMismatch" } as const;
  noteRefusal(work, refusal);
  assert.deepEqual(work.refusal, refusal);
  assert.match(work.lastError!, /did not sign the issuance's bup: updateMismatch/);
  noteRefusal(work, undefined);
  assert.equal(work.refusal, undefined);
  assert.equal(work.lastError, null);
  work.lastError = "the holder's agent did not answer";
  noteRefusal(work, undefined);
  assert.equal(work.lastError, "the holder's agent did not answer");
});
