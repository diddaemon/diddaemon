/**
 * Where the core reads the time. Every timestamp the logic compares against (a due time, a
 * deadline, an expiry, a usage day, a rate-limit window) comes from here and is passed to the
 * stores as a value, so an engine's own clock never decides an outcome.
 */
export interface Clock {
  now(): Date;
}

export const systemClock: Clock = { now: () => new Date() };

/** The UTC calendar day of `at`, as `YYYY-MM-DD`. */
export function utcDay(at: Date): string {
  return at.toISOString().slice(0, 10);
}
