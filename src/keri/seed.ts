/**
 * The account seed's wire, both sides. One HTTP exchange with the
 * account's CustodyAgent, `POST {custody URL}/{agent AID}/seed`, `application/cesr` both ways:
 *
 * - the request: an `exn` on {@link SEED_ROUTE} with `{ root }`, signed by the edge, with the
 *   header `CESR-DESTINATION: {custodian AID}` as KERIpy sets it on a CESR POST. The header is
 *   advisory: custody refuses a request whose header names anyone else and otherwise judges it on
 *   its signature;
 * - the reply: sealed to the edge's key and signed by the custodian, as `src/keri/essr.ts` seals
 *   it: the custodian's KEL, the `/essr/req` exchange, and a sealed box holding an inner `exn`
 *   signed by the custodian with `{ root, seed, request }`, `request` the SAID of the request's
 *   `exn`, which the edge checks, so a captured reply opens for no other request. The KEL comes first because custody rotates its
 *   member when a rotation of the root opens, at any moment: an edge whose copy of the custodian's
 *   KEL came from a pairing read made just before could not verify a reply signed with the key
 *   that came after.
 */
import { MtrDex, Signer, Vrsn_1_0 } from "cesr";
import { call, type Operation } from "effection";
import { type AgentRuntime, exchange, type Hab, type Kever } from "keri-ts/runtime";
import { EssrRefused, openEssr, sealEssr } from "./essr.ts";

/** The request's route; custody's Exchanger authenticates requests on it. */
export const SEED_ROUTE = "/custody/seed";
/** The route of the inner exchange the sealed payload carries. */
const REPLY_ROUTE = "/custody/seed/reply";

/** A new account seed: 32 random bytes as a qb64 Ed25519 seed, what a keri-ts keystore takes. */
export function newAccountSeed(): string {
  const raw = crypto.getRandomValues(new Uint8Array(32));
  try {
    return new Signer({ code: MtrDex.Ed25519_Seed, raw, transferable: false }).qb64;
  } finally {
    raw.fill(0);
  }
}

/** The keystore secret `createHabery` and `openWebWallet` take for an account seed. */
export function keystoreSecret(seed: string): { seed: string; aeid: string } {
  return { seed, aeid: new Signer({ qb64: seed, transferable: false }).verfer.qb64 };
}

/** The header KERIpy sets on a CESR POST: the AID the message is for. */
export const DESTINATION_HEADER = "CESR-DESTINATION";

/** A seed request: its wire bytes and the SAID of its `exn`, which the reply cites. */
export interface SeedRequest {
  wire: Uint8Array;
  said: string;
}

/** The edge's request for the seed of `root`, signed by the edge (a non-transferable cigar). */
export function seedRequest(edge: Hab, root: string): SeedRequest {
  const [request] = exchange(SEED_ROUTE, { root }, { sender: edge.pre, pvrsn: Vrsn_1_0 });
  const wire = edge.endorse(request, { pipelined: false, gvrsn: Vrsn_1_0 });
  return { wire, said: request.said! };
}

/**
 * The reply: `seed` for `root` in answer to the request whose `exn` has the SAID `request`, sealed
 * to `edgeKey` (the edge's qb64 key, which is its AID) and signed by `custodian` with its current
 * key, with the custodian's KEL as its own store holds it.
 */
export function seedReply(
  custodian: Hab,
  edgeKey: string,
  answer: { root: string; seed: string; request: string },
): Uint8Array {
  return sealEssr({
    sender: custodian,
    recipient: edgeKey,
    recipientKey: edgeKey,
    route: REPLY_ROUTE,
    attributes: answer,
  }).wire;
}

/** What an edge expects of a seed reply: whose it is, for which root, to which request. */
export interface SeedReplyExpectation {
  root: string;
  /** The account's custodian member. */
  custodian: string;
  /** The SAID of the request's `exn` this edge sent. */
  request: string;
}

/** A reply that did not open, or opened as someone other than the account's custodian. */
export class SeedReplyRefused extends Error {
  override name = "SeedReplyRefused";
}

/**
 * Whether `custodian`'s current key, in the store of `root`, is the last key of the root's current
 * key state, or, after custody rotated its member for a rotation of the root that has not
 * committed (or was abandoned), the key the root's one next-key digest commits to.
 */
function isRootsCustodian(root: Kever, custodian: Kever): boolean {
  const key = custodian.verfers[0];
  const isLastKey = root.verfers.at(-1)?.qb64 === key.qb64;
  const hasOneNextDigest = root.ndigers.length === 1;
  const isCommittedTo = hasOneNextDigest && root.ndigers[0].verify(key.qb64b);
  return isLastKey || isCommittedTo;
}

/**
 * Open a reply in the store of `edge` and return the seed. The store must hold the root's KEL,
 * from the pairing read; the custodian's KEL, which the pairing read also carries, comes with the
 * reply up to the key that signed it, so a rotation of the custodian member after the pairing read
 * does not stop the reply opening ({@link openEssr}). Then it must be the account's custodian:
 * `custodian`, whose current key, in this store, is the root's ({@link isRootsCustodian}); and the
 * inner exchange must name `root` and cite the request this edge sent.
 */
export function* openSeedReply(
  runtime: AgentRuntime,
  edge: Hab,
  reply: Uint8Array,
  expected: SeedReplyExpectation,
): Operation<string> {
  let opened;
  try {
    opened = yield* openEssr(runtime, edge, reply);
  } catch (error) {
    if (!(error instanceof EssrRefused)) throw error;
    throw new SeedReplyRefused(`The seed reply did not open: ${error.reason}`);
  }
  const { db } = runtime.hby;
  const root = db.getKever(expected.root);
  const custodian = db.getKever(expected.custodian);
  const isFromCustodian = opened.sender === expected.custodian;
  const isRootsOwn = !!root && !!custodian && isRootsCustodian(root, custodian);
  if (!isFromCustodian || !isRootsOwn) {
    throw new SeedReplyRefused("The seed reply is not from the account's custodian");
  }
  const { inner } = opened;
  const attributes = inner.ked?.a as
    | { root?: unknown; seed?: unknown; request?: unknown }
    | undefined;
  const isSeedReply = inner.route === REPLY_ROUTE;
  const namesRoot = attributes?.root === expected.root;
  const carriesSeed = typeof attributes?.seed === "string";
  if (!isSeedReply || !namesRoot || !carriesSeed) {
    throw new SeedReplyRefused("The seed reply carries no seed for this root");
  }
  const citesRequest = attributes?.request === expected.request;
  if (!citesRequest) throw new SeedReplyRefused("The seed reply answers another request");
  return attributes!.seed as string;
}

/** Where an edge asks for the seed: the custodian's agent, the root and the custodian member. */
export interface SeedTarget {
  /** The custodian's agent, `{custody URL}/{agent AID}`, from the pairing read. */
  url: string;
  root: string;
  custodian: string;
}

/** Custody refused a seed request: 403 when the sender is not the root's current edge. */
export class SeedRequestRefused extends Error {
  override name = "SeedRequestRefused";
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/**
 * The device's side: ask the account's custodian for the seed of `root` as `edge`, in one POST
 * to `{url}/seed` (`url` is the custodian's agent, `{custody URL}/{agent AID}`, from the pairing
 * read), and open the reply in the store of `runtime` ({@link openSeedReply}), expecting it to
 * cite the request sent. The request names the custodian in `CESR-DESTINATION`. Throws
 * {@link SeedRequestRefused} with the status when custody refuses.
 */
export function* requestSeed(
  runtime: AgentRuntime,
  edge: Hab,
  target: SeedTarget,
): Operation<string> {
  const request = seedRequest(edge, target.root);
  const { status, reply } = yield* call(async () => {
    const response = await fetch(`${target.url}/seed`, {
      method: "POST",
      headers: { "content-type": "application/cesr", [DESTINATION_HEADER]: target.custodian },
      body: request.wire as BodyInit,
    });
    return { status: response.status, reply: new Uint8Array(await response.arrayBuffer()) };
  });
  if (status !== 200) {
    throw new SeedRequestRefused(status, new TextDecoder().decode(reply) || "Seed refused");
  }
  return yield* openSeedReply(runtime, edge, reply, { ...target, request: request.said });
}
