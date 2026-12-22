/**
 * The CustodyAgent: one account's custodian, the account seed and the routes an edge asks it on.
 * The seed request is a signed `exn` and its reply is sealed to the edge. The refill routes,
 * `/status`, `/pull` and `/push` (the wire of `src/keri/refill.ts`), are sealed both ways (ESSR,
 * `src/keri/essr.ts`): a request is the edge's KEL, an `/essr/req` exchange to the custodian and a
 * box sealed to the custodian's key, holding the edge's signed `exn` and its payload, which
 * `openSealed` opens as the custodian, and refuses with 400 when it is not sealed. A box sealed to
 * a key that is not the custodian's current one answers 409 with the custodian's KEL, so an edge
 * whose copy is a rotation behind learns the key and asks again. The answer is sealed to the
 * edge's key and signed by the custodian (`sealedAnswer`), citing the SAID of the request's
 * `exn`. A refusal is plain text with its status.
 */
import { concatBytes, type SerderKERI } from "cesr";
import type { Operation } from "effection";
import {
  exportApplyThread,
  exportDisclosureStream,
  importCredentialStream,
  listApplyThreads,
  listGroupDisclosures,
  replaySources,
  replicateRootCopy,
  settleRuntimeIngress,
} from "keri-ts/runtime";
import { type AgentRoute, type AgentType } from "../agency/agency.ts";
import { accountSeed } from "../agency/openings.ts";
import { type RoleTenancyOptions, type Tenancy, useTenancy } from "../agency/tenancy.ts";
import { systemClock } from "../core/ports/clock.ts";
import type { GatewayReports } from "../core/ports/gateway-reports.ts";
import type { RoleDatabase } from "../core/ports/role-stores.ts";
import { ROOT } from "../kernel/keri.ts";
import type { ReportPulse } from "../core/app/role-reports.ts";
import { accountFeed, runRoleNetwork } from "./network.ts";
import { boundedBytesOperation } from "../runtime/owned-body.ts";
import {
  disclosedSchemas,
  PULL_ROUTE,
  type PullLists,
  PUSH_ROUTE,
  REPLY_ROUTE,
  STATUS_ROUTE,
  type WalletStatus,
} from "../keri/refill.ts";
import {
  ESSR_ROUTE,
  EssrRefused,
  leadingExchange,
  openEssr,
  outerExchange,
  sealEssr,
} from "../keri/essr.ts";
import { DESTINATION_HEADER, SEED_ROUTE, seedReply } from "../keri/seed.ts";
import type { Custody, CustodyAgent } from "../agency/agent.ts";
import { RoleIntake } from "../core/app/role-intake.ts";

/**
 * The limit of a request that names nothing but the root: the seed request, one small `exn` and
 * its signature, and `/status`, which sealed with the edge's KEL, the outer exchange and the box
 * measures about 1.6 KiB.
 */
const SHORT_REQUEST_LIMIT = 4096;
/**
 * A pull names its Grants, Applies and registries by SAID: this bounds them to a few hundred. The
 * sealed box is a third larger than what it holds, so the limit is the plain one, 16 KiB, and a
 * half.
 */
const PULL_REQUEST_LIMIT = 24576;
/**
 * A push carries the edge's disclosure and presentation thread streams after the request. The
 * client's batches of 512 KiB measure about 680 KiB sealed, under this limit.
 */
const PUSH_REQUEST_LIMIT = 1_048_576;
/** How long one pull waits for each registry root copy to be handed to the edge's mailbox. */
const ROOT_COPY_MS = 30_000;
const IDLE_MS = 60_000;

/**
 * The edge member of the root's current key state, as this agent's store holds it, or undefined
 * when the root is not joined here as the custodian's group. An edge-led account's root is `[edge,
 * custodian]` and a service-led account's `[service, edge, custodian]`; the service signer and the
 * custodian are transferable, the edge alone is not, and a non-transferable identifier is its key.
 * So the edge is the one non-transferable key of the root's current signing keys: index 0 of a
 * account's, index 1 of a service-led account's.
 */
export function rootEdge(agent: CustodyAgent): { root: string; edge: string } | undefined {
  const { hby, state: { custodian } } = agent;
  const root = hby.habByName(ROOT);
  if (!root || hby.db.getHab(root.pre)?.mid !== custodian.pre) return undefined;
  const keys = hby.db.getKever(root.pre)?.verfers ?? [];
  const edges = keys.filter((verfer) => !verfer.transferable);
  if (edges.length !== 1) return undefined;
  return { root: root.pre, edge: edges[0].qb64 };
}

const refused = (message: string) => new Response(message, { status: 403 });
const unsealed = () => new Response("A refill request must be sealed", { status: 400 });

/** A request from the account root's current edge, authenticated by this agent. */
interface EdgeRequest {
  /** The `exn` the agent's Exchanger accepted. */
  exchange: SerderKERI;
  root: string;
  edge: string;
  /** What followed the request's own message, which was not ingested. */
  remainder: Uint8Array;
}

/** A request's own message, as the edge signed it, and what followed it, before authentication. */
interface Opened {
  /** The request's `exn`, parsed from `message`. */
  exchange: SerderKERI;
  /** The `exn` and its attachment groups. */
  message: Uint8Array;
  payload: Uint8Array;
}

/** How a route's requests arrive: the seed's as a signed `exn`, the refill routes' sealed. */
type Arrival = "signed" | "sealed";

/**
 * A request sent as a signed `exn` with nothing around it: the message is the body's start. Answers
 * 403 when the body does not start with an `exn`.
 */
function openPlain(body: Uint8Array): Opened | Response {
  const first = leadingExchange(body);
  if (!first) return refused("Not an edge request");
  return {
    exchange: first.exchange,
    message: body.subarray(0, first.size),
    payload: body.subarray(first.size),
  };
}

/**
 * Open a sealed request as the custodian: the whole body is ingested (the edge's KEL, the outer
 * exchange the Exchanger accepts only with the edge's signature, the box), and what opens is the
 * request's message and its payload; `openEssr` has checked that the box's signer sent the message.
 * Answers 400 when the body is not a sealed message to this custodian, 403 when the Exchanger did
 * not accept it, and 409 with the custodian's KEL when the box does not open: the edge sealed it to
 * a key that is not the custodian's current one.
 */
function* openSealed(agent: CustodyAgent, body: Uint8Array): Operation<Opened | Response> {
  if (outerExchange(body)?.route !== ESSR_ROUTE) return unsealed();
  try {
    const opened = yield* openEssr(agent.runtime, agent.state.custodian, body);
    return { exchange: opened.inner, message: opened.message, payload: opened.payload };
  } catch (error) {
    if (!(error instanceof EssrRefused)) throw error;
    if (error.reason === "unaccepted") return refused("Request not authenticated");
    if (error.reason === "decrypt") return rotated(agent);
    return unsealed();
  }
}

/** The custodian's KEL, public: an edge that sealed to a stale key ingests it and asks again. */
function rotated(agent: CustodyAgent): Response {
  const { custodian } = agent.state;
  const kel = concatBytes(...custodian.db.clonePreIter(custodian.pre, 0));
  return new Response(kel as BodyInit, {
    status: 409,
    headers: { "content-type": "application/cesr" },
  });
}

/**
 * Authenticate an opened request to one of custody's own routes: its message must be an `exn` on
 * `route` naming the root, signed by the edge. keri-ts's Exchanger authenticates its signature
 * against the sender's key state when the message alone is ingested here (so KRAM bounds its age),
 * and only what it accepted is read. The rule reads this agent's own store only: the root is
 * joined here as the custodian's group, and the sender is the edge member of its current key state
 * (`rootEdge`). Anything else answers 403.
 */
function* authenticateEdge(
  agent: CustodyAgent,
  opened: Opened,
  route: string,
): Operation<EdgeRequest | Response> {
  const said = opened.exchange.said!;
  const { edgeRequests } = agent.state;
  let accepted: SerderKERI | undefined;
  try {
    yield* settleRuntimeIngress(agent.runtime, [opened.message]);
  } finally {
    accepted = edgeRequests.get(said);
    edgeRequests.delete(said);
  }
  if (!accepted || accepted.route !== route) return refused("Request not authenticated");
  const current = rootEdge(agent);
  if (!current) return refused("Not the account root's current edge");
  const root = (accepted.ked?.a as { root?: unknown } | undefined)?.root;
  const namesRoot = root === current.root;
  const isCurrentEdge = accepted.pre === current.edge;
  if (!namesRoot || !isCurrentEdge) return refused("Not the account root's current edge");
  return { exchange: accepted, ...current, remainder: opened.payload };
}

/**
 * Answers 400 when the request's `CESR-DESTINATION` names anyone but this custodian. The header is
 * advisory, as KERIpy sets it: it never stands in for the signed `dest` of a sealed request or the
 * edge's signature, so a request with no header is judged on those alone.
 */
function misaddressedDestination(agent: CustodyAgent, request: Request): Response | undefined {
  const destination = request.headers.get(DESTINATION_HEADER);
  if (destination === null || destination === agent.state.custodian.pre) return undefined;
  return new Response("CESR-DESTINATION is not this custodian", { status: 400 });
}

/**
 * Read a request to one of custody's own routes from its body and authenticate it
 * ({@link authenticateEdge}). On the seed route the body is a signed `exn` ({@link openPlain}); on
 * the refill routes it is sealed ({@link openSealed}). A refill request that is not sealed answers
 * 400, one sealed to a stale key 409, and a body over `limit` bytes 413.
 */
function* edgeRequest(
  agent: CustodyAgent,
  request: Request,
  route: string,
  arrival: Arrival,
  limit: number,
): Operation<EdgeRequest | Response> {
  const misaddressed = misaddressedDestination(agent, request);
  if (misaddressed) return misaddressed;
  let body: Uint8Array;
  try {
    body = yield* boundedBytesOperation(request, limit);
  } catch {
    return new Response("The edge request is over its size limit", { status: 413 });
  }
  const opened = arrival === "sealed" ? yield* openSealed(agent, body) : openPlain(body);
  if (opened instanceof Response) return opened;
  return yield* authenticateEdge(agent, opened, route);
}

const cesr = (body: Uint8Array) =>
  new Response(body as BodyInit, { headers: { "content-type": "application/cesr" } });

/**
 * The answer to `asked`, sealed to the edge's key and signed by the custodian: an `exn` on
 * {@link REPLY_ROUTE} citing the SAID of the request's `exn`, carrying `result` when there is one,
 * then `payload`, CESR frames.
 */
function sealedAnswer(
  agent: CustodyAgent,
  asked: EdgeRequest,
  result: unknown,
  payload: Uint8Array = new Uint8Array(),
): Response {
  const attributes = result === undefined
    ? { request: asked.exchange.said }
    : { request: asked.exchange.said, result };
  return cesr(
    sealEssr({
      sender: agent.state.custodian,
      recipient: asked.edge,
      recipientKey: asked.edge,
      route: REPLY_ROUTE,
      attributes,
      payload,
    }).wire,
  );
}

/**
 * `POST {agent path}/seed`: release the account seed to the root's current edge (`edgeRequest`,
 * on {@link SEED_ROUTE}). The reply, the response body, is sealed to the edge's key and signed by
 * the custodian (`seedReply`); the same request again yields the same seed sealed to the same key.
 */
function* releaseSeed(agent: CustodyAgent, request: Request): Operation<Response> {
  const asked = yield* edgeRequest(agent, request, SEED_ROUTE, "signed", SHORT_REQUEST_LIMIT);
  if (asked instanceof Response) return asked;
  const seed = yield* accountSeed(agent);
  const answer = { root: asked.root, seed, request: asked.exchange.said! };
  return cesr(seedReply(agent.state.custodian, asked.edge, answer));
}

/**
 * `POST {agent path}/status`: what the custodian holds for the root, for the root's current edge
 * (`edgeRequest`, on {@link STATUS_ROUTE}), as the {@link WalletStatus} of a sealed answer
 * (`sealedAnswer`).
 */
function* walletStatus(agent: CustodyAgent, request: Request): Operation<Response> {
  const asked = yield* edgeRequest(agent, request, STATUS_ROUTE, "sealed", SHORT_REQUEST_LIMIT);
  if (asked instanceof Response) return asked;
  const { hby, runtime } = agent;
  const kever = hby.db.getKever(asked.root)!;
  const disclosures = listGroupDisclosures(hby, runtime.exc, asked.root);
  const status: WalletStatus = {
    sn: kever.sn,
    head: kever.said,
    disclosures,
    presentations: listApplyThreads(hby, runtime.exc, asked.root),
    registries: runtime.registryRoot!.held(asked.root),
    schemas: disclosedSchemas(runtime.exc, disclosures),
  };
  return sealedAnswer(agent, asked, status);
}

/** The strings of `attributes[name]`, or undefined when it is not an array of strings. */
function listOfStrings(attributes: Record<string, unknown>, name: string): string[] | undefined {
  const value = attributes[name];
  if (!Array.isArray(value)) return undefined;
  const allStrings = value.every((item) => typeof item === "string");
  return allStrings ? value : undefined;
}

/** The three lists a `/pull` must name, or null when any of them is not a list of strings. */
function pullLists(attributes: Record<string, unknown>): PullLists | null {
  const grants = listOfStrings(attributes, "grants");
  if (!grants) return null;
  const presentations = listOfStrings(attributes, "presentations");
  if (!presentations) return null;
  const roots = listOfStrings(attributes, "roots");
  if (!roots) return null;
  return { grants, presentations, roots };
}

/**
 * `POST {agent path}/pull`: for the root's current edge (`edgeRequest`, on {@link PULL_ROUTE}),
 * the disclosure stream of each named Grant, then the presentation thread stream of each named
 * Apply, each in the order asked, as the response; and for each named registry a fresh
 * `/registry/root` copy from the custodian to the edge, handed to the edge's mailbox here, which
 * its ordinary poll takes. The streams are the sealed answer's payload. `grants`, `presentations`
 * and `roots` are all required lists of strings: anything else answers 400.
 */
function* pull(agent: CustodyAgent, request: Request): Operation<Response> {
  const asked = yield* edgeRequest(agent, request, PULL_ROUTE, "sealed", PULL_REQUEST_LIMIT);
  if (asked instanceof Response) return asked;
  const { runtime, state: { custodian } } = agent;
  const lists = pullLists(asked.exchange.ked!.a as Record<string, unknown>);
  if (!lists) {
    return new Response("grants, presentations and roots must be lists of strings", {
      status: 400,
    });
  }
  const { grants, presentations, roots } = lists;
  const sources = replaySources(runtime);
  const streams: Uint8Array[] = [];
  for (const grant of grants) {
    streams.push(yield* exportDisclosureStream(sources, custodian, grant));
  }
  for (const apply of presentations) {
    streams.push(yield* exportApplyThread(sources, custodian, apply));
  }
  const deadline = runtime.clock.now() + ROOT_COPY_MS;
  for (const registry of roots) {
    yield* replicateRootCopy(
      runtime.registryRoot!,
      runtime.postman,
      runtime.clock,
      asked.root,
      registry,
      asked.edge,
      deadline,
    );
  }
  return sealedAnswer(agent, asked, undefined, concatBytes(...streams));
}

/**
 * `POST {agent path}/push`: the root's current edge (`edgeRequest`, on {@link PUSH_ROUTE}) gives
 * back disclosures and presentation threads the custodian lacks: the body after the request is
 * imported as retained history (`importCredentialStream`), every artifact verified as on any
 * import. The sealed answer carries the import's result.
 */
function* push(agent: CustodyAgent, request: Request): Operation<Response> {
  const asked = yield* edgeRequest(agent, request, PUSH_ROUTE, "sealed", PUSH_REQUEST_LIMIT);
  if (asked instanceof Response) return asked;
  const { runtime } = agent;
  const imported = yield* importCredentialStream(
    runtime.protocol,
    runtime.vdr!.reger,
    asked.remainder,
    runtime.clock,
  );
  return sealedAnswer(agent, asked, imported);
}

/**
 * Custody's whole public surface, under the agent's own path: CESR to the path itself (the root's
 * lead delivers its events there, the edge its `/fwd`s, queries and mailbox polls, third parties
 * their mail for the root), keri-ts's mailbox authorization at `POST /mailboxes`, OOBI reads at
 * `GET /oobi/...`, and the edge's CESR POSTs to `/seed` (signed) and `/status`, `/pull` and
 * `/push` (sealed). Anything else answers 404.
 */
const routes: readonly AgentRoute<Custody>[] = [
  { methods: ["GET"], path: "/oobi/", prefix: true, serve: "protocol" },
  { methods: ["PUT", "POST"], path: "", cesr: true, serve: "protocol" },
  { methods: ["POST"], path: "/mailboxes", cesr: true, serve: "protocol" },
  { methods: ["POST"], path: "/seed", cesr: true, serve: releaseSeed },
  { methods: ["POST"], path: "/status", cesr: true, serve: walletStatus },
  { methods: ["POST"], path: "/pull", cesr: true, serve: pull },
  { methods: ["POST"], path: "/push", cesr: true, serve: push },
];

/**
 * The CustodyAgent: one account's custody, a keystore with the agent identifier, the custodian
 * member, the account seed beside it and, once joined, the root's group record. A relaying agent:
 * An edge-led account's root and edge name it `mailbox`, so it ingests what is sent to the root
 * once for the custodian, stores one copy for the edge, and forwards what the edge sends. Its
 * runtime's workers run while it is open, their queries signed by the custodian, so what it
 * forwards and the custodian's own follow-up of the root's exchanges go out. Custody's stages run
 * the escrows they need themselves.
 * Its Agent opens it as every CustodyAgent opens (`openCustody`, src/agency/openings.ts); the
 * type is data: its step table and its route table.
 */
export const custodyType: AgentType<Custody> = {
  role: "custody",
  idleMs: IDLE_MS,
  holdsLiveOperations: false,
  credentials: false,
  routes,
};

/** The custody process's Tenancy: an Agency of CustodyAgents per tenant. */
export function useCustody(options: RoleTenancyOptions): Operation<Tenancy<Custody>> {
  return useTenancy({ type: custodyType, ...options });
}

/**
 * Start custody on `db`: its Tenancy and its network: the inbox in front of the Agents,
 * whose stages run enrollments and rotations, and the reports the role owes the gateway. Takes its storage engines and configuration as values.
 */
export function* runCustody(
  options: RoleTenancyOptions & {
    roleDb: RoleDatabase;
    reports: GatewayReports;
  },
): Operation<Tenancy<Custody>> {
  const feed = accountFeed();
  const { roleDb, reports } = options;
  const intake = new RoleIntake({ role: "custody", db: roleDb, feed: feed.outlet });
  const clock = options.clock ?? systemClock;
  const reportPulse: ReportPulse = {};
  const tenancy = yield* useCustody({ ...options, intake, reportPulse });
  yield* runRoleNetwork({ tenancy, roleDb, feed, reports, clock, reportPulse });
  return tenancy;
}
