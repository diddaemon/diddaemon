/**
 * diddaemon's approval policy (src/keri/round-approval.ts) over real issuances: what keri-ts leaves
 * waiting is approved for the Grant the member consented to through diddaemon, and stays waiting
 * for any other, though the member's runtime took part in both.
 */
import { strict as assert } from "node:assert";
import { type Operation, run, sleep } from "effection";
import {
  acdcmap,
  approveGroupIssuanceExchange,
  groupRoundProposals,
  issuanceStatus,
  proposeGroupIssuance,
  proposeRegistryEvent,
} from "keri-ts/runtime";
import { lane } from "../src/kernel/lane.ts";
import { inTurn, rootTurn } from "../src/kernel/stages/root-turn.ts";
import { ADDRESS, ADDRESS_ATTRIBUTES } from "./helpers/schemas.ts";
import {
  type Device,
  discovered,
  enroll,
  openWorld,
  pendingGrants,
  prepareHolder,
  receive,
  until,
  withAgent,
} from "./helpers/kernel.ts";

const options = { sanitizeOps: false, sanitizeResources: false };

/** Issue a credential to the holder; its status URL. */
function* issue(issuer: Device): Operation<string> {
  const issued = yield* issuer.request("/v1/issuer/credentials", {
    schema: ADDRESS,
    recipient: yield* discovered(issuer, "holder@example.test"),
    attributes: ADDRESS_ATTRIBUTES,
  });
  assert.equal(issued.status, 202, JSON.stringify(issued.body));
  return issued.body.status_url;
}

/** Read the issuance until it ends. */
function* ended(issuer: Device, url: string) {
  for (const start = Date.now(); Date.now() - start < 120_000; yield* sleep(500)) {
    const { body } = yield* issuer.request(url);
    if (body.state !== "pending") return body;
  }
  throw new Error("the issuance did not end");
}

Deno.test({
  ...options,
  name: "a holder's reply is approved for the accepted offer alone",
  fn: () =>
    run(function* () {
      const world = yield* openWorld();
      const issuer = yield* enroll(world, "service");
      const holder = yield* enroll(world, "edge");
      const role = holder.device.role, { issuance } = role.runtime.operations!;
      const group = role.hby.habs.get(holder.group)!;
      try {
        yield* prepareHolder(world, holder.device, holder.group, issuer.group);
        yield* issue(issuer.device);
        let other: string | undefined;
        yield* until(() => !!(other = pendingGrants(role, group)[0]?.grant), "the first Grant");
        // Consented to in keri-ts, but not through diddaemon's client.
        approveGroupIssuanceExchange(issuance, other!);
        const waits = () =>
          groupRoundProposals(issuance, { grant: other }).map(({ kind, approved }) => ({
            kind,
            approved,
          }));
        yield* until(() => waits().length > 0, "the first Grant's reply to wait");

        const url = yield* issue(issuer.device);
        const accepted = yield* receive(holder.device, group);
        assert.notEqual(accepted, other);
        assert.equal((yield* ended(issuer.device, url)).state, "issued");

        assert.deepEqual(waits(), [{ kind: "rpy", approved: false }]);
        const status = issuanceStatus(issuance, other!);
        assert.ok(status.state === "active" && status.needs === "approval", JSON.stringify(status));
      } finally {
        yield* holder.device.close();
        yield* issuer.device.close();
      }
    }),
});

Deno.test({
  ...options,
  name: "the agent approves the round of its own operation's Grant and leaves another's waiting",
  fn: () =>
    run(function* () {
      const world = yield* openWorld();
      const issuer = yield* enroll(world, "service");
      const holder = yield* enroll(world, "edge");
      const group = holder.device.role.hby.habs.get(holder.group)!;
      try {
        yield* prepareHolder(world, holder.device, holder.group, issuer.group);
        // The first issuance teaches the agent the holder, and runs the whole round.
        const first = yield* issue(issuer.device);
        yield* receive(holder.device, group);
        assert.equal((yield* ended(issuer.device, first)).state, "issued");

        // A Grant of the same root that no operation of diddaemon asked for.
        const outside = yield* withAgent(world, issuer.account, function* (agent) {
          const l = lane(agent), root = l.hby.habs.get(issuer.group)!;
          const registry = l.acdc.makeRegistry("outside", root.pre);
          const inception = l.acdc.store.event(registry.regk!)!;
          // Nothing else of the account writes to its root now, so a turn of its own is enough.
          const turn = yield* rootTurn();
          yield* inTurn(turn, () => proposeRegistryEvent(l.registryDeps, root, inception));
          yield* until(() => registry.regser !== null, "the outside registry");
          const credential = acdcmap(root.pre, {
            regid: registry.regk!,
            schema: ADDRESS,
            attribute: {
              d: "",
              i: holder.group,
              dt: "2026-01-01T00:00:00.000000+00:00",
              ...ADDRESS_ATTRIBUTES,
            },
          });
          const { grant } = yield* proposeGroupIssuance(l.ops.issuance, {
            credential,
            options: { recipient: holder.group, message: "" },
          });
          return grant;
        });

        // The next operation's Grant goes through its whole round meanwhile.
        const second = yield* issue(issuer.device);
        yield* until(
          () => pendingGrants(holder.device.role, group).some(({ grant }) => grant !== outside),
          "the second Grant",
          120_000,
        );
        const grant = pendingGrants(holder.device.role, group)
          .find((pending) => pending.grant !== outside)!.grant;
        yield* receive(holder.device, group, grant);
        assert.equal((yield* ended(issuer.device, second)).state, "issued");

        yield* withAgent(world, issuer.account, function* (agent) {
          const { issuance } = agent.runtime.operations!;
          const waiting = groupRoundProposals(issuance, { grant: outside })
            .map(({ kind, approved }) => ({ kind, approved }));
          assert.deepEqual(waiting, [{ kind: "qry", approved: false }]);
        });
      } finally {
        yield* holder.device.close();
        yield* issuer.device.close();
      }
    }),
});
