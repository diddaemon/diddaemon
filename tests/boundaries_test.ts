import { strict as assert } from "node:assert";
import {
  kindSites,
  kindSwitches,
  kindSwitchViolations,
  packageName,
  violationsIn,
} from "../ops/check-boundaries.ts";

/**
 * Each rule of `ops/check-boundaries.ts` run over a fixture snippet that breaks it, and over one
 * that does not, so a rule that stops matching fails here and not silently in review. The checker
 * has no allowlist: every rule is asserted to fire on its own violation.
 */

/** The rule names `violationsIn` reports for `source` at `path`. */
function rulesFor(path: string, source: string): string[] {
  return violationsIn(path, source).map((line) => line.split(" ")[1]);
}

const FIXTURES: readonly { rule: string; path: string; source: string }[] = [
  {
    rule: "imports-adapter",
    path: "src/billing/ledger.ts",
    source: 'import { joined } from "../adapters/postgres/gateway/database.ts";',
  },
  {
    rule: "imports-adapter",
    path: "src/billing/ledger.ts",
    source: 'import "../adapters/postgres/gateway/database.ts";',
  },
  {
    rule: "imports-adapter",
    path: "src/billing/ledger.ts",
    source: 'const database = await import("../adapters/postgres/gateway/database.ts");',
  },
  {
    rule: "reads-env",
    path: "src/kernel/lane.ts",
    source: 'export const home = Deno.env.get("HOME");',
  },
  {
    rule: "imports-runtime",
    path: "src/adapters/http/app.ts",
    source: 'import { signInternal } from "../../agency/internal.ts";',
  },
  {
    rule: "core-imports-roles",
    path: "src/core/app/account.ts",
    source: 'import { rolePorts } from "../../roles/config.ts";',
  },
  {
    rule: "library-imports",
    path: "src/client/session.ts",
    source: 'import { Clock } from "../core/ports/clock.ts";',
  },
  {
    rule: "imports-outward",
    path: "src/kernel/lane.ts",
    source: 'import { useAgency } from "../agency/agency.ts";',
  },
  {
    rule: "imports-outward",
    path: "src/kernel/lane.ts",
    source: 'import "../agency/agency.ts";',
  },
  {
    rule: "gateway-imports-role-store",
    path: "src/core/app/reports.ts",
    source: 'import type { RoleStores } from "../ports/role-stores.ts";',
  },
  {
    rule: "gateway-imports-role-store",
    path: "src/adapters/postgres/gateway/database.ts",
    source: 'import { PostgresInboxStore } from "../role/inbox.ts";',
  },
  {
    rule: "role-imports-gateway-store",
    path: "src/kernel/stages/item.ts",
    source: 'import type { AccountStore } from "../../core/ports/accounts.ts";',
  },
  {
    rule: "role-imports-gateway-store",
    path: "src/roles/agent.ts",
    source: 'import { PostgresAccountStore } from "../adapters/postgres/gateway/accounts.ts";',
  },
  {
    rule: "role-sql",
    path: "src/adapters/postgres/role/inbox.ts",
    source: "export const q = `SELECT account_id FROM accounts`;",
  },
  {
    rule: "gateway-sql",
    path: "src/adapters/postgres/gateway/queries.ts",
    source: "export const q = `SELECT operation FROM inbox`;",
  },
  {
    rule: "gateway-sql",
    path: "src/adapters/postgres/gateway/queries.ts",
    source: 'export const schema = "role_custody";',
  },
  {
    rule: "shard",
    path: "src/roles/custody.ts",
    source: "export const accountShard = (account: string) => account.length;",
  },
  {
    rule: "shard",
    path: "src/roles/config.ts",
    source: "export const schema = (k: number) => `role_custody_${k}`;",
  },
  {
    rule: "function-table",
    path: "src/kernel/stages/work.ts",
    source: "const steps: Record<string, Step> = {};",
  },
  {
    rule: "unknown-cast",
    path: "src/billing/stripe.ts",
    source: "const value = other as unknown as Record<string, never>;",
  },
  {
    rule: "commits",
    path: "src/tenancy/schemas.ts",
    source: 'import { commit } from "../core/ports/unit-of-work.ts";',
  },
  {
    rule: "test-only",
    path: "src/roles/agent.ts",
    source: "agency.agentForTest(account);",
  },
  {
    rule: "sql",
    path: "src/adapters/http/app.ts",
    source: 'import postgres from "postgres";',
  },
  {
    rule: "unclassified",
    path: "src/unclassified.ts",
    source: "export {};",
  },
  {
    rule: "function-table",
    path: "src/kernel/stages/work.ts",
    source: "const steps: Record<OperationKind, (work: Work) => Step> = {};",
  },
  {
    rule: "function-table",
    path: "src/kernel/stages/work.ts",
    source: "const steps = new Map<OperationKind, Flow>();",
  },
  {
    rule: "function-table",
    path: "src/kernel/stages/work.ts",
    source: "const steps = new Map<string, (work: Work) => Step>();",
  },
  {
    rule: "function-table",
    path: "src/kernel/stages/work.ts",
    source:
      "const steps = {\n  issue: (work: Work) => anchor(work),\n  revoke(work: Work) { return x; },\n};",
  },
  {
    rule: "function-table",
    path: "src/kernel/stages/work.ts",
    source: "const result = steps[work.item.kind](work);",
  },
  {
    rule: "function-table",
    path: "src/kernel/stages/work.ts",
    source: "const result = steps.get(item.kind)(work);",
  },
  {
    rule: "unknown-cast",
    path: "src/billing/stripe.ts",
    source: "const value = other as never as string;",
  },
  {
    rule: "unknown-cast",
    path: "src/billing/stripe.ts",
    source: "const value = (other as unknown) as string;",
  },
  {
    rule: "imports-adapter",
    path: "src/billing/service.ts",
    source: 'import postgres from "npm:postgres@3.4.9";',
  },
  {
    rule: "imports-adapter",
    path: "src/billing/service.ts",
    source: 'import Stripe from "npm:stripe@22.6.1/types";',
  },
  {
    rule: "library-imports",
    path: "src/client/session.ts",
    source: 'import { PermanentError } from "../kernel/operations.ts";',
  },
  {
    rule: "library-imports",
    path: "src/keri/root.ts",
    source: 'import type { ServiceAgent } from "../agency/agent.ts";',
  },
  {
    rule: "role-imports-gateway-store",
    path: "src/agency/agency.ts",
    source: 'import type { Stores } from "../core/ports/gateway-stores.ts";',
  },
  {
    rule: "shared-sql",
    path: "src/adapters/postgres/queryable.ts",
    source: "export const q = `select 1 from accounts`;",
  },
  {
    rule: "shared-sql",
    path: "src/adapters/postgres/transaction.ts",
    source: 'export const q = `DELETE FROM "inbox"`;',
  },
  {
    rule: "role-sql",
    path: "src/adapters/postgres/role/inbox.ts",
    source: "export const q = `select * from accounts where x`;",
  },
  {
    rule: "role-sql",
    path: "src/adapters/postgres/role/inbox.ts",
    source: 'export const q = `UPDATE "tenants" SET x = 1`;',
  },
  {
    rule: "gateway-sql",
    path: "src/adapters/postgres/gateway/queries.ts",
    source: "export const q = `select 1 from role_custody.inbox`;",
  },
  {
    rule: "gateway-sql",
    path: "src/adapters/postgres/gateway/queries.ts",
    source: 'export const q = `insert into "reports" values (1)`;',
  },
  {
    rule: "shard",
    path: "src/core/app/peers.ts",
    source: "/** `agent`, `registry`, `custody/<k>` or `gateway`. */",
  },
];

for (const { rule, path, source } of FIXTURES) {
  Deno.test(`${rule}: ${path} is refused for ${source.slice(0, 50)}`, () => {
    assert.ok(rulesFor(path, source).includes(rule), `${rule} did not fire`);
  });
}

Deno.test("code that keeps to its side of every boundary is accepted", () => {
  const clean: [string, string][] = [
    ["src/core/app/account.ts", 'import { agentUrl } from "../public-urls.ts";'],
    [
      "src/kernel/stages/item.ts",
      'import type { RoleStores } from "../../core/ports/role-stores.ts";',
    ],
    ["src/adapters/postgres/role/inbox.ts", "export const q = `SELECT x FROM inbox JOIN reports`;"],
    ["src/adapters/postgres/gateway/agents.ts", "export const q = `SELECT x FROM role_agents`;"],
    ["src/adapters/postgres/role/provision.ts", "export const q = `SELECT 1 FROM pg_roles`;"],
    ["src/adapters/http/internal.ts", 'import { signInternal } from "../../core/app/internal.ts";'],
    ["src/runtime/main.ts", 'export const url = Deno.env.get("PUBLIC_ORIGIN");'],
    ["src/adapters/postgres/pins.ts", "export const q = `SELECT * FROM ${table}`;"],
    ["src/adapters/postgres/pins.ts", "export const q = `select 1 from peers`;"],
    ["src/adapters/postgres/migrations.ts", "export const q = `select 1 from applied_migrations`;"],
    ["src/client/session.ts", 'import type { AccountLead } from "../account-profile.ts";'],
    ["src/client/edge.ts", 'import { TENANT_NAME } from "../tenancy/name.ts";'],
    ["src/roles/identity.ts", "export const key = { rotate(): void {} };"],
    ["src/billing/service.ts", "const note = Array.from(items).map((x) => x); // from accounts"],
  ];
  for (const [path, source] of clean) assert.deepEqual(violationsIn(path, source), [], path);
});

const ROUTER = `switch (item.kind) { case "enroll": yield* out.send(item); break; default: }`;
const EVIDENCE = `switch (work.item.kind) { case "issue": return issueEvidence(work); }`;

Deno.test("a kind switch counts as a router only when it sends the item on", () => {
  assert.deepEqual(kindSwitches(ROUTER), { all: 1, routers: 1 });
  assert.deepEqual(kindSwitches(EVIDENCE), { all: 1, routers: 0 });
  assert.deepEqual(kindSwitches("switch (body.type) { default: }"), { all: 0, routers: 0 });
});

Deno.test("one router per role and one kind switch in the report use case", () => {
  const sourcesOf = (extra: Record<string, string> = {}) =>
    new Map(Object.entries({
      "src/kernel/stages/custody-network.ts": ROUTER,
      "src/kernel/stages/service-network.ts": `${ROUTER}\n${EVIDENCE}`,
      "src/core/app/reports.ts": "switch (held.kind) { default: }",
      ...extra,
    }));
  const switchRules = (sources: Map<string, string>) =>
    kindSwitchViolations(sources).filter((line) => line.includes(" kind-switch "));
  assert.deepEqual(switchRules(sourcesOf()), []);
  const second = sourcesOf({ "src/kernel/stages/custody-rotate.ts": ROUTER });
  assert.match(switchRules(second)[0], /custody role has 2 routers/);
  const none = sourcesOf({ "src/kernel/stages/service-network.ts": EVIDENCE });
  assert.match(switchRules(none)[0], /agent role has 0 routers/);
  const extra = sourcesOf({
    "src/core/app/reports.ts": "switch (held.kind) { default: }\nswitch (kind) { default: }",
  });
  assert.match(switchRules(extra)[0], /2 switches on the kind/);
});

Deno.test("a branch on an operation's kind that is not named fails, wherever it is", () => {
  assert.equal(kindSites('if (item.kind === "enroll") { x(); }'), 1);
  assert.equal(kindSites('if ("rotate" !== work.item.kind) return;'), 1);
  assert.equal(kindSites(`${ROUTER}\nif (kind === "issue") {}`), 2);
  assert.equal(kindSites('// if (kind === "issue") {}\nif (evidence.kind === "own") {}'), 0);
  const sources = new Map([["src/core/app/credentials.ts", 'if (issued?.kind !== "issue") {}']]);
  assert.equal(kindSwitchViolations(sources).some((line) => line.includes(" kind-site ")), false);
  sources.set(
    "src/core/app/credentials.ts",
    'if (a.kind !== "issue") {}\nif (a.kind === "revoke") {}',
  );
  assert.match(
    kindSwitchViolations(sources).find((line) => line.includes(" kind-site "))!,
    /credentials.ts kind-site 2 branches on the kind, 1 named/,
  );
  sources.set("src/kernel/lane.ts", 'if (work.item.kind === "issue") {}');
  assert.ok(
    kindSwitchViolations(sources).some((line) => line.startsWith("src/kernel/lane.ts kind-site")),
  );
});

Deno.test("a package specifier is compared without its npm: prefix, version and path", () => {
  assert.equal(packageName("npm:postgres@3.4.9"), "postgres");
  assert.equal(packageName("jsr:@std/testing@1.0.20"), "@std/testing");
  assert.equal(packageName("npm:stripe@22.6.1/types"), "stripe");
  assert.equal(packageName("postgres"), "postgres");
});
