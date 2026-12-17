/**
 * The holder's agent resolves the schema of a credential by the OOBI the issuer's agent introduces,
 * and keri-ts pins the bytes only when they are the SAID's. The issuer's agent sends the Grant
 * whether or not the holder resolves the schema; a holder that never does leaves it unanswered, and
 * the issuance ends at the Grant's own exchange deadline with keri-ts's reason.
 */
import { strict as assert } from "node:assert";
import { call, run, scoped } from "effection";
import { timestampMicros } from "keri-ts/runtime";
import {
  enroll,
  openIssuance,
  openWorld,
  prepareHolder,
  readPairing,
  untilAsync,
} from "./helpers/kernel.ts";
import { ATTRIBUTES, poll } from "./helpers/relay.ts";
import { ADDRESS, address } from "./helpers/schemas.ts";
import { useShiftedTime } from "./fixtures/time.ts";

const options = { sanitizeOps: false, sanitizeResources: false };

/** A server that answers every path with the address schema's bytes, its title changed. */
function tamperedServer(): { url: string; close(): Promise<void> } {
  const sed = JSON.parse(new TextDecoder().decode(address.raw));
  const body = new TextEncoder().encode(JSON.stringify({ ...sed, title: "Not the address" }));
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    () => new Response(body, { headers: { "content-type": "application/schema+json" } }),
  );
  return {
    url: `http://127.0.0.1:${server.addr.port}/oobi/${ADDRESS}`,
    close: () => server.shutdown(),
  };
}

/** A URL on a port nothing listens on. */
function closedUrl(): string {
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const { port } = listener.addr as Deno.NetAddr;
  listener.close();
  return `http://127.0.0.1:${port}/oobi/${ADDRESS}`;
}

Deno.test({
  ...options,
  name: "tampered schema bytes are refused, and an issuance whose schema the holder never " +
    "resolves ends at its exchange deadline as expired",
  fn: async () => {
    await run(function* () {
      const time = yield* useShiftedTime();
      const world = yield* openWorld();
      const issuer = yield* enroll(world, "service");
      const holder = yield* enroll(world, "edge");
      const tampered = tamperedServer();
      try {
        yield* prepareHolder(world, holder.device, holder.group, issuer.group);
        const relay = (yield* readPairing(holder.device)).agent!;
        const path = relay.oobi.slice(0, relay.oobi.indexOf("/oobi/"));
        const to = {
          holder: holder.group,
          oobi: `${path}/oobi/${holder.group}/mailbox/${relay.aid}`,
        };
        const unreachable = closedUrl();
        const ids = [
          yield* openIssuance(world, issuer, to, ATTRIBUTES, tampered.url),
          yield* openIssuance(world, issuer, to, ATTRIBUTES, unreachable),
        ];
        // The holder's CustodyAgent tried each, and keeps neither.
        yield* untilAsync(async () =>
          await run(() =>
            scoped(function* () {
              const custody = yield* world.custody.agentForTest(holder.account);
              return !!custody.hby.db.eoobi.get(tampered.url) &&
                !!custody.hby.db.eoobi.get(unreachable);
            })
          ), "the holder's agent to try both schema OOBIs");
        yield* scoped(function* () {
          const custody = yield* world.custody.agentForTest(holder.account);
          assert.equal(custody.hby.db.eoobi.get(tampered.url)?.state, "invalid-schema-oobi");
          assert.equal(custody.hby.db.eoobi.get(unreachable)?.state, "transport-failed");
          assert.ok(!custody.hby.db.schema.get(ADDRESS), "no bytes were pinned");
        });
        // The Grants went out regardless; each issuance waits on the holder until the Grant's own
        // exchange deadline, and keri-ts ends it there.
        const deadlines: number[] = [];
        for (const id of ids) {
          const open = yield* poll(
            () => issuer.device.request(`/v1/credential-operations/${id}`),
            (r) => !!r.body.exchange?.deadline,
            "the Grant's exchange deadline",
          );
          assert.equal(open.body.state, "pending", JSON.stringify(open.body));
          deadlines.push(Number(timestampMicros(open.body.exchange.deadline)! / 1000n));
        }
        time.set(Math.max(...deadlines));
        for (const id of ids) {
          const failed = yield* poll(
            () => issuer.device.request(`/v1/credential-operations/${id}`),
            (r) => r.body.state !== "pending",
            "the issuance to end at its exchange deadline",
            30_000,
          );
          assert.equal(failed.body.state, "failed", JSON.stringify(failed.body));
          assert.equal(
            failed.body.reason,
            "Issuance expired: The selected Grant reached its original exchange deadline",
          );
        }
      } finally {
        yield* call(() => tampered.close());
        yield* holder.device.close();
        yield* issuer.device.close();
      }
    });
  },
});
