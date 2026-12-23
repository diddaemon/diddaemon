/**
 * A holder that diddaemon does not host takes a credential issued to its OOBI. The holder is a
 * plain keri-ts controller with its own HTTP endpoint, its `controller` location, and no tenant,
 * account or agent here; its endpoint serves no schema. The issuer's agent learns it from its OOBI,
 * introduces the account and the schema's data OOBI, and sends the Grant with no condition on the
 * holder's endpoint. The holder resolves the schema itself, its Grant waiting in keri-ts's
 * missing-schema escrow until then, approves the key exchange and admits, and the issuer reads the
 * credential issued.
 */
import { strict as assert } from "node:assert";
import { call, ensure, type Operation, run, sleep, spawn } from "effection";
import { createHabery } from "keri-ts/db/lmdb";
import {
  createAgentRuntime,
  FetchHttpClient,
  type Hab,
  type Habery,
  pendingIssuanceGrants,
  receiveIssuance,
  Roles,
  runAgentRuntime,
  settleRuntimeIngress,
  systemClock,
} from "keri-ts/runtime";
import type { AgentRuntime } from "keri-ts/runtime";
import { createProtocolHandler } from "@keri-ts/hosting";
import { enroll, openWorld, until } from "./helpers/kernel.ts";
import { ATTRIBUTES, poll } from "./helpers/relay.ts";
import { ADDRESS } from "./helpers/schemas.ts";

const options = { sanitizeOps: false, sanitizeResources: false };

/** When the outside holder's endpoint first took the Grant, and the schema requests it refused. */
interface Seen {
  grantAt?: number;
  schemaAsked: number;
}

/**
 * A plain keri-ts controller served at its own HTTP endpoint: a location and a `controller` end
 * role for its own identifier, so its OOBI is `{url}/oobi/{aid}/controller`. A `/oobi/{said}`
 * request for anything but its own identifier is answered 404: this holder serves no schema.
 */
function* outsideHolder(): Operation<
  { hby: Habery; runtime: AgentRuntime; hab: Hab; oobi: string; seen: Seen }
> {
  const hby = yield* createHabery({
    name: crypto.randomUUID(),
    temp: true,
    skipConfig: true,
    bran: "outsideBran0123456789",
  });
  yield* ensure(() => hby.close(true));
  const hab = hby.makeHab("outside");
  // keri-ts runs DH issuance only with KRAM on; its default caches, no diddaemon windows.
  const runtime = yield* createAgentRuntime(hby, new FetchHttpClient(), systemClock, {
    kram: { enabled: true },
  });
  yield* ensure(() => runtime.close());
  yield* spawn(() => runAgentRuntime(runtime, { hab, pollMailbox: false }));
  const handler = createProtocolHandler(runtime, { serviceHab: hab, hostedPrefixes: [hab.pre] });
  const seen: Seen = { schemaAsked: 0 };
  const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, async (request) => {
    const path = new URL(request.url).pathname;
    const oobi = path.match(/^\/oobi\/([^/]+)/)?.[1];
    if (oobi && oobi !== hab.pre) {
      seen.schemaAsked++;
      return new Response("not served here", { status: 404 });
    }
    if (request.method !== "GET" && seen.grantAt === undefined) {
      const body = await request.clone().text();
      if (body.includes("/ipex/grant")) seen.grantAt = performance.now();
    }
    return await handler(request);
  });
  yield* ensure(() =>
    call(async () => {
      await server.shutdown();
      await handler.close?.();
    })
  );
  const url = `http://127.0.0.1:${server.addr.port}`;
  yield* settleRuntimeIngress(runtime, [
    hab.makeLocScheme(url, hab.pre, "http"),
    hab.makeEndRole(hab.pre, Roles.controller, true),
  ]);
  return { hby, runtime, hab, oobi: `${url}/oobi/${hab.pre}/controller`, seen };
}

Deno.test({
  ...options,
  name: "a plain keri-ts controller that serves no schema takes a credential issued to its OOBI",
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld();
      const issuer = yield* enroll(world, "service");
      try {
        const holder = yield* outsideHolder();
        const issued = yield* issuer.device.request("/v1/issuer/credentials", {
          schema: ADDRESS,
          recipient: { oobi: holder.oobi },
          attributes: ATTRIBUTES,
        });
        assert.equal(issued.status, 202, JSON.stringify(issued.body));
        assert.equal(issued.body.credential.holder, holder.hab.pre);

        // Watch the holder's store closely enough to time the Grant's wait for its schema.
        let pinnedAt: number | undefined;
        let acceptedAt: number | undefined;
        let grant: string | undefined;
        yield* spawn(function* () {
          for (;;) {
            if (pinnedAt === undefined && holder.hby.db.schema.get(ADDRESS)) {
              pinnedAt = performance.now();
            }
            grant ??= pendingIssuanceGrants(holder.runtime.operations!.issuance, {
              hab: holder.hab,
            })[0]?.grant;
            if (grant && acceptedAt === undefined) acceptedAt = performance.now();
            yield* sleep(2);
          }
        });
        yield* until(() => !!grant, "the Grant at the outside holder", 120_000);

        const received = yield* receiveIssuance(
          holder.runtime.results,
          holder.runtime.operations!.issuance,
          {
            grant: grant!,
            message: "",
            timeoutMs: 60_000,
          },
        );
        assert.equal(received.outcome, "admitted", JSON.stringify(received));
        const done = yield* poll(
          () => issuer.device.request(`/v1/credential-operations/${issued.body.operation_id}`),
          (r) => r.body.state !== "pending",
          "issued",
        );
        assert.equal(done.body.state, "issued", JSON.stringify(done.body));
        assert.equal(holder.seen.schemaAsked, 0, "no one asked the holder's endpoint for a schema");

        // What the Grant waited on its schema at the holder, printed for the record: the schema is
        // introduced before the Grant on the same route, so it normally arrives first.
        const arrived = holder.seen.grantAt!;
        console.log(
          `outside holder: schema pinned ${(arrived - pinnedAt!).toFixed(0)} ms before the ` +
            `Grant arrived; the Grant read pending ${(acceptedAt! - arrived).toFixed(0)} ms after`,
        );
      } finally {
        yield* issuer.device.close();
      }
    });
  },
});
