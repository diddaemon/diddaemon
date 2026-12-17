/**
 * Introductions to a tenant's registrar: any observer, of this deployment or another, posts its
 * KEL to `POST {registrar}/introductions` and may then pull the registrar's registries in bulk.
 * Public registry evidence is open to anyone (docs/integration.md section 11): an introduction
 * supplies the keys the registrar's KRAM authenticates the observer's pulls with, and is not an
 * approval step. keri-ts keeps the registrar's observers in memory, so an observer introduces
 * itself again after the registrar restarts.
 *
 * What protects the service is bounds, not an allowlist: an introduction is at most
 * {@link MAX_INTRODUCTION_BYTES} of key events of one AID and nothing else, a registrar takes at
 * most {@link INTRODUCTIONS_PER_MINUTE} a minute from everyone together, and it holds at most
 * {@link MAX_INTRODUCED} introduced observers, forgetting the one introduced longest ago first.
 */
import { parseBytes, SerderKERI } from "cesr";

/** The largest introduction a registrar reads: a KEL of a few dozen events. */
export const MAX_INTRODUCTION_BYTES = 32_768;
/** Introductions one registrar takes a minute, from every observer together. */
export const INTRODUCTIONS_PER_MINUTE = 60;
/** Introduced observers one registrar holds at once. */
export const MAX_INTRODUCED = 1000;

const MINUTE_MS = 60_000;
/** The key event types a KEL holds. */
const KEY_EVENTS = new Set(["icp", "rot", "ixn", "dip", "drt"]);

/** Why an introduction is refused, and the HTTP status that says so. */
export class IntroductionRefused extends Error {
  constructor(readonly status: 400 | 413 | 415 | 429, message: string) {
    super(message);
    this.name = "IntroductionRefused";
  }
}

/**
 * The AID whose KEL `bytes` is: every message is a key event of that one AID, starting at its
 * inception. Anything else, a reply, an exchange or another AID's event included, is refused.
 */
export function introducedAid(bytes: Uint8Array): string {
  let frames;
  try {
    frames = parseBytes(bytes);
  } catch {
    throw new IntroductionRefused(400, "Expected a KEL in CESR");
  }
  const events = frames.map((frame) => frame.body);
  const first = events[0];
  const isEvent = (event: unknown): event is SerderKERI =>
    event instanceof SerderKERI && KEY_EVENTS.has(event.ilk ?? "") && !!event.pre;
  if (!isEvent(first) || first.sn !== 0) {
    throw new IntroductionRefused(400, "Expected a KEL from its inception");
  }
  if (!events.every((event) => isEvent(event) && event.pre === first.pre)) {
    throw new IntroductionRefused(400, "Expected the key events of one AID and nothing else");
  }
  return first.pre!;
}

/**
 * One registrar's introduction bounds: the minute's count, and the observers it introduced in
 * the order they were last introduced. Held by the registrar's request handling alone.
 */
export class Introductions {
  #minute = -1;
  #count = 0;
  /** Introduced AIDs, oldest introduction first. */
  readonly #introduced = new Set<string>();

  /** Count one introduction at `now`; refuses it once the minute's are spent. */
  admit(now: number): void {
    const minute = Math.floor(now / MINUTE_MS);
    if (minute !== this.#minute) {
      this.#minute = minute;
      this.#count = 0;
    }
    if (this.#count >= INTRODUCTIONS_PER_MINUTE) {
      throw new IntroductionRefused(429, "Too many introductions; try again next minute");
    }
    this.#count++;
  }

  /**
   * Record `aid` as introduced now; the AIDs to forget, introduced longest ago, so that at most
   * {@link MAX_INTRODUCED} are held.
   */
  introduce(aid: string): string[] {
    this.#introduced.delete(aid);
    this.#introduced.add(aid);
    const forgotten: string[] = [];
    for (const held of this.#introduced) {
      if (this.#introduced.size - forgotten.length <= MAX_INTRODUCED) break;
      forgotten.push(held);
    }
    for (const aid of forgotten) this.#introduced.delete(aid);
    return forgotten;
  }

  /** How many introduced observers are held. */
  get size(): number {
    return this.#introduced.size;
  }

  /** Whether the observer `aid` is introduced and held. */
  has(aid: string): boolean {
    return this.#introduced.has(aid);
  }
}
