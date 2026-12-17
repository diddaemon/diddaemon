import { call, type Operation } from "effection";
import {
  acceptsHead,
  type PublicationAnswer,
  publicationRequest,
  publicationStream,
} from "../../keri/publication.ts";
import { PermanentError } from "../operations.ts";
import { rootHab } from "./anchor.ts";
import type { Net, PublicationKind, Step, Work } from "./work.ts";
import type { IssuePayload, RevokePayload } from "../operations.ts";
import { errorText } from "../../core/error-text.ts";

/** How long one publication request may take before it counts as unanswered. */
const PUBLISH_TIMEOUT_MS = 10_000;

/** What one publication attempt came to. */
type Published =
  | { kind: "accepted" }
  | { kind: "waiting"; reason: string }
  | { kind: "refused"; reason: string };

/**
 * One publication attempt of `regid` to the tenant's registrar, in `publications`: the
 * issuer's KEL and the registry's TEL, signed by this agent's endpoint identifier, with no Unit of
 * Work open. `next` once the registrar's answer names the registry's local head. A registrar that
 * is down, slow, pending (202), or does not yet know this agent (401: not its KEL yet; 403: not on
 * its allowlist yet) is a `wait`; a repeat is safe, so a rerun after a crash sends again. A
 * refusal (422) fails an issuance's first publication unless the credential is issued already; the
 * second of an issuance (`issued`, once the issued update is anchored) never fails, and nor does a
 * revocation's while a registrar is merely down: the credential is already issued or revoked, and
 * giving up would hide it from verifiers for good, so it is sent again. A revocation the registrar
 * keeps refusing past its deadline ends failed, with the registrar's reason.
 */
export function* publishRegistry(
  net: Net,
  work: Work,
  regid: string,
  kind: PublicationKind,
  settled: boolean,
): Operation<Step> {
  const outcome = yield* sendPublication(net, work, regid);
  if (outcome.kind === "accepted") {
    work.step = "published";
    work.lastError = null;
    return "next";
  }
  // An issuance whose credential is issued already (a rerun after a restart sends the first
  // publication again) is past failing, whatever the registrar says now.
  if (outcome.kind === "refused" && kind === "issuance" && !settled) {
    throw new PermanentError(`The registrar refused the registry: ${outcome.reason}`);
  }
  // A revocation the registrar keeps refusing ends at its deadline: it is revoked in this
  // keystore, and what fails is its publication, which the reason says. A registrar that is down
  // or slow is a wait, never a failure.
  if (outcome.kind === "refused" && kind === "revocation" && net.clock.now() >= work.deadline) {
    throw new PermanentError(`The registrar refused the revocation: ${outcome.reason}`);
  }
  work.step = "awaitingRegistrar";
  work.lastError = outcome.reason;
  return "wait";
}

/** The root every publication of this item names, from the request's payload. */
function rootOf(work: Work): string {
  return (work.item.payload as IssuePayload | RevokePayload).root;
}

/** Send the publication of `regid` once and read the registrar's answer. */
function* sendPublication(net: Net, work: Work, regid: string): Operation<Published> {
  const l = net.lane;
  const head = l.acdc.store.head(regid)?.qb64;
  if (!head) throw new Error(`The registry ${regid} has no accepted event to publish`);
  const hab = rootHab(net, rootOf(work));
  const stream = publicationStream(l.hby, hab.pre, l.acdc.store, regid);
  const request = publicationRequest(net.agent.endpoint, stream);
  let status: number, text: string;
  try {
    const response = yield* call(() =>
      fetch(`${net.registry.registrar}/ingest`, {
        ...request,
        signal: AbortSignal.timeout(PUBLISH_TIMEOUT_MS),
      })
    );
    status = response.status;
    text = yield* call(() => response.text());
  } catch (error) {
    return { kind: "waiting", reason: `The registrar is unreachable: ${errorText(error)}` };
  }
  if (status === 422) return { kind: "refused", reason: refusal(text) };
  if (status !== 200) {
    return { kind: "waiting", reason: `The registrar answered HTTP ${status}` };
  }
  const answer = parsedAnswer(text);
  if (answer && acceptsHead(answer, regid, head)) return { kind: "accepted" };
  return { kind: "waiting", reason: `The registrar does not yet name the registry's head ${head}` };
}

/** The registrar's JSON answer, or undefined when the body is not one. */
function parsedAnswer(text: string): PublicationAnswer | undefined {
  try {
    return JSON.parse(text) as PublicationAnswer;
  } catch {
    return undefined;
  }
}

/** The registrar's reasons for a refusal (422), from its answer's `rejected`. */
function refusal(text: string): string {
  const rejected = parsedAnswer(text)?.rejected;
  return rejected ? JSON.stringify(rejected).slice(0, 200) : "The registrar refused it: HTTP 422";
}
