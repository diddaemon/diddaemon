import { call, type Operation } from "effection";
import { type SigningIdentity, signInternal } from "../../core/app/internal.ts";
import type { Clock } from "../../core/ports/clock.ts";
import {
  GatewayNotReady,
  GatewayRefused,
  type GatewayReports,
  type ReportAnswer,
  type SentFact,
  type SentReport,
} from "../../core/ports/gateway-reports.ts";

/** How long a role waits for the gateway to take one report. */
const REPORT_TIMEOUT_MS = 5_000;

/**
 * The statuses that say an operation's report is refused for good: malformed, too large, or about
 * an operation the gateway does not know for the signed tenant.
 */
const REFUSED = [400, 404, 413];

/**
 * The statuses that say a fact is refused for good: malformed or too large, about no account of
 * the signed tenant, not the signing role's to report, or in conflict with what the gateway
 * holds. Each is that row's own failure, so the next row is still sent.
 */
const FACT_REFUSED = [400, 403, 404, 409, 413];

/** The status that says a fact must wait for another to arrive first. */
const NOT_READY = 425;

const ANSWERS: readonly ReportAnswer[] = ["applied", "stale", "ended"];

/**
 * A role's reports to the gateway over HTTP: one `POST {gateway}/internal/operations/{id}/report`
 * with `{seq, ...body}`, signed with the role's service AID. The gateway answers
 * 200 `{answer}` for a report it applied, one it already had or newer, and one for an operation
 * that is over; anything else is a failed send. A fact goes to
 * `POST {gateway}/internal/accounts/{id}/facts` and is answered the same way.
 */
export class HttpGatewayReports implements GatewayReports {
  constructor(
    private readonly gatewayUrl: string,
    private readonly identity: SigningIdentity,
    private readonly clock: Clock,
  ) {}

  *send(report: SentReport): Operation<ReportAnswer> {
    const { operation, seq, body } = report;
    const path = `/internal/operations/${operation}/report`;
    return yield* this.#post(path, body.tenant, { seq, ...body }, REFUSED);
  }

  *sendFact(fact: SentFact): Operation<ReportAnswer> {
    const path = `/internal/accounts/${fact.account}/facts`;
    return yield* this.#post(path, fact.body.tenant, fact.body, FACT_REFUSED);
  }

  *#post(
    path: string,
    tenant: string,
    body: object,
    refused: readonly number[],
  ): Operation<ReportAnswer> {
    const response = yield* call(async () => {
      const signed = await signInternal(
        new Request(`${this.gatewayUrl}${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
        this.identity,
        tenant,
        this.clock,
      );
      const answer = await fetch(signed, { signal: AbortSignal.timeout(REPORT_TIMEOUT_MS) });
      return { status: answer.status, text: await answer.text() };
    });
    if (response.status === NOT_READY) {
      throw new GatewayNotReady(`The gateway is not ready for the fact: HTTP ${response.status}`);
    }
    if (refused.includes(response.status)) {
      throw new GatewayRefused(`The gateway refused the report: HTTP ${response.status}`);
    }
    if (response.status !== 200) throw new Error(`The gateway answered HTTP ${response.status}`);
    const { answer } = JSON.parse(response.text) as { answer?: ReportAnswer };
    if (!answer || !ANSWERS.includes(answer)) throw new Error("The gateway's answer is unreadable");
    return answer;
  }
}
