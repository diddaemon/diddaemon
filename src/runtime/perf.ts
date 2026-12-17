/**
 * Opt-in performance sampling for load runs (`ops/perf`). With `DIDDAEMON_PERF_SAMPLE_MS` set, a
 * process logs one `perf {...}` JSON line per interval to stdout: event-loop lag (a 20 ms timer's
 * lateness, max and p99 over the interval), memory, and whatever `extra` reports (a role's agent
 * counts). Unset, nothing runs.
 */
export function startPerfSampler(name: string, extra: () => Record<string, unknown> = () => ({})) {
  const interval = Number(Deno.env.get("DIDDAEMON_PERF_SAMPLE_MS") ?? "0");
  if (!(interval > 0)) return () => {};
  const tick = 20;
  let lags: number[] = [];
  let expected = performance.now() + tick;
  const probe = setInterval(() => {
    const now = performance.now();
    lags.push(Math.max(0, now - expected));
    expected = now + tick;
  }, tick);
  const report = setInterval(() => {
    const sorted = lags.sort((a, b) => a - b);
    lags = [];
    const memory = Deno.memoryUsage();
    console.log(`perf ${
      JSON.stringify({
        t: Date.now(),
        process: name,
        pid: Deno.pid,
        lag_max_ms: Math.round(sorted.at(-1) ?? 0),
        lag_p99_ms: Math.round(sorted[Math.floor(sorted.length * 0.99)] ?? 0),
        rss_mb: Math.round(memory.rss / 1048576),
        heap_mb: Math.round(memory.heapUsed / 1048576),
        external_mb: Math.round(memory.external / 1048576),
        ...extra(),
      })
    }`);
  }, interval);
  Deno.unrefTimer(probe);
  Deno.unrefTimer(report);
  return () => {
    clearInterval(probe);
    clearInterval(report);
  };
}

const sampling = Number(Deno.env.get("DIDDAEMON_PERF_SAMPLE_MS") ?? "0") > 0;

/** One `perf-<name> {...}` line to stdout while sampling is on; nothing otherwise. */
export function perfEvent(name: string, fields: Record<string, unknown>): void {
  if (sampling) console.log(`perf-${name} ${JSON.stringify({ t: Date.now(), ...fields })}`);
}
