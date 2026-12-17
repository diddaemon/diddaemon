/** The wait before a first retry. */
const BASE_MS = 250;
/** The longest wait between two tries of one item. */
const CEILING_MS = 30_000;

/**
 * When an item whose send failed `attempts` times (at least one) may be tried again at `now`: a
 * wait that doubles with each failure up to {@link CEILING_MS}. The one backoff of the gateway's
 * deliveries and a role's reports, so neither drops a row nor retries it in a tight loop.
 */
export function retryAt(now: Date, attempts: number): Date {
  const wait = Math.min(BASE_MS * 2 ** Math.max(0, attempts - 1), CEILING_MS);
  return new Date(now.getTime() + wait);
}
