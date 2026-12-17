import { type Operation } from "effection";
import { type Clock } from "../ports/clock.ts";
import type { PeerAnnouncements, PeerKeys } from "../ports/peer-keys.ts";
import type { Pin } from "../ports/role-identities.ts";

/** How far an internal request's `created` may be from the receiver's clock, in seconds. */
export const SIGNATURE_WINDOW_SECONDS = 30;
/** The least time between two resolutions of one pinned peer's OOBI, in milliseconds. */
export const REFRESH_INTERVAL_MS = 5_000;
const AID = /^[A-Za-z0-9_-]{44}$/;

/** A request from a process this one does not take requests from, or one that is not admissible. */
export class PeerRefused extends Error {
  override name = "PeerRefused";
}

/** A process this one talks to: the slot it fills, where it answers, and the AID configured for it. */
export interface PeerSpec {
  /** `agent`, `registry`, `custody` or `gateway`. */
  slot: string;
  /** The peer's internal base URL, where its OOBI and its announcement are served. */
  url: string;
  /** The AID an operator pinned ahead of the first start (`DIDDAEMON_<ROLE>_AID`). */
  aid?: string;
}

/** The pins of one process, in whichever store holds them. */
export interface PinBook {
  all(): Operation<Pin[]>;
  /** The AID the slot holds after this call; the first one pinned stays. */
  pin(slot: string, aid: string, at: Date): Operation<string>;
}

/** The state of one peer's identity in this process. */
export type PeerState = "waiting" | "pinned" | "refused";

/** A peer whose signature verified. */
export interface InternalCaller {
  slot: string;
  aid: string;
  /** The covered `DIDDaemon-Tenant`. */
  tenant: string;
  /** The exact bytes that were signed. */
  body: Uint8Array;
}

export interface InternalPeersOptions {
  specs: readonly PeerSpec[];
  book: PinBook;
  keys: PeerKeys;
  /** Required to establish a peer that has no configured AID. */
  announcements?: PeerAnnouncements;
  clock: Clock;
}

interface Peer {
  spec: PeerSpec;
  aid: string;
}

/**
 * Who a process's internal requests may come from: the peers it pinned, by
 * their KERI key state. Every process learns its peers the same way: the AID it is configured
 * with, else the one the peer announces, resolved at the peer's OOBI and then pinned
 * ({@link establish}). A request is admissible when its signing AID is one pinned AID, its
 * signature verifies against that AID's current key, it is fresh, and its nonce is new. A request
 * naming any other AID costs nothing: no resolution and no lookup.
 *
 * A signature whose key is not the one held makes the verifier resolve that pinned peer's OOBI
 * once, at most every {@link REFRESH_INTERVAL_MS} per AID, and check again; so a peer's rotation is
 * followed without a restart. A pin is never replaced.
 */
export class InternalPeers {
  readonly #states = new Map<string, PeerState>();
  readonly #refusals = new Map<string, string>();
  readonly #refreshed = new Map<string, number>();
  /** The pins as the last establish read them, for the requests in between. */
  #pins?: Pin[];
  /** Nonces seen inside the window, oldest first, by the time they stop mattering (ms). */
  readonly #nonces = new Map<string, number>();

  constructor(private readonly options: InternalPeersOptions) {
    for (const spec of options.specs) this.#states.set(spec.slot, "waiting");
  }

  /** The state of `slot`'s identity. */
  state(slot: string): PeerState {
    return this.#states.get(slot) ?? "refused";
  }

  /** Why `slot` is refused, while it is. */
  refusal(slot: string): string | undefined {
    return this.#refusals.get(slot);
  }

  /** True once every peer's identity is resolved and pinned, and none has been refused since. */
  ready(): boolean {
    return this.options.specs.every((spec) => this.#states.get(spec.slot) === "pinned");
  }

  /**
   * Resolve and pin the peer at `slot`: its configured AID, else the one it announces. Run
   * again on a pinned slot it checks the peer still announces the pinned AID. A slot pinned to
   * another AID is refused, and stays so; nothing is written over it. A peer that does not answer
   * leaves a pinned slot pinned.
   */
  *establish(slot: string): Operation<PeerState> {
    const spec = this.#spec(slot);
    const aid = spec.aid ?? (yield* this.options.announcements!.announced(spec.url));
    if (aid === undefined || !AID.test(aid)) return this.#unanswered(slot);
    // The pins are read here, on every establish (the peer check every 30 s), and kept for the
    // requests in between: a verified request reads no store.
    this.#pins = yield* this.options.book.all();
    const held = this.#pins.find((pin) => pin.slot === slot)?.aid;
    if (held !== undefined && held !== aid) return this.#refuse(slot, aid, held);
    this.#refreshed.set(refreshKey(spec, aid), this.#nowMs());
    const key = yield* this.options.keys.resolve(aid, oobiUrl(spec, aid));
    if (key === undefined) return this.#unanswered(slot);
    const pinned = yield* this.options.book.pin(slot, aid, this.options.clock.now());
    if (pinned !== aid) return this.#refuse(slot, aid, pinned);
    if (held === undefined) {
      this.#pins = [...(this.#pins ?? []), { slot, aid, pinnedAt: this.options.clock.now() }];
    }
    this.#refusals.delete(slot);
    return this.#set(slot, "pinned");
  }

  /**
   * Refuse a request whose `created` is outside the window or whose nonce is missing. It reads no
   * key and resolves nothing, so a stale or malformed request costs nothing.
   */
  checkFresh(created: number, nonce: string | undefined): void {
    if (Math.abs(this.#nowMs() / 1000 - created) > SIGNATURE_WINDOW_SECONDS) {
      throw new PeerRefused("request is outside the freshness window");
    }
    if (nonce === undefined || nonce === "") throw new PeerRefused("missing nonce");
  }

  /** The pinned peer whose AID is `resource`; any other AID is refused with no I/O beyond the pins. */
  *peerOf(resource: string): Operation<Peer> {
    if (!AID.test(resource)) throw new PeerRefused("unknown signer");
    const pins = this.#pins ?? (this.#pins = yield* this.options.book.all());
    for (const spec of this.options.specs) {
      if (pins.some((pin) => pin.slot === spec.slot && pin.aid === resource)) {
        return { spec, aid: resource };
      }
    }
    throw new PeerRefused("unknown signer");
  }

  /** The key `claimed` must be: the one held, or the one the peer's OOBI gives after a refresh. */
  *keyFor(peer: Peer, claimed: string): Operation<string> {
    const { keys } = this.options;
    if (keys.current(peer.aid) === claimed) return claimed;
    const now = this.#nowMs();
    const key = refreshKey(peer.spec, peer.aid);
    const last = this.#refreshed.get(key);
    if (last === undefined || now - last >= REFRESH_INTERVAL_MS) {
      this.#refreshed.set(key, now);
      yield* keys.resolve(peer.aid, oobiUrl(peer.spec, peer.aid));
    }
    if (keys.current(peer.aid) !== claimed) throw new PeerRefused("unknown signing key");
    return claimed;
  }

  /**
   * Remember a verified request's nonce for as long as its `created` would still be fresh;
   * refuses one seen already. The memory is the process's: a restart forgets it, so a route that
   * must not run twice is idempotent by the operation it names.
   */
  remember(peer: Peer, created: number, nonce: string): void {
    const now = this.#nowMs();
    for (const [seen, until] of this.#nonces) {
      if (until > now) break;
      this.#nonces.delete(seen);
    }
    const id = `${peer.aid}\u0000${nonce}`;
    if (this.#nonces.has(id)) throw new PeerRefused("replayed request");
    this.#nonces.set(id, (created + SIGNATURE_WINDOW_SECONDS) * 1000 + 1);
  }

  #spec(slot: string): PeerSpec {
    const spec = this.options.specs.find((candidate) => candidate.slot === slot);
    if (!spec) throw new Error(`No peer ${slot}`);
    return spec;
  }

  #set(slot: string, state: PeerState): PeerState {
    this.#states.set(slot, state);
    return state;
  }

  #unanswered(slot: string): PeerState {
    return this.#states.get(slot) === "pinned" ? "pinned" : this.#set(slot, "waiting");
  }

  #refuse(slot: string, offered: string, held: string): PeerState {
    this.#refusals.set(slot, `peer ${slot} offers ${offered} but ${held} is pinned`);
    return this.#set(slot, "refused");
  }

  #nowMs(): number {
    return this.options.clock.now().getTime();
  }
}

/** The budget of one peer AID's refreshes. */
function refreshKey(spec: PeerSpec, aid: string): string {
  return `${spec.slot}\u0000${aid}`;
}

/** The controller OOBI of `aid` at the peer's base URL. */
export function oobiUrl(spec: PeerSpec, aid: string): string {
  return `${spec.url}/oobi/${aid}/controller`;
}
