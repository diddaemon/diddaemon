/**
 * The account seed at custody, end to end through the roles, the
 * app and devices standing in for browsers (tests/helpers/kernel.ts). Custody releases the seed to
 * the account root's current edge member, on a request that edge signed, and to nobody else; the
 * reply is sealed to the edge's key and signed by the custodian, and the gateway only forwards it.
 */
import { openRotationOn } from "./helpers/unit-of-work.ts";
import { strict as assert } from "node:assert";
import { Cigar, MtrDex, Signer, Vrsn_1_0 } from "cesr";
import { call, type Operation, run } from "effection";
import { exchange, messagize, settleRuntimeIngress } from "keri-ts/runtime";

/** A rotation's deadline, which its opener supplies: an hour from now here. */
const inAnHour = () => new Date(Date.now() + 3_600_000);
import { outerExchange } from "../src/keri/essr.ts";
import {
  keystoreSecret,
  openSeedReply,
  SEED_ROUTE,
  seedRequest,
  SeedRequestRefused,
} from "../src/keri/seed.ts";
import { createHabery } from "keri-ts/db/lmdb";
import { base64ToBytes } from "../src/keri/bytes.ts";
import {
  authorRotation,
  custodySeed,
  type Device,
  enroll,
  obtainSeed,
  openDevice,
  openWorld,
  type Pairing,
  readPairing,
  untilAsync,
  type World,
} from "./helpers/kernel.ts";

const TEST = { sanitizeOps: false, sanitizeResources: false };

/** POST raw bytes to the custodian's seed route through the app; the status and reply. */
function* post(pairing: Pairing, body: Uint8Array, headers: Record<string, string> = {}) {
  const custodian = pairing.members.find((m) => m.role === "custodian")!;
  return yield* call(async () => {
    const response = await fetch(`${custodian.url}/seed`, {
      method: "POST",
      headers: { "content-type": "application/cesr", ...headers },
      body: body as BodyInit,
    });
    return { status: response.status, reply: new Uint8Array(await response.arrayBuffer()) };
  });
}

/** The status custody answers `device` asking for the seed of the account in `pairing`. */
function* refusal(device: Device, pairing: Pairing): Operation<number> {
  try {
    yield* obtainSeed(device, pairing);
  } catch (error) {
    if (error instanceof SeedRequestRefused) return error.status;
    throw error;
  }
  return 200;
}

/**
 * Requests that are not the edge's: the edge's AID as the sender with no signature, and with a
 * signature by another key presented as the edge's. Each is a well-formed exchange a gateway
 * could pass along as the edge's; custody's Exchanger accepts neither.
 */
function* forged(edge: Device, pairing: Pairing) {
  const root = pairing.group!.aid;
  const [request] = exchange(SEED_ROUTE, { root }, { sender: edge.edge.pre, pvrsn: Vrsn_1_0 });
  const unsigned = yield* post(pairing, request.raw);
  const other = new Signer({
    code: MtrDex.Ed25519_Seed,
    raw: crypto.getRandomValues(new Uint8Array(32)),
    transferable: false,
  });
  const signature = other.sign(request.raw) as Cigar;
  const wrongKey = yield* post(
    pairing,
    messagize(request, {
      cigars: [new Cigar({ code: signature.code, raw: signature.raw }, edge.signer.verfer)],
      pipelined: false,
    }),
  );
  // The edge's own signature on a request naming another root is refused too.
  const [elsewhere] = exchange(SEED_ROUTE, { root: edge.edge.pre }, {
    sender: edge.edge.pre,
    pvrsn: Vrsn_1_0,
  });
  const otherRoot = yield* post(pairing, edge.edge.endorse(elsewhere, { pipelined: false }));
  return [unsigned.status, wrongKey.status, otherRoot.status];
}

/**
 * The reply as the gateway carries it: the custodian's path on the app's origin, ciphertext only.
 * It opens in the edge's store and with no other key.
 */
function* replyOpensOnlyForTheEdge(world: World, device: Device, pairing: Pairing, seed: string) {
  const custodian = pairing.members.find((m) => m.role === "custodian")!;
  assert.ok(custodian.url!.startsWith(`${world.origin}/keri/custody/`), "through the gateway");
  const request = seedRequest(device.edge, pairing.group!.aid);
  const { status, reply } = yield* post(pairing, request.wire);
  assert.equal(status, 200);
  const wire = new TextDecoder("latin1").decode(reply);
  assert.ok(!wire.includes(seed) && !wire.includes(seed.slice(1)), "the seed is not in the clear");

  const stranger = yield* openDevice(world);
  try {
    const material = [
      ...pairing.members.flatMap((m) => m.introduction ? [base64ToBytes(m.introduction)] : []),
      base64ToBytes(pairing.group!.kel!),
    ];
    yield* settleRuntimeIngress(stranger.role.runtime, material);
    let strangerOpened: unknown;
    try {
      yield* openSeedReply(stranger.role.runtime, stranger.edge, reply, {
        root: pairing.group!.aid,
        custodian: custodian.aid,
        request: request.said,
      });
    } catch (error) {
      strangerOpened = error;
    }
    assert.match(String(strangerOpened), /did not open/, "the stranger's store opens nothing");
    // The sealed box itself, opened with the stranger's key: nothing.
    const said = outerExchange(reply)!.said!;
    const expected = { root: pairing.group!.aid, custodian: custodian.aid, request: request.said };
    const opened = yield* openSeedReply(device.role.runtime, device.edge, reply, expected);
    assert.equal(opened, seed);
    // The reply answers this request: a seed request this edge made for the same root, a moment
    // later, is another request, and the captured reply does not open for it.
    const another = seedRequest(device.edge, pairing.group!.aid);
    assert.notEqual(another.said, request.said);
    const replayed = yield* call(() =>
      run(() =>
        openSeedReply(device.role.runtime, device.edge, reply, {
          ...expected,
          request: another.said,
        })
      ).then(() => null, (error) => error)
    );
    assert.match(String(replayed), /another request/, "a reply made for a different request");
    const sealed = device.role.hby.db.getEssrs(said)!.map((part) => part.raw);
    const box = new Uint8Array(sealed.reduce((n, part) => n + part.length, 0));
    sealed.reduce((at, part) => (box.set(part, at), at + part.length), 0);
    assert.equal(stranger.role.hby.mgr.open(box, stranger.signer.verfer), null);
    assert.notEqual(device.role.hby.mgr.open(box, device.signer.verfer), null);
  } finally {
    yield* stranger.close();
  }
}

/** The seed opens a keystore: a keri-ts Habery takes it with its public half as the aeid. */
function* opensAKeystore(seed: string) {
  const hby = yield* createHabery({
    name: crypto.randomUUID(),
    temp: true,
    skipConfig: true,
    ...keystoreSecret(seed),
  });
  try {
    assert.equal(hby.mgr.aeid, keystoreSecret(seed).aeid);
  } finally {
    yield* hby.close(true);
  }
}

/**
 * The edge's requests carry `CESR-DESTINATION`, the custodian's AID, which custody checks against
 * its own and refuses on a mismatch with 400 (a request with no header is judged on its signature).
 */
function* destinationHeader(device: Device, pairing: Pairing) {
  const custodian = pairing.members.find((m) => m.role === "custodian")!;
  const realFetch = globalThis.fetch;
  const sent: (string | null)[] = [];
  globalThis.fetch = (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith("/seed")) sent.push(new Headers(init?.headers).get("cesr-destination"));
    return realFetch(input, init);
  };
  try {
    yield* obtainSeed(device, pairing);
  } finally {
    globalThis.fetch = realFetch;
  }
  // The app, in this process, forwards the request to custody with the header it carried.
  assert.deepEqual([...new Set(sent)], [custodian.aid], "the seed request names the custodian");
  const request = seedRequest(device.edge, pairing.group!.aid).wire;
  const wrong = yield* post(pairing, request, { "cesr-destination": device.edge.pre });
  assert.equal(wrong.status, 400, "a header that is not the custodian's");
  const right = yield* post(pairing, request, { "cesr-destination": custodian.aid });
  assert.equal(right.status, 200, "the custodian's own header");
}

/** Every refusal a ready account's custodian gives, and the reply's confinement to the edge. */
function* checkRelease(world: World, account: { account: string; device: Device; seed: string }) {
  const pairing = yield* readPairing(account.device);
  assert.equal(account.seed, yield* custodySeed(world, account.account));
  yield* opensAKeystore(account.seed);
  // A repeat request gets the same seed: it never changes.
  assert.equal(yield* obtainSeed(account.device, pairing), account.seed);
  const stranger = yield* openDevice(world);
  try {
    assert.equal(yield* refusal(stranger, pairing), 403, "a stranger is refused");
  } finally {
    yield* stranger.close();
  }
  assert.deepEqual(yield* forged(account.device, pairing), [403, 403, 403]);
  yield* replyOpensOnlyForTheEdge(world, account.device, pairing, account.seed);
  yield* destinationHeader(account.device, pairing);
}

Deno.test({
  ...TEST,
  name: "a holder's custodian releases the account seed to the root's edge and to nobody else",
  fn: () =>
    run(function* () {
      const world = yield* openWorld();
      const account = yield* enroll(world, "edge");
      try {
        console.log(`holder seed request ${account.seedMs.toFixed(0)} ms`);
        yield* checkRelease(world, account);
      } finally {
        yield* account.device.close();
      }
    }),
});

Deno.test({
  ...TEST,
  name:
    "a service-led account's custodian releases the account seed to the administrator's edge alone",
  fn: () =>
    run(function* () {
      const world = yield* openWorld();
      const account = yield* enroll(world, "service");
      try {
        console.log(`service-led account seed request ${account.seedMs.toFixed(0)} ms`);
        yield* checkRelease(world, account);
        // The service-led account's root is [service, edge, custodian]: the service signer, a member
        // with a key in the root, is not its edge.
        const pairing = yield* readPairing(account.device);
        const service = pairing.members.find((m) => m.role === "service")!;
        assert.notEqual(service.aid, account.device.edge.pre);
      } finally {
        yield* account.device.close();
      }
    }),
});

/** Wait until the rotation `id` is done; custody's and the agent's stages run all along. */
function* custodyUntilDone(world: World, id: string) {
  yield* untilAsync(async () => {
    const [row] = await world.sql`SELECT status FROM operations WHERE id=${id}`;
    return row.status === "done";
  }, "the rotation to finish");
}

/** Wait until the rotation `id` is open with custody's proposal reported: the edge is named. */
function* untilNamed(world: World, id: string) {
  yield* untilAsync(async () => {
    const [row] = await world.sql`SELECT outcome FROM operations WHERE id=${id}`;
    return !!row.outcome?.rotation;
  }, "custody to name the rotation");
}

Deno.test({
  ...TEST,
  name: "after a holder's rotation the new edge gets the same seed; the replaced and an " +
    "abandoned rotation's edges are refused",
  fn: () =>
    run(function* () {
      const world = yield* openWorld();
      const account = yield* enroll(world, "edge");
      const abandoned = yield* openDevice(world);
      const device = yield* openDevice(world);
      try {
        // An abandoned rotation: custody names it, the new edge never delivers, it fails.
        const first = yield* call(() =>
          openRotationOn(world.sql, account.account, abandoned.inception, inAnHour())
        );
        yield* untilNamed(world, first);
        // Time passes the deadline its opener set: custody gives up on it.
        world.deadlines.advance(2 * 3_600_000);
        yield* untilAsync(async () => {
          const [row] = await world.sql`SELECT status FROM operations WHERE id=${first}`;
          return row.status === "failed";
        }, "the abandoned rotation to fail");
        const atAbandon = yield* readPairing(account.device);
        assert.equal(yield* refusal(abandoned, atAbandon), 403, "an abandoned rotation's edge");
        // The root's edge is still the first edge.
        assert.equal(yield* obtainSeed(account.device, atAbandon), account.seed);

        // The roles' clock has moved on: this deadline is an hour after it.
        const later = new Date(world.deadlines.now().getTime() + 3_600_000);
        const id = yield* call(() =>
          openRotationOn(world.sql, account.account, device.inception, later)
        );
        yield* untilNamed(world, id);
        // Named but not countersigned: the new edge is not the root's edge yet.
        const named = yield* readPairing(device);
        yield* authorRotation(device);
        assert.equal(yield* refusal(device, named), 403, "a new edge before the rotation commits");
        yield* custodyUntilDone(world, id);

        const pairing = yield* readPairing(device);
        assert.equal(yield* obtainSeed(device, pairing), account.seed, "the same seed");
        assert.equal(yield* refusal(account.device, pairing), 403, "the replaced edge");
        assert.equal(yield* refusal(abandoned, pairing), 403, "the abandoned edge");
      } finally {
        yield* device.close();
        yield* abandoned.close();
        yield* account.device.close();
      }
    }),
});

Deno.test({
  ...TEST,
  name: "the root's edge opens the seed reply when custody rotated its member after the edge's " +
    "pairing read",
  fn: () =>
    run(function* () {
      const world = yield* openWorld();
      const account = yield* enroll(world, "edge");
      const next = yield* openDevice(world);
      try {
        // The edge reads the pairing data; then a password change opens a rotation and custody
        // rotates its member for it before the edge asks for the seed. The edge's copy of the
        // custodian's KEL is one event behind the key that signs the reply.
        const stale = yield* readPairing(account.device);
        const id = yield* call(() =>
          openRotationOn(world.sql, account.account, next.inception, inAnHour())
        );
        yield* untilNamed(world, id);
        const custodian = stale.members.find((m) => m.role === "custodian")!.aid;
        assert.equal(yield* obtainSeed(account.device, stale), account.seed);
        assert.equal(account.device.role.hby.db.getKever(custodian)!.sn, 1, "learned the rotation");
      } finally {
        yield* next.close();
        yield* account.device.close();
      }
    }),
});

Deno.test({
  ...TEST,
  name:
    "after a service-led account's rotation the new administrator edge gets the same seed and the " +
    "replaced one is refused",
  fn: () =>
    run(function* () {
      const world = yield* openWorld();
      const account = yield* enroll(world, "service");
      const device = yield* openDevice(world);
      try {
        const id = yield* call(() =>
          openRotationOn(world.sql, account.account, device.inception, inAnHour())
        );
        yield* custodyUntilDone(world, id);
        // The pairing read gives the new edge the root's KEL once custody countersigned.
        let pairing: Pairing | undefined;
        yield* untilAsync(async () => {
          pairing = await run(() => readPairing(device));
          return pairing.rotation?.state === "done";
        }, "the rotation in the pairing read");
        assert.equal(yield* obtainSeed(device, pairing!), account.seed, "the same seed");
        assert.equal(yield* refusal(account.device, pairing!), 403, "the replaced edge");
      } finally {
        yield* device.close();
        yield* account.device.close();
      }
    }),
});
