import { strict as assert } from "node:assert";
import { accountMembers, groupKeys } from "../src/kernel/members.ts";

Deno.test("a holder is its edge, then its custodian; only the edge weighs now", () => {
  const members = accountMembers("edge", { edge: "Bedge", custodian: "Ecus" });
  assert.deepEqual(members, [
    { role: "edge", aid: "Bedge" },
    { role: "custodian", aid: "Ecus" },
  ]);
  assert.deepEqual(groupKeys(members), {
    smids: ["Bedge", "Ecus"],
    rmids: ["Ecus"],
    isith: ["1", "0"],
    nsith: "1",
  });
});

Deno.test("a service-led account leads with its service, then its edge, then its custodian", () => {
  const members = accountMembers("service", {
    edge: "Bedge",
    service: "Esvc",
    custodian: "Ecus",
  });
  assert.deepEqual(members.map((m) => m.role), ["service", "edge", "custodian"]);
  assert.deepEqual(groupKeys(members), {
    smids: ["Esvc", "Bedge", "Ecus"],
    rmids: ["Ecus"],
    isith: ["1", "1", "0"],
    nsith: "1",
  });
});

Deno.test("weights follow roles, not positions", () => {
  const keys = groupKeys([
    { role: "custodian", aid: "Ecus" },
    { role: "edge", aid: "Bedge" },
  ]);
  assert.deepEqual(keys.isith, ["0", "1"]);
  assert.deepEqual(keys.rmids, ["Ecus"]);
});

Deno.test("the service member exists exactly for service-led accounts", () => {
  assert.throws(() => accountMembers("service", { edge: "Bedge", custodian: "Ecus" }));
  assert.throws(() =>
    accountMembers("edge", { edge: "Bedge", service: "Esvc", custodian: "Ecus" })
  );
});
