import {
  call,
  type Operation,
  race,
  resource,
  type Scope,
  scoped,
  sleep,
  spawn,
  type Task,
  useScope,
  type WithResolvers,
  withResolvers,
} from "effection";
import { type AgentRuntime, type Hab, runAgentRuntime } from "keri-ts/runtime";
import { type Clock, systemClock } from "../core/ports/clock.ts";
import { readView } from "../core/ports/unit-of-work.ts";
import { Wake } from "../core/flow/wake.ts";
import type { GatewayReads } from "../core/ports/gateway-reads.ts";
import type { RoleDatabase } from "../core/ports/role-stores.ts";
import { custodyNetwork } from "../kernel/stages/custody-network.ts";
import { rootTurn } from "../kernel/stages/root-turn.ts";
import { serviceNetwork } from "../kernel/stages/service-network.ts";
import type { VerifyResult } from "../kernel/operations.ts";
import { type RegistryUrls, verifyPresentation } from "../kernel/credentials.ts";
import { lane } from "../kernel/lane.ts";
import type { KramWindows } from "../keri/kram.ts";
import { perfEvent } from "../runtime/perf.ts";
import { type Agent, isCustodyAgent, isServiceAgent } from "./agent.ts";
import { keystoreSecrets } from "./keys.ts";
import {
  type AgentCore,
  type KeystoreOptions,
  openKeystore,
  serveProtocol,
  useHandler,
} from "./keystore.ts";
import { openCustody, openService, reportAuthorizedEdges } from "./openings.ts";
import { isLowercaseUuid } from "../core/ids.ts";
import type { AgencyRole } from "../core/public-urls.ts";

/** A route's own handler: it may answer with the protocol handler itself (`serveProtocol`). */
export type AgentHandler<S> = (agent: Agent<S>, request: Request) => Operation<Response>;

/**
 * One entry of a type's route table: which requests reach the agent, decided from the request's
 * method and headers and the path after the AID ("" or "/..."), before anything is opened or any
 * body read, and what serves them.
 */
export interface AgentRoute<S> {
  methods: readonly string[];
  /** The path after the AID, matched exactly, or as a prefix with `prefix`. */
  path: string;
  prefix?: boolean;
  /** Only CESR deliveries ({@link cesrDelivery}). */
  cesr?: boolean;
  serve: "protocol" | AgentHandler<S>;
}

/**
 * An Agent component type: `CustodyAgent` or `ServiceAgent` (src/roles), as data the Agent
 * dispatches on: whether it runs the credential flows and answers `verify`, and the route table
 * its requests are matched against. The Agent opens itself: `openKeystore`, then its role's opening
 * (`OPENINGS`, src/agency/openings.ts), each piece in its own Unit of Work, before it serves or
 * runs anything.
 */
export interface AgentType<S> {
  role: AgencyRole;
  /** An agent with nothing running is closed this long after its last use. */
  idleMs: number;
  /**
   * Whether an operation keri-ts runs in memory keeps the agent open: closing then would leave it
   * `interrupted` when the store reopens.
   */
  holdsLiveOperations: boolean;
  /**
   * Whether its Agents are ServiceAgents that run the account's credential operations as flows
   * (src/kernel/credentials.ts) and answer a re-check of presented bytes (`verify`).
   */
  credentials: boolean;
  routes: readonly AgentRoute<S>[];
}

/** Time as the idle closer sees it; tests inject one they advance by hand. */
export interface AgencyClock {
  now(): number;
  sleep(ms: number): Operation<void>;
}

export const realClock: AgencyClock = { now: () => Date.now(), sleep };

export interface AgencyOptions<S> {
  type: AgentType<S>;
  /** The tenant whose agents these are. */
  tenant: string;
  /** DIDDAEMON_DATA_DIR; an account's keystore is `<dataDir>/roles/<role>/<tenant>/<account>`. */
  dataDir: string;
  /** `agencyKey(role key, role, tenant)`. The Agency keeps a copy and zeroes it when it closes. */
  agencyKey: Uint8Array;
  /** Public base of the tenant's agents, e.g. `https://host/keri/custody/acme`; no trailing `/`. */
  publicUrl: string;
  /**
   * The KRAM windows every agent's runtime applies to what it receives (`kramWindowsFromEnv`); no
   * type runs without KRAM.
   */
  kram: KramWindows;
  /** The clock every operation's deadline is read on; the system's when absent. */
  clock?: Clock;
  /** Time as the idle closer sees it. */
  idleClock?: AgencyClock;
  /**
   * The tenant's registrar and observer (src/roles/registry.ts): a ServiceAgent's credential flows
   * publish their registries to the registrar, and its verifier reads other issuers' registries
   * from the observer. Required for a type with `credentials`: the Agency refuses to start without.
   */
  registry?: RegistryUrls;
  /**
   * The role's own store: the Agency reads its tenant's agents of the role's map at start, an
   * Agent's stages read its inbox, and its reports are written to it.
   */
  roleDb: RoleDatabase;
  /**
   * What the role reads of the gateway by signed request: every Agent's tenant schemas at its
   * opening and a ServiceAgent's enrollment stages.
   */
  gatewayReads: GatewayReads;
}

export interface Agency<S> {
  role: AgencyRole;
  tenant: string;
  /**
   * Answer one request for the agent `aid` at the path `suffix` after it ("" or "/..."), as soon
   * as the response exists. An AID not in this Agency, or a request the type does not route, is
   * 404 with nothing opened.
   */
  serve(request: Request, aid: string, suffix: string): Promise<Response>;
  /**
   * Re-check presented bytes on the account's ServiceAgent, opening it if it is closed, from the
   * issuer's registry as the tenant's observer holds it (`verifyPresentation`); counted in the
   * tenant's usage. {@link UnknownAgent} for an account with no agent here.
   */
  verify(account: string, bytes: Uint8Array): Operation<VerifyResult>;
  /** Open the account's Agent if it is closed; it closes again when idle. */
  open(account: string): Operation<void>;
  /**
   * Open the account's Agent if it is closed and tell its stages the role accepted a request:
   * they take the account's open inbox items they do not hold yet. The wake-up is a flag that
   * coalesces, so it never waits on a busy account. `creating` is for the request that makes the
   * account's Agent, an enrollment's: it makes the Agent (or finds the one an earlier run left)
   * where any other request names an Agent that exists.
   */
  wake(account: string, creating?: boolean): Operation<void>;
  /**
   * Tests only: the account's open Agent, held open for the caller's scope (`creating` makes it
   * when it does not exist). `ops/check-boundaries` refuses this name anywhere else under `src`:
   * nothing but an Agent touches its keystore.
   */
  agentForTest(account: string, creating?: boolean): Operation<Agent<S>>;
  aidOf(account: string): string | undefined;
  accountOf(aid: string): string | undefined;
  /** Whether the account's keystore may be open: its Agent is opening, open or closing. */
  isOpen(account: string): boolean;
  health(): { role: AgencyRole; known: number; open: number };
}

/** A request or an operation named an agent this Agency does not have. */
export class UnknownAgent extends Error {
  override name = "UnknownAgent";
}

interface Opened<S> extends Agent<S> {
  /** Resolved when the runtime's workers fail; the agent then closes as an idle one does. */
  fault: WithResolvers<void>;
}

interface OpenSlot<S> {
  kind: "open";
  agent: Opened<S>;
  /** The Agent's own scope: its stages and its requests run here, as its children. */
  scope: Scope;
  /** Requests and test holds in flight: an Agent with any is not idle. */
  children: number;
  lastUsed: number;
  /** Resolved when the last child ends. */
  drained?: WithResolvers<void>;
  /** Tells the Agent's stages a request was accepted; present while they run. */
  wake?: Wake;
}

/** Every opening and closing settles the resolvers of the slot it replaces. */
type Slot<S> =
  | { kind: "closed" }
  | { kind: "opening"; settled: WithResolvers<void> }
  | OpenSlot<S>
  | { kind: "closing"; closed: WithResolvers<void> };

interface Entry<S> {
  account: string;
  /** Unset until the agent's creation is recorded. */
  aid?: string;
  slot: Slot<S>;
  task?: Task<void>;
  openings: number;
}

/**
 * Open the supervisor of one tenant's Agents in one role: the registry in memory, and the opening
 * and closing of each account's Agent. `wake`, `serve` and `verify` open a closed Agent and call
 * it; an Agent runs its stages and each request as its own child. The role's Tenancy
 * (`useTenancy`) owns the listener and hands each request to `serve`; the role's feed of accounts
 * with work hands each to `wake`. Leaving the caller's scope refuses new work and closes every open Agent, halting what
 * it runs.
 */
export function useAgency<S>(options: AgencyOptions<S>): Operation<Agency<S>> {
  return resource<Agency<S>>(function* (provide) {
    const { type, tenant, dataDir, publicUrl } = options;
    const { role } = type;
    if (type.credentials && !options.registry) {
      throw new Error(`The ${role} Agency of ${tenant} runs credential flows and has no registry`);
    }
    const clock = options.idleClock ?? realClock;
    const deadlines = options.clock ?? systemClock;
    const key = options.agencyKey.slice();
    const scope: Scope = yield* useScope();
    const byAccount = new Map<string, Entry<S>>();
    const byAid = new Map<string, Entry<S>>();
    let stopping = false;

    const agents = yield* scoped(function* () {
      const q = yield* readView(options.roleDb);
      return yield* call(() => q.agents.ofTenant(tenant));
    });
    for (const { account, aid } of agents) {
      const entry: Entry<S> = {
        account,
        aid,
        slot: closed(),
        openings: 0,
      };
      byAccount.set(account, entry);
      byAid.set(aid, entry);
    }

    /** The role's opening, written out for each role. */
    function* openRole(
      core: AgentCore,
      creating: boolean,
    ): Operation<{ state: unknown; signer: Hab }> {
      switch (role) {
        case "agent":
          return yield* openService(core, creating);
        case "custody":
          return yield* openCustody(core, creating);
      }
    }

    /** One opening: the keystore, the role's opening, the protocol handler and the runtime's workers. */
    function* openAgent(entry: Entry<S>, creating: boolean): Operation<Opened<S>> {
      const keystore: KeystoreOptions = {
        role,
        account: entry.account,
        tenant,
        gateway: options.gatewayReads,
        roleDb: options.roleDb,
        clock: deadlines,
        aid: entry.aid,
        directory: `${dataDir}/roles/${role}/${tenant}/${entry.account}`,
        secrets: keystoreSecrets(key, role, entry.account),
        publicUrl,
        kram: options.kram,
        creating,
      };
      const core = yield* openKeystore(keystore);
      const { state, signer } = yield* openRole(core, creating);
      const protocol = yield* useHandler(core.runtime, core.endpoint);
      const fault = withResolvers<void>();
      // A failed worker closes this agent, not the Agency: `scoped` keeps the failure here.
      yield* spawn(function* () {
        try {
          yield* scoped(() => runAgentRuntime(core.runtime, { hab: signer, pollMailbox: false }));
        } catch (error) {
          console.error(`The runtime of ${role} agent ${core.aid} failed`, error);
          fault.resolve();
        }
      });
      const opening = ++entry.openings;
      return { ...core, state: state as S, opening, protocol, fault };
    }

    /** Whether the role's inbox holds an open item of `account`. */
    function* hasWork(account: string): Operation<boolean> {
      try {
        return yield* scoped(function* () {
          const q = yield* readView(options.roleDb);
          return (yield* call(() => q.inbox.openFor(account))).length > 0;
        });
      } catch {
        return true; // The store is not answering: keep the Agent, which may have work.
      }
    }

    /**
     * The stages the role runs inside an Agent, written out for each role: the ServiceAgent runs
     * its enrollment, issuances, revocations and requests, and custody its enrollment
     * (src/kernel/stages).
     */
    function* stages(agent: Opened<S>, wake: Wake): Operation<void> {
      switch (role) {
        case "agent": {
          const { roleDb, gatewayReads } = options;
          if (!isServiceAgent(agent)) return;
          const net = {
            agent,
            gateway: gatewayReads,
            lane: lane(agent),
            db: roleDb,
            clock: deadlines,
            registry: options.registry!,
            rootTurn: yield* rootTurn(),
            inFlight: new Set<string>(),
          };
          yield* serviceNetwork(net, wake);
          return;
        }
        case "custody": {
          if (!isCustodyAgent(agent)) return;
          const net = {
            agent,
            db: options.roleDb,
            clock: deadlines,
            inFlight: new Set<string>(),
          };
          yield* custodyNetwork(net, wake);
          return;
        }
      }
    }

    /**
     * Wait until the last use is `type.idleMs` old with nothing running, and keri-ts runs no
     * operation of the agent when the type holds them. Returns without yielding after its last
     * check.
     */
    function* idle(open: OpenSlot<S>): Operation<void> {
      while (true) {
        if (open.children > 0) {
          open.drained ??= withResolvers<void>();
          yield* open.drained.operation;
          continue;
        }
        const remaining = open.lastUsed + type.idleMs - clock.now();
        if (remaining <= 0) {
          // An Agent with an open inbox item is not idle: its stages are working on it.
          if (
            !(yield* hasWork(open.agent.account)) &&
            !(type.holdsLiveOperations && inFlight(open.agent.runtime))
          ) return;
          open.lastUsed = clock.now();
          continue;
        }
        yield* clock.sleep(remaining);
      }
    }

    /** Start the one task that opens, runs and closes an Agent. The slot is `opening` on return. */
    function start(entry: Entry<S>, creating: boolean): void {
      const settled = withResolvers<void>();
      entry.slot = { kind: "opening", settled };
      entry.task = scope.run(function* () {
        const closedAt = withResolvers<void>();
        let open: OpenSlot<S> | undefined;
        try {
          yield* scoped(function* () {
            const openedAt = performance.now();
            const agent = yield* openAgent(entry, creating);
            perfEvent("agent-open", {
              role,
              creating,
              ms: Math.round(performance.now() - openedAt),
            });
            // Routed only once the role's map holds the agent (`openKeystore`).
            if (!entry.aid) {
              entry.aid = agent.aid;
              byAid.set(agent.aid, entry);
            }
            const agentScope = yield* useScope();
            open = {
              kind: "open",
              agent,
              scope: agentScope,
              children: 0,
              lastUsed: clock.now(),
            };
            entry.slot = open;
            const wake = new Wake();
            open.wake = wake;

            // A failed stage closes this agent as a failed worker does, not the Agency.
            yield* spawn(function* () {
              try {
                yield* stages(agent, wake);
              } catch (error) {
                console.error(`The stages of ${role} agent ${agent.aid} failed`, error);
                agent.fault.resolve();
              }
            });
            settled.resolve();
            try {
              yield* race([idle(open), agent.fault.operation]);
            } finally {
              // No yield between the idle check and this: nothing starts on a closing agent. A
              // fault lets what runs finish; a shutdown halts it with the Agent's scope.
              entry.slot = { kind: "closing", closed: closedAt };
              while (!stopping && open.children > 0) {
                open.drained ??= withResolvers<void>();
                yield* open.drained.operation;
              }
            }
          });
        } catch (error) {
          // A failed opening goes to the callers waiting on it; a failed close fails the Agency.
          if (open) throw error;
          settled.reject(error instanceof Error ? error : new Error(String(error)));
        } finally {
          if (!open) settled.reject(new Error(`The ${role} agency is closing`));
          entry.slot = closed();
          entry.task = undefined;
          closedAt.resolve();
        }
      });
    }

    /** Count one child on the entry's open Agent, opening it or waiting out a close as needed. */
    function* acquire(entry: Entry<S>, creating: boolean): Operation<OpenSlot<S>> {
      while (true) {
        if (stopping) throw new Error(`The ${role} agency is closing`);
        const slot = entry.slot;
        if (slot.kind === "open") {
          slot.children++;
          slot.lastUsed = clock.now();
          return slot;
        }
        if (slot.kind === "closed") start(entry, creating);
        else if (slot.kind === "opening") yield* slot.settled.operation;
        else yield* slot.closed.operation;
      }
    }

    function release(open: OpenSlot<S>): void {
      open.children--;
      open.lastUsed = clock.now();
      if (open.children === 0 && open.drained) {
        open.drained.resolve();
        open.drained = undefined;
      }
    }

    /** The account's entry; a new one only for a creation. */
    function entryOf(account: string, creating: boolean): Entry<S> {
      const known = byAccount.get(account);
      if (known?.aid || (known && creating)) return known;
      if (!creating) throw new UnknownAgent(`No ${role} agent for account ${account}`);
      if (!isLowercaseUuid(account)) throw new Error("An account is a lowercase UUID");
      const entry: Entry<S> = {
        account,
        slot: closed(),
        openings: 0,
      };
      byAccount.set(account, entry);
      return entry;
    }

    /** Re-check `bytes` as the Agent's child. The gateway counts the call in the tenant's usage. */
    function* verifyIn(entry: Entry<S>, bytes: Uint8Array): Operation<VerifyResult> {
      const open = yield* acquire(entry, false);
      let checked;
      try {
        const { agent } = open;
        if (!isServiceAgent(agent)) throw new UnknownAgent(`A ${role} agent does not verify`);
        // A failure comes back as a value: a child that throws would fail the Agent.
        checked = yield* open.scope.run(function* () {
          try {
            return { result: yield* verifyPresentation(agent, bytes, options.registry!.observer) };
          } catch (error) {
            return { error };
          }
        });
      } finally {
        release(open);
      }
      if ("error" in checked) throw checked.error;
      return checked.result;
    }

    /**
     * Serve one request as the Agent's child, and return its response as soon as it exists. A
     * streamed body (a mailbox poll, which the agent writes while its stores are open) keeps the
     * Agent counted until it ends or the caller cancels it.
     */
    function* serveIn(entry: Entry<S>, route: AgentRoute<S>, request: Request) {
      const open = yield* acquire(entry, false);
      let streaming = false;
      try {
        const { agent } = open;
        // A failure comes back as a value: a child that throws would fail the Agent.
        const served = yield* open.scope.run(function* () {
          try {
            const response = route.serve === "protocol"
              ? yield* serveProtocol(agent, request)
              : yield* route.serve(agent, request);
            return { response };
          } catch (error) {
            return { error };
          }
        });
        if ("error" in served) throw served.error;
        const { response } = served;
        if (!response.body) return response;
        streaming = true;
        return streamed(open, response);
      } finally {
        if (!streaming) release(open);
      }
    }

    /** `response` with its body passed through; the Agent is released when the body ends. */
    function streamed(open: OpenSlot<S>, response: Response): Response {
      const ended = withResolvers<void>();
      const reader = response.body!.getReader();
      open.scope.run(function* () {
        try {
          yield* ended.operation;
        } finally {
          release(open);
        }
      });
      return new Response(
        new ReadableStream<Uint8Array>({
          async pull(controller) {
            try {
              const { done, value } = await reader.read();
              if (!done) return controller.enqueue(value);
              controller.close();
            } catch (error) {
              controller.error(error);
            }
            ended.resolve();
          },
          async cancel(reason) {
            try {
              await reader.cancel(reason);
            } finally {
              ended.resolve();
            }
          },
        }),
        { status: response.status, statusText: response.statusText, headers: response.headers },
      );
    }

    const health = () => ({
      role,
      known: byAid.size,
      open: [...byAccount.values()].filter((entry) => entry.slot.kind === "open").length,
    });

    const agency: Agency<S> = {
      role,
      tenant,
      async serve(request, aid, suffix) {
        // Refused from memory: an unknown AID or a path the type does not serve opens nothing.
        const entry = byAid.get(aid);
        const route = entry && routeOf(type.routes, request, suffix);
        if (!entry || !route) return new Response("Not Found", { status: 404 });
        if (stopping) return new Response("Service Unavailable", { status: 503 });
        // A failed request must not fail the Agency's scope: a failure before the response exists
        // answers 500 (503 once stopping), and one after it ends the response.
        return await scope.run(function* () {
          try {
            return yield* scoped(() => serveIn(entry, route, request));
          } catch {
            return new Response("Agent unavailable", { status: stopping ? 503 : 500 });
          }
        });
      },
      *verify(account, bytes) {
        if (!type.credentials) throw new UnknownAgent(`A ${role} agent does not verify`);
        if (stopping) throw new Error(`The ${role} agency is closing`);
        const entry = entryOf(account, false);
        return yield* scope.run(() => verifyIn(entry, bytes));
      },
      *open(account) {
        release(yield* acquire(entryOf(account, false), false));
      },
      *wake(account, creating = false) {
        const open = yield* acquire(entryOf(account, creating), creating);
        try {
          // A request that names an edge may come after the edge authorized the agent (the edge
          // is known to the role only from its request): report the authorizations again.
          if (isServiceAgent(open.agent)) yield* reportAuthorizedEdges(open.agent);
          open.wake?.raise();
        } finally {
          release(open);
        }
      },
      agentForTest(account, creating = false) {
        const entry = entryOf(account, creating);
        return resource<Agent<S>>(function* (provide) {
          const open = yield* acquire(entry, creating);
          try {
            yield* provide(open.agent);
          } finally {
            release(open);
          }
        });
      },
      aidOf: (account) => byAccount.get(account)?.aid,
      isOpen: (account) => (byAccount.get(account)?.slot.kind ?? "closed") !== "closed",
      accountOf: (aid) => byAid.get(aid)?.account,
      health,
    };

    try {
      yield* provide(agency);
    } finally {
      // This runs before the scope halts its tasks: stop taking work, then close each Agent,
      // halting what it runs.
      stopping = true;
      try {
        for (const entry of byAccount.values()) {
          const task = entry.task;
          if (task) yield* task.halt();
          entry.slot = closed();
        }
      } finally {
        key.fill(0);
      }
    }
  });
}

/** The first of `routes` that takes `request` at `suffix`. */
function routeOf<S>(
  routes: readonly AgentRoute<S>[],
  request: Request,
  suffix: string,
): AgentRoute<S> | undefined {
  return routes.find((route) => {
    const pathMatches = route.prefix ? suffix.startsWith(route.path) : suffix === route.path;
    const methodMatches = route.methods.includes(request.method);
    return pathMatches && methodMatches && (!route.cesr || cesrDelivery(request));
  });
}

/** A CESR delivery as keri-ts's Poster sends it: PUT or POST of `application/cesr`. */
export function cesrDelivery(request: Request): boolean {
  const type = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  return ["PUT", "POST"].includes(request.method) && type === "application/cesr";
}

/**
 * Whether keri-ts still runs an operation of this agent, or holds a message it has not handed to
 * the transport. keri-ts keeps live operations in memory.
 */
function inFlight(runtime: AgentRuntime): boolean {
  const ops = runtime.operations!;
  return runtime.postman.hasPending ||
    ops.issuance.liveOps().length > 0 ||
    ops.unblinding.liveOps().length > 0 ||
    ops.presentation.live.size > 0 ||
    ops.groupIpex.live.size > 0;
}

function closed(): { kind: "closed" } {
  return { kind: "closed" };
}
