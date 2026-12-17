/**
 * The kernel world for end-to-end tests: the three roles in process with their kernel loops, the
 * HTTP app, a test database, and throwaway device Haberies standing in for browser wallets.
 */
import { publicUrls } from "../../src/core/public-urls.ts";
import { strict as assert } from "node:assert";
import { type Siger, Signer } from "cesr";
import {
  call,
  type Operation,
  run,
  scoped,
  sleep,
  spawn,
  suspend,
  type Task,
  withResolvers,
} from "effection";
import { createHabery } from "keri-ts/db/lmdb";
import {
  addMailbox,
  type AgentRuntime,
  approveGroupIssuanceExchange,
  beginOobi,
  completeGroupMailbox,
  createAgentRuntime,
  endpointRoleAccepted,
  FetchHttpClient,
  groupIssuanceElection,
  type Hab,
  type Habery,
  type HttpClient,
  issuanceStatus,
  messagize,
  oobiStatus,
  pendingGroupGrants,
  proposeGroupAdmit,
  proposeGroupMailbox,
  rejoinGroup,
  resolveOobi,
  Roles,
  runAgentRuntime,
  settleRuntimeIngress,
  systemClock,
  waitForGroupIpex,
} from "keri-ts/runtime";
import { escrowedSchemaOobis } from "../../src/keri/schemas.ts";
import type { Agency, AgencyClock } from "../../src/agency/agency.ts";
import { pinnedRoles, useGatewayIdentity, useRoleInternal } from "./internal.ts";
import { type Clock, systemClock as hostClock } from "../../src/core/ports/clock.ts";
import type { Tenancy } from "../../src/agency/tenancy.ts";
import { edgeInception } from "../../src/client/edge-evidence.ts";
import { EmailOutbox } from "../../src/email/outbox.ts";
import type { EmailMessage } from "../../src/core/ports/mailer.ts";
import { putSignupGrant } from "../../src/tenancy/signup-grants.ts";
import { GatedReads } from "./gated-reads.ts";
import { HttpGatewayReads } from "../../src/adapters/http/gateway-reads.ts";
import { HttpGatewayReports } from "../../src/adapters/http/gateway-reports.ts";
import { HttpRoleDispatch } from "../../src/adapters/http/role-dispatch.ts";
import { runDeliveries } from "../../src/core/app/dispatch.ts";
import { accountFeed, runRoleNetwork } from "../../src/roles/network.ts";
import { DEADLINE_GRACE_MS, runDeadlines } from "../../src/core/app/reports.ts";
import { useRoleStore } from "./role-store.ts";
import { MemoryRoleDatabase } from "../support/memory/database.ts";
import { WatchedDatabase } from "../support/watched.ts";
import { PostgresDatabase } from "../../src/adapters/postgres/gateway/database.ts";
import { openOperationOn, reading, writing } from "./unit-of-work.ts";
import type { Member } from "../../src/kernel/members.ts";
import { credentialDeadline, type IssuePayload } from "../../src/kernel/operations.ts";
import type { Capability } from "../../src/account-profile.ts";
import { ADDRESS, address } from "./schemas.ts";
import { serveHttp } from "../../src/adapters/http/server.ts";
import { deliver, type KernelRole } from "../../src/kernel/keri.ts";
import { type KramWindows, SERVER_KRAM, walletKramConfig } from "../../src/keri/kram.ts";
import { rootInception, rootRotation } from "../../src/keri/root.ts";
import { requestSeed } from "../../src/keri/seed.ts";
import { runServiceAgents } from "../../src/roles/agent.ts";
import { type RegistryNetwork, runRegistryNetwork } from "../../src/roles/registry.ts";
import { useRegistrarFront } from "./registry.ts";
import { useHttpsSource } from "./tls.ts";
import { useCustody } from "../../src/roles/custody.ts";
import { accountSeed } from "../../src/agency/openings.ts";
import { roleKey } from "../../src/runtime/secrets.ts";
import { signHttpRequest } from "../../src/signing/http.ts";
import { base64ToBytes, bytesToBase64 } from "../../src/keri/bytes.ts";
import { useTestSchema } from "../fixtures/database.ts";
import { useTempDirectory } from "../fixtures/directory.ts";
import { initializeTestSchema } from "../fixtures/schema.ts";
import type { AccountLead } from "../../src/account-profile.ts";
import type { Custody, ServiceAgent, ServiceAgentState } from "../../src/agency/agent.ts";
import { RoleIntake } from "../../src/core/app/role-intake.ts";

/** The service-led emails of tenant `default`, by signup grant; each issues and verifies. */
export const SERVICE_ACCOUNT = "service@example.test";
export const SERVICE_ACCOUNT_B = "service-b@example.test";

function freePort(): number {
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const { port } = listener.addr as Deno.NetAddr;
  listener.close();
  return port;
}

export function* until(condition: () => boolean, what: string, ms = 60_000): Operation<void> {
  for (const start = Date.now(); !condition();) {
    if (Date.now() - start > ms) throw new Error(`timed out waiting for ${what}`);
    yield* sleep(50);
  }
}

export function* untilAsync(
  condition: () => Promise<boolean>,
  what: string,
  ms = 60_000,
  pollMs = 100,
) {
  for (const start = Date.now(); !(yield* call(condition));) {
    if (Date.now() - start > ms) throw new Error(`timed out waiting for ${what}`);
    yield* sleep(pollMs);
  }
}

/**
 * Real time plus a skew a test adds to: the clock an operation's deadline is read on, so a test
 * can pass a deadline without waiting for it.
 */
export function testClock(): Clock & { advance(ms: number): void } {
  let skew = 0;
  return {
    now: () => new Date(Date.now() + skew),
    advance(ms) {
      skew += ms;
    },
  };
}

/**
 * Real time plus a skew a test adds to, so the agents' idle time passes at once. Its sleep
 * wakes often to see the skew; the Agency checks the time again after every sleep.
 */
export function skewedClock(): AgencyClock & { advance(ms: number): void } {
  let skew = 0;
  return {
    now: () => Date.now() + skew,
    sleep: (ms) => sleep(Math.min(ms, 50)),
    advance(ms) {
      skew += ms;
    },
  };
}

/** The gateway's delivery stage sends on this tock here; 250 ms in a role process. */
const TOCK_MS = 20;

/** The registry role's enrolment tock here; 1 s in a role process. */
const REGISTRY_TOCK_MS = 50;

/** How often an observing world's observers pull their registrars; 5 s in a role process. */
const OBSERVER_PULL_MS = 200;

/**
 * The roles, the app and the gateway's stages. Each role process (its Agency and network) can be
 * restarted on the same keystores and port. The
 * agents run KRAM with `kram`, the server's windows unless a test configures others. The agent
 * role publishes to the registry role through a front a test can script (`registrarFront`);
 * `registryTockMs` is the registry role's enrolment tock. The origin is plain HTTP, so no
 * observer pulls, unless `observe`: then each tenant's observer pulls its registrar every
 * {@link OBSERVER_PULL_MS} through an HTTPS listener before the registry role (`useHttpsSource`).
 * The agent and custody roles keep their stores in memory unless `roleStores` is `postgres`: then
 * each is the role baseline in a database of its own.
 */
export function* openWorld(
  {
    kram = SERVER_KRAM,
    registryTockMs = REGISTRY_TOCK_MS,
    observe = false,
    roleStores = "memory",
  }: {
    kram?: KramWindows;
    registryTockMs?: number;
    observe?: boolean;
    roleStores?: "memory" | "postgres";
  } = {},
) {
  const dataDir = yield* useTempDirectory("diddaemon-kernel-");
  const { sql } = yield* useTestSchema("kernel", 8);
  yield* call(() => initializeTestSchema(sql));
  const vaultKey = crypto.getRandomValues(new Uint8Array(32));
  const port = freePort();
  const origin = `http://127.0.0.1:${port}`;
  const clock = skewedClock();
  const deadlines = testClock();
  const db = new PostgresDatabase(sql);
  const registryPort = freePort();
  const gateway = yield* useGatewayIdentity(dataDir, vaultKey, origin);
  /** What a role's service identity and gateway peer need. */
  const roleIdentity = (role: string, rolePort: number) => ({
    dataDir,
    vaultKey,
    role,
    directory: role,
    slot: role,
    url: `http://127.0.0.1:${rolePort}`,
    gatewayUrl: origin,
  });
  /** What the registry role reads of the gateway; a test closes its service-agent read. */
  const registryReads = new GatedReads();
  let registry!: RegistryNetwork;
  let registryTask: Task<void> | undefined;
  const source = observe
    ? yield* useHttpsSource(() => `http://127.0.0.1:${registryPort}`)
    : undefined;
  function* startRegistry() {
    const ready = withResolvers<void>();
    registryTask = yield* spawn(function* () {
      const internal = yield* useRoleInternal(roleIdentity("registry", registryPort));
      registryReads.inner = new HttpGatewayReads(origin, internal.identity, hostClock);
      registry = yield* runRegistryNetwork({
        dataDir,
        roleKey: roleKey(vaultKey, "registry"),
        reads: registryReads,
        port: registryPort,
        internal,
        agentUrl: `${origin}/keri/agent`,
        kram,
        tockMs: registryTockMs,
        source,
        pullMs: OBSERVER_PULL_MS,
      });
      ready.resolve();
      yield* suspend();
    });
    yield* ready.operation;
  }
  // The agent role's own store outlives a restart of the role, as its schema does; watched, so a
  // test can read how many Units of Work are open when a publication reaches the registrar.
  // With `roleStores: "postgres"` each role's store is the role baseline in a database of its own,
  // as the roles run beside a gateway.
  function* roleStore(prefix: string) {
    if (roleStores === "postgres") return yield* useRoleStore(prefix);
    return new MemoryRoleDatabase();
  }
  const agentStore = new WatchedDatabase(yield* roleStore("agent_store"));
  // Custody's own store likewise watched.
  const custodyStore = new WatchedDatabase(yield* roleStore("custody_store"));
  const front = yield* useRegistrarFront(
    () => `http://127.0.0.1:${registryPort}`,
    () => agentStore.open,
  );
  const agentPort = freePort();
  let agentTenancy!: Tenancy<ServiceAgentState>;
  let agent!: Agency<ServiceAgentState>;
  let agentTask: Task<void> | undefined;
  function* startAgent() {
    const ready = withResolvers<void>();
    agentTask = yield* spawn(function* () {
      const internal = yield* useRoleInternal(roleIdentity("agent", agentPort));
      agentTenancy = yield* runServiceAgents({
        dataDir,
        roleKey: roleKey(vaultKey, "agent"),
        roleDb: agentStore,
        reports: new HttpGatewayReports(origin, internal.identity, hostClock),
        gatewayReads: new HttpGatewayReads(origin, internal.identity, hostClock),
        port: agentPort,
        publicUrl: `${origin}/keri/agent`,
        internal,
        kram,
        idleClock: clock,
        clock: deadlines,
        registry: front.url,
      });
      agent = yield* agentTenancy.agency("default");
      ready.resolve();
      yield* suspend();
    });
    yield* ready.operation;
  }
  yield* startAgent();
  const custodyPort = freePort();
  let custodyTenancy!: Tenancy<Custody>;
  let custody!: Agency<Custody>;
  let custodyTask: Task<void> | undefined;
  function* startCustody() {
    const ready = withResolvers<void>();
    custodyTask = yield* spawn(function* () {
      const internal = yield* useRoleInternal(roleIdentity("custody", custodyPort));
      const feed = accountFeed();
      custodyTenancy = yield* useCustody({
        dataDir,
        roleKey: roleKey(vaultKey, "custody"),
        roleDb: custodyStore,
        gatewayReads: new HttpGatewayReads(origin, internal.identity, hostClock),
        intake: new RoleIntake({ role: "custody", db: custodyStore, feed: feed.outlet }),
        port: custodyPort,
        publicUrl: `${origin}/keri/custody`,
        internal,
        kram,
        idleClock: clock,
        clock: deadlines,
      });
      custody = yield* custodyTenancy.agency("default");
      yield* runRoleNetwork({
        tenancy: custodyTenancy,
        roleDb: custodyStore,
        feed,
        reports: new HttpGatewayReports(origin, internal.identity, hostClock),
        clock: deadlines,
      });
      ready.resolve();
      yield* suspend();
    });
    yield* ready.operation;
  }
  yield* startCustody();
  const emails = new EmailOutbox(db, { key: vaultKey, origin, clock: hostClock });
  yield* writing(sql, (s) => s.tenants.ensureDefault());
  for (
    const [email, displayName] of [
      [SERVICE_ACCOUNT, "Test Issuer"],
      [SERVICE_ACCOUNT_B, "Second Issuer"],
    ]
  ) {
    yield* writing(sql, (s) =>
      putSignupGrant(s, "default", email, {
        lead: "service",
        capabilities: ["issue", "verify"],
        schemas: null,
        displayName,
      }));
  }
  yield* writing(sql, (s) => s.tenants.pin("default", "address", address));
  yield* startRegistry();
  const peers = yield* pinnedRoles(gateway, db, [
    { slot: "agent", url: `http://127.0.0.1:${agentPort}` },
    { slot: "custody", url: `http://127.0.0.1:${custodyPort}` },
    { slot: "registry", url: `http://127.0.0.1:${registryPort}` },
  ]);
  yield* serveHttp({
    urls: publicUrls(origin),
    internal: { identity: gateway, peers, origin },
    hostname: "127.0.0.1",
    port,
    clock: hostClock,
    db,
    emails,
    roleUrls: {
      agent: `http://127.0.0.1:${agentPort}`,
      custody: `http://127.0.0.1:${custodyPort}`,
      registry: `http://127.0.0.1:${registryPort}`,
    },
    kram,
    allowedOrigins: new Set(),
  });
  // The gateway's stages: the outbox sent to the roles, and the deadline that ends what no role
  // ends.
  const roleUrls = {
    agent: `http://127.0.0.1:${agentPort}`,
    custody: `http://127.0.0.1:${custodyPort}`,
    registry: `http://127.0.0.1:${registryPort}`,
  };
  const dispatch = new HttpRoleDispatch(roleUrls, gateway, hostClock);
  yield* spawn(() => runDeliveries({ db, clock: hostClock, dispatch }, TOCK_MS));
  yield* spawn(() => runDeadlines({ db, clock: hostClock }, DEADLINE_GRACE_MS, 200));
  return {
    sql,
    db,
    origin,
    dataDir,
    /** The gateway's service identity, which signs its calls to the roles. */
    gateway,
    /** The agent process's `default` Agency of ServiceAgents (a new one after `restartAgent`). */
    get agent() {
      return agent;
    },
    /** The agent process's Tenancy (a new one after `restartAgent`). */
    get agentTenancy() {
      return agentTenancy;
    },
    /** The custody process's `default` Agency of CustodyAgents (a new one after a restart). */
    get custody() {
      return custody;
    },
    /** The custody process's Tenancy: its listener and every tenant's Agency. */
    get custodyTenancy() {
      return custodyTenancy;
    },
    /** The registry role's reads of the gateway, which a test can close. */
    registryReads,
    /** The registry process: every tenant's registrar and observer (a new one after a restart). */
    get registry() {
      return registry;
    },
    /** The agent role's own store: its inbox and its reports. */
    agentStore,
    /** Custody's own store: its inbox and its reports. */
    custodyStore,
    /** What the agent role publishes through; a test scripts the registrar's answers on it. */
    registrarFront: front,
    /** Stop the registry process: its listener and every tenant's registrar and observer. */
    *stopRegistry() {
      yield* registryTask!.halt();
      registryTask = undefined;
    },
    /** Start a stopped registry process again on the same keystores and port. */
    *startRegistry() {
      yield* startRegistry();
    },
    clock,
    /** The clock every operation's deadline is read on; a test advances it past one. */
    deadlines,
    emails,
    /** Stop the custody process (its network, every open agent, its listener) and start it again. */
    *restartCustody() {
      yield* custodyTask!.halt();
      yield* startCustody();
    },
    /** Stop the custody process: its network, every open agent and its listener. */
    *stopCustody() {
      yield* custodyTask!.halt();
      custodyTask = undefined;
    },
    /** Start a stopped custody process again on the same keystores and port. */
    *startCustody() {
      yield* startCustody();
    },
    /** Stop the agent process (its network, every open agent, its listener) and start it again. */
    *restartAgent() {
      yield* agentTask!.halt();
      yield* startAgent();
    },
    /** Stop the agent process: its network, every open agent and its listener. */
    *stopAgent() {
      yield* agentTask!.halt();
      agentTask = undefined;
    },
    /** Start a stopped agent process again on the same keystores and port. */
    *startAgent() {
      yield* startAgent();
    },
  };
}
/**
 * Open an issuance of `issuer`'s as the issuer route writes it, with what its agent needs in the
 * payload, and the delivery the gateway's stage sends the agent role. The holder is given
 * as the route resolves it. Returns the operation's id.
 */
export function* openIssuance(
  world: World,
  issuer: { account: string; group: string },
  holder: Pick<IssuePayload, "holder" | "oobi" | "agent">,
  attributes: Record<string, unknown>,
  schemaOobi?: string,
): Operation<string> {
  const id = crypto.randomUUID();
  const schema_oobi = schemaOobi ?? (yield* issuerSchemaOobi(world, issuer.group));
  const members = yield* call(() =>
    world.sql<{ role: Member["role"]; aid: string }[]>`
      SELECT role, aid FROM account_members WHERE account_id=${issuer.account} ORDER BY position`
  );
  yield* call(() =>
    openOperationOn(world.sql, {
      id,
      kind: "issue",
      account: issuer.account,
      payload: {
        schema: ADDRESS,
        schema_raw: bytesToBase64(address.raw),
        schema_oobi,
        root: issuer.group,
        members: members.map(({ role, aid }) => ({ role, aid })),
        ...holder,
        attributes,
        dt: new Date().toISOString(),
      },
      deadline: credentialDeadline(new Date()),
    })
  );
  return id;
}

/** The address schema's data OOBI at the issuer's own agent, as the issue route writes it. */
function* issuerSchemaOobi(world: World, root: string): Operation<string> {
  const [row] = yield* call(() =>
    world.sql<{ aid: string; tenant: string }[]>`SELECT r.agent_aid AS aid, a.tenant
      FROM role_agents r JOIN accounts a USING(account_id) WHERE r.role='agent' AND a.aid=${root}`
  );
  return `${world.origin}/keri/agent/${row.tenant}/${row.aid}/oobi/${ADDRESS}`;
}

/**
 * Open a verifier's request of `verifier`'s as the request route writes it, with what its agent
 * needs in the payload, and the delivery the gateway's stage sends the agent role. Returns
 * the operation's id.
 */
export function* openRequest(
  world: World,
  verifier: { account: string; group: string },
  holder: Pick<IssuePayload, "holder" | "oobi" | "agent">,
  requestId: string,
): Operation<string> {
  const id = crypto.randomUUID();
  const members = yield* call(() =>
    world.sql<{ role: Member["role"]; aid: string }[]>`
      SELECT role, aid FROM account_members WHERE account_id=${verifier.account} ORDER BY position`
  );
  yield* call(() =>
    openOperationOn(world.sql, {
      id,
      kind: "request",
      account: verifier.account,
      payload: {
        schema: ADDRESS,
        schema_raw: bytesToBase64(address.raw),
        root: verifier.group,
        members: members.map(({ role, aid }) => ({ role, aid })),
        ...holder,
        request_id: requestId,
      },
      deadline: credentialDeadline(new Date()),
    })
  );
  return id;
}

export type World = ReturnType<typeof openWorld> extends Operation<infer W> ? W : never;

const FAST = { tockMs: 10, sweepTocks: 50 };

interface PairingMember {
  role: "edge" | "service" | "custodian";
  aid: string;
  url: string | null;
  introduction: string | null;
}
export interface Pairing {
  account: { id: string; lead: AccountLead; capabilities: Capability[]; status: string };
  group: { aid: string; kel: string | null } | null;
  members: PairingMember[];
  /** The account's relay: its CustodyAgent or ServiceAgent, once made. */
  agent: { aid: string; oobi: string } | null;
  enrollment: { state: string; expected: string | null; reason: string | null };
  rotation: { state: string; expected: string | null; reason: string | null } | null;
}

/**
 * A browser stand-in: its own Habery and runtime, mailbox on, KRAM as the browser wallet runs it
 * (`walletKramConfig` with the exchange lifetime `/v1/config` publishes), and the browser's edge:
 * a non-transferable key built outside the Habery and held as it opens (`heldSigners`), never
 * stored.
 */
export function* openDevice(
  world: World,
  key: Uint8Array = crypto.getRandomValues(new Uint8Array(32)),
  tenant = "default",
) {
  const config = yield* call(() => fetch(`${world.origin}/v1/config`).then((r) => r.json()));
  const signer = new Signer({ code: "A", raw: key, transferable: false });
  const hby = yield* createHabery({
    name: crypto.randomUUID(),
    temp: true,
    skipConfig: true,
    bran: "deviceBran0123456789x",
    heldSigners: [signer],
  });
  // Every request the device's runtime makes, as method and URL.
  const sent: { method: string; url: string }[] = [];
  const fetcher = new FetchHttpClient();
  const http: HttpClient = {
    request(url, init) {
      sent.push({ method: init?.method ?? "GET", url });
      return fetcher.request(url, init);
    },
    open: (url, init) => fetcher.open(url, init),
  };
  const runtime = yield* createAgentRuntime(hby, http, systemClock, {
    kram: walletKramConfig(config.kram.exchange_lifetime_ms),
    ownerPacing: FAST,
    publisherPacing: FAST,
    protocolPacing: FAST,
    pollerPacing: FAST,
    mailboxPolling: {
      maxPollDurationMs: 200,
      readIdleTimeoutMs: 200,
      refusalInitialMs: 100,
      refusalMaxMs: 400,
    },
  });
  const event = edgeInception(signer.verfer.qb64);
  const sigers = [signer.sign(event.raw, { index: 0 }) as Siger];
  const edge: Hab = hby.makeSignedHab("edge", undefined, { serder: event, sigers });
  const role: KernelRole = { hby, runtime };
  let worker = yield* spawn(() => runAgentRuntime(runtime, { hab: edge, pollMailbox: true }));
  return {
    role,
    sent,
    edge,
    /** The edge's private key, so another store can hold the same edge (a second browser). */
    key,
    signer,
    config,
    /** The tenant the device's requests name. */
    tenant,
    inception: bytesToBase64(messagize(event, { sigers, pipelined: false })),
    /** One request signed by the edge, as the browser signs it. */
    *request(path: string, body?: unknown) {
      const request = new Request(`${world.origin}${path}`, {
        method: body === undefined ? "GET" : "POST",
        ...(body === undefined
          ? {}
          : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
      });
      return yield* call(async () => {
        const signed = await signHttpRequest(request, {
          signer,
          resource: edge.pre,
          tenant,
          maxBodyBytes: body === undefined ? 0 : 16384,
        });
        const response = await fetch(signed);
        return { status: response.status, body: await response.json() };
      });
    },
    /**
     * Stop the runtime's loops and start them again with `hab` the default signer: what a browser
     * wallet's reopen does to them (a fresh mailbox poller, for one). Without `pollMailbox` the
     * device stops polling its agent, as a closed browser tab does, so the agent can idle.
     */
    *restart(hab: Hab, pollMailbox = true) {
      yield* worker.halt();
      worker = yield* spawn(() => runAgentRuntime(runtime, { hab, pollMailbox }));
    },
    *close() {
      yield* worker.halt();
      yield* runtime.close();
      yield* hby.close(true);
    },
  };
}
export type Device = ReturnType<typeof openDevice> extends Operation<infer D> ? D : never;

/** Run `body` with the account's ServiceAgent held open; the hold ends when it returns. */
export function withAgent<T>(
  world: World,
  account: string,
  body: (agent: ServiceAgent) => Operation<T>,
  tenant = "default",
): Operation<T> {
  return scoped(function* () {
    const agency = yield* world.agentTenancy.agency(tenant);
    return yield* body(yield* agency.agentForTest(account));
  });
}

/** Sign up and verify the email as the device's edge; returns the operation id. */
export function* signUp(
  world: World,
  device: Pick<Device, "request" | "inception">,
  email: string,
): Operation<string> {
  const operationId = crypto.randomUUID();
  const body = {
    email,
    edge: device.inception,
    operation_id: operationId,
  };
  const signup = yield* device.request("/v1/auth/signup", body);
  assert.equal(signup.status, 202, JSON.stringify(signup.body));
  let delivered: EmailMessage | undefined;
  yield* world.emails.processOne({
    *send(message) {
      delivered = message;
      yield* sleep(0);
    },
  });
  const token = new URL(delivered!.url).searchParams.get("token");
  const verified = yield* device.request("/v1/auth/verify-email", {
    token,
    edge: device.inception,
    operation_id: operationId,
  });
  assert.equal(verified.status, 202, JSON.stringify(verified.body));
  assert.equal(verified.body.state, "enrolling");
  return operationId;
}

/**
 * Meet the account's agent as the browser does once the pairing read names it: resolve the
 * agent's controller OOBI and post the edge's `mailbox` reply naming it to the agent's
 * `mailboxes` route, so the agent holds the edge's route and the device polls the agent. A store
 * whose edge already names the agent is left as it is. Returns once the gateway has recorded the
 * authorization.
 */
export function* meetAgent(world: World, device: Device, agent: { aid: string; oobi: string }) {
  yield* authorizeAtAgent(device, agent);
  // A service-led account's agent reports the edge's authorization as a fact, and the gateway
  // records it: the account does credential work from then on. A holder's custody agent has none.
  yield* untilAsync(
    async () => {
      const [row] = await world.sql<{ lead: string; at: Date | null }[]>`
        SELECT a.lead, e.agent_authorized_at AS at
        FROM edge_associations e JOIN accounts a USING(account_id)
        WHERE e.edge_aid=${device.edge.pre}`;
      return row?.lead !== "service" || row.at != null;
    },
    "the gateway to record the edge's authorization of its agent",
  );
}

/** The edge's `mailbox` reply naming the agent, posted to it; the agent reports it as a fact. */
function* authorizeAtAgent(device: Device, agent: { aid: string; oobi: string }) {
  const { hby, runtime } = device.role;
  if (endpointRoleAccepted(hby, device.edge.pre, Roles.mailbox, agent.aid)) return;
  const resolved = yield* resolveOobi({ oobiery: runtime.oobiery, db: hby.db }, agent.oobi);
  assert.equal(resolved.status.state, "resolved", JSON.stringify(resolved.status));
  const status = yield* addMailbox(
    {
      hby,
      http: runtime.http,
      reactor: runtime.reactor,
      protocol: runtime.protocol,
      publisher: runtime.kelPublisher,
    },
    device.edge,
    agent.aid,
  );
  assert.equal(status.state, "authorized");
}

/** One pairing read as the device's edge. */
export function* readPairing(device: Pick<Device, "request" | "edge">): Operation<Pairing> {
  const pairing = yield* device.request(`/v1/edges/${device.edge.pre}/pairing`);
  assert.equal(pairing.status, 200, JSON.stringify(pairing.body));
  return pairing.body as Pairing;
}

/**
 * The holder's edge authors its root as the browser does (src/client/session.ts
 * `completeEnrollment`): follow the pairing read until custody names the root, verify the
 * custodian's KEL, compute `rootInception` from the edge's key and the custodian's keys, check it
 * is the root named, sign it alone at index 0 (or with `signer`, to forge it) and deliver it to
 * the custodian's advertised endpoint through the device's Poster. Returns the signed bytes.
 */
export function* authorAsEdge(device: Device, signer: Signer = device.signer) {
  let pairing: Pairing | undefined;
  yield* untilAsync(async () => {
    pairing = await run(() => readPairing(device));
    return !!pairing.enrollment.expected;
  }, "custody to name the root");
  const { members, group, enrollment, agent } = pairing!;
  yield* authorizeAtAgent(device, agent!);
  yield* settleRuntimeIngress(
    device.role.runtime,
    members.flatMap((m) => m.introduction ? [base64ToBytes(m.introduction)] : []),
  );
  const custodian = members.find((m) => m.role === "custodian")!.aid;
  const keys = device.role.hby.db.getKever(custodian)!;
  const event = rootInception(
    device.signer.verfer.qb64,
    keys.verfers[0].qb64,
    keys.ndigers[0].qb64,
  );
  assert.equal(event.pre, group!.aid, "the edge computes the root the service names");
  assert.equal(event.said, enrollment.expected);
  const sigers = [signer.sign(event.raw, { index: 0, only: true }) as Siger];
  const signed = messagize(event, { sigers, pipelined: false });
  yield* deliver(device.role.runtime, device.edge.pre, custodian, [signed]);
  return { event, signed, custodian, keys };
}

/**
 * A holder's new edge authors the root's rotation as the browser will (recovery and password
 * change, not built yet): follow the pairing read until custody names the rotation, ingest the
 * members' introductions (the custodian's carries its rotated KEL) and the root's KEL, compute
 * `rootRotation` on the root's head from the edge's key and the custodian's new keys, check its
 * SAID is the one named, sign it alone at index 0 and deliver it to the custodian through the
 * device's Poster. `forge` replaces the key, the prior event or the signer, to make an event that
 * is not the expected one; the SAID is then not checked. Returns the event.
 */
export function* authorRotation(
  device: Device,
  forge: { key?: string; prior?: string; signer?: Signer } = {},
) {
  let pairing: Pairing | undefined;
  yield* untilAsync(async () => {
    pairing = await run(() => readPairing(device));
    return !!pairing.rotation?.expected;
  }, "custody to name the rotation");
  const { members, group, rotation, agent } = pairing!;
  yield* authorizeAtAgent(device, agent!);
  const { hby, runtime } = device.role;
  yield* settleRuntimeIngress(runtime, [
    ...members.flatMap((m) => m.introduction ? [base64ToBytes(m.introduction)] : []),
    base64ToBytes(group!.kel!),
  ]);
  const custodian = members.find((m) => m.role === "custodian")!.aid;
  const keys = hby.db.getKever(custodian)!;
  const head = hby.db.getKever(group!.aid)!;
  const event = rootRotation(
    group!.aid,
    forge.prior ?? head.said,
    head.sn + 1,
    forge.key ?? device.signer.verfer.qb64,
    keys.verfers[0].qb64,
    keys.ndigers[0].qb64,
  );
  if (!forge.key && !forge.prior && !forge.signer) {
    assert.equal(
      event.said,
      rotation!.expected,
      "the new edge computes the rotation custody names",
    );
  }
  const sigers = [
    (forge.signer ?? device.signer).sign(event.raw, { index: 0, only: true }) as Siger,
  ];
  yield* deliver(runtime, device.edge.pre, custodian, [
    messagize(event, { sigers, pipelined: false }),
  ]);
  return event;
}

/**
 * Adopt the accepted root in the device's store as the browser does once the account is ready:
 * ingest the members' introductions and the root's KEL from the pairing read, then bind the
 * root to the edge locally (`joinGroupHab`). The edge signs nothing.
 */
export function* adoptRoot(device: Device, pairing: Pairing): Operation<Hab> {
  assert.equal(pairing.account.status, "ready");
  yield* settleRuntimeIngress(device.role.runtime, [
    ...pairing.members.flatMap((m) => m.introduction ? [base64ToBytes(m.introduction)] : []),
    base64ToBytes(pairing.group!.kel!),
  ]);
  const group = device.role.hby.joinGroupHab(
    pairing.group!.aid,
    "account",
    device.edge,
    pairing.members.map((m) => m.aid),
    pairing.members.filter((m) => m.role === "custodian").map((m) => m.aid),
  );
  assert.ok(
    group.kever?.verfers.some((verfer) => verfer.qb64 === device.edge.pre),
    "the account root did not verify",
  );
  return group;
}

/**
 * Ask the account's custodian for its seed as the browser does once its root is accepted
 * (src/client/session.ts): one POST to the custodian's agent path through the app, signed by the
 * device's edge, the reply opened in the device's store, which holds the custodian's and the
 * root's KELs from the pairing read. Throws `SeedRequestRefused` when custody refuses.
 */
export function* obtainSeed(device: Device, pairing: Pairing): Operation<string> {
  const custodian = pairing.members.find((m) => m.role === "custodian")!;
  yield* settleRuntimeIngress(device.role.runtime, [
    ...pairing.members.flatMap((m) => m.introduction ? [base64ToBytes(m.introduction)] : []),
    base64ToBytes(pairing.group!.kel!),
  ]);
  return yield* requestSeed(device.role.runtime, device.edge, {
    url: custodian.url!,
    root: pairing.group!.aid,
    custodian: custodian.aid,
  });
}

/** The account seed as custody keeps it, read from its Agent in the tenant's Agency. */
export function* custodySeed(world: World, account: string, tenant = "default"): Operation<string> {
  return yield* scoped(function* () {
    return yield* accountSeed(
      yield* (yield* world.custodyTenancy.agency(tenant)).agentForTest(account),
    );
  });
}

/**
 * A second store for an enrolled edge, as a browser without the wallet's store signs in
 * (src/client/session.ts `completeEnrollment`): same edge key, the members' introductions from
 * the pairing read, then `rejoinGroup` by the root's mailbox OOBI at its agent, which writes the
 * root's record in the new store (`written`).
 */
export function* rejoin(world: World, enrolled: Device) {
  const device = yield* openDevice(world, enrolled.key);
  try {
    assert.equal(device.edge.pre, enrolled.edge.pre);
    const pairing = yield* readPairing(device);
    const { hby, runtime } = device.role;
    yield* settleRuntimeIngress(
      runtime,
      pairing.members.flatMap((m) => m.introduction ? [base64ToBytes(m.introduction)] : []),
    );
    const agent = pairing.agent!, group = pairing.group!.aid;
    const path = agent.oobi.slice(0, agent.oobi.indexOf("/oobi/"));
    const joined = yield* rejoinGroup(
      {
        hby,
        oobiery: runtime.oobiery,
        clock: runtime.clock,
        mailboxPoller: runtime.mailboxPoller,
        kelPublisher: runtime.kelPublisher,
        rootReplicator: runtime.rootReplicator,
      },
      {
        oobi: `${path}/oobi/${group}/mailbox/${agent.aid}`,
        group,
        member: device.edge,
        alias: "account",
        timeoutMs: 30_000,
      },
    );
    assert.equal(joined.outcome, "joined", JSON.stringify(joined));
    assert.equal(joined.outcome === "joined" && joined.written, true);
    return { device, group, pairing, hby, runtime };
  } catch (error) {
    yield* device.close();
    throw error;
  }
}

/**
 * What the browser wallet does once its account is ready: meet its agent and make it the group's
 * mailbox, then, from the public directory, resolve the service-led account's root OOBI, served by
 * the service-led account's own agent (src/client/credentials.ts `learnDirectory`, which a caller
 * passing `learn: false` runs itself). No schema is pinned: the wallet resolves the schema of a
 * Grant from its own agent ({@link resolveEscrowedSchemas}).
 */
export function* prepareHolder(
  world: World,
  device: Device,
  group: string,
  serviceAccount: string,
  { learn = true } = {},
) {
  const { hby, runtime } = device.role;
  const hab = hby.habs.get(group)!;
  const agent = (yield* readPairing(device)).agent!;
  yield* meetAgent(world, device, agent);
  const aid = agent.aid;
  yield* proposeGroupMailbox(hby, runtime.protocol, runtime.postman, hab, aid);
  const mailbox = yield* completeGroupMailbox(
    {
      hby,
      http: runtime.http,
      reactor: runtime.reactor,
      protocol: runtime.protocol,
      publisher: runtime.kelPublisher,
    },
    hab,
    aid,
  );
  assert.equal(mailbox.state, "authorized");
  if (!learn) return;
  const directory = yield* call(() =>
    fetch(`${world.origin}/v1/tenants/${device.tenant}/directory`).then((r) => r.json())
  );
  const { oobi } = directory.participants.find((p: { aid: string }) => p.aid === serviceAccount);
  const resolved = yield* resolveOobi({ oobiery: runtime.oobiery, db: hby.db }, oobi);
  assert.equal(resolved.status.state, "resolved", JSON.stringify(resolved.status));
}

/**
 * Resolve from the root's own mailbox agent each schema the device's store waits on, as the browser
 * wallet does (src/client/credentials.ts): the OOBIs in `begun` are queued once, and again only
 * after they failed.
 */
export function resolveEscrowedSchemas(
  role: { hby: Habery; runtime: AgentRuntime },
  group: string,
  begun: Set<string>,
): void {
  const { hby, runtime } = role;
  const deps = { oobiery: runtime.oobiery, db: hby.db };
  const mailboxes = hby.habs.get(group)!.endsFor(group).mailbox ?? {};
  for (const urls of Object.values(mailboxes)) {
    const url = urls.https ?? urls.http;
    if (!url) continue;
    for (const oobi of escrowedSchemaOobis(hby, url)) {
      if (begun.has(oobi) && oobiStatus(deps, oobi).state !== "failed") continue;
      begun.add(oobi);
      beginOobi(deps, oobi);
    }
  }
}

/** The OOBIs each store's {@link pendingGrants} queued. */
const resolving = new WeakMap<Habery, Set<string>>();

/**
 * The Grants to `group` waiting for the store's consent, once the schemas they wait on are
 * resolved from the root's own agent ({@link resolveEscrowedSchemas}), as the wallet lists offers.
 */
export function pendingGrants(role: { hby: Habery; runtime: AgentRuntime }, group: Hab) {
  const begun = resolving.get(role.hby) ?? new Set<string>();
  resolving.set(role.hby, begun);
  resolveEscrowedSchemas(role, group.pre, begun);
  return pendingGroupGrants(role.runtime.operations!.issuance, { group });
}

/** The holder's half of an issuance, as the wallet does it: consent, then Admit. */
export function* receive(holder: Device, group: Hab): Operation<string> {
  const ops = holder.role.runtime.operations!;
  let grant: string | undefined;
  yield* until(
    () => !!(grant = pendingGrants(holder.role, group)[0]?.grant),
    "the Grant at the holder",
    120_000,
  );
  approveGroupIssuanceExchange(ops.issuance, grant!);
  yield* until(
    () => {
      const read = issuanceStatus(ops.issuance, grant!);
      return read.state === "active" && read.needs === "admit";
    },
    "the holder's turn to admit",
    120_000,
  );
  const admit = yield* proposeGroupAdmit(ops.groupIpex, { hab: group, grant: grant!, message: "" });
  const waited = yield* waitForGroupIpex(ops.groupIpex, admit.said, { timeoutMs: 30_000 });
  assert.equal(waited.status.state, "done");
  return grant!;
}

export function* operation(world: World, id: string) {
  return yield* call(() => fetch(`${world.origin}/v1/operations/${id}`).then((r) => r.json()));
}

/**
 * Enroll one account through a new device, as the browser does: a holder's edge authors and
 * posts the root's inception, a service-led account's agent authors it; once the account is ready the
 * device adopts the accepted root. Then check every member store agrees on the result: the
 * expected key state, the lead's signature at index 0 and no other, and the lead elected, all in
 * the tenant's Agencies and under its path segment. `ms` is sign-up's email proof to the account
 * ready. A service-led account's edge then names its agent its mailbox, as its first sign-in does;
 * `signIn: false` leaves that out, as a manager's enrollment does. `key` is the edge's key (random
 * by default), so a test can enroll the edge a password derives.
 */
export function* enroll(
  world: World,
  lead: AccountLead,
  email = lead === "service" ? SERVICE_ACCOUNT : "holder@example.test",
  tenant = "default",
  { signIn = true, key }: { signIn?: boolean; key?: Uint8Array } = {},
) {
  const device = yield* openDevice(world, key, tenant);
  try {
    const id = yield* signUp(world, device, email);
    const started = Date.now();
    if (lead === "edge") yield* authorAsEdge(device);
    yield* untilAsync(
      async () => (await run(() => operation(world, id))).state === "account_ready",
      `${lead}-led enrollment`,
    );
    const ms = Date.now() - started;
    assert.deepEqual(yield* operation(world, id), {
      operation_id: id,
      state: "account_ready",
      step: "done",
      status_url: `/v1/operations/${id}`,
    });
    const pairing = yield* readPairing(device);
    const { account, group, members, agent } = pairing;
    assert.deepEqual(account.lead, lead);
    // The account carries the profile its tenant's signup grant gave the email, or the default.
    const granted = yield* reading(world.sql, (q) => q.tenants.signupGrant(tenant, email));
    assert.equal(granted?.lead ?? "edge", lead);
    assert.deepEqual(account.capabilities, granted?.capabilities ?? ["hold"]);
    assert.deepEqual(account.status, "ready");
    assert.deepEqual(
      members.map((m) => m.role),
      lead === "edge" ? ["edge", "custodian"] : ["service", "edge", "custodian"],
    );
    assert.equal(members.find((m) => m.role === "edge")!.aid, device.edge.pre);
    // The wallet opens only with the account seed, which custody releases to the root's edge.
    const at = performance.now();
    const seed = yield* obtainSeed(device, pairing);
    const seedMs = performance.now() - at;
    assert.equal(
      seed,
      yield* custodySeed(world, account.id, tenant),
      "the edge receives the account seed",
    );
    yield* adoptRoot(device, pairing);
    // The edge key was only ever held: the device's keystore has no secret for it.
    assert.equal(
      device.role.hby.ks.pris.get(device.edge.kever!.verfers[0].qb64) ?? null,
      null,
      "the device keystore stores the edge key",
    );
    // The custodian and the service signer are reached at their agents' paths; the agent
    // identifiers are in the registry.
    const custodyAgency = yield* world.custodyTenancy.agency(tenant);
    const agentAgency = yield* world.agentTenancy.agency(tenant);
    const agentAid = custodyAgency.aidOf(account.id)!;
    const serviceAid = agentAgency.aidOf(account.id);
    assert.equal(serviceAid === undefined, lead === "edge");
    // The pairing names the account's relay: a holder's CustodyAgent, a service-led account's agent.
    const relay = lead === "edge"
      ? `${world.origin}/keri/custody/${tenant}/${agentAid}`
      : `${world.origin}/keri/agent/${tenant}/${serviceAid}`;
    const relayAid = lead === "edge" ? agentAid : serviceAid!;
    assert.deepEqual(agent, { aid: relayAid, oobi: `${relay}/oobi/${relayAid}/controller` });
    if (lead === "service" && signIn) yield* meetAgent(world, device, agent!);
    for (const m of members) {
      assert.equal(
        m.url,
        {
          edge: null,
          service: `${world.origin}/keri/agent/${tenant}/${serviceAid}`,
          custodian: `${world.origin}/keri/custody/${tenant}/${agentAid}`,
        }[m.role],
      );
    }
    if (lead === "edge") {
      assert.ok(
        device.sent.some((r) =>
          r.method === "PUT" && r.url === `${world.origin}/keri/custody/${tenant}/${agentAid}`
        ),
        `the edge delivered to the agent's path: ${JSON.stringify(device.sent)}`,
      );
    }
    const [{ head }] = yield* call(() =>
      world.sql<{ head: string }[]>`SELECT head FROM accounts WHERE account_id=${account.id}`
    );
    assert.equal(head, pairing.enrollment.expected);
    const leadAid = members[0].aid;
    assert.equal(members[0].role, lead === "edge" ? "edge" : "service");
    // The holds end with this scope, so the agents can close when idle.
    yield* scoped(function* () {
      const custody = yield* custodyAgency.agentForTest(account.id);
      assert.equal(custody.aid, agentAid);
      assert.equal(custody.state.custodian.pre, members.at(-1)!.aid);
      const holders: [string, KernelRole][] = [["custody", custody], ["device", device.role]];
      if (lead === "service") {
        const agent = yield* agentAgency.agentForTest(account.id);
        assert.equal(agent.state.service.pre, leadAid);
        holders.push(["agent", agent]);
        // The root's agent and mailbox are the service-led account's agent identifier.
        yield* until(
          () =>
            endpointRoleAccepted(agent.hby, group!.aid, Roles.agent, agent.aid) &&
            endpointRoleAccepted(agent.hby, group!.aid, Roles.mailbox, agent.aid),
          "the root's agent and mailbox end roles",
        );
      }
      for (const [name, role] of holders) {
        const kever = role.hby.db.getKever(group!.aid);
        assert.equal(kever?.said, head, `${name} at the inception`);
        assert.equal(kever!.sn, 0, name);
        assert.equal(kever!.verfers.length, members.length, `${name}: one current key per member`);
        assert.deepEqual(
          kever!.tholder!.sith,
          members.map((m) => m.role === "custodian" ? "0" : "1"),
        );
        assert.equal(kever!.ndigers.length, 1, `${name}: the custodian's next key alone`);
        assert.equal(kever!.ntholder!.sith, "1", name);
        // The lead signed alone; custody signed nothing.
        const indices = role.hby.db.sigs.get([group!.aid, head]).map((s) => s.index);
        assert.deepEqual(indices, [0], `${name} holds the lead's signature alone`);
      }
      for (const [name, role] of holders) {
        const election = groupIssuanceElection(role.runtime.operations!.issuance, group!.aid);
        assert.equal(election.custodian, leadAid, `${name} elects the lead`);
        assert.equal(election.lead, name === (lead === "edge" ? "device" : "agent"), name);
      }
    });
    return {
      device,
      account: account.id,
      group: group!.aid as string,
      head,
      lead: leadAid,
      /** The service-led account's agent identifier; undefined for a holder. */
      agent: serviceAid,
      ms,
      seed,
      /** The seed request and reply, from the device's side. */
      seedMs,
    };
  } catch (error) {
    yield* device.close();
    throw error;
  }
}

/** The enrollment of `email` and its account as the gateway holds them. */
export function* gatewayRow(world: World, email: string) {
  const [row] = yield* call(() =>
    world.sql`SELECT i.id, i.status, i.step, i.outcome, i.reason, i.payload, i.deadline,
        i.agent_seq::int AS agent_seq, i.custody_seq::int AS custody_seq,
        i.account_id, a.lead, a.status AS account_status, a.aid, a.tenant
      FROM operations i JOIN accounts a USING(account_id) JOIN profiles p USING(account_id)
      WHERE p.email=${email} AND i.kind='enroll'`
  );
  return row;
}

/** Wait until `condition` holds of the gateway's row of `email`'s enrollment; the row. */
export function* untilRow(
  world: World,
  email: string,
  what: string,
  condition: (row: Awaited<ReturnType<typeof rowOf>>) => boolean,
  pollMs = 100,
) {
  yield* untilAsync(async () => condition(await rowOf(world, email)), what, 60_000, pollMs);
  return yield* gatewayRow(world, email);
}

const rowOf = (world: World, email: string) => run(() => gatewayRow(world, email));
