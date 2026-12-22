import { call, type Operation, scoped, sleep, spawn } from "effection";
import { retryAt } from "../core/flow/backoff.ts";
import { readView } from "../core/ports/unit-of-work.ts";
import { type AgentRoute, type AgentType } from "../agency/agency.ts";
import { type Clock, systemClock } from "../core/ports/clock.ts";
import { serveProtocol } from "../agency/keystore.ts";
import { reportAuthorizedEdges } from "../agency/openings.ts";
import { type RoleTenancyOptions, type Tenancy, useTenancy } from "../agency/tenancy.ts";
import type { GatewayReads } from "../core/ports/gateway-reads.ts";
import type { GatewayReports } from "../core/ports/gateway-reports.ts";
import type { RoleDatabase } from "../core/ports/role-stores.ts";
import type { ReportPulse } from "../core/app/role-reports.ts";
import { accountFeed, runRoleNetwork } from "./network.ts";
import type { ServiceAgent, ServiceAgentState } from "../agency/agent.ts";
import { RoleIntake } from "../core/app/role-intake.ts";

const IDLE_MS = 10 * 60_000;

/**
 * At the agent role's start, open each agent of its own map that has reported no edge as
 * authorizing it, which reports one if its keystore holds one ({@link reportAuthorizedEdges}).
 * The credential routes refuse an account whose edge is not recorded without opening its agent,
 * so an authorization a crash lost between the keystore and the role's store is reported here,
 * not only when something else opens its agent. Each Agent opens and closes again when idle.
 * The list is the role's own: it cannot tell an account whose edge has not authorized yet from
 * one whose enrollment never finished, so it opens both.
 */
export function* reconcileAuthorizedEdges(
  tenancy: Tenancy<ServiceAgentState>,
  roleDb: RoleDatabase,
  clock: Clock,
): Operation<void> {
  let pending = yield* scoped(function* () {
    const q = yield* readView(roleDb);
    return yield* call(() => q.agents.awaitingAuthorization());
  });
  // An agent that does not open (the gateway is not answering yet) is tried again after a growing
  // pause, with no limit; the ones that opened are not opened again.
  for (let attempt = 1; pending.length > 0; attempt++) {
    const failed: typeof pending = [];
    for (const agent of pending) {
      try {
        yield* scoped(function* () {
          yield* (yield* tenancy.agency(agent.tenant)).open(agent.account);
        });
      } catch (error) {
        if (attempt === 1) {
          console.error("edge authorization reconcile failed", { account: agent.account }, error);
        }
        failed.push(agent);
      }
    }
    pending = failed;
    if (pending.length > 0) {
      const now = clock.now();
      yield* sleep(retryAt(now, attempt).getTime() - now.getTime());
    }
  }
}

/** Serve an edge's mailbox authorization with keri-ts's handler, then report what it accepted. */
function* authorizeMailbox(agent: ServiceAgent, request: Request): Operation<Response> {
  const response = yield* serveProtocol(agent, request);
  if (response.ok) yield* reportAuthorizedEdges(agent);
  return response;
}

/**
 * What the agent serves as the root's mailbox and its administrator edge's relay: CESR
 * deliveries to its own path (`/fwd`s, mailbox polls, KELs, and the Grants, Admits, Offers and
 * Unblind answers addressed to the root or the service signer), the edge's mailbox authorization
 * at `POST /mailboxes`, and OOBI reads under it: its own `/oobi/{agent AID}/controller`, the
 * root's `/oobi/{root}/agent/{agent AID}` and `/oobi/{root}/mailbox/{agent AID}`, and the schemas
 * at `/oobi/{said}`. Anything else is 404.
 */
const routes: readonly AgentRoute<ServiceAgentState>[] = [
  { methods: ["GET"], path: "/oobi/", prefix: true, serve: "protocol" },
  { methods: ["PUT", "POST"], path: "", cesr: true, serve: "protocol" },
  { methods: ["POST"], path: "/mailboxes", cesr: true, serve: authorizeMailbox },
];

/**
 * The ServiceAgent: one account's agent, a keystore with the agent identifier, the account's
 * service signer and, once it authors the root, the root's group record, its credential
 * registries and exchange state. Its runtime's workers run while it is open: it leads the
 * credential lane, whose operations deliver messages and wait on other parties. It opens on a
 * request to its path or an operation for its account, and closes ten minutes after its last use,
 * never while keri-ts has an operation of it in flight.
 * Its Agent opens it as every ServiceAgent opens (`openService`, src/agency/openings.ts); the
 * type is data: its step table and its route table.
 */
export const serviceAgentType: AgentType<ServiceAgentState> = {
  role: "agent",
  idleMs: IDLE_MS,
  holdsLiveOperations: true,
  credentials: true,
  routes,
};

/**
 * What the agent role starts with: a role's options and the registry role's base URL, where each
 * tenant's registrar takes its ServiceAgents' publications and its observer answers their reads
 * (`tenantRegistry`, src/agency/tenancy.ts).
 */
export type ServiceAgentOptions = RoleTenancyOptions & { registry: string };

/**
 * The agent process's Tenancy: an Agency of ServiceAgents per tenant. Refuses to start without
 * the registry role's URL: every issuance and revocation publishes there, and every verifier reads
 * there.
 */
export function useServiceAgents(
  options: ServiceAgentOptions,
): Operation<Tenancy<ServiceAgentState>> {
  if (!options.registry) throw new Error("The agent role needs the registry role's URL");
  return useTenancy({ type: serviceAgentType, ...options });
}

/**
 * Start the agent role on `roleDb`: its Tenancy, the reconcile of edge authorizations, and its network:
 * the inbox in front of the Agents, whose stages run enrollments, rotations, issuances,
 * revocations and requests, and the reports the role owes the gateway. Takes its storage engines and configuration as values.
 */
export function* runServiceAgents(
  options: ServiceAgentOptions & {
    roleDb: RoleDatabase;
    reports: GatewayReports;
    gatewayReads: GatewayReads;
  },
): Operation<Tenancy<ServiceAgentState>> {
  const feed = accountFeed();
  const { roleDb, reports } = options;
  const intake = new RoleIntake({ role: "agent", db: roleDb, feed: feed.outlet });
  const clock = options.clock ?? systemClock;
  const reportPulse: ReportPulse = {};
  const tenancy = yield* useServiceAgents({ ...options, intake, reportPulse });
  yield* spawn(() => reconcileAuthorizedEdges(tenancy, roleDb, clock));
  yield* runRoleNetwork({ tenancy, roleDb, feed, reports, clock, reportPulse });
  return tenancy;
}
