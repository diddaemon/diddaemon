import type { SerderKERI } from "cesr";
import type { Operation } from "effection";
import {
  type AgentRuntime,
  type Hab,
  type Habery,
  incept,
  loadAcceptedEndpointRole,
  messagize,
  multisigInceptExn,
  multisigRotateExn,
  Roles,
  rotate,
  settleRuntimeIngress,
  signGroupMessage,
} from "keri-ts/runtime";
import { PROTOCOL } from "../keri/protocol.ts";
import { rootInception, rootRotation } from "../keri/root.ts";
import { base64ToBytes, bytesToBase64 } from "../keri/bytes.ts";
import { groupKeys, type Member } from "./members.ts";

/** The account root's group record's name in every agent's keystore. */
export const ROOT = "account";

/** What a step works in: a store and its runtime (a role's shared one, or an account's agent). */
export interface KernelRole {
  hby: Habery;
  runtime: AgentRuntime;
}

/**
 * The members' current keys as `hby` holds them (every member's KEL must be in it), in key order,
 * and the custodian's next-key digest: what an account root's establishment events are made of.
 */
function memberKeys(hby: Habery, members: readonly Member[]): { keys: string[]; next: string } {
  const kever = (member: Member) => {
    const state = hby.db.getKever(member.aid);
    if (!state) throw new Error(`No key state for the ${member.role} member`);
    return state;
  };
  const custodian = members.find((m) => m.role === "custodian")!;
  return {
    keys: members.map((m) => kever(m).verfers[0].qb64),
    next: kever(custodian).ndigers[0].qb64,
  };
}

/**
 * The inception the account root of `members` must have, built from the members' current keys.
 *
 * An edge-led account's root is `[edge, custodian]`: {@link rootInception}, which the edge computes too. An
 * account's root is `[service, edge, custodian]` at `["1","1","0"]`, which the shared builder
 * does not cover; it is the event `makeGroupHab` makes for those members, built here with the
 * same `incept` options.
 */
export function expectedInception(hby: Habery, members: readonly Member[]): SerderKERI {
  const { keys, next } = memberKeys(hby, members);
  if (members.length === 2) return rootInception(keys[0], keys[1], next);
  const { isith, nsith } = groupKeys(members);
  return incept(keys, {
    isith,
    ndigs: [next],
    nsith,
    toad: 0,
    wits: [],
    cnfg: [],
    data: [],
    code: "E",
    version: PROTOCOL,
  });
}

/**
 * The rotation the account root `root` must have next, on its head as `hby` holds it, to the
 * members `members` (the new edge in place of the old) at their current keys.
 *
 * An edge-led account's is {@link rootRotation}, which the new edge computes too. A service-led account's is the
 * event `rotateGroupHab` makes for `[service, edge, custodian]` at `["1","1","0"]`, built here with
 * the same `rotate` options; its lead, the service signer, authors it.
 */
export function expectedRotation(
  hby: Habery,
  root: string,
  members: readonly Member[],
): SerderKERI {
  const head = hby.db.getKever(root);
  if (!head) throw new Error("No key state for the root");
  const { keys, next } = memberKeys(hby, members);
  const sn = head.sn + 1;
  if (members.length === 2) return rootRotation(root, head.said, sn, keys[0], keys[1], next);
  const { isith, nsith } = groupKeys(members);
  return rotate(root, keys, head.said, {
    sn,
    isith,
    ndigs: [next],
    nsith,
    toad: 0,
    wits: [],
    cuts: [],
    adds: [],
    data: [],
    version: PROTOCOL,
  });
}

/**
 * The rotation this store has accepted for the root `root` when its latest establishment event is
 * a rotation to exactly the keys of `members` (the new edge in place of the old, every member at
 * its current keys), else undefined. A rerun after the root was accepted at the rotation finds
 * its event here, where the head the rotation followed is no longer the root's.
 */
export function acceptedRotation(
  hby: Habery,
  root: string,
  members: readonly Member[],
): SerderKERI | undefined {
  const kever = hby.db.getKever(root);
  const event = kever && hby.db.getEvtSerder(root, kever.lastEst.d);
  if (event?.ilk !== "rot") return undefined;
  const { keys } = memberKeys(hby, members);
  const held = event.verfers.map((verfer) => verfer.qb64);
  return held.length === keys.length && held.every((key, at) => key === keys[at])
    ? event
    : undefined;
}

/** Every event of `pre`'s KEL as this store holds it. */
export function kel(hby: Habery, pre: string): Uint8Array[] {
  return [...hby.db.clonePreIter(pre, 0)];
}

/**
 * `pre`'s KEL as this store holds it, through its latest establishment event: the events that fix
 * its current keys, which is all a receiver needs to verify what `pre` signs now. The interaction
 * events after it are left out; a root anchors two for every credential it issues.
 */
export function keyState(hby: Habery, pre: string): Uint8Array[] {
  const latest = hby.db.getKever(pre)?.lastEst.d;
  const events: Uint8Array[] = [];
  if (!latest) return events;
  // Found by its SAID: the log keeps events a recovery rotation superseded, so positions in it are
  // not sequence numbers.
  for (const [, ordinal, said] of hby.db.fels.getAllItemIter(pre, 0)) {
    events.push(hby.db.cloneEvtMsg(pre, ordinal, said));
    if (said === latest) break;
  }
  return events;
}

/** The indices of the signatures this store holds on `pre`'s event `said`, accepted or escrowed. */
export function signedAt(hby: Habery, pre: string, said: string): number[] {
  return hby.db.sigs.get([pre, said]).map((siger) => siger.index);
}

/**
 * Whether this store holds `pre`'s event `said` with a signature at index 0 that verifies against
 * that event's first key, accepted or escrowed. Checked here and not taken from the store's
 * word, because an escrow keeps what it was handed.
 */
export function leadSigned(hby: Habery, pre: string, said: string): boolean {
  const event = hby.db.getEvtSerder(pre, said);
  const lead = event?.verfers[0];
  return !!lead &&
    hby.db.sigs.get([pre, said]).some((siger) =>
      siger.index === 0 && lead.verify(siger.raw, event!.raw)
    );
}

/** `pre`'s event `said` as this store holds it, with every signature it holds on it. */
export function signedEvent(hby: Habery, pre: string, said: string): Uint8Array {
  const event = hby.db.getEvtSerder(pre, said);
  if (!event) throw new Error(`No event ${said} is held for ${pre}`);
  return messagize(event, { sigers: hby.db.sigs.get([pre, said]), pipelined: false });
}

/**
 * Whether this store has accepted `pre`'s rotation `said` and its group record's members follow
 * it. keri-ts writes the members from accepted key state alone (`Habery.alignGroupMembers`); a
 * step calls it itself because no Counselor pass runs between acceptance and the step's return.
 * Nothing is written, and this is false, while a member's KEL is missing.
 */
export function alignRotation(hby: Habery, pre: string, said: string): boolean {
  return hby.db.getKever(pre)?.said === said && hby.alignGroupMembers(pre) !== "unattributed";
}

/**
 * What a sender needs to reach `member`, which has no location of its own, through the agent
 * identifier its `agent` end role names: the member's and the agent identifier's key states
 * ({@link keyState}), the agent's location reply and the member's end-role reply, as this store
 * accepted them. keri-ts's Poster then delivers to the member at the agent's location. A root's
 * later interaction events reach a peer with the root's exchanges, which keri-ts sends behind the
 * sender's whole KEL.
 */
export function introduction(hby: Habery, member: Hab, agent: Hab): Uint8Array[] {
  return [
    ...keyState(hby, member.pre),
    ...keyState(hby, agent.pre),
    agent.loadLocScheme(agent.pre),
    loadAcceptedEndpointRole(member, agent.pre, Roles.agent),
  ];
}

export const encode = (messages: readonly Uint8Array[]): string => {
  const bytes = new Uint8Array(messages.reduce((n, m) => n + m.length, 0));
  let at = 0;
  for (const message of messages) {
    bytes.set(message, at);
    at += message.length;
  }
  return bytesToBase64(bytes);
};

/** Process base64 CESR the way an OOBI response lands, then run the escrows once. */
export function* ingest(runtime: AgentRuntime, ...material: string[]): Operation<void> {
  yield* settleRuntimeIngress(runtime, material.map(base64ToBytes));
}

/**
 * Deliver signed KEL material from the local `src` to `dest` at the endpoint `dest` advertises
 * (its location and end role, as this store holds them), the way keri-ts sends a KEL stream to
 * a peer: a Poster stream, raw CESR. Throws unless every target took it, so a step retries.
 */
export function* deliver(
  runtime: AgentRuntime,
  src: string,
  dest: string,
  msgs: Uint8Array[],
): Operation<void> {
  const sent = runtime.postman.sendStream({ src, dest, topic: "/replay", msgs }, { notify: true });
  const outcome = yield* runtime.postman.wait(sent);
  if (outcome.kin !== "sent") {
    throw new Error(
      `Delivery to ${dest} ${outcome.kin}: ${"error" in outcome ? outcome.error : ""}`,
    );
  }
}

/**
 * Propose the root's inception `icp`, unsigned, to the member `recipient` as `member`'s
 * `/multisig/icp` exn, and deliver it through the Poster, which sends `member`'s key state ahead
 * of it. keri-ts indexes repeated proposals of one event under its SAID, so a re-run sends it
 * again freely. Throws unless the recipient's endpoint took it, so a step retries.
 */
export function* proposeInception(
  runtime: AgentRuntime,
  member: Hab,
  recipient: string,
  smids: readonly string[],
  rmids: readonly string[],
  icp: SerderKERI,
): Operation<void> {
  const prepared = yield* multisigInceptExn(member, smids, rmids, icp, null, { recipient });
  yield* sendProposal(runtime, member, recipient, prepared);
}

/**
 * Propose the root `group`'s rotation `rot`, unsigned, to the member `recipient` as `member`'s
 * `/multisig/rot` exn naming the members the rotation has (`smids`, in key order) and the members
 * whose next keys commit (`rmids`: `groupKeys(members).rmids`, or the receiver holds the proposal
 * as a change of members), and deliver it through the Poster. Repeated proposals of one event are
 * indexed under its SAID, so a re-run sends it again freely. Throws unless the recipient's
 * endpoint took it, so a step retries.
 */
export function* proposeRotation(
  runtime: AgentRuntime,
  member: Hab,
  recipient: string,
  group: string,
  smids: readonly string[],
  rmids: readonly string[],
  rot: SerderKERI,
): Operation<void> {
  const prepared = yield* multisigRotateExn(group, member, smids, rmids, rot, { recipient });
  yield* sendProposal(runtime, member, recipient, prepared);
}

/** Sign `prepared` as `member` and deliver it to `recipient` through the Poster. */
function* sendProposal(
  runtime: AgentRuntime,
  member: Hab,
  recipient: string,
  prepared: Parameters<typeof signGroupMessage>[2],
): Operation<void> {
  const message = signGroupMessage(member, recipient, prepared);
  const sent = runtime.postman.sendExchange({
    src: message.src,
    dest: message.recipient,
    topic: "multisig",
    sender: message.src,
    genus: message.genus,
    msgs: [message.message],
  }, { notify: true });
  const outcome = yield* runtime.postman.wait(sent);
  if (outcome.kin !== "sent") {
    throw new Error(
      `The proposal to ${recipient} ${outcome.kin}: ${"error" in outcome ? outcome.error : ""}`,
    );
  }
}
