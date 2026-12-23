/**
 * The holder's agent resolves the schema of a credential by the OOBI the issuer's agent introduces,
 * and keri-ts pins the bytes only when they are the SAID's. The issuer's agent sends the Grant
 * whether or not the holder resolves the schema; a holder that never does leaves it unanswered, and
 * the issuance ends at the Grant's own exchange deadline, saying what it waited for. The issuer root's
 * other members are introduced to the schema too, so none keeps its copy of the Grant waiting on it.
 */
import { strict as assert } from "node:assert";
import { call, run, scoped } from "effection";
import { type Habery, timestampMicros } from "keri-ts/runtime";
import {
  discovered,
  enroll,
  openIssuance,
  openWorld,
  prepareHolder,
  readPairing,
  receive,
  until,
  untilAsync,
} from "./helpers/kernel.ts";
import { ATTRIBUTES, poll } from "./helpers/relay.ts";
import { ADDRESS, address } from "./helpers/schemas.ts";
import { useShiftedTime } from "./fixtures/time.ts";
import { freePort } from "./helpers/ports.ts";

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
const closedUrl = () => `http://127.0.0.1:${freePort()}/oobi/${ADDRESS}`;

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
            "Issuance expired: the Grant's exchange deadline passed while it was waiting for the " +
              "holder's key exchange reply",
          );
          assert.equal(failed.body.expired_phase, "holder_key_exchange");
        }
      } finally {
        yield* call(() => tampered.close());
        yield* holder.device.close();
        yield* issuer.device.close();
      }
    });
  },
});

Deno.test({
  ...options,
  name: "the issuer root's other members resolve the schema of the Grant their group sends, so " +
    "no copy of it waits in their missing-schema escrow",
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld();
      const issuer = yield* enroll(world, "service");
      const holder = yield* enroll(world, "edge");
      try {
        yield* prepareHolder(world, holder.device, holder.group, issuer.group);
        const issued = yield* issuer.device.request("/v1/issuer/credentials", {
          schema: ADDRESS,
          recipient: yield* discovered(issuer.device, "holder@example.test"),
          attributes: ATTRIBUTES,
        });
        assert.equal(issued.status, 202, JSON.stringify(issued.body));
        yield* receive(holder.device, holder.device.role.hby.habs.get(holder.group)!);
        const done = yield* poll(
          () => issuer.device.request(`/v1/credential-operations/${issued.body.operation_id}`),
          (r) => r.body.state !== "pending",
          "issued",
        );
        assert.equal(done.body.state, "issued", JSON.stringify(done.body));
        // Each member keeps a copy of the group's Grant; one without the schema would hold it in
        // the missing-schema escrow, verified again on every escrow pass, until it expires.
        const escrowed = (hby: Habery) => [...hby.db.emse?.getTopItemIter() ?? []].length;
        const device = issuer.device.role.hby;
        yield* until(
          () => !!device.db.schema.get(ADDRESS) && escrowed(device) === 0,
          "the issuer's edge to resolve the schema",
        );
        yield* untilAsync(async () =>
          await run(() =>
            scoped(function* () {
              const custody = yield* world.custody.agentForTest(issuer.account);
              return !!custody.hby.db.schema.get(ADDRESS) && escrowed(custody.hby) === 0;
            })
          ), "the issuer's custodian to resolve the schema");
      } finally {
        yield* holder.device.close();
        yield* issuer.device.close();
      }
    });
  },
});
