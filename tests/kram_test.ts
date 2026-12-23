/**
 * KRAM as diddaemon configures it. First the configuration: the named windows, keri-ts's form of
 * them, the wallet's, and the server's DIDDAEMON_KRAM_* overrides and their validation. Then what
 * the windows mean, established by running keri-ts: a sender's messages dispatched into receivers
 * configured with different windows, on an injected receiver clock, with each message's date
 * chosen. An exchange's lifetime is the receiver's own `exchangeLifetimeMs` from the date on the
 * exchange's opening message; each receiver refuses what reaches it by its own windows and nobody
 * else's; once KRAM prunes an exchange's record, keri-ts no longer knows its deadline. The
 * wallet's rows hold an exchange open for the server's lifetime and still take a day-old message
 * of any other kind; and the lifetime check compares two senders' clocks with no drift allowance.
 */
import { strict as assert } from "node:assert";
import { parseBytes, SerderKERI, Vrsn_2_0 } from "cesr";
import { type Operation, run } from "effection";
import { createHabery } from "keri-ts/db/lmdb";
import {
  type AgentRuntime,
  createAgentRuntime,
  exchange,
  FetchHttpClient,
  type Hab,
  type KramConfig,
  reply,
  type RuntimeClock,
  settleRuntimeIngress,
  timestampMicros,
} from "keri-ts/runtime";
import { WALLET_KRAM_CACHES } from "@keri-ts/wallet/web";
import {
  CLOCK_DRIFT_MS,
  kramConfig,
  type KramWindows,
  SERVER_KRAM,
  serverKramConfig,
  validateKramWindows,
  WALLET_KRAM,
  walletKramConfig,
} from "../src/keri/kram.ts";
import { kramWindowsFromEnv } from "../src/runtime/settings.ts";
import { kel } from "../src/kernel/keri.ts";

const SETTINGS = [
  "DIDDAEMON_KRAM_CLOCK_DRIFT_MS",
  "DIDDAEMON_KRAM_SINGLE_KEY_LAG_MS",
  "DIDDAEMON_KRAM_MULTI_KEY_LAG_MS",
  "DIDDAEMON_KRAM_EXCHANGE_LIFETIME_MS",
  "DIDDAEMON_KRAM_RETENTION_MS",
];

/** Run `body` with the given DIDDAEMON_KRAM_* settings and no others. */
function withSettings<T>(settings: Record<string, string>, body: () => T): T {
  const saved = SETTINGS.map((name) => [name, Deno.env.get(name)] as const);
  for (const name of SETTINGS) Deno.env.delete(name);
  for (const [name, value] of Object.entries(settings)) Deno.env.set(name, value);
  try {
    return body();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) Deno.env.delete(name);
      else Deno.env.set(name, value);
    }
  }
}

Deno.test("the server's KRAM defaults, and keri-ts's form of them", () => {
  assert.deepEqual(SERVER_KRAM, {
    clockDriftMs: 300_000,
    singleKeyLagMs: 5_000,
    multiKeyLagMs: 60_000,
    exchangeLifetimeMs: 900_000,
    retentionMs: 3_600_000,
  });
  assert.equal(SERVER_KRAM.clockDriftMs, CLOCK_DRIFT_MS);
  // [d, sl, ll, xl, psl, pll, pxl]: each pruning window is its acceptance window plus retention.
  // The catchall keeps the direct-delivery lags; exchange messages take the lifetime as both lags.
  const exchange = [300_000, 900_000, 900_000, 900_000, 4_500_000, 4_500_000, 4_500_000];
  assert.deepEqual(serverKramConfig(SERVER_KRAM), {
    enabled: true,
    caches: {
      "~": [300_000, 5_000, 60_000, 900_000, 3_605_000, 3_660_000, 4_500_000],
      xip: exchange,
      exn: exchange,
    },
  });
  assert.equal(withSettings({}, kramWindowsFromEnv).exchangeLifetimeMs, 900_000);
});

Deno.test("the wallet's rows: keri-ts's web wallet catchall, and the server's exchange lifetime", () => {
  // keri-ts also has seven-day IPEX route rows; the wallet's exchanges follow the server instead.
  assert.deepEqual(kramConfig(WALLET_KRAM).caches, { "~": WALLET_KRAM_CACHES["~"] });
  assert.equal(validateKramWindows(WALLET_KRAM), WALLET_KRAM);
  // Exchange messages: both lags equal the lifetime, and the record is kept a day past it.
  const exchange = [300_000, 900_000, 900_000, 900_000, 87_300_000, 87_300_000, 87_300_000];
  assert.deepEqual(walletKramConfig(SERVER_KRAM.exchangeLifetimeMs), {
    enabled: true,
    caches: { "~": WALLET_KRAM_CACHES["~"], xip: exchange, exn: exchange },
  });
  // What /v1/config could carry and keri-ts could not honour.
  assert.throws(() => walletKramConfig(0), /singleKeyLagMs must be above zero/);
  assert.throws(() => walletKramConfig(1.5), /must be a nonnegative whole number/);
});

Deno.test("each KRAM window can be set per deployment", () => {
  const windows = withSettings({
    DIDDAEMON_KRAM_CLOCK_DRIFT_MS: "1000",
    DIDDAEMON_KRAM_SINGLE_KEY_LAG_MS: "2000",
    DIDDAEMON_KRAM_MULTI_KEY_LAG_MS: "3000",
    DIDDAEMON_KRAM_EXCHANGE_LIFETIME_MS: "86400000",
    DIDDAEMON_KRAM_RETENTION_MS: "0",
  }, kramWindowsFromEnv);
  assert.deepEqual(windows, {
    clockDriftMs: 1000,
    singleKeyLagMs: 2000,
    multiKeyLagMs: 3000,
    exchangeLifetimeMs: 86_400_000,
    retentionMs: 0,
  });
  // One alone leaves the rest at their defaults.
  assert.deepEqual(
    withSettings({ DIDDAEMON_KRAM_EXCHANGE_LIFETIME_MS: "60000" }, kramWindowsFromEnv),
    { ...SERVER_KRAM, exchangeLifetimeMs: 60_000 },
  );
});

Deno.test("a KRAM setting keri-ts cannot honour stops the role", () => {
  const refused = (settings: Record<string, string>, pattern: RegExp) =>
    assert.throws(() => withSettings(settings, kramWindowsFromEnv), pattern);
  refused({ DIDDAEMON_KRAM_EXCHANGE_LIFETIME_MS: "15m" }, /Invalid DIDDAEMON_KRAM_EXCHANGE_LIF/);
  refused({ DIDDAEMON_KRAM_CLOCK_DRIFT_MS: "-1" }, /Invalid DIDDAEMON_KRAM_CLOCK_DRIFT_MS/);
  refused({ DIDDAEMON_KRAM_SINGLE_KEY_LAG_MS: "0" }, /singleKeyLagMs must be above zero/);
  refused(
    { DIDDAEMON_KRAM_SINGLE_KEY_LAG_MS: "120000" },
    /singleKeyLagMs may not exceed multiKeyLagMs/,
  );
  // keri-ts requires an exchange to outlive a group's lag.
  refused(
    { DIDDAEMON_KRAM_EXCHANGE_LIFETIME_MS: "30000" },
    /multiKeyLagMs may not exceed exchangeLifetimeMs/,
  );
  assert.throws(
    () => validateKramWindows({ ...SERVER_KRAM, retentionMs: 0.5 }),
    /retentionMs must be a nonnegative whole number/,
  );
});

// --- what the windows mean, by running keri-ts ------------------------------------------------

const T0 = Date.parse("2030-01-01T00:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString().replace("Z", "000+00:00");

/** Short windows, so every edge is a few seconds from the opening. */
const SHORT: KramWindows = {
  clockDriftMs: 1_000,
  singleKeyLagMs: 5_000,
  multiKeyLagMs: 5_000,
  exchangeLifetimeMs: 60_000,
  retentionMs: 10_000,
};

/** A receiver: its own store and runtime, KRAM with `windows`, on a clock the test sets. */
function* receiver(windows: KramWindows | KramConfig) {
  let now = T0;
  const clock: RuntimeClock = {
    now: () => now,
    setTimeout: (callback, ms) => setTimeout(callback, ms),
    clearTimeout: (timer) => clearTimeout(timer as number),
  };
  const hby = yield* createHabery({
    name: crypto.randomUUID(),
    temp: true,
    skipConfig: true,
    bran: "receiverBran0123456789",
  });
  const runtime: AgentRuntime = yield* createAgentRuntime(hby, new FetchHttpClient(), clock, {
    kram: "clockDriftMs" in windows ? kramConfig(windows) : windows,
  });
  const hab = hby.makeHab("receiver", undefined, { transferable: true, toad: 0 });
  return {
    hby,
    runtime,
    hab,
    at(ms: number) {
      now = ms;
    },
    /** Dispatch one signed message as an HTTP delivery is; the decision, or KRAM's refusal. */
    *dispatch(bytes: Uint8Array): Operation<string> {
      const [frame] = parseBytes(bytes);
      const { decision } = yield* runtime.protocol.dispatch(frame);
      return decision?.kind === "drop" ? decision.reason : decision?.kind ?? "none";
    },
    /** Whether KRAM let the message `serder` through: it records only what it lets through. */
    seen(serder: SerderKERI): boolean {
      return !!hby.db.msgc.get([serder.pre!, serder.said!]);
    },
    /** keri-ts's deadline for the exchange `serder` belongs to, as this receiver accepted it. */
    deadline(serder: SerderKERI): number | null {
      const deadline = runtime.exc.exchangeDeadline(serder);
      return deadline === null ? null : Number(timestampMicros(deadline)! / 1000n);
    },
  };
}

/** A transaction's opening message (`xip`), as keri-ts's builder makes one, dated `at`. */
function opening(sender: Hab, recipient: string, at: number): SerderKERI {
  return new SerderKERI({
    sad: {
      t: "xip",
      d: "",
      u: "0AAxyHwW6htOZ_rANOaZb2N2",
      i: sender.pre,
      ri: recipient,
      dt: iso(at),
      r: "/test/open",
      q: {},
      a: {},
    },
    pvrsn: Vrsn_2_0,
    gvrsn: Vrsn_2_0,
    makify: true,
  });
}

/** A later message of the transaction `open` opened, dated `at`. */
function continuation(sender: Hab, open: SerderKERI, at: number, n: number): SerderKERI {
  return exchange("/test/next", { n }, {
    sender: sender.pre,
    recipient: open.sad!.ri as string,
    xid: open.said!,
    dig: open.said!,
    stamp: iso(at),
    pvrsn: Vrsn_2_0,
    gvrsn: Vrsn_2_0,
  })[0];
}

const signed = (sender: Hab, serder: SerderKERI) =>
  sender.endorse(serder, { gvrsn: Vrsn_2_0, genusify: true, pipelined: false });

/** The receiver took the message: KRAM let it through and the exchange store accepted it. */
const passed = (outcome: string) => outcome === "accept";

Deno.test({
  name: "an exchange lives for the receiver's own lifetime from its opening date",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: () =>
    run(function* () {
      const senderHby = yield* createHabery({
        name: crypto.randomUUID(),
        temp: true,
        skipConfig: true,
        bran: "senderBran01234567890",
      });
      const sender = senderHby.makeHab("sender", undefined, { transferable: true, toad: 0 });
      // Two receivers of the same messages: one holds exchanges open 60 s, the other 120 s.
      const short = yield* receiver(SHORT);
      const long = yield* receiver({ ...SHORT, exchangeLifetimeMs: 120_000 });
      for (const r of [short, long]) {
        yield* settleRuntimeIngress(r.runtime, kel(senderHby, sender.pre));
      }

      // The opening, dated T0 and received at T0: each receiver's deadline is T0 plus its own
      // lifetime, not the sender's (the sender's windows travel nowhere).
      const open = opening(sender, short.hab.pre, T0);
      for (const r of [short, long]) assert.ok(passed(yield* r.dispatch(signed(sender, open))));
      assert.equal(short.deadline(open), T0 + 60_000);
      assert.equal(long.deadline(open), T0 + 120_000);

      // A message dated exactly at the deadline is in time, received then; one dated a
      // millisecond later is refused by the receiver whose lifetime it exceeds, as `lifetime`,
      // and taken by the one whose lifetime it does not.
      let n = 0;
      const at = (ms: number) => [short, long].forEach((r) => r.at(ms));
      at(T0 + 60_000);
      const last = signed(sender, continuation(sender, open, T0 + 60_000, n++));
      assert.ok(passed(yield* short.dispatch(last)));
      at(T0 + 60_001);
      const late = signed(sender, continuation(sender, open, T0 + 60_001, n++));
      assert.equal(yield* short.dispatch(late), "lifetime");
      assert.ok(passed(yield* long.dispatch(late)));
      // Every later message of the exchange keeps the opening's deadline.
      assert.equal(long.deadline(continuation(sender, open, T0 + 60_001, n - 1)), T0 + 120_000);

      // Timeliness is separate: a message is refused when, on the receiver's clock, it is older
      // than drift plus lag, or dated further ahead than the drift, whatever its exchange.
      const fresh = opening(sender, short.hab.pre, T0 + 30_000);
      short.at(T0 + 30_000 + 1_000 + 5_000 + 1);
      assert.equal(yield* short.dispatch(signed(sender, fresh)), "timeliness");
      short.at(T0 + 30_000 - 1_000 - 1);
      assert.equal(yield* short.dispatch(signed(sender, fresh)), "timeliness");
      short.at(T0 + 30_000 + 1_000 + 5_000);
      assert.ok(passed(yield* short.dispatch(signed(sender, fresh))));
      // Seen once, refused after.
      assert.equal(yield* short.dispatch(signed(sender, fresh)), "replay");

      // KRAM keeps an exchange's record for its lifetime plus the retention, and then prunes it:
      // past that keri-ts can no longer read the exchange's deadline, so it can no longer say the
      // exchange expired. This is why the server keeps a retention. A runtime's workers prune; these
      // receivers run none, so the test prunes.
      short.at(T0 + 60_000 + 10_000);
      short.runtime.protocol.kvy.kramer!.prune();
      assert.equal(short.deadline(open), T0 + 60_000, "kept through the retention");
      short.at(T0 + 60_000 + 10_000 + 1);
      short.runtime.protocol.kvy.kramer!.prune();
      assert.equal(short.deadline(open), null, "pruned after it");

      for (const r of [short, long]) {
        yield* r.runtime.close();
        yield* r.hby.close(true);
      }
      yield* senderHby.close(true);
    }),
});

/** A sender's own store and identifier, known to `receivers`. */
function* sending(name: string, ...receivers: { runtime: AgentRuntime }[]) {
  const hby = yield* createHabery({
    name: crypto.randomUUID(),
    temp: true,
    skipConfig: true,
    bran: `${name}Bran01234567890123`.slice(0, 21),
  });
  const hab = hby.makeHab(name, undefined, { transferable: true, toad: 0 });
  for (const r of receivers) yield* settleRuntimeIngress(r.runtime, kel(hby, hab.pre));
  return { hby, hab };
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

Deno.test({
  name: "the wallet holds an exchange open for the server's lifetime and drains a day-old mailbox",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: () =>
    run(function* () {
      // The wallet, as it opens against a server whose exchanges live fifteen minutes.
      const wallet = yield* receiver(walletKramConfig(SERVER_KRAM.exchangeLifetimeMs));
      const { hby, hab: service } = yield* sending("org", wallet);
      const lifetime = SERVER_KRAM.exchangeLifetimeMs;
      let n = 0;

      // An offer that sat in the mailbox ten minutes is taken, with the server's deadline.
      const offer = opening(service, wallet.hab.pre, T0);
      wallet.at(T0 + 10 * MINUTE);
      assert.ok(passed(yield* wallet.dispatch(signed(service, offer))));
      assert.equal(wallet.deadline(offer), T0 + lifetime);
      // A later message of it dated inside the lifetime, read the drift plus the lifetime after
      // its date, is still taken; a millisecond later it is too old to be read at all.
      const inside = continuation(service, offer, T0 + lifetime - 1, n++);
      wallet.at(T0 + lifetime - 1 + CLOCK_DRIFT_MS + lifetime);
      assert.ok(passed(yield* wallet.dispatch(signed(service, inside))));
      const old = continuation(service, offer, T0 + lifetime - 2, n++);
      wallet.at(T0 + lifetime - 2 + CLOCK_DRIFT_MS + lifetime + 1);
      assert.equal(yield* wallet.dispatch(signed(service, old)), "timeliness");
      // One dated past the server's deadline is refused as `lifetime`, however soon it is read.
      const outside = continuation(service, offer, T0 + lifetime + 1, n++);
      wallet.at(T0 + lifetime + 1);
      assert.equal(yield* wallet.dispatch(signed(service, outside)), "lifetime");
      // An opening read after its exchange closed is taken, with its deadline already past: the
      // wallet lists nothing past its deadline, so it shows nothing.
      const stale = opening(service, wallet.hab.pre, T0 + MINUTE);
      wallet.at(T0 + MINUTE + lifetime + MINUTE);
      assert.ok(passed(yield* wallet.dispatch(signed(service, stale))));
      assert.equal(wallet.deadline(stale), T0 + MINUTE + lifetime);

      // A message of another kind, six hours in the mailbox, is still taken: the catchall row.
      const notice = reply("/test/notice", { n: n++ }, {
        pre: service.pre,
        stamp: iso(T0),
        pvrsn: Vrsn_2_0,
        gvrsn: Vrsn_2_0,
      });
      wallet.at(T0 + 6 * HOUR);
      yield* wallet.dispatch(signed(service, notice));
      assert.ok(wallet.seen(notice), "a six-hour-old reply is refused");
      // A day and the drift later it is not.
      const older = reply("/test/notice", { n: n++ }, {
        pre: service.pre,
        stamp: iso(T0),
        pvrsn: Vrsn_2_0,
        gvrsn: Vrsn_2_0,
      });
      wallet.at(T0 + 24 * HOUR + CLOCK_DRIFT_MS + 1);
      assert.equal(yield* wallet.dispatch(signed(service, older)), "timeliness");

      yield* wallet.runtime.close();
      yield* wallet.hby.close(true);
      yield* hby.close(true);
    }),
});

Deno.test({
  name: "the lifetime check compares the answer's date with the opening's: no drift allowance",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: () =>
    run(function* () {
      // The service-led account's agent, on the true clock, holding an exchange it opened at T0.
      const server = yield* receiver(SERVER_KRAM);
      const service = yield* sending("org", server);
      const holder = yield* sending("holder", server);
      const lifetime = SERVER_KRAM.exchangeLifetimeMs;
      const open = opening(service.hab, holder.hab.pre, T0);
      server.at(T0);
      assert.ok(passed(yield* server.dispatch(signed(service.hab, open))));
      let n = 0;
      // The holder's answer, sent at true time `at` and dated by a clock `skew` off it.
      const answer = (at: number, skew: number) => {
        server.at(at);
        return server.dispatch(signed(holder.hab, continuation(holder.hab, open, at + skew, n++)));
      };

      // A clock two minutes behind: the answer, one minute after the opening, is dated before it,
      // and refused as `lifetime` though well inside the drift; it is heard once the holder's
      // clock passes the opening's date.
      assert.equal(yield* answer(T0 + MINUTE, -2 * MINUTE), "lifetime");
      assert.ok(passed(yield* answer(T0 + 2 * MINUTE + 1, -2 * MINUTE)));
      // A clock two minutes ahead: the window ends two minutes early.
      assert.equal(yield* answer(T0 + lifetime - 2 * MINUTE + 1, 2 * MINUTE), "lifetime");
      assert.ok(passed(yield* answer(T0 + lifetime - 2 * MINUTE, 2 * MINUTE)));

      yield* server.runtime.close();
      yield* server.hby.close(true);
      yield* service.hby.close(true);
      yield* holder.hby.close(true);
    }),
});

Deno.test({
  name: "the server takes a Grant that waited in a mailbox relay up to the exchange lifetime",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: () =>
    run(function* () {
      const server = yield* receiver(serverKramConfig(SERVER_KRAM));
      const holder = yield* sending("holder", server);
      const lifetime = SERVER_KRAM.exchangeLifetimeMs;
      const grant = (at: number, n: number) =>
        exchange("/ipex/grant", { n }, {
          sender: holder.hab.pre,
          recipient: server.hab.pre,
          stamp: iso(at),
          pvrsn: Vrsn_2_0,
          gvrsn: Vrsn_2_0,
        })[0];

      // Six minutes in the relay is past the old window (drift plus the 60 s lag), inside the
      // lifetime: KRAM lets it through (it records only what it lets through). The bare Grant
      // then fails the exchange's own checks, which is not KRAM's concern here.
      const taken = grant(T0, 0);
      server.at(T0 + 6 * MINUTE + CLOCK_DRIFT_MS);
      yield* server.dispatch(signed(holder.hab, taken));
      assert.ok(server.seen(taken));
      // Past the lifetime plus the drift it is refused.
      const stale = grant(T0, 1);
      server.at(T0 + lifetime + CLOCK_DRIFT_MS + 1);
      assert.equal(yield* server.dispatch(signed(holder.hab, stale)), "timeliness");
      assert.ok(!server.seen(stale));

      yield* server.runtime.close();
      yield* server.hby.close(true);
      yield* holder.hby.close(true);
    }),
});
