import type { SerderKERI } from "cesr";
import {
  acdcmap,
  BaserDerivedUpdateStore,
  type Hab,
  type issuanceStatus,
  Receiptor,
  timestampMicros,
} from "keri-ts/runtime";
import type { ExchangeStatus, IssuePayload } from "./operations.ts";
import type { ServiceAgent } from "../agency/agent.ts";

/**
 * What the credential work of one account reads and writes in its own agent: keri-ts's registry,
 * operation and exchange handles as the agent's runtime holds them. Shared by the stages that run
 * issuance and revocation and the flow that still runs a verifier's request.
 */
export function lane(agent: ServiceAgent) {
  const { hby, runtime } = agent;
  const acdc = runtime.acdc!;
  return {
    hby,
    runtime,
    acdc,
    ops: runtime.operations!,
    oobis: { oobiery: runtime.oobiery, db: hby.db },
    registryDeps: {
      hby,
      protocol: runtime.protocol,
      postman: runtime.postman,
      counselor: runtime.counselor,
      registryStore: acdc.store,
    },
    // The runtime's own derivation store (operation-owners.ts:138), so a revocation's opening is
    // derived from the same registry root and kept beside the issuance's.
    derived: new BaserDerivedUpdateStore(acdc.store.baser),
    receiptor: new Receiptor(hby, runtime.protocol, runtime.http, runtime.clock),
  };
}
export type Lane = ReturnType<typeof lane>;

/** The name of the registry an issuance makes for its one credential. */
export const registryName = (issue: string) => `credential-${issue}`;

/** The credential issuance `issue` makes, as its registry and `payload` define it. */
export function credentialOf(l: Lane, hab: Hab, issue: string, payload: IssuePayload) {
  return acdcmap(hab.pre, {
    regid: l.acdc.registryByName(registryName(issue))!.regk!,
    schema: payload.schema,
    attribute: { d: "", i: payload.holder, dt: payload.dt, ...payload.attributes },
  });
}

/**
 * The exchange `sender` signed on `route` that `match` selects, if one is stored: accepted, or,
 * with `pending`, also one escrowed awaiting proofs (a Grant whose registry state is behind, or
 * this agent's own message the counterparty has not answered yet). A rerun looks up what it
 * authored with `pending`, so it never authors it twice.
 */
export function exchange(
  l: Lane,
  sender: string,
  route: string,
  match: (serder: SerderKERI) => boolean,
  pending = false,
): string | undefined {
  for (const store of pending ? [l.hby.db.exns, l.hby.db.epse] : [l.hby.db.exns]) {
    for (const [, serder] of store.getTopItemIter()) {
      if (serder.pre === sender && serder.route === route && match(serder)) return serder.said!;
    }
  }
  return undefined;
}

/** OOBI failures a later attempt may get past: the host did not answer, or answered 5xx. */
export const TRANSIENT_OOBI = /^(transport-failed|http-5\d\d)$/;

/** A KRAM timestamp (keri-ts's microsecond ISO 8601) as a Date. */
export function microsDate(stamp: string): Date {
  return new Date(Number(timestampMicros(stamp)! / 1000n));
}

/** What a status read reports, without the fields that only matter in process. */
export function summary(status: ReturnType<typeof issuanceStatus>): ExchangeStatus {
  return {
    state: status.state,
    ...("phase" in status ? { phase: status.phase } : {}),
    ...("needs" in status && status.needs ? { needs: status.needs } : {}),
    ...("reason" in status ? { reason: status.reason } : {}),
    ...("deadline" in status && status.deadline ? { deadline: status.deadline } : {}),
    ...("failure" in status && status.failure ? { failure: status.failure } : {}),
  };
}
