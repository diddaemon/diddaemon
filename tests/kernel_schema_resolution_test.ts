/**
 * The holder's agent resolves the schema of a credential by the OOBI the issuer's agent introduces,
 * and keri-ts pins the bytes only when they are the SAID's. An issuance whose schema OOBI serves
 * other bytes, or cannot be fetched, never sends its Grant: the issuer's agent asks again after a
 * growing pause and the operation fails at its deadline, saying why.
 */
import { strict as assert } from "node:assert";
import { call, run, scoped } from "effection";
import { CREDENTIAL_BUDGET_MS } from "../src/kernel/operations.ts";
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
  name: "tampered schema bytes are refused and an unreachable schema OOBI fails the issuance at " +
    "its deadline with the reason",
  fn: async () => {
    await run(function* () {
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
          agent: relay,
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
        // The issuer's agent found the schema missing at the holder's agent, and says so.
        yield* untilAsync(async () => {
          const rows = await world.sql<{ last_error: string | null }[]>`SELECT last_error
            FROM operations WHERE id IN ${world.sql(ids)}`;
          return rows.every((row) => row.last_error?.includes("has not resolved the schema"));
        }, "the issuer's agent to report the missing schema");
        world.deadlines.advance(CREDENTIAL_BUDGET_MS);
        for (const id of ids) {
          const failed = yield* poll(
            () => issuer.device.request(`/v1/credential-operations/${id}`),
            (r) => r.body.state !== "pending",
            "the issuance to fail at its deadline",
            30_000,
          );
          assert.equal(failed.body.state, "failed", JSON.stringify(failed.body));
          assert.match(
            failed.body.reason,
            new RegExp(
              `deadline .* passed: The holder's agent has not resolved the schema ${ADDRESS}`,
            ),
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
