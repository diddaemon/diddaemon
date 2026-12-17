import { Cipher, Decrypter, Encrypter, type SerderKERI } from "cesr";
import { call, type Operation, scoped } from "effection";
import { endpointRoleAccepted, type Hab, Roles } from "keri-ts/runtime";
import { authorizationFactSubject, MAX_REPORTED_EDGES } from "../core/ports/gateway-reports.ts";
import { commit, readView, unitOfWork } from "../core/ports/unit-of-work.ts";
import { PULL_ROUTE, PUSH_ROUTE, STATUS_ROUTE } from "../keri/refill.ts";
import { newAccountSeed, SEED_ROUTE } from "../keri/seed.ts";
import { type AgentCore, makeMember, memberOf } from "./keystore.ts";
import { pinTenantSchemas } from "./schemas.ts";
import type { Custody, ServiceAgentState } from "./agent.ts";
import { putIfChanged } from "../core/app/role-reports.ts";

/**
 * What each role's Agent does when it opens, after `openKeystore` and before it serves or runs
 * anything, each piece in a Unit of Work of its own. The Agency picks the role's opening with one
 * `switch` on the role (src/agency/agency.ts).
 */

/** The service signer's name in every ServiceAgent's keystore. */
export const SERVICE = "service";
/** The custodian member's name in every CustodyAgent's keystore. */
export const CUSTODIAN = "custodian";

/** The account seed's file in the agent's directory, beside the keystore. */
const SEED_FILE = "account-seed";
/** The routes of the exchanges an edge signs to ask its custody for something. */
const EDGE_ROUTES = [SEED_ROUTE, STATUS_ROUTE, PULL_ROUTE, PUSH_ROUTE];

/** What an opening gives the Agent: its role's state and the identifier its workers sign with. */
export interface Opening<S> {
  state: S;
  signer: Hab;
}

/**
 * A ServiceAgent's opening: the service signer at creation, the tenant's credential schemas
 * pinned (a schema pinned later is pinned by the step that first needs it), and the edges that
 * authorized it reported ({@link reportAuthorizedEdges}).
 */
export function* openService(
  core: AgentCore,
  creating: boolean,
): Operation<Opening<ServiceAgentState>> {
  if (creating) yield* makeMember(core, SERVICE);
  yield* pinTenantSchemas(core);
  yield* reportAuthorizedEdges(core);
  const service = memberOf(core, SERVICE);
  return { state: { service }, signer: service };
}

/**
 * A CustodyAgent's opening: the custodian and the account seed at creation, the tenant's schemas
 * pinned, and the Exchanger's edge routes registered: an Exchanger without a handler for a route
 * accepts nothing on it. Registering those handlers with keri-ts predates the storage-layer
 * refactor and is left as it is.
 *
 * The custodian verifies each Grant to the root against its schema, so it holds only its own
 * tenant's: a Grant of a schema the tenant has not pinned escrows here until its exchange expires.
 * The gateway refuses such an issuance at submission (`holder_schema_not_pinned`), and nothing pins
 * another tenant's schema here. A schema the tenant pins while this agent is open is pinned at its
 * next opening.
 */
export function* openCustody(core: AgentCore, creating: boolean): Operation<Opening<Custody>> {
  if (creating) {
    yield* makeMember(core, CUSTODIAN);
    yield* writeAccountSeed(core);
  }
  yield* pinTenantSchemas(core);
  const edgeRequests = new Map<string, SerderKERI>();
  for (const resource of EDGE_ROUTES) {
    core.runtime.exc.addHandler({
      resource,
      verify: () => true,
      handle: ({ serder }) => void edgeRequests.set(serder.said!, serder),
    });
  }
  const custodian = memberOf(core, CUSTODIAN);
  return { state: { custodian, edgeRequests }, signer: custodian };
}

/**
 * The account's own edges that have named this agent their `mailbox` in its keystore, in order.
 * Only the edge AIDs the role's own requests named for the account (its `edges` table) are
 * reported: `/mailboxes` is public, so any identifier the agent has met can name it a mailbox,
 * and a reply from anyone else changes nothing here.
 */
function* authorizedEdges(agent: AgentCore): Operation<string[]> {
  const known = yield* scoped(function* () {
    const q = yield* readView(agent.roleDb);
    return yield* call(() => q.agents.edgesOf(agent.account));
  });
  return known.filter((edge) => endpointRoleAccepted(agent.hby, edge, Roles.mailbox, agent.aid))
    .slice(0, MAX_REPORTED_EDGES);
}

/**
 * Report the account's edges that have named this agent their mailbox, as the agent accepted it:
 * the agent reaches that member of the root from then on, so the account can do credential work.
 * An edge authorizes the agent when it signs in (`completeEnrollment`) or by `authorizeAgent`
 * (src/client/session.ts); a service-led account its tenant's manager enrolled, or a manager's
 * rotation's new edge, has not until then. The report is the account's whole set, written to the
 * role's own store with `putIfChanged` and sent by the role's report stage: the
 * gateway records it in its own rows, so no role writes `edge_associations`, and the role's map
 * notes the authorization once the gateway has answered it. Run after the agent serves a mailbox
 * authorization, and at every opening, which also reports an authorization a crash lost between
 * the keystore and this write.
 */
export function* reportAuthorizedEdges(agent: AgentCore): Operation<void> {
  const edges = yield* authorizedEdges(agent);
  if (edges.length === 0) return;
  const { account, tenant, aid } = agent;
  yield* scoped(function* () {
    const s = yield* unitOfWork(agent.roleDb);
    const written = yield* putIfChanged(s, {
      subject: authorizationFactSubject(account),
      account,
      body: { type: "authorized", tenant, agent: aid, edges },
      terminal: false,
    });
    if (written) yield* commit(s);
  });
}

/**
 * The account seed, sealed at rest as a sealed box to the keystore's own key (its `aeid`), in a
 * file beside the keystore: keri-ts's keystore has no slot for a foreign secret, and the keystore's
 * own salt never leaves custody. Whoever can open the keystore can open it, and nobody else.
 */
function* writeAccountSeed(agent: AgentCore): Operation<void> {
  const path = `${agent.directory}/${SEED_FILE}`;
  if (yield* call(() => exists(path))) return;
  const sealed = new Encrypter({ verkey: agent.hby.mgr.aeid }).encrypt({
    ser: new TextEncoder().encode(newAccountSeed()),
  }).qb64;
  // Written whole, then renamed: a crash leaves no half-written seed, and a retry makes one.
  const partial = `${path}.partial`;
  yield* call(() => Deno.writeTextFile(partial, sealed, { mode: 0o600 }));
  yield* call(() => Deno.rename(partial, path));
}

/** The account seed, opened from its file with the keystore's key. */
export function* accountSeed(agent: AgentCore): Operation<string> {
  const cipher = new Cipher({
    qb64: yield* call(() => Deno.readTextFile(`${agent.directory}/${SEED_FILE}`)),
  });
  const plain = new Decrypter({ seed: agent.hby.mgr.seed }).decrypt({ cipher, bare: true });
  return new TextDecoder().decode(plain as Uint8Array);
}

async function exists(path: string): Promise<boolean> {
  try {
    return (await Deno.stat(path)).isFile;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
}
