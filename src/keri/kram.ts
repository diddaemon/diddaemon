import type { KramConfig } from "keri-ts/runtime";

/**
 * KRAM is keri-ts's timeliness and replay protection for what a runtime receives: every query,
 * reply and exchange message is dated by its sender, and the receiver refuses one that is too old,
 * dated too far ahead, already seen, or dated after the exchange it belongs to closed. Each
 * receiver applies its own windows, measured on its own clock, to what reaches it; nobody else's
 * windows bind it. An exchange's lifetime runs from the date its opening message carries (the
 * sender's clock), and keri-ts ends its operations on the exchange (an issuance, a presentation,
 * an Unblind) at that opening date plus the lifetime the runtime holding them is configured with.
 *
 * This module names keri-ts's seven numbers (`[d, sl, ll, xl, psl, pll, pxl]`, one row) for what
 * each bounds, holds diddaemon's two configurations, the server agents' (one catchall row) and the
 * browser wallet's (a catchall row and a row for exchange messages), and turns either into
 * keri-ts's form. Browser-safe: the server reads its overrides in `src/roles/config.ts`.
 */
export interface KramWindows {
  /**
   * How far a sender's clock may be from the receiver's, either way (`d`). A message dated more
   * than this ahead of the receiver's clock is refused.
   */
  clockDriftMs: number;
  /**
   * How old, beyond the drift, a message signed by a single key may be when it arrives (`sl`).
   */
  singleKeyLagMs: number;
  /**
   * How old, beyond the drift, a message a group signs may be (`ll`): its members' signatures can
   * arrive apart, and it counts as arrived when the threshold is met. Account roots are groups.
   */
  multiKeyLagMs: number;
  /**
   * How long an exchange stays open from the date on its opening message (`xl`): a later message
   * of the exchange dated after it is refused, and keri-ts ends its operations on the exchange at
   * that moment (`Exchanger.exchangeDeadline`).
   */
  exchangeLifetimeMs: number;
  /**
   * How long past each of the three windows above KRAM keeps its record of a message (`psl - sl`,
   * `pll - ll`, `pxl - xl`). Replay protection needs none; keri-ts reads an exchange's deadline from
   * that record, so once it is pruned keri-ts can no longer say the exchange expired.
   */
  retentionMs: number;
}

const SECOND_MS = 1000;
const MINUTE_MS = 60 * SECOND_MS;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/**
 * Clock drift both sides tolerate: a holder's device clock is not ours, and keri-ts's own
 * default (one second) would refuse the answers of a browser whose clock runs a little fast.
 */
export const CLOCK_DRIFT_MS = 5 * MINUTE_MS;

/**
 * The server agents' windows (custody and every service agent) unless a deployment
 * overrides them (`kramWindowsFromEnv`). Except for exchange messages ({@link serverKramConfig}),
 * messages reach an agent by direct delivery, so the lags only cover transit and a group member's
 * late signature (keri-ts's own defaults). An exchange a service-led
 * account opens (an offered credential, a verifier's request) stays answerable for fifteen
 * minutes, and the service agent stays open for as long. KRAM keeps its records an hour past
 * each window, so an agent restarted within that hour still reads an expired exchange as expired.
 */
export const SERVER_KRAM: KramWindows = Object.freeze({
  clockDriftMs: CLOCK_DRIFT_MS,
  singleKeyLagMs: 5 * SECOND_MS,
  multiKeyLagMs: MINUTE_MS,
  exchangeLifetimeMs: 15 * MINUTE_MS,
  retentionMs: HOUR_MS,
});

/**
 * The browser wallet's windows for everything but exchanges: keri-ts's `WALLET_KRAM_CACHES`,
 * stated here so they are not a library default. A wallet reads its mailbox when its holder next
 * signs in, so it accepts what it reads there up to a day after it was sent (a query, a reply).
 * Its exchange messages have their own rows ({@link walletKramConfig}).
 */
export const WALLET_KRAM: KramWindows = Object.freeze({
  clockDriftMs: CLOCK_DRIFT_MS,
  singleKeyLagMs: DAY_MS,
  multiKeyLagMs: DAY_MS,
  exchangeLifetimeMs: DAY_MS,
  retentionMs: 0,
});

/**
 * The message types of exchange traffic: `xip` opens a v2 exchange (an Apply, an Offer or a Grant
 * that answers nothing), `exn` carries every later message of one (an Agree, an Admit, a Grant
 * answering an Agree, the DH and Unblind steps) and a group's proposals (`/multisig/*`).
 */
export const EXCHANGE_ILKS = ["xip", "exn"] as const;

/**
 * The windows for exchange messages, from the exchange lifetime: the one builder behind both the
 * wallet's rows and the server agents'. keri-ts requires the lags of a row to fit inside its
 * lifetime, and a message that waited in a mailbox relay but arrives inside the lifetime must still
 * be taken, so both lags equal the lifetime: an exchange message is taken up to the lifetime plus
 * the drift after its date, later than its exchange can still be answered. KRAM keeps each
 * exchange's record `retentionMs` past its deadline, so for that long keri-ts still reads the
 * exchange as expired.
 */
export function exchangeWindows(exchangeLifetimeMs: number, retentionMs: number): KramWindows {
  return validateKramWindows({
    clockDriftMs: CLOCK_DRIFT_MS,
    singleKeyLagMs: exchangeLifetimeMs,
    multiKeyLagMs: exchangeLifetimeMs,
    exchangeLifetimeMs,
    retentionMs,
  });
}

/**
 * Check windows as keri-ts requires them: nonnegative safe integers, a nonzero single-key lag, and
 * single-key lag <= multi-key lag <= exchange lifetime. Throws a RangeError naming the window.
 */
export function validateKramWindows(windows: KramWindows): KramWindows {
  for (const [name, value] of Object.entries(windows)) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new RangeError(`KRAM ${name} must be a nonnegative whole number of milliseconds`);
    }
  }
  const { singleKeyLagMs, multiKeyLagMs, exchangeLifetimeMs } = windows;
  if (singleKeyLagMs === 0) throw new RangeError("KRAM singleKeyLagMs must be above zero");
  if (singleKeyLagMs > multiKeyLagMs) {
    throw new RangeError("KRAM singleKeyLagMs may not exceed multiKeyLagMs");
  }
  if (multiKeyLagMs > exchangeLifetimeMs) {
    throw new RangeError("KRAM multiKeyLagMs may not exceed exchangeLifetimeMs");
  }
  return windows;
}

/** One row of keri-ts's KRAM caches, `[d, sl, ll, xl, psl, pll, pxl]`. */
function row(windows: KramWindows) {
  const { clockDriftMs, singleKeyLagMs, multiKeyLagMs, exchangeLifetimeMs, retentionMs } = windows;
  return [
    clockDriftMs,
    singleKeyLagMs,
    multiKeyLagMs,
    exchangeLifetimeMs,
    singleKeyLagMs + retentionMs,
    multiKeyLagMs + retentionMs,
    exchangeLifetimeMs + retentionMs,
  ] as const;
}

/**
 * keri-ts's KRAM option: enabled, `windows` in the catchall row `~`, and a row for each message
 * type in `rows` (keri-ts picks the row of a message's exact `<ilk>.R.<route>`, then its `<ilk>`,
 * then the catchall).
 */
export function kramConfig(
  windows: KramWindows,
  rows: Readonly<Record<string, KramWindows>> = {},
): KramConfig {
  const caches: Record<string, ReturnType<typeof row>> = { "~": row(windows) };
  for (const [key, value] of Object.entries(rows)) caches[key] = row(value);
  return { enabled: true, caches };
}

/** The rows for exchange messages ({@link exchangeWindows}), one per type in {@link EXCHANGE_ILKS}. */
function exchangeRows(exchangeLifetimeMs: number, retentionMs: number) {
  const windows = exchangeWindows(exchangeLifetimeMs, retentionMs);
  return Object.fromEntries(EXCHANGE_ILKS.map((ilk) => [ilk, windows]));
}

/**
 * The server agents' KRAM option: `windows` for everything delivered directly, and for exchange
 * messages the exchange lifetime as the lags. An exchange message reaches custody by mailbox relay,
 * and an issuer's Grant ships its whole KEL, which the edge relays event by event, so its transit
 * outgrows the direct-delivery lags while its exchange is still open.
 */
export function serverKramConfig(windows: KramWindows): KramConfig {
  return kramConfig(windows, exchangeRows(windows.exchangeLifetimeMs, windows.retentionMs));
}

/**
 * The browser wallet's KRAM option, for a server whose exchanges live `exchangeLifetimeMs`: the
 * wallet's long windows for everything, and the server's exchange lifetime for exchange messages,
 * kept a day. The wallet and the throwaway edge store both open with it.
 */
export function walletKramConfig(exchangeLifetimeMs: number): KramConfig {
  return kramConfig(WALLET_KRAM, exchangeRows(exchangeLifetimeMs, DAY_MS));
}
