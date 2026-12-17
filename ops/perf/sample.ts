/**
 * Sample a running diddaemon's processes every `--every` ms into JSON lines (macOS and Linux):
 * per process (app, agent role, custody role, billing worker) the CPU used since the last sample
 * as a percentage of one core, RSS, open file descriptors, open LMDB environments (distinct
 * `data.mdb` files), PostgreSQL connections, and threads; for each role its /health (known and open
 * agents) and how long /health took to answer, a proxy for that process's event-loop lag.
 *
 *   deno run -A ops/perf/sample.ts --port 8700 --pg-port 5432 --every 5000 --out samples.jsonl
 *
 * The processes are found from the app's listener on `--port` and its children.
 */
const defaults: Record<string, string> = {
  port: "8700",
  "pg-port": "5432",
  every: "5000",
  out: "samples.jsonl",
};
const args = { ...defaults };
for (let i = 0; i < Deno.args.length; i += 2) {
  args[Deno.args[i].replace(/^--/, "")] = Deno.args[i + 1];
}
const port = Number(args.port);
const every = Number(args.every);
const pgPort = args["pg-port"];

async function sh(cmd: string[]): Promise<string> {
  const { stdout } = await new Deno.Command(cmd[0], { args: cmd.slice(1), stderr: "null" })
    .output();
  return new TextDecoder().decode(stdout);
}

/** `[[dd-]hh:]mm:ss[.ss]` as seconds. */
function seconds(value: string): number {
  const [days, rest] = value.includes("-") ? value.split("-") : ["0", value];
  return rest.split(":").map(Number).reduce((total, part) => total * 60 + part, 0) +
    Number(days) * 86400;
}

async function processes(): Promise<Map<number, string>> {
  const app = Number(
    (await sh(["lsof", "-t", "-nP", `-iTCP:${port}`, "-sTCP:LISTEN"])).trim().split("\n")[0],
  );
  const found = new Map<number, string>();
  if (!app) return found;
  found.set(app, "app");
  for (const line of (await sh(["pgrep", "-P", String(app)])).trim().split("\n").filter(Boolean)) {
    const pid = Number(line);
    const command = await sh(["ps", "-o", "command=", "-p", String(pid)]);
    const name = command.includes("process.ts custody")
      ? "custody"
      : command.includes("process.ts agent")
      ? "agent"
      : command.includes("worker.ts")
      ? "worker"
      : "child";
    found.set(pid, name);
  }
  return found;
}

async function health(rolePort: number) {
  const at = performance.now();
  try {
    const response = await fetch(`http://127.0.0.1:${rolePort}/health`, {
      signal: AbortSignal.timeout(30_000),
    });
    const body = await response.json();
    return { ...body, health_ms: Math.round(performance.now() - at) };
  } catch (error) {
    return { error: String(error), health_ms: Math.round(performance.now() - at) };
  }
}

const out = await Deno.open(args.out, { create: true, append: true });
const last = new Map<number, { cpu: number; at: number }>();
while (true) {
  const started = Date.now();
  const found = await processes();
  const rows: Record<string, unknown>[] = [];
  for (const [pid, name] of found) {
    const ps = (await sh(["ps", "-o", "time=,rss=", "-p", String(pid)])).trim().split(/\s+/);
    if (ps.length < 2) continue;
    const cpu = seconds(ps[0]);
    const now = performance.now();
    const previous = last.get(pid);
    last.set(pid, { cpu, at: now });
    const lsof = (await sh(["lsof", "-nP", "-p", String(pid)])).split("\n").slice(1).filter(
      Boolean,
    );
    const mdb = new Set(
      lsof.filter((l) => l.endsWith("data.mdb")).map((l) => l.split(/\s+/).at(-1)),
    );
    const threads = (await sh(["ps", "-M", "-p", String(pid)])).trim().split("\n").length - 1;
    rows.push({
      process: name,
      pid,
      cpu_pct: previous
        ? Math.round((100 * (cpu - previous.cpu)) / ((now - previous.at) / 1000))
        : null,
      cpu_total_s: Math.round(cpu),
      rss_mb: Math.round(Number(ps[1]) / 1024),
      fds: lsof.length,
      lmdb_envs: mdb.size,
      pg_conns: lsof.filter((l) => l.includes(`:${pgPort}`) && l.includes("ESTABLISHED")).length,
      tcp: lsof.filter((l) => l.includes("TCP")).length,
      threads,
    });
  }
  const sample = {
    t: started,
    processes: rows,
    agent: await health(port + 1),
    custody: await health(port + 2),
  };
  await out.write(new TextEncoder().encode(JSON.stringify(sample) + "\n"));
  const wait = every - (Date.now() - started);
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
}
