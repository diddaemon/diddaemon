import { call, type Operation, resource, scoped } from "effection";
import { createHabery } from "keri-ts/db/lmdb";
import {
  type AgentRuntime,
  Algos,
  createAgentRuntime,
  endpointRoleAccepted,
  FetchHttpClient,
  type Hab,
  type Habery,
  Roles,
  settleRuntimeIngress,
  systemClock,
} from "keri-ts/runtime";
import { createProtocolHandler, type ProtocolHandler } from "@keri-ts/hosting";
import { joined } from "../core/effects.ts";
import { agentFactSubject } from "../core/ports/gateway-reports.ts";
import type { RoleDatabase } from "../core/ports/role-stores.ts";
import type { Clock } from "../core/ports/clock.ts";
import type { GatewayReads } from "../core/ports/gateway-reads.ts";
import { commit, unitOfWork } from "../core/ports/unit-of-work.ts";
import { type KramWindows, serverKramConfig } from "../keri/kram.ts";
import type { AgencyRole } from "../core/public-urls.ts";
import { putIfChanged } from "../core/app/role-reports.ts";

/** What every open agent has, whatever its type. */
export interface AgentCore {
  account: string;
  /** The tenant whose agent this is. */
  tenant: string;
  /** What the role reads of the gateway by signed request: the tenant's pinned schemas. */
  gateway: GatewayReads;
  /** The role's own store: its map of agents, and the reports it owes the gateway. */
  roleDb: RoleDatabase;
  /** The clock the role's waits and backoffs are read on. */
  clock: Clock;
  /** The endpoint identifier's prefix: the AID in the agent's path. */
  aid: string;
  hby: Habery;
  runtime: AgentRuntime;
  /**
   * The endpoint identifier: non-transferable, named `agent` in the keystore, with its location
   * and a `controller` end role naming itself.
   */
  endpoint: Hab;
  /** `{Agency URL}/{aid}`: the location the endpoint identifier advertises. */
  url: string;
  /**
   * `<dataDir>/roles/<role>/<tenant>/<account>`: the keystore's directory, where a type may keep
   * files.
   */
  directory: string;
}

/** What the Agency gives an Agent's type to open the keystore with. */
export interface KeystoreOptions {
  role: AgencyRole;
  account: string;
  tenant: string;
  /** What the role reads of the gateway by signed request: the tenant's pinned schemas. */
  gateway: GatewayReads;
  /** The role's own store: its map of agents, and the reports it owes the gateway. */
  roleDb: RoleDatabase;
  /** The clock the role's waits and backoffs are read on. */
  clock: Clock;
  /** The AID the role's map holds for the account, unless the agent is being created. */
  aid?: string;
  directory: string;
  secrets: { seed: string; aeid: string };
  /** `{Agency URL}/{aid}` is the agent's location. */
  publicUrl: string;
  kram: KramWindows;
  /** Whether this opening creates the agent: its keystore, endpoint and row in the role's map. */
  creating: boolean;
}

const ENDPOINT_ALIAS = "agent";

/**
 * Open one account's keystore in the caller's scope: the Habery, its runtime and its protocol
 * handler, each closed when the scope ends. At creation it makes the endpoint identifier with its
 * location and `controller` end role, then records the agent in the role's own map, with the fact
 * that tells the gateway, in a Unit of Work of its own, before the agent serves or runs anything:
 * a keystore is not transactional, so once it exists the role's map says so, whatever becomes of
 * the step that made it. A retry finds the same keystore by its account and the same row. Every
 * opening queues the agent fact again, which the gateway answers `stale` when it holds it. An account that already has another agent in the role's
 * map stops the opening here. Shared by every Agent type.
 */
export function* openKeystore(options: KeystoreOptions): Operation<AgentCore> {
  const { role, account, directory, creating } = options;
  if (!creating && !(yield* call(() => exists(directory)))) {
    throw new Error(`The keystore of ${role} agent ${options.aid} is missing`);
  }
  yield* call(() => Deno.mkdir(directory, { recursive: true, mode: 0o700 }));
  const hby = yield* useHabery(directory, options.secrets);
  const runtime = yield* useRuntime(hby, options.kram);
  let endpoint = hby.habByName(ENDPOINT_ALIAS);
  if (!endpoint) {
    if (!creating) throw new Error(`The keystore of ${role} agent ${options.aid} is empty`);
    endpoint = hby.makeHab(ENDPOINT_ALIAS, undefined, {
      transferable: false,
      icount: 1,
      isith: "1",
      toad: 0,
    });
  }
  if (options.aid && options.aid !== endpoint.pre) {
    throw new Error(`The keystore of ${role} agent ${options.aid} holds ${endpoint.pre}`);
  }
  const url = `${options.publicUrl}/${endpoint.pre}`;
  if (creating) {
    // The location and the `controller` role naming itself: what the agent's controller OOBI
    // `{url}/oobi/{aid}/controller` serves. Accepted in this order, so the role marks both done.
    if (!endpointRoleAccepted(hby, endpoint.pre, Roles.controller, endpoint.pre)) {
      yield* settleRuntimeIngress(runtime, [
        endpoint.makeLocScheme(url, endpoint.pre, new URL(url).protocol.slice(0, -1)),
        endpoint.makeEndRole(endpoint.pre, Roles.controller, true),
      ]);
    }
  }
  yield* recordAgent(options, endpoint.pre, creating);
  return {
    account,
    tenant: options.tenant,
    gateway: options.gateway,
    roleDb: options.roleDb,
    clock: options.clock,
    aid: endpoint.pre,
    hby,
    runtime,
    endpoint,
    url,
    directory,
  };
}

/**
 * Record the account's new agent `aid` in the role's map, and the fact that reaches the gateway,
 * in one Unit of Work: nothing is sent here, the role's report stage sends it. A row the role
 * already holds for the same agent writes nothing again; another agent for the account, or this
 * AID being another account's, stops the opening.
 */
function* recordAgent(options: KeystoreOptions, aid: string, creating: boolean): Operation<void> {
  const { role, account, tenant } = options;
  yield* scoped(function* () {
    const s = yield* unitOfWork(options.roleDb);
    if (creating) {
      const recorded = yield* call(() => s.agents.register(account, tenant, aid));
      if (recorded === "conflict") {
        throw new Error(`Account ${account} already has another ${role} agent than ${aid}`);
      }
    }
    // Queued at every opening, not only for a new row: the gateway answers a fact it holds
    // `stale`, and one restored older than this store learns the agent again.
    const report = {
      subject: agentFactSubject(account),
      account,
      body: { type: "agent", tenant, aid },
      terminal: true,
    };
    const written = yield* putIfChanged(s, report, options.clock.now());
    if (written || creating) yield* commit(s);
  });
}

/** Serve `request` with the agent's keri-ts protocol handler. */
export function serveProtocol(
  agent: { protocol: ProtocolHandler },
  request: Request,
): Operation<Response> {
  return joined(() => agent.protocol(request));
}

/**
 * Make, or find by name, a type's member in the agent's keystore: transferable, with no location
 * of its own, and an `agent` end role naming the agent identifier, so a sender's Poster reaches it
 * at the agent's path.
 */
export function* makeMember(agent: AgentCore, alias: string): Operation<Hab> {
  const member = agent.hby.habByName(alias) ?? agent.hby.makeHab(alias);
  if (!endpointRoleAccepted(agent.hby, member.pre, Roles.agent, agent.aid)) {
    yield* settleRuntimeIngress(agent.runtime, [member.makeEndRole(agent.aid, Roles.agent, true)]);
  }
  return member;
}

/** The type's member a creation made; an agent without it is not one of the type. */
export function memberOf(agent: AgentCore, alias: string): Hab {
  const member = agent.hby.habByName(alias);
  if (!member) throw new Error(`The keystore of ${agent.aid} has no ${alias} member`);
  return member;
}

async function exists(path: string): Promise<boolean> {
  try {
    return (await Deno.stat(path)).isDirectory;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
}

/** A keystore's Habery in `directory`, opened with its secrets and closed with the caller's scope. */
export function useHabery(
  directory: string,
  secrets: { seed: string; aeid: string },
): Operation<Habery> {
  return resource<Habery>(function* (provide) {
    // Random keys, not ones derived from the keystore's salt: every key is stored encrypted under
    // the keystore's own key, so deriving it (an Argon2 stretch per key) would buy nothing.
    const hby = yield* createHabery({
      name: "keystore",
      headDirPath: directory,
      skipConfig: true,
      algo: Algos.randy,
      ...secrets,
    });
    try {
      yield* provide(hby);
    } finally {
      yield* hby.close();
    }
  });
}

function useRuntime(hby: Habery, kram: KramWindows): Operation<AgentRuntime> {
  return resource<AgentRuntime>(function* (provide) {
    // A relaying agent: it stores mail for the identifiers that name it `mailbox` and forwards
    // their `/fwd`s. The runtime opens its default v2 registry store beside the keystore.
    const runtime = yield* createAgentRuntime(hby, new FetchHttpClient(), systemClock, {
      enableMailboxStore: true,
      relaying: true,
      kram: serverKramConfig(kram),
    });
    try {
      yield* provide(runtime);
    } finally {
      yield* runtime.close();
    }
  });
}

/** The agent's protocol handler; it hosts only the endpoint identifier. */
export function useHandler(runtime: AgentRuntime, endpoint: Hab): Operation<ProtocolHandler> {
  return resource<ProtocolHandler>(function* (provide) {
    const handler = createProtocolHandler(runtime, {
      serviceHab: endpoint,
      hostedPrefixes: [endpoint.pre],
    });
    try {
      yield* provide(handler);
    } finally {
      yield* joined(async () => await handler.close?.());
    }
  });
}
