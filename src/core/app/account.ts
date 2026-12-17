import { call, type Operation, scoped } from "effection";
import type { Capability } from "../../account-profile.ts";
import { enrollmentState, enrollmentStep, rotationStateLabel } from "../../kernel/operations.ts";
import { type MemberRole, relayRole } from "../../kernel/members.ts";
import { agentUrl, type PublicUrls } from "../public-urls.ts";
import { CallerRefused } from "../errors.ts";
import type { Pairing, SignupOperation } from "../ports/queries.ts";
import { readView } from "../ports/unit-of-work.ts";
import { activeAccount, type Caller, signedAs } from "./authenticator.ts";
import { publicState } from "./operations.ts";
import type { Services } from "./services.ts";
import type { AccountLead } from "../../account-profile.ts";
import type { AgencyRole } from "../public-urls.ts";

/** The caller's account as its active edge sees it. */
export interface AccountView {
  email: string;
  identity: {
    id: string;
    aid: string | null;
    status: string;
    head: string | null;
  };
  edge: { aid: string };
}

/** The account the caller's active edge authorizes. Signed by that edge. */
export function readAccount(caller: Caller): AccountView {
  const account = activeAccount(caller);
  return {
    email: account.email,
    identity: {
      id: account.account_id,
      aid: account.aid,
      status: account.status,
      head: account.head,
    },
    edge: { aid: caller.signerAid },
  };
}

/** A ceremony as the pairing read shows it: its state, the event the root must have, and why it failed. */
export interface CeremonyView {
  state: string;
  expected: string | null;
  reason: string | null;
}

/** What an edge needs to follow and join its account (see {@link readPairing}). */
export interface PairingView {
  account: { id: string; lead: AccountLead; capabilities: Capability[]; status: string };
  group: { aid: string; kel: string | null } | null;
  members: { role: MemberRole; aid: string; url: string | null; introduction: string | null }[];
  agent: { aid: string; oobi: string } | null;
  enrollment: CeremonyView;
  rotation: CeremonyView | null;
}

/** The agent a member is reached at: the custodian at its CustodyAgent, the service at its ServiceAgent; the edge has none. */
const MEMBER_AGENT: Record<MemberRole, AgencyRole | null> = {
  edge: null,
  service: "agent",
  custodian: "custody",
};

/**
 * What an edge needs to follow and join its account: the account's lead, capabilities and status,
 * the root and (once custody holds its accepted inception) its KEL, the members in key order with the URL
 * that reaches each and the OOBI material to reach it (the custodian's: its KEL, its agent
 * identifier's inception and location, and its `agent` end role naming that identifier, whose
 * URL `{custody URL}/{tenant}/{agent AID}` it is reached at), the account's relay (`agent`: the
 * agent the edge relays through, once it exists: an edge-led account's CustodyAgent, a service-led account's
 * ServiceAgent, with its controller OOBI), and the enrollment's state
 * with the SAID of the inception the root must have, which an edge-led account's edge computes, signs and
 * delivers to the custodian. During a rotation of the root to a new edge it also carries the
 * rotation's state and the SAID of the event the root must have next: an edge-led account's new edge
 * computes, signs and delivers it; the custodian's introduction then carries its rotated KEL, and
 * the root's KEL is the one the rotation follows. Once custody countersigns, the KEL carries the
 * rotation, and the members name the new edge.
 *
 * Signed by `edgeAid` itself, active or still pending.
 */
export function* readPairing(
  services: Services,
  caller: Caller,
  edgeAid: string,
): Operation<PairingView> {
  const { signerAid } = signedAs(caller, "edge");
  if (edgeAid !== signerAid) throw new CallerRefused("not_this_edge");
  const found = yield* scoped(function* () {
    const q = yield* readView(services.db);
    return yield* call(() => q.pairing.ofEdge(edgeAid));
  });
  // The Authenticator admitted this edge's association, so its account and enrollment exist.
  if (!found) throw new Error(`No pairing for edge ${edgeAid}`);
  return pairingView(services.urls, found);
}

function pairingView(urls: PublicUrls, pairing: Pairing): PairingView {
  const { account, enrollment, rotation, agents } = pairing;
  const url = (role: AgencyRole, agent: string) => agentUrl(urls, role, account.tenant, agent);
  const relay = relayRole(account.lead);
  const relayAid = agents[relay];
  const memberUrl = (role: MemberRole) => {
    const agentRole = MEMBER_AGENT[role];
    const agent = agentRole && agents[agentRole];
    return agentRole && agent ? url(agentRole, agent) : null;
  };
  return {
    account: {
      id: account.id,
      lead: account.lead,
      capabilities: account.capabilities,
      status: account.status,
    },
    group: account.aid
      ? {
        aid: account.aid,
        kel: rotation?.outcome?.group_kel ?? enrollment.outcome?.group_kel ?? null,
      }
      : null,
    members: pairing.members.map((m) => ({
      role: m.role,
      aid: m.aid,
      url: memberUrl(m.role),
      introduction: m.introduction,
    })),
    agent: relayAid
      ? { aid: relayAid, oobi: `${url(relay, relayAid)}/oobi/${relayAid}/controller` }
      : null,
    enrollment: {
      state: enrollmentState(enrollment.status, enrollment.step, account.lead),
      expected: enrollment.outcome?.inception ?? null,
      reason: enrollment.reason,
    },
    rotation: rotation
      ? {
        state: rotationStateLabel(rotation.status, rotation.step),
        expected: rotation.outcome?.rotation ?? null,
        reason: rotation.reason,
      }
      : null,
  };
}

/** A sign-up's progress as its caller polls it. */
export interface SignupStatus {
  /** `email_requested`, `enrolling`, `account_ready` or `failed`. */
  state: string;
  /** Why it failed, once it has. */
  reason?: string | null;
  /** The enrollment's step, once there is an account. */
  step?: string;
}

/**
 * A self-service sign-up's progress by its operation id, without its email or edge; undefined
 * for an unknown operation. Unsigned: the operation id is the caller's secret.
 */
export function* signupOperationStatus(
  services: Pick<Services, "db">,
  operationId: string,
): Operation<SignupStatus | undefined> {
  const request = yield* scoped(function* () {
    const q = yield* readView(services.db);
    return yield* call(() => q.operations.signup(operationId));
  });
  if (!request) return undefined;
  return {
    state: signupState(request),
    ...(request.status === "failed" ? { reason: request.reason } : {}),
    ...(request.status
      ? { step: enrollmentStep(request.status, request.step, request.lead!) }
      : {}),
  };
}

/** A sign-up operation's state: the email requested, the account enrolling, then how it ended. */
function signupState(request: SignupOperation): string {
  if (!request.accountId) return "email_requested";
  return request.status ? publicState("signup", request.status) : "enrolling";
}
