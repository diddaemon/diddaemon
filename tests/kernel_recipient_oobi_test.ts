/**
 * An issuer names its recipient by OOBI, or by an AID its agent already resolved or this host
 * serves. A recipient the agent cannot learn ends the issuance with the reason: an OOBI nothing
 * answers fails at the operation's deadline with the last transport failure, an OOBI that serves
 * another identifier's key state fails at once, and an AID the agent never resolved fails at once,
 * asking for the holder's OOBI. A holder on another diddaemon host takes, holds and presents a
 * credential issued to its OOBI, as one on the issuer's own host does.
 */
import { strict as assert } from "node:assert";
import { call, type Operation, run } from "effection";
import { createHabery } from "keri-ts/db/lmdb";
import { CREDENTIAL_BUDGET_MS } from "../src/kernel/operations.ts";
import { Wallet } from "@keri-ts/wallet";
import { createWalletBaser } from "@keri-ts/wallet/lmdb";
import { enroll, openWorld, prepareHolder, readPairing, untilAsync } from "./helpers/kernel.ts";
import { ATTRIBUTES, poll, present, receiveCredential } from "./helpers/relay.ts";
import { ADDRESS } from "./helpers/schemas.ts";

const options = { sanitizeOps: false, sanitizeResources: false };

/** An identifier no store in the test holds the key state of. */
function* stranger(): Operation<string> {
  const hby = yield* createHabery({
    name: crypto.randomUUID(),
    temp: true,
    skipConfig: true,
    bran: "throwawayBran01234567",
  });
  try {
    return hby.makeHab("stranger").pre;
  } finally {
    yield* hby.close(true);
  }
}

/** A port nothing listens on. */
function closedPort(): number {
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const { port } = listener.addr as Deno.NetAddr;
  listener.close();
  return port;
}

/** A server that answers every path with what `oobi` answers: another identifier's key state. */
function relayingServer(oobi: string): { origin: string; close(): Promise<void> } {
  const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, async () => {
    const answer = await fetch(oobi);
    return new Response(await answer.arrayBuffer(), {
      status: answer.status,
      headers: { "content-type": answer.headers.get("content-type") ?? "application/cesr" },
    });
  });
  return { origin: `http://127.0.0.1:${server.addr.port}`, close: () => server.shutdown() };
}

Deno.test({
  ...options,
  name:
    "an unresolvable OOBI fails at the deadline, an OOBI of another identifier and an AID the " +
    "agent never resolved fail at once, each with its reason",
  fn: async () => {
    await run(function* () {
      const world = yield* openWorld();
      const issuer = yield* enroll(world, "service");
      const holder = yield* enroll(world, "edge");
      const [absent, unresolved] = [yield* stranger(), yield* stranger()];
      yield* prepareHolder(world, holder.device, holder.group, issuer.group);
      const relay = (yield* readPairing(holder.device)).agent!;
      const path = relay.oobi.slice(0, relay.oobi.indexOf("/oobi/"));
      const relaying = relayingServer(`${path}/oobi/${holder.group}/mailbox/${relay.aid}`);
      const issue = (recipient: Record<string, string>) =>
        issuer.device.request("/v1/issuer/credentials", {
          schema: ADDRESS,
          recipient,
          attributes: ATTRIBUTES,
        });
      const ended = (id: string) =>
        poll(
          () => issuer.device.request(`/v1/credential-operations/${id}`),
          (r) => r.body.state !== "pending",
          "the issuance to end",
          60_000,
        );
      try {
        const unreachable = `http://127.0.0.1:${closedPort()}/oobi/${absent}/controller`;
        const mismatched = `${relaying.origin}/oobi/${absent}/controller`;
        const [down, other, bare] = [
          yield* issue({ oobi: unreachable }),
          yield* issue({ oobi: mismatched }),
          yield* issue({ aid: unresolved }),
        ];
        for (const answer of [down, other, bare]) {
          assert.equal(answer.status, 202, JSON.stringify(answer.body));
        }
        assert.equal(down.body.credential.holder, absent);
        assert.equal(bare.body.credential.holder, unresolved);

        const refused = yield* ended(other.body.operation_id);
        assert.equal(refused.body.state, "failed", JSON.stringify(refused.body));
        assert.match(
          refused.body.reason,
          new RegExp(`The OOBI ${mismatched} does not carry the key state of ${absent}`),
        );
        const unknown = yield* ended(bare.body.operation_id);
        assert.equal(unknown.body.state, "failed", JSON.stringify(unknown.body));
        assert.match(
          unknown.body.reason,
          new RegExp(`has not resolved ${unresolved}: name the recipient by its OOBI`),
        );

        // Nothing answers: the agent tries again after a growing pause until the deadline.
        yield* untilAsync(async () => {
          const [row] = await world.sql<{ last_error: string | null }[]>`SELECT last_error
            FROM operations WHERE id=${down.body.operation_id}`;
          return !!row?.last_error?.includes("transport-failed");
        }, "the agent to report the unreachable OOBI");
        world.deadlines.advance(CREDENTIAL_BUDGET_MS);
        const lapsed = yield* ended(down.body.operation_id);
        assert.equal(lapsed.body.state, "failed", JSON.stringify(lapsed.body));
        assert.match(
          lapsed.body.reason,
          new RegExp(
            `deadline .* passed: The holder's OOBI ${unreachable} failed: transport-failed`,
          ),
        );
        // No answer carries what a fetched OOBI served.
        for (const reason of [refused.body.reason, unknown.body.reason, lapsed.body.reason]) {
          assert.ok(reason.length < 400, reason);
        }
      } finally {
        yield* call(() => relaying.close());
        yield* holder.device.close();
        yield* issuer.device.close();
      }
    });
  },
});

Deno.test({
  ...options,
  name:
    "an issuer issues by OOBI to a holder on another diddaemon host, then asks it by OOBI for " +
    "a presentation and verifies it",
  fn: async () => {
    await run(function* () {
      const issuing = yield* openWorld();
      const holding = yield* openWorld();
      const issuer = yield* enroll(issuing, "service");
      const lane = yield* receiveCredential(holding, issuer, {
        issuerWorld: issuing,
        *issue(group, holderOobi) {
          assert.ok(!holderOobi.startsWith(issuing.origin), "the holder is on the other host");
          const issued = yield* issuer.device.request("/v1/issuer/credentials", {
            schema: ADDRESS,
            recipient: { oobi: holderOobi },
            attributes: ATTRIBUTES,
          });
          assert.equal(issued.status, 202, JSON.stringify(issued.body));
          assert.equal(issued.body.credential.holder, group);
          return issued.body.operation_id as string;
        },
      });
      const walletDb = yield* createWalletBaser({ name: crypto.randomUUID(), temp: true });
      try {
        const { hby, runtime } = lane.device.role;
        const wallet = new Wallet({
          hby,
          registry: runtime.acdc!.store,
          exc: runtime.exc,
          db: walletDb,
        });
        yield* call(() => wallet.recordAdmission(lane.grant, lane.admit, { consent: true }));
        // The issuer verifies too, asking the holder on the other host by its OOBI.
        const shared = yield* present(issuing, issuer, lane.device, wallet, lane, "two-hosts");
        assert.equal(shared.result.body.state, "verified", JSON.stringify(shared.result.body));
      } finally {
        yield* walletDb.close(true);
        yield* lane.device.close();
        yield* issuer.device.close();
      }
    });
  },
});
