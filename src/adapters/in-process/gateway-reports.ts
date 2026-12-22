import type { Operation } from "effection";
import { applyFact, applyReport, ReportRefused } from "../../core/app/reports.ts";
import {
  GatewayNotReady,
  GatewayRefused,
  type GatewayReports,
  type ReportAnswer,
  type SentFact,
  type SentReport,
} from "../../core/ports/gateway-reports.ts";
import type { GatewayDatabase } from "../../core/ports/gateway-stores.ts";

/**
 * Reports inside one process, for an embedded wallet: the report use case the signed HTTP route
 * calls, for the role at `slot`, with no network and no signature: the report's own tenant is the
 * one its signature would have covered.
 */
export class InProcessGatewayReports implements GatewayReports {
  constructor(private readonly db: GatewayDatabase, private readonly slot: string) {}

  *send(report: SentReport): Operation<ReportAnswer> {
    const caller = { slot: this.slot, tenant: report.body.tenant };
    try {
      return yield* applyReport({ db: this.db }, caller, report.operation, {
        seq: report.seq,
        body: report.body,
      });
    } catch (error) {
      const forGood = error instanceof ReportRefused &&
        (error.refusal === "malformed" || error.refusal === "unknown");
      if (forGood) throw new GatewayRefused(error.message);
      throw error;
    }
  }

  *sendFact(fact: SentFact): Operation<ReportAnswer> {
    const caller = { slot: this.slot, tenant: fact.body.tenant };
    try {
      return yield* applyFact({ db: this.db }, caller, fact.account, fact.body);
    } catch (error) {
      // Every refusal of a fact is for good: sending it again would be refused again.
      if (error instanceof ReportRefused && error.refusal === "premature") {
        throw new GatewayNotReady(error.message);
      }
      if (error instanceof ReportRefused) throw new GatewayRefused(error.message);
      throw error;
    }
  }
}
