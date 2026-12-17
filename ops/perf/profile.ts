/**
 * Take a CPU profile of a role process started with an inspector (PERF_CUSTODY_FLAGS or
 * PERF_AGENT_FLAGS `--inspect=127.0.0.1:<port>` in ops/perf/run-server.sh), write it as a
 * `.cpuprofile` (Chrome DevTools opens it) and print the top functions by self time and by total
 * time.
 *
 *   deno run -A ops/perf/profile.ts --inspect 9230 --ms 20000 --out custody.cpuprofile
 */
const defaults: Record<string, string> = {
  inspect: "9230",
  ms: "20000",
  out: "role.cpuprofile",
  top: "30",
};
const args = { ...defaults };
for (let i = 0; i < Deno.args.length; i += 2) {
  args[Deno.args[i].replace(/^--/, "")] = Deno.args[i + 1];
}

const [target] = await (await fetch(`http://127.0.0.1:${args.inspect}/json`)).json();
const socket = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  socket.onopen = resolve;
  socket.onerror = reject;
});
let id = 0;
const pending = new Map<number, (value: unknown) => void>();
socket.onmessage = (event) => {
  const message = JSON.parse(event.data);
  if (message.id !== undefined) pending.get(message.id)?.(message.result ?? message.error);
};
// deno-lint-ignore no-explicit-any
function send(method: string, params: Record<string, unknown> = {}): Promise<any> {
  const at = ++id;
  socket.send(JSON.stringify({ id: at, method, params }));
  return new Promise((resolve) => pending.set(at, resolve));
}

interface Node {
  id: number;
  callFrame: { functionName: string; url: string; lineNumber: number };
  hitCount: number;
  children?: number[];
}

await send("Profiler.enable");
await send("Profiler.setSamplingInterval", { interval: 1000 });
await send("Profiler.start");
await new Promise((resolve) => setTimeout(resolve, Number(args.ms)));
const { profile } = await send("Profiler.stop");
socket.close();
await Deno.writeTextFile(args.out, JSON.stringify(profile));

const nodes = new Map<number, Node>(profile.nodes.map((n: Node) => [n.id, n]));
const parent = new Map<number, number>();
for (const n of nodes.values()) for (const c of n.children ?? []) parent.set(c, n.id);
const total = [...nodes.values()].reduce((sum, n) => sum + n.hitCount, 0);
const label = (n: Node) => {
  const url = n.callFrame.url.replace(/^.*node_modules\/\.deno\//, "").replace(
    /^file:\/\/.*\/src\//,
    "src/",
  );
  return `${n.callFrame.functionName || "(anonymous)"} ${url}:${n.callFrame.lineNumber + 1}`;
};
const self = new Map<string, number>();
const inclusive = new Map<string, number>();
for (const n of nodes.values()) {
  self.set(label(n), (self.get(label(n)) ?? 0) + n.hitCount);
  // Count each sample once per distinct frame on its stack.
  const seen = new Set<string>();
  for (let at: number | undefined = n.id; at !== undefined; at = parent.get(at)) {
    const name = label(nodes.get(at)!);
    if (seen.has(name)) continue;
    seen.add(name);
    inclusive.set(name, (inclusive.get(name) ?? 0) + n.hitCount);
  }
}
const idle = self.get("(idle) :0") ?? 0;
console.log(`samples ${total}, idle ${(100 * idle / total).toFixed(1)}%`);
const print = (title: string, table: Map<string, number>) => {
  console.log(`\n${title}`);
  for (const [name, hits] of [...table].sort((a, b) => b[1] - a[1]).slice(0, Number(args.top))) {
    console.log(`${(100 * hits / total).toFixed(1).padStart(5)}%  ${name}`);
  }
};
print("self time", self);
print("total time", inclusive);
