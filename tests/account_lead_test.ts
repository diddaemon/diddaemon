import { strict as assert } from "node:assert";
import { accountMembers, groupKeys, relayRole } from "../src/kernel/members.ts";
import type { AccountLead } from "../src/account-profile.ts";

/**
 * What an account's lead decides about its group and its kernel steps, pinned for both leads with
 * fixed AIDs. The relay each lead uses is also asserted end to end by `enroll` in
 * `helpers/kernel.ts`. Root inception SAIDs are not pinned here: an enrolled root's inception
 * depends on its custodian's keys, which custody draws at random; `keri_root_test.ts` pins the
 * root builders with fixed keys.
 */
const LEADS = {
  edge: {
    parts: { edge: "Bedge", custodian: "Ecus" },
    members: [
      { role: "edge", aid: "Bedge" },
      { role: "custodian", aid: "Ecus" },
    ],
    keys: { smids: ["Bedge", "Ecus"], rmids: ["Ecus"], isith: ["1", "0"], nsith: "1" },
    relay: "custody",
  },
  service: {
    parts: { edge: "Bedge", service: "Esvc", custodian: "Ecus" },
    members: [
      { role: "service", aid: "Esvc" },
      { role: "edge", aid: "Bedge" },
      { role: "custodian", aid: "Ecus" },
    ],
    keys: {
      smids: ["Esvc", "Bedge", "Ecus"],
      rmids: ["Ecus"],
      isith: ["1", "1", "0"],
      nsith: "1",
    },
    relay: "agent",
  },
} as const satisfies Record<AccountLead, unknown>;

for (const lead of ["edge", "service"] as const) {
  Deno.test(`the ${lead} lead: members and keys`, () => {
    const expected = LEADS[lead];
    const members = accountMembers(lead, expected.parts);
    assert.deepEqual(members, expected.members);
    assert.deepEqual(groupKeys(members), expected.keys);
    assert.equal(relayRole(lead), expected.relay);
  });
}
