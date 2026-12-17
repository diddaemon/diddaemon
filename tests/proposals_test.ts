/**
 * Held proposals as an agent reads them: whoever reaches the agent's path can leave an exn of any
 * shape in its keystore, and a read that throws over one would stall every enrollment the agent
 * runs.
 */
import { strict as assert } from "node:assert";
import type { Habery } from "keri-ts/runtime";
import { heldProposals } from "../src/kernel/stages/proposals.ts";

/** A keystore holding `exns`, as far as `heldProposals` reads it. */
function keystoreWith(exns: { route: string; said: string; pre: string; ked: unknown }[]) {
  return {
    db: { exns: { getTopItemIter: () => exns.map((exn, n) => [[String(n)], exn] as const) } },
  } as unknown as Habery;
}

const proposal = (said: string, a: unknown, e: unknown = { icp: { d: "Einception" } }) => ({
  route: "/multisig/icp",
  said,
  pre: "Ecustodian",
  ked: { a, e },
});

Deno.test("an exn that is not a proposal of a group's members is skipped, not thrown over", () => {
  const good = proposal("Egood", { gid: "Egroup", smids: ["Es", "Be", "Ec"], rmids: ["Ec"] });
  const hby = keystoreWith([
    proposal("Eno-attributes", undefined),
    { route: "/multisig/icp", said: "Eno-ked", pre: "Ex", ked: undefined },
    proposal("Eno-smids", { gid: "Egroup", rmids: ["Ec"] }),
    proposal("Eno-rmids", { gid: "Egroup", smids: ["Es"] }),
    proposal("Ebad-smids", { gid: "Egroup", smids: "Es", rmids: ["Ec"] }),
    proposal("Ebad-member", { gid: "Egroup", smids: ["Es", 4], rmids: ["Ec"] }),
    proposal("Eno-gid", { smids: ["Es"], rmids: ["Ec"] }),
    good,
    { ...proposal("Eother-route", { gid: "Eg", smids: [], rmids: [] }), route: "/multisig/rot" },
  ]);
  assert.deepEqual(heldProposals(hby, "/multisig/icp").map((p) => p.said), ["Egood"]);
  const [held] = heldProposals(hby, "/multisig/icp");
  assert.deepEqual(
    [held.gid, held.smids, held.rmids, held.from, held.event],
    ["Egroup", ["Es", "Be", "Ec"], ["Ec"], "Ecustodian", "Einception"],
  );
  // An embed without an inception names none.
  const bare = keystoreWith([proposal("Ebare", { gid: "Eg", smids: [], rmids: [] }, null)]);
  assert.equal(heldProposals(bare, "/multisig/icp")[0].event, "");
});
