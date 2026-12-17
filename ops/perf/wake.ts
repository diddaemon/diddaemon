/**
 * Keep enrolled holders' CustodyAgents open, as open browser tabs do, without a device each:
 * read the agents' controller OOBIs from a load run's results (ops/perf/load.ts) and GET each one
 * every `--every` ms (under custody's 60 s idle time). An OOBI read leases the agent, opening it
 * when closed. It skips what an open tab also costs: the mailbox poll stream and its query.
 *
 *   deno run -A ops/perf/wake.ts --results results.jsonl --count 1000 --every 45000
 */
const defaults: Record<string, string> = {
  results: "results.jsonl",
  count: "1000",
  every: "45000",
  concurrency: "16",
  out: "wake.jsonl",
};
const args = { ...defaults };
for (let i = 0; i < Deno.args.length; i += 2) {
  args[Deno.args[i].replace(/^--/, "")] = Deno.args[i + 1];
}

const oobis = (await Deno.readTextFile(args.results)).split("\n").filter(Boolean)
  .map((line) => JSON.parse(line))
  .filter((r) => r.event === "enroll" && r.ok && r.lead === "edge")
  .map((r) => r.agent_oobi as string)
  .slice(0, Number(args.count));
const out = await Deno.open(args.out, { create: true, append: true });
console.log(`waking ${oobis.length} CustodyAgents every ${args.every} ms`);

for (let round = 0;; round++) {
  const started = Date.now();
  const times: number[] = [];
  let failed = 0;
  let next = 0;
  await Promise.all(
    Array.from({ length: Number(args.concurrency) }, async () => {
      while (next < oobis.length) {
        const oobi = oobis[next++];
        const at = performance.now();
        try {
          const response = await fetch(oobi, { signal: AbortSignal.timeout(60_000) });
          await response.arrayBuffer();
          if (!response.ok) failed++;
        } catch {
          failed++;
        }
        times.push(performance.now() - at);
      }
    }),
  );
  times.sort((a, b) => a - b);
  const pick = (q: number) => Math.round(times[Math.floor(times.length * q)] ?? 0);
  const line = JSON.stringify({
    t: Date.now(),
    round,
    agents: oobis.length,
    failed,
    wall_ms: Date.now() - started,
    p50_ms: pick(0.5),
    p95_ms: pick(0.95),
    max_ms: Math.round(times.at(-1) ?? 0),
  });
  await out.write(new TextEncoder().encode(line + "\n"));
  console.log(line);
  const wait = Number(args.every) - (Date.now() - started);
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
}
