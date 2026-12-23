/**
 * Anyone who knows a holder's OOBI may send it messages. A plain keri-ts controller with no
 * tenant, account or grant on this host resolves the holder root's OOBI and sends it an IPEX Apply
 * and a challenge response. The holder's CustodyAgent, which keeps the root's mail, takes both in
 * through its own ingress (signatures, KRAM and escrows apply as for any message) and stores them
 * for the holder's edge, which receives them by polling its mailbox.
 */
import { strict as assert } from "node:assert";
import { run, scoped, spawn } from "effection";
import { createHabery } from "keri-ts/db/lmdb";
import {
  createAgentRuntime,
  FetchHttpClient,
  generateChallengeWords,
  resolveOobi,
  respondToChallenge,
  runAgentRuntime,
  sendIpexApply,
  systemClock,
} from "keri-ts/runtime";
import {
  enroll,
  openWorld,
  prepareHolder,
  readPairing,
  until,
  untilAsync,
} from "./helpers/kernel.ts";
import { ADDRESS } from "./helpers/schemas.ts";

const options = { sanitizeOps: false, sanitizeResources: false };

Deno.test({
  ...options,
  name: "a controller with no tenant, account or grant reaches a holder's agent with an IPEX " +
    "Apply and a challenge response, knowing only the holder's OOBI",
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld();
      const holder = yield* enroll(world, "edge");
      yield* prepareHolder(world, holder.device, holder.group, "", { learn: false });
      const relay = (yield* readPairing(holder.device)).agent!;
      const path = relay.oobi.slice(0, relay.oobi.indexOf("/oobi/"));
      const holderOobi = `${path}/oobi/${holder.group}/mailbox/${relay.aid}`;

      const hby = yield* createHabery({
        name: crypto.randomUUID(),
        temp: true,
        skipConfig: true,
        bran: "strangerBran012345678",
      });
      try {
        const hab = hby.makeHab("stranger");
        const runtime = yield* createAgentRuntime(hby, new FetchHttpClient(), systemClock, {});
        yield* spawn(() => runAgentRuntime(runtime, { hab }));
        const resolved = yield* resolveOobi(runtime.results, {
          oobiery: runtime.oobiery,
          db: hby.db,
        }, holderOobi);
        assert.equal(resolved.status.state, "resolved", JSON.stringify(resolved.status));

        const { exn: apply } = yield* sendIpexApply(
          {
            hby,
            reactor: runtime.reactor,
            protocol: runtime.protocol,
            postman: runtime.postman,
          },
          hab,
          { recipient: holder.group, schema: ADDRESS, attrs: {} },
        );
        const words = generateChallengeWords();
        const response = yield* respondToChallenge(
          { hby, http: runtime.http, clock: runtime.clock },
          hab,
          holder.group,
          words,
        );

        // The CustodyAgent took both in.
        yield* untilAsync(async () =>
          await run(() =>
            scoped(function* () {
              const custody = yield* world.custody.agentForTest(holder.account);
              return !!custody.hby.db.exns.get([apply.said!]) &&
                custody.hby.db.reps.get([hab.pre]).some((d) => d.qb64 === response.said);
            })
          ), "the holder's CustodyAgent to take the Apply and the challenge response");
        // The edge received both from its mailbox.
        const edge = holder.device.role.hby;
        yield* until(
          () =>
            !!edge.db.exns.get([apply.said!]) &&
            edge.db.reps.get([hab.pre]).some((d) => d.qb64 === response.said),
          "the holder's edge to receive the Apply and the challenge response",
        );
      } finally {
        yield* hby.close(true);
        yield* holder.device.close();
      }
    });
  },
});
