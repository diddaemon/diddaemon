/**
 * The gate of enrollment as stages: what keri-ts 2.3.0's
 * `/multisig/icp` and `/multisig/rot` proposals do between two plain runtimes, before any stage
 * relies on them. Custody's member `c` proposes to the service member `s`, which sits behind an
 * agent identifier served over HTTP; `c`'s Poster delivers each exn. Neither runtime is a
 * diddaemon Agent, and no diddaemon database is used.
 *
 * Questions answered, in the order of the tests:
 * 1. an unsigned embedded inception is accepted and held, and the receiver can sign and join;
 * 2. a `rot` naming a changed member list is held, not applied and not rejected;
 * 3. the receiver finds a held proposal by its members and its group, with no operation id;
 * 4. sending the proposal again changes nothing;
 * 5. all of it crosses HTTP through the Poster.
 */
import { strict as assert } from "node:assert";
import type { SerderKERI } from "cesr";
import { call, ensure, type Operation, run, spawn } from "effection";
import { createHabery } from "keri-ts/db/lmdb";
import {
  createAgentRuntime,
  Deck,
  DELIVERY_WAIT_MS,
  FetchHttpClient,
  type Hab,
  type Habery,
  messagize,
  multisigInceptExn,
  type MultisigMessage,
  multisigRotateExn,
  type PosterOutcomes,
  Roles,
  rotate,
  runAgentRuntime,
  settleRuntimeIngress,
  signGroupMessage,
  systemClock,
} from "keri-ts/runtime";
import type { AgentRuntime } from "keri-ts/runtime";
import { createProtocolHandler } from "@keri-ts/hosting";
import { PROTOCOL } from "../src/keri/protocol.ts";
import { rootInception } from "../src/keri/root.ts";
import { introduction } from "../src/kernel/keri.ts";

const options = { sanitizeOps: false, sanitizeResources: false };
const ALIAS = "account";

interface Party {
  hby: Habery;
  runtime: AgentRuntime;
  member: Hab;
}

/** A temporary Habery with its runtime and a delivery worker, closed with the caller's scope. */
function* openParty(alias: string): Operation<Party> {
  const hby = yield* createHabery({
    name: crypto.randomUUID(),
    temp: true,
    skipConfig: true,
    bran: `${alias}Bran0123456789abc`.slice(0, 21),
  });
  yield* ensure(() => hby.close(true));
  const runtime = yield* createAgentRuntime(hby, new FetchHttpClient(), systemClock);
  yield* ensure(() => runtime.close());
  yield* spawn(() => runAgentRuntime(runtime, { pollMailbox: false }));
  return { hby, runtime, member: hby.makeHab(alias) };
}

/** What the HTTP listener of the service side saw. */
interface Seen {
  method: string;
  path: string;
  type: string | null;
  status: number;
}

/**
 * The service member's agent identifier served over HTTP, as the service agent serves it: a
 * non-transferable endpoint with a location and a `controller` role, and the member's `agent`
 * end role naming it, so a sender's Poster reaches the member at the endpoint's URL.
 */
function* serveAgent(party: Party): Operation<{ endpoint: Hab; seen: Seen[] }> {
  const { hby, runtime, member } = party;
  const endpoint = hby.makeHab("agent", undefined, {
    transferable: false,
    icount: 1,
    isith: "1",
    toad: 0,
  });
  const handler = createProtocolHandler(runtime, {
    serviceHab: endpoint,
    hostedPrefixes: [endpoint.pre],
  });
  const seen: Seen[] = [];
  const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, async (request) => {
    const response = await handler(request);
    seen.push({
      method: request.method,
      path: new URL(request.url).pathname,
      type: request.headers.get("content-type"),
      status: response.status,
    });
    return response;
  });
  yield* ensure(() =>
    call(async () => {
      await server.shutdown();
      await handler.close?.();
    })
  );
  const url = `http://127.0.0.1:${server.addr.port}/${endpoint.pre}`;
  yield* settleRuntimeIngress(runtime, [
    endpoint.makeLocScheme(url, endpoint.pre, "http"),
    endpoint.makeEndRole(endpoint.pre, Roles.controller, true),
    member.makeEndRole(endpoint.pre, Roles.agent, true),
  ]);
  return { endpoint, seen };
}

/** Both sides, the service member reachable through its agent over HTTP. */
function* openPair() {
  const service = yield* openParty("service");
  const custody = yield* openParty("custody");
  const { endpoint, seen } = yield* serveAgent(service);
  // Custody learns the service member as today's enrollment delivers it: the member's KEL, the
  // agent identifier's inception, its location and the member's `agent` end role.
  yield* settleRuntimeIngress(
    custody.runtime,
    introduction(service.hby, service.member, endpoint),
  );
  return { service, custody, seen, endpoint };
}
type Pair = ReturnType<typeof openPair> extends Operation<infer P> ? P : never;

const keyOf = (hby: Habery, pre: string) => hby.db.getKever(pre)!.verfers[0].qb64;
const nextOf = (hby: Habery, pre: string) => hby.db.getKever(pre)!.ndigers[0].qb64;

/** Sign `event` with `member`'s current key at signing index `index`, and attach it. */
function signed(member: Hab, event: SerderKERI, index: number, ondex?: number): Uint8Array {
  const key = member.kever!.verfers[0].qb64;
  const sigers = member.mgr.sign(event.raw, {
    pubs: [key],
    indexed: true,
    indices: [index],
    ...(ondex === undefined ? {} : { ondices: [ondex] }),
  });
  return messagize(event, { sigers, pipelined: false, gvrsn: PROTOCOL });
}

/** Custody endorses the prepared wrapper, and its Poster delivers it with the sender's key state. */
function* send({ custody, service }: Pair, prepared: MultisigMessage) {
  const message = signGroupMessage(custody.member, service.member.pre, prepared);
  yield* deliver(custody, message);
  return message;
}

function* deliver(custody: Party, message: ReturnType<typeof signGroupMessage>) {
  const { postman } = custody.runtime;
  const outcomes: PosterOutcomes = new Deck();
  postman.sendExchange({
    src: message.src,
    dest: message.recipient,
    topic: "multisig",
    sender: message.src,
    genus: message.genus,
    msgs: [message.message],
  }, outcomes);
  const outcome = yield* postman.wait(outcomes, DELIVERY_WAIT_MS);
  assert.equal(outcome.kin, "sent", JSON.stringify(outcome));
}

/** A held proposal as the receiver reads it back. */
interface Held {
  said: string;
  route: string;
  gid: string;
  smids: string[];
  rmids: string[];
  from: string;
}

/** Every `route` exn the receiver holds, read from the same store the Multiplexor writes. */
function heldProposals(hby: Habery, route: string): Held[] {
  const held: Held[] = [];
  for (const [, exn] of hby.db.exns.getTopItemIter()) {
    if (exn.route !== route) continue;
    const a = exn.ked!.a as { gid: string; smids: string[]; rmids: string[] };
    held.push({
      said: exn.said!,
      route,
      gid: a.gid,
      smids: a.smids,
      rmids: a.rmids,
      from: exn.pre!,
    });
  }
  return held;
}

const sameSet = (left: readonly string[], right: readonly string[]) =>
  new Set(left).size === new Set(right).size && right.every((m) => left.includes(m));

/** The held proposals of `route` that name exactly these members: the pairing read, with no id. */
function byMembers(
  hby: Habery,
  route: string,
  smids: readonly string[],
  rmids: readonly string[],
): Held[] {
  return heldProposals(hby, route).filter((p) =>
    sameSet(p.smids, smids) && sameSet(p.rmids, rmids)
  );
}

/** The root inception both members compute from their keys, as today's `expectedInception`. */
function expectedRoot({ service, custody }: Pair): SerderKERI {
  return rootInception(
    keyOf(service.hby, service.member.pre),
    keyOf(custody.hby, custody.member.pre),
    nextOf(custody.hby, custody.member.pre),
  );
}

/** Custody proposes the unsigned inception; the service member joins and signs it. */
function* proposeAndJoin(pair: Pair) {
  const { service, custody } = pair;
  const icp = expectedRoot(pair);
  const smids = [service.member.pre, custody.member.pre];
  // The root's next-key commitment is custody's alone, so its rotation members are custody.
  const rmids = [custody.member.pre];
  const prepared = yield* multisigInceptExn(custody.member, smids, rmids, icp, null, {
    recipient: service.member.pre,
  });
  const message = yield* send(pair, prepared);
  return { icp, smids, rmids, prepared, message };
}

/** The service member's contribution: join the group and sign index 0, as `makeGroupHab` does. */
function* join(pair: Pair, icp: SerderKERI, smids: string[], rmids: string[]) {
  const { service } = pair;
  service.hby.joinGroupHab(icp.pre!, ALIAS, service.member, smids, rmids);
  yield* settleRuntimeIngress(service.runtime, [signed(service.member, icp, 0)], { local: true });
}

Deno.test(
  "1. an unsigned embedded inception is held, and the receiver signs and joins it",
  options,
  async () => {
    await run(function* () {
      const pair = yield* openPair();
      const { service, custody, seen, endpoint } = pair;
      assert.equal(
        service.hby.db.getKever(custody.member.pre),
        null,
        "the receiver does not know the sender before the proposal",
      );

      const { icp, smids, rmids, message } = yield* proposeAndJoin(pair);

      // The embedded inception carries no signature of anyone's.
      const [held] = heldProposals(service.hby, "/multisig/icp");
      assert.ok(held, "the exn is stored");
      assert.equal(held.said, message.exnSaid);
      assert.equal(held.gid, icp.pre);
      assert.equal(service.hby.db.epath.get([held.said]).join("").length > 0, false);
      assert.deepEqual(service.hby.db.sigs.get([icp.pre!, icp.said!]), [], "no signature held");
      assert.equal(
        service.hby.db.getKever(icp.pre!),
        null,
        "an unsigned inception is not accepted",
      );
      // The sender's key state rode with the exn (Poster.sendExchange), so no prior introduction.
      assert.ok(
        service.hby.db.getKever(custody.member.pre),
        "the sender's KEL arrived with the exn",
      );
      // The proposal is the Multiplexor's: indexed by its embedded SAID, and `get` returns it.
      const [wrapper] = service.hby.db.exns.getTopItemIter();
      assert.equal(
        service.runtime.mux.get(embeddedSaid(wrapper[1])).length,
        1,
        "the Multiplexor indexes it under its embedded SAID",
      );
      assert.equal(heldProposals(service.hby, "/multisig/icp").length, 1);

      // The receiver signs and joins; it alone meets the root's threshold, so the group is accepted.
      yield* join(pair, icp, smids, rmids);
      assert.equal(service.hby.db.getKever(icp.pre!)?.said, icp.said, "the root is accepted");
      assert.ok(service.hby.habs.has(icp.pre!), "the receiver holds the group hab");

      // Over HTTP: every request the Poster made reached the receiver's agent path as CESR.
      assert.ok(seen.length >= 1, "the receiver's listener took a request");
      for (const request of seen) {
        assert.ok(["PUT", "POST"].includes(request.method), request.method);
        assert.equal(request.path, `/${endpoint.pre}`);
        assert.equal(request.type?.split(";")[0], "application/cesr");
        assert.ok(request.status < 300, `status ${request.status}`);
      }
    });
  },
);

Deno.test(
  "2. a rot naming a changed member list is held; one naming the current members is applied",
  options,
  async () => {
    await run(function* () {
      const pair = yield* openPair();
      const { service, custody } = pair;
      const { icp, smids, rmids } = yield* proposeAndJoin(pair);
      yield* join(pair, icp, smids, rmids);
      const gid = icp.pre!;

      // Custody rotates its member key (the group's next-key commitment is custody's), and has a
      // new member `x` the rotation would add.
      custody.member.rotate();
      const x = custody.hby.makeHab("added");
      const cNew = keyOf(custody.hby, custody.member.pre);
      const cNext = nextOf(custody.hby, custody.member.pre);
      const sKey = keyOf(service.hby, service.member.pre);
      const rotation = (keys: string[]) =>
        rotate(gid, keys, icp.said!, {
          sn: 1,
          isith: "1",
          ndigs: [cNext],
          nsith: "1",
          toad: 0,
          wits: [],
          cuts: [],
          adds: [],
          data: [],
          version: PROTOCOL,
        });

      // Changed members [s, c, x], fully signed by custody's new key alone (index 1): complete by
      // the event's own threshold and by the prior next-key commitment.
      const changed = rotation([sKey, cNew, keyOf(custody.hby, x.pre)]);
      const changedMembers = [service.member.pre, custody.member.pre, x.pre];
      const proposal = yield* multisigRotateExn(
        gid,
        custody.member,
        changedMembers,
        rmids,
        signed(custody.member, changed, 1, 0),
        { recipient: service.member.pre },
      );
      yield* send(pair, proposal);

      assert.equal(service.hby.db.getKever(gid)!.sn, 0, "the changed rot is not applied");
      assert.equal(service.hby.db.getKever(gid)!.said, icp.said);
      const [held] = byMembers(service.hby, "/multisig/rot", changedMembers, rmids);
      assert.ok(held, "the changed rot is held, not rejected");
      assert.equal(held.gid, gid);
      assert.equal(
        service.hby.db.sigs.get([gid, changed.said!]).length,
        0,
        "the receiver holds no signature of the rot",
      );

      // Control: the same signing, naming the current members, is applied on receipt. This shows
      // the changed rot was held for its member list and nothing else.
      const control = rotation([sKey, cNew]);
      const current = [service.member.pre, custody.member.pre];
      const same = yield* multisigRotateExn(
        gid,
        custody.member,
        current,
        rmids,
        signed(custody.member, control, 1, 0),
        { recipient: service.member.pre },
      );
      yield* send(pair, same);
      assert.equal(service.hby.db.getKever(gid)!.sn, 1, "the current-members rot is applied");
      assert.equal(service.hby.db.getKever(gid)!.said, control.said);
    });
  },
);

Deno.test(
  "3. a held proposal is found by its members and group, with no operation id",
  options,
  async () => {
    await run(function* () {
      const pair = yield* openPair();
      const { service, custody } = pair;
      const { icp, smids, rmids } = yield* proposeAndJoin(pair);

      const found = byMembers(service.hby, "/multisig/icp", smids, rmids);
      assert.equal(found.length, 1);
      const [held] = found;
      assert.equal(held.gid, icp.pre, "the proposal names the group the receiver computes");
      assert.equal(held.from, custody.member.pre);
      // The payload is the members and the group, and nothing else: no operation id, introduction
      // or deadline.
      const exn = [...service.hby.db.exns.getTopItemIter()].map(([, e]) => e)
        .find((e) => e.said === held.said)!;
      assert.equal((exn.ked!.a as { i: string }).i, service.member.pre, "`i` is the recipient");
      assert.ok((exn.ked as { e?: unknown }).e, "the inception rides as the exn's `e` embed");
      assert.deepEqual(Object.keys(exn.ked!.a as object).sort(), ["gid", "i", "rmids", "smids"]);
      // Members that differ find nothing.
      assert.deepEqual(byMembers(service.hby, "/multisig/icp", [service.member.pre], rmids), []);
      assert.deepEqual(
        byMembers(service.hby, "/multisig/icp", [service.member.pre, "Eunknown"], rmids),
        [],
      );
    });
  },
);

Deno.test("4. sending the same proposal again changes nothing", options, async () => {
  await run(function* () {
    const pair = yield* openPair();
    const { service, custody } = pair;
    const { icp, smids, rmids, prepared, message } = yield* proposeAndJoin(pair);
    const state = () => ({
      exns: heldProposals(service.hby, "/multisig/icp").map((p) => p.said),
      index: service.hby.db.meids.get([embeddedSaid(prepared[0])]).map((s) => s.qb64),
      accepted: service.hby.db.getKever(icp.pre!)?.said,
    });
    const before = state();
    assert.deepEqual(before.exns, [message.exnSaid]);

    // The identical bytes, before the receiver has joined.
    yield* deliver(custody, message);
    assert.deepEqual(state(), before, "the identical exn adds nothing");

    // A freshly signed wrapper of the same event: a new exn SAID, the same proposal.
    const again = signGroupMessage(
      custody.member,
      service.member.pre,
      yield* multisigInceptExn(
        custody.member,
        smids,
        rmids,
        icp,
        null,
        { recipient: service.member.pre },
      ),
    );
    assert.notEqual(again.exnSaid, message.exnSaid);
    yield* deliver(custody, again);
    const after = state();
    assert.deepEqual(
      after.index.sort(),
      [message.exnSaid, again.exnSaid].sort(),
      "both under one embedded SAID",
    );
    assert.equal(byMembers(service.hby, "/multisig/icp", smids, rmids).length, 2);
    assert.equal(
      new Set(byMembers(service.hby, "/multisig/icp", smids, rmids).map((p) => p.gid)).size,
      1,
    );

    // After the receiver joined, a re-send leaves the accepted root as it is.
    yield* join(pair, icp, smids, rmids);
    const joined = service.hby.db.getKever(icp.pre!)!;
    yield* deliver(custody, message);
    yield* deliver(custody, again);
    assert.equal(service.hby.db.getKever(icp.pre!)!.said, icp.said);
    assert.equal(service.hby.db.getKever(icp.pre!)!.sn, joined.sn);
    assert.equal(
      service.hby.habs.size,
      3,
      "no second group hab: the member, its agent endpoint and the root",
    );
  });
});

/** The index key of a proposal: the SAID of its embedded bundle (`e.d` of a v1 wrapper). */
function embeddedSaid(wrapper: SerderKERI): string {
  return (wrapper.ked as unknown as { e: { d: string } }).e.d;
}
