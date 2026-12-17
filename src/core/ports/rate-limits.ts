/** Attempts counted per key within one minute; the core names the minute and the key. */
export interface RateLimitStore {
  /** Count one more attempt of `key` in `minute`; the count of that minute's key after it. */
  hit(minute: number, key: string): Promise<number>;
  /** Forget every count of a minute before `minute`; how many it forgot. */
  prune(minute: number): Promise<number>;
}
