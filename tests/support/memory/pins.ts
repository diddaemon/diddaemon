import type { Pin, PinStore } from "../../../src/core/ports/role-identities.ts";

/** A process's pins over one array of the memory engine's state. */
export class MemoryPinStore implements PinStore {
  constructor(private readonly pins: Pin[]) {}

  held(slot: string): Promise<string | undefined> {
    return Promise.resolve(this.pins.find((pin) => pin.slot === slot)?.aid);
  }

  all(): Promise<Pin[]> {
    return Promise.resolve([...this.pins].sort((a, b) => a.slot.localeCompare(b.slot)));
  }

  pin(slot: string, aid: string, at: Date): Promise<string> {
    const held = this.pins.find((pin) => pin.slot === slot);
    if (held) return Promise.resolve(held.aid);
    this.pins.push({ slot, aid, pinnedAt: at });
    return Promise.resolve(aid);
  }
}
