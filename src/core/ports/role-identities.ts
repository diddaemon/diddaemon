/**
 * The service AIDs a process has pinned, by the slot they identify: the gateway
 * pins each role process (`agent`, `registry`, `custody`) in `role_identities`, and each role
 * pins the gateway (`gateway`) in its own `peers`. A pin is made once and never replaced.
 */
export interface Pin {
  slot: string;
  aid: string;
  pinnedAt: Date;
}

/** What reads see of a process's pins. */
export interface PinReads {
  /** The AID pinned at `slot`, if any. */
  held(slot: string): Promise<string | undefined>;
  /** Every pin. */
  all(): Promise<Pin[]>;
}

/** A process's pins. */
export interface PinStore extends PinReads {
  /**
   * Pin `aid` at `slot` at `at`, unless the slot already holds an AID; returns the AID the slot
   * holds afterwards. The first pin wins and no later call replaces it, so the caller compares
   * the answer with the AID it meant to pin.
   */
  pin(slot: string, aid: string, at: Date): Promise<string>;
}
