/**
 * The dependency rule of diddaemon's hexagonal layout, checked over every file under `src`.
 *
 *   deno run --allow-read ops/check-boundaries.ts
 *
 * There is no allowlist: any violation fails the check. Each file belongs to one zone (ZONES; a
 * file in none fails the check, so the list cannot rot). The rules, each named in the line it
 * prints as `path rule detail`:
 *
 * - Core, domain and KERI runtime code imports no adapter, no `postgres` and no `stripe`, and does
 *   not read `Deno.env` (`imports-adapter`, `reads-env`). Only the composition roots wire adapters
 *   to the core and read the environment.
 * - An adapter imports the core and never another adapter, and imports no KERI runtime module
 *   (`src/agency`, `src/roles`; `imports-runtime`). A library imports neither core nor adapters
 *   (`library-imports`). SQL lives only in the Postgres adapter (`sql`, `sql template`).
 * - The core imports no role (`src/roles`; `core-imports-roles`).
 * - Within the inward zones, imports run roles -> agency -> kernel -> core: a module imports no
 *   value from a layer above its own (`imports-outward`; a type-only import is not a dependency at
 *   run time, and core's application services drive the domain and stand outside the order).
 * - No process reaches another's schema. Gateway code imports no role store port or adapter
 *   (`gateway-imports-role-store`), role code imports no gateway store port or adapter
 *   (`role-imports-gateway-store`), SQL under `adapters/postgres/role` names only role tables
 *   (`role-sql`) and SQL under `adapters/postgres/gateway` names no role schema or role table
 *   (`gateway-sql`).
 * - There is exactly one custody process and one process of each role: nothing says `shard`, names
 *   a numbered `role_custody_<k>` schema or indexes a `DIDDAEMON_*` setting by a number (`shard`).
 * - No function tables (`function-table`: `Record<..., Step|Flow>`), no `as unknown as` under
 *   `src` (`unknown-cast`), and exactly one router per role, a `switch` on an operation's kind
 *   that sends the item to its stage, in the custody and the agent role's stage network, and
 *   exactly one `switch` on the kind in the gateway's report use case (`kind-switch`).
 * - Only the code that owns a turn commits a Unit of Work (`commits unit-of-work`). Nothing under
 *   `src` but the Agency itself names its test-only accessor, `agentForTest` (`test-only`).
 *
 * `tests/boundaries_test.ts` runs the rules over fixture snippets, so they cannot rot unseen.
 */

type Zone =
  | "core"
  | "domain"
  | "keri-runtime"
  | "library"
  | "root"
  | `adapter:${string}`;

/** First match wins: the more specific paths come first. */
const ZONES: readonly (readonly [string, Zone])[] = [
  ["src/core/", "core"],
  ["src/adapters/postgres/", "adapter:postgres"],
  ["src/adapters/http/", "adapter:http"],
  ["src/adapters/in-process/", "adapter:in-process"],
  ["src/email/resend.ts", "adapter:resend"],
  ["src/billing/stripe.ts", "adapter:stripe"],
  ["src/runtime/main.ts", "root"],
  ["src/runtime/worker.ts", "root"],
  ["src/roles/process.ts", "root"],
  // What the roots read from the environment, once at startup, into values.
  ["src/runtime/settings.ts", "root"],
  ["src/tenancy/client.ts", "library"],
  ["src/kernel/", "domain"],
  ["src/registration/", "domain"],
  ["src/recovery/", "domain"],
  ["src/tenancy/", "domain"],
  ["src/email/", "domain"],
  ["src/billing/", "domain"],
  ["src/account-profile.ts", "domain"],
  ["src/accounts.ts", "domain"],
  ["src/agency/", "keri-runtime"],
  ["src/roles/", "keri-runtime"],
  ["src/keri/", "library"],
  ["src/signing/", "library"],
  ["src/client/", "library"],
  // The process, termination, secrets and perf helpers the roots and the kernel share.
  ["src/runtime/", "library"],
];

/** The zones that hold policy: they depend on no adapter and read no environment. */
const INWARD: readonly Zone[] = ["core", "domain", "keri-runtime"];
/** The zones whose code owns a turn and so may import `commit`. */
const TURN_OWNERS: readonly Zone[] = ["core", "keri-runtime", "root"];
/**
 * The credential flows (domain code) own their operation's records too: a flow opens a short Unit
 * of Work to record what it made and to end, and holds none while it waits. So does the email
 * outbox's delivery: each step under its lease is a Unit of Work of its own, and none is open
 * while the provider is called.
 */
/**
 * Domain modules that own several short Units of Work around an external call: the credential
 * flows, the outbox's delivery under its leases, and billing's provider work under its leases.
 */
const TURN_OWNER_FILES: readonly string[] = [
  "src/kernel/credentials.ts",
  // The ServiceAgent's stages end each inbox item with its outcome report in one Unit of Work.
  "src/kernel/stages/service-network.ts",
  // The enrollment stages of both roles do the same, through their shared item helpers.
  "src/kernel/stages/item.ts",
  "src/email/outbox.ts",
  "src/billing/checkout.ts",
  "src/billing/portal.ts",
  "src/billing/ledger.ts",
  "src/billing/checkout-reconciler.ts",
];
/** An import or re-export of `commit`, or of the whole module, from the Unit of Work port. */
const COMMIT_IMPORT =
  /(?:import|export)\s*(?:\{[^}]*\bcommit\b[^}]*\}|\*\s*as\s+\w+)\s*from\s*["'][^"']*core\/ports\/unit-of-work\.ts["']/;
/** The inward layers, outermost first; a module imports values only from its own layer or below. */
const LAYERS: readonly string[] = ["src/roles/", "src/agency/", "src/kernel/", "src/core/"];
/** An import or re-export of values (not `import type`), with its specifier. */
const VALUE_IMPORT = /(?:^|\n)\s*(?:import|export)(?!\s+type\b)\b[^;]*?\bfrom\s*["']([^"']+)["']/g;
/** The Agency's test-only accessor, and the one file that may name it: where it is defined. */
const TEST_ONLY = /\bagentForTest\b/;
const TEST_ONLY_HOME = "src/agency/agency.ts";
/** The store ports only the gateway's database implements (src/core/ports). */
const GATEWAY_STORE_PORTS = [
  "accounts",
  "agents",
  "billing",
  "deliveries",
  "operations",
  "outbox",
  "proofs",
  "queries",
  "rate-limits",
  "tenants",
  "verifier-results",
  // The gateway's `Stores` and `Reads`: what its Unit of Work reaches.
  "gateway-stores",
];
/** The store ports each role's own database implements (src/core/ports). */
const ROLE_STORE_PORTS = ["role-stores", "inbox", "decisions", "reports", "role-agents"];
/** The tables of a role's private schema (migrations/role). */
const ROLE_TABLES = ["inbox", "reports", "decisions", "agents", "edges", "peers"];
/** A role's private schema, `role_agent`, `role_custody` or `role_registry`. */
const ROLE_SCHEMA = /\brole_(?:agent|custody|registry)\b/;
/** A table a statement names: SQL keywords are upper case in this code base. */
const SQL_TABLE =
  /\b(?:from|into|update|join)\s+"?([a-z_][a-z0-9_]*(?:"?\."?[a-z_][a-z0-9_]*)?)"?/gi;
/** The gateway's code in the core: the application services but the role side and the shared. */
const SHARED_APP = ["src/core/app/internal.ts", "src/core/app/peers.ts"];
const GATEWAY_FILES = [
  "src/account-profile.ts",
  "src/accounts.ts",
  "src/billing/",
  "src/email/",
  "src/recovery/",
  "src/registration/",
  "src/adapters/http/",
  "src/adapters/postgres/gateway/",
];
const ROLE_FILES = [
  "src/agency/",
  "src/kernel/",
  "src/roles/",
  "src/adapters/postgres/role/",
];
/** The side of the process boundary a file is on: the gateway's, a role's, or neither. */
function sideOf(path: string): "gateway" | "role" | undefined {
  if (path.startsWith("src/core/app/")) {
    if (SHARED_APP.includes(path)) return undefined;
    return path.startsWith("src/core/app/role-") ? "role" : "gateway";
  }
  if (path.startsWith("src/tenancy/") && path !== "src/tenancy/client.ts") return "gateway";
  if (GATEWAY_FILES.some((prefix) => path.startsWith(prefix))) return "gateway";
  if (path === "src/roles/process.ts") return "role";
  if (ROLE_FILES.some((prefix) => path.startsWith(prefix))) return "role";
  return undefined;
}
/** Whether `target` is a port or an adapter of the other side's store. */
function reachesStore(target: string, ports: readonly string[], adapter: string): boolean {
  const port = ports.some((name) => target === `src/core/ports/${name}.ts`);
  return port || target.startsWith(adapter);
}
/** A numbered role: a shard, a `role_custody_<k>` schema, a `DIDDAEMON_*` setting with a number. */
const SHARD = /shard|role_custody_(?:\d|\$\{)|custody\/<|DIDDAEMON_[A-Z]+_\d/i;
/** A table of functions: a record of steps or flows. */
const FUNCTION_VALUE = String
  .raw`(?:Step\b|Flow\b|Function\b|(?:async\s+)?\([^()]*\)\s*(?::\s*[\w<>\[\]| ]+)?=>|\w+\s*=>)`;
const FUNCTION_TABLES = [
  // `Record<Kind, Step>`, `Record<Kind, (work) => Step>`, `new Map<Kind, Flow>()`.
  new RegExp(String.raw`\b(?:Record|Map)<[^,<>]*,\s*` + FUNCTION_VALUE),
  // Something indexed by a kind and then called: `steps[kind](work)`, `steps.get(kind)(work)`.
  /\w+\[[\w.?]*kind\]\s*\(/,
  /\.get\([\w.?]*kind\)\)?\s*\(/,
];
/**
 * A literal of functions keyed by operation kinds (`{ issue: (work) => ..., revoke() {...} }`):
 * two entries in one file; a single method that shares a kind's name is not a table.
 */
const KIND_KEYED_FUNCTION =
  /^\s*\*?\s*(?:enroll|rotate|issue|revoke|request)\s*(?::\s*(?:async\s+)?(?:function\b|\([^()]*\)\s*(?::[^=\n]+)?=>|\w+\s*=>)|\([^()]*\)\s*(?::[^{\n]+)?\{)/gm;
const keyedFunctions = (code: string) => [...code.matchAll(KIND_KEYED_FUNCTION)].length >= 2;
/** `as unknown as`, `as never as`, and `(x as unknown) as`. */
const UNKNOWN_CAST = /\bas\s+(?:unknown|never)\s*\)?\s*as\b/;
/** A `switch` on an operation's kind: `switch (kind)`, `switch (item.kind)`, `switch (a?.b.kind)`. */
const KIND_SWITCH = /switch\s*\(\s*(?:[\w$]+\??\.)*kind\s*\)\s*\{/g;
/** The files of the custody role's stages and of the agent role's, by name. */
const CUSTODY_STAGES = /^src\/kernel\/stages\/custody-[a-z-]+\.ts$|^src\/roles\/custody\.ts$/;
const AGENT_STAGES = /^src\/kernel\/stages\/(?!custody-)[a-z-]+\.ts$|^src\/roles\/agent\.ts$/;
/** The gateway's report use case. */
const REPORT_USE_CASE = "src/core/app/reports.ts";

/** Package names that are adapter technology. */
const ADAPTER_PACKAGES = new Set(["postgres", "stripe"]);

/** The package a bare specifier names, without `npm:` or `jsr:` and without version or path. */
export function packageName(specifier: string): string {
  const bare = specifier.replace(/^(?:npm|jsr):/, "");
  return /^(@[^/@]+\/[^/@]+|[^/@]+)/.exec(bare)?.[1] ?? bare;
}

/**
 * The leaves a library may import beside other libraries: modules with no import of the core, the
 * adapters or the domain's server side, shared with the wallet's client.
 */
const LIBRARY_LEAVES: readonly string[] = [
  "src/account-profile.ts",
  "src/kernel/members.ts",
  "src/tenancy/name.ts",
];

const IMPORT = /(?:^|\n)\s*(?:import|export)\b[^;]*?\bfrom\s*["']([^"']+)["']/g;
/** A side-effect import: `import "./module.ts";`. */
const BARE_IMPORT = /(?:^|\n)\s*import\s*["']([^"']+)["']/g;
const DYNAMIC_IMPORT = /\bimport\(\s*["']([^"']+)["']\s*\)/g;
/** A tagged template on a SQL handle, with or without a row type: `sql\``, `tx<Row[]>\``. */
const SQL_TEMPLATE = /\b(?:sql|tx|sp|trx)\b(?:\s*<[^`]{0,300}?>)?\s*`/;

/** Application services drive the domain: they sit above it, outside the layer order. */
const APPLICATION = "src/core/app/";

/** The index of the inward layer `path` is in, or -1. */
const layerOf = (path: string) =>
  path.startsWith(APPLICATION) ? -1 : LAYERS.findIndex((prefix) => path.startsWith(prefix));

function zoneOf(path: string): Zone | undefined {
  return ZONES.find(([prefix]) => path === prefix || path.startsWith(prefix))?.[1];
}

const isAdapter = (zone: Zone | undefined) => zone?.startsWith("adapter:") ?? false;

async function* sourceFiles(directory: string): AsyncGenerator<string> {
  for await (const entry of Deno.readDir(directory)) {
    const path = `${directory}/${entry.name}`;
    if (entry.isDirectory) yield* sourceFiles(path);
    else if (/\.(ts|tsx|js|mjs)$/.test(entry.name)) yield path;
  }
}

/** A relative specifier as a path from the repository root; a bare one as it is. */
function resolve(from: string, specifier: string): string {
  if (!specifier.startsWith(".")) return specifier;
  const parts = from.split("/").slice(0, -1);
  for (const part of specifier.split("/")) {
    if (part === "..") parts.pop();
    else if (part !== ".") parts.push(part);
  }
  return parts.join("/");
}

/** The specifiers of the imports and re-exports that load a module at run time. */
function* valueImportsOf(source: string): Generator<string> {
  for (const match of source.matchAll(VALUE_IMPORT)) yield match[1];
  for (const match of source.matchAll(BARE_IMPORT)) yield match[1];
}

function* importsOf(source: string): Generator<string> {
  for (const match of source.matchAll(IMPORT)) yield match[1];
  for (const match of source.matchAll(BARE_IMPORT)) yield match[1];
  for (const match of source.matchAll(DYNAMIC_IMPORT)) yield match[1];
}

/** `source` without its comments (a `//` after a space or at the start of a line, and blocks). */
function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1");
}

/** The tables the SQL strings of `code` name; a name may be schema-qualified or quoted. */
function tablesOf(code: string): string[] {
  const sql = code.replace(/^\s*(?:import|export)\b[^;`]*?["'][^"']+["'];/gm, "");
  return [...sql.matchAll(SQL_TABLE)].map((match) => match[1].replaceAll('"', ""));
}

/** What the shared files of the Postgres adapter may name: the migration ledger and catalogs. */
const SHARED_TABLES = ["applied_migrations"];
/** The one shared file that takes its table as a parameter, so it names neither side's tables. */
const PARAMETERIZED_STORE = "src/adapters/postgres/pins.ts";

/**
 * What the SQL of every file under `src/adapters/postgres` names across the process boundary: a
 * role's files only the role's tables, the gateway's files none of them and no role schema, and
 * the shared files (but {@link PARAMETERIZED_STORE}) only the migration ledger.
 */
function sqlViolations(path: string, code: string): string[] {
  if (!path.startsWith("src/adapters/postgres/") || path === PARAMETERIZED_STORE) return [];
  const found: string[] = [];
  const named = new Set(tablesOf(code));
  const isCatalog = (name: string) => /^(?:pg_|information_schema|public$|set$)/i.test(name);
  const inRole = path.startsWith("src/adapters/postgres/role/");
  const inGateway = path.startsWith("src/adapters/postgres/gateway/");
  for (const qualified of named) {
    const [table, schema] = qualified.split(".").reverse();
    if (inRole && !ROLE_TABLES.includes(table) && !isCatalog(table)) {
      found.push(`${path} role-sql ${qualified}`);
    }
    if (inGateway && (ROLE_TABLES.includes(table) || (schema && ROLE_SCHEMA.test(schema)))) {
      found.push(`${path} gateway-sql ${qualified}`);
    }
    if (!inRole && !inGateway && !SHARED_TABLES.includes(table) && !isCatalog(table)) {
      found.push(`${path} shared-sql ${qualified}`);
    }
  }
  if (inGateway && ROLE_SCHEMA.test(code)) found.push(`${path} gateway-sql role-schema`);
  return found;
}

/** The text of the `{ ... }` body that starts at `open`, braces matched. */
function bodyAt(source: string, open: number): string {
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === "{") depth++;
    if (source[i] === "}" && --depth === 0) return source.slice(open, i + 1);
  }
  return source.slice(open);
}

/** How many `switch` statements on a kind a file has, and how many of them send the item on. */
export function kindSwitches(source: string): { all: number; routers: number } {
  let all = 0, routers = 0;
  for (const match of source.matchAll(KIND_SWITCH)) {
    all++;
    if (bodyAt(source, match.index + match[0].length - 1).includes(".send(")) routers++;
  }
  return { all, routers };
}

/** A comparison of a kind with an operation kind: `kind === "issue"`, `"issue" !== item.kind`. */
const KIND_COMPARISON = new RegExp(
  String.raw`\bkind\s*[!=]==?\s*["'](?:enroll|rotate|issue|revoke|request)["']|` +
    String.raw`["'](?:enroll|rotate|issue|revoke|request)["']\s*[!=]==?\s*[\w.?]*\bkind\b`,
  "g",
);

/** The branches on an operation's kind in `source`: each `switch` on a kind and each comparison. */
export function kindSites(source: string): number {
  const code = withoutComments(source);
  return [...code.matchAll(KIND_SWITCH)].length + [...code.matchAll(KIND_COMPARISON)].length;
}

/**
 * Every file with a branch on an operation's kind, and how many it has. The count is exact, so a
 * new branch anywhere under `src` fails until it is named here, in review. By role:
 *
 * - The agent role's stages: the router (`service-network.ts` `intake`), `evidenceOf`, the anchor
 *   choice in `rootWrites`, and the if-chain after it that sends an anchored item on (together
 *   five), `ownEventSaid` (`anchor.ts`), and `item.ts`, which an enrollment's failure shares with
 *   custody. None merges with another without a function table or a second pass over the
 *   keystore: the three switches choose a keystore read, an anchoring step and an event by kind
 *   inside one head-of-line queue.
 * - The custody role's stages: the router (`custody-network.ts`) and `item.ts`.
 * - The gateway: the report use case (`reports.ts`: its one `switch` and three guards that an
 *   enrollment, a rotation or a request report names the operation's own kind), the delivery
 *   router (`open-operation.ts`), and the role intake that decides which role takes which kind
 *   (`role-intake.ts`, `role-reports.ts`).
 * - Reads that label an operation of one kind: the tenancy, operation and credential use cases and
 *   the HTTP adapter's tenancy routes.
 */
const KIND_SITES: Readonly<Record<string, number>> = {
  "src/adapters/http/tenancy.ts": 1,
  "src/core/app/credentials.ts": 1,
  "src/core/app/open-operation.ts": 1,
  "src/core/app/open-rotation.ts": 1,
  "src/core/app/operations.ts": 2,
  "src/core/app/reports.ts": 4,
  "src/core/app/role-intake.ts": 5,
  "src/core/app/role-reports.ts": 1,
  "src/core/app/tenancy.ts": 2,
  "src/kernel/stages/anchor.ts": 1,
  "src/kernel/stages/custody-network.ts": 1,
  "src/kernel/stages/item.ts": 1,
  "src/kernel/stages/service-network.ts": 5,
};

/**
 * The kind rules, over every file's source (`sources` maps each path under `src` to its text):
 * exactly one router, a `switch` on the kind that sends the item to its stage, in the custody
 * role's stages and one in the agent role's; exactly one `switch` on the kind in the gateway's
 * report use case; and exactly the branches on the kind that {@link KIND_SITES} names.
 */
export function kindSwitchViolations(sources: ReadonlyMap<string, string>): string[] {
  const routers = { custody: 0, agent: 0 };
  let reports = 0;
  const found: string[] = [];
  for (const [path, source] of sources) {
    const counted = kindSwitches(source);
    if (CUSTODY_STAGES.test(path)) routers.custody += counted.routers;
    if (AGENT_STAGES.test(path)) routers.agent += counted.routers;
    if (path === REPORT_USE_CASE) reports = counted.all;
    const sites = kindSites(source), expected = KIND_SITES[path] ?? 0;
    if (sites !== expected) {
      found.push(`${path} kind-site ${sites} branches on the kind, ${expected} named`);
    }
  }
  for (const [role, count] of Object.entries(routers)) {
    if (count !== 1) found.push(`src/kernel/stages kind-switch ${role} role has ${count} routers`);
  }
  if (reports !== 1) found.push(`${REPORT_USE_CASE} kind-switch ${reports} switches on the kind`);
  return found;
}

/** Every violation in one file, as `path rule detail` lines. */
export function violationsIn(path: string, source: string): string[] {
  const zone = zoneOf(path);
  if (!zone) return [`${path} unclassified -`];
  const found: string[] = [];
  const inward = INWARD.includes(zone);
  for (const specifier of importsOf(source)) {
    const target = resolve(path, specifier);
    const targetZone = target.startsWith("src/") ? zoneOf(target) : undefined;
    const adapterTarget = isAdapter(targetZone) ||
      (!target.startsWith("src/") && ADAPTER_PACKAGES.has(packageName(target)));
    if (inward && adapterTarget) found.push(`${path} imports-adapter ${target}`);
    const libraryTarget = targetZone === "library" || LIBRARY_LEAVES.includes(target);
    if (zone === "library" && target.startsWith("src/") && !libraryTarget) {
      found.push(`${path} library-imports ${target}`);
    }
    if (zone === "library" && adapterTarget) found.push(`${path} library-imports ${target}`);
    if (isAdapter(zone) && isAdapter(targetZone) && targetZone !== zone) {
      found.push(`${path} imports-adapter ${target}`);
    }
    if (
      packageName(target) === "postgres" && !target.startsWith("src/") && isAdapter(zone) &&
      zone !== "adapter:postgres"
    ) {
      found.push(`${path} sql ${target}`);
    }
    if (isAdapter(zone) && (target.startsWith("src/agency/") || target.startsWith("src/roles/"))) {
      found.push(`${path} imports-runtime ${target}`);
    }
    if (zone === "core" && target.startsWith("src/roles/")) {
      found.push(`${path} core-imports-roles ${target}`);
    }
    const side = sideOf(path);
    if (
      side === "gateway" && reachesStore(target, ROLE_STORE_PORTS, "src/adapters/postgres/role/")
    ) {
      found.push(`${path} gateway-imports-role-store ${target}`);
    }
    if (
      side === "role" && reachesStore(target, GATEWAY_STORE_PORTS, "src/adapters/postgres/gateway/")
    ) {
      found.push(`${path} role-imports-gateway-store ${target}`);
    }
  }
  const code = withoutComments(source);
  found.push(...sqlViolations(path, code));
  if (path.startsWith("src/") && SHARD.test(source)) found.push(`${path} shard -`);
  if (
    path.startsWith("src/") &&
    (FUNCTION_TABLES.some((table) => table.test(code)) || keyedFunctions(code))
  ) {
    found.push(`${path} function-table -`);
  }
  if (path.startsWith("src/") && UNKNOWN_CAST.test(code)) found.push(`${path} unknown-cast -`);
  if (inward && /\bDeno\.env\b/.test(source)) found.push(`${path} reads-env Deno.env`);
  const layer = layerOf(path);
  if (inward && layer >= 0) {
    for (const specifier of valueImportsOf(source)) {
      const target = resolve(path, specifier);
      const targetLayer = layerOf(target);
      if (targetLayer >= 0 && targetLayer < layer) found.push(`${path} imports-outward ${target}`);
    }
  }
  if (path !== TEST_ONLY_HOME && TEST_ONLY.test(source)) {
    found.push(`${path} test-only agentForTest`);
  }
  const ownsTurns = TURN_OWNERS.includes(zone) || TURN_OWNER_FILES.includes(path);
  if (!ownsTurns && COMMIT_IMPORT.test(source)) {
    found.push(`${path} commits unit-of-work`);
  }
  if (zone !== "adapter:postgres" && SQL_TEMPLATE.test(source)) found.push(`${path} sql template`);
  return found;
}

async function main(): Promise<number> {
  const found: string[] = [];
  const sources = new Map<string, string>();
  for await (const path of sourceFiles("src")) {
    const source = await Deno.readTextFile(path);
    sources.set(path, source);
    found.push(...violationsIn(path, source));
  }
  found.push(...kindSwitchViolations(sources));
  for (const line of found.sort()) console.error(`violation: ${line}`);
  if (found.some((line) => line.endsWith(" unclassified -"))) {
    console.error("Classify every source file in ZONES (ops/check-boundaries.ts).");
  }
  if (!found.length) console.log("boundaries hold");
  return found.length ? 1 : 0;
}

if (import.meta.main) Deno.exit(await main());
