import { publicUrls } from "../../src/core/public-urls.ts";
import { call, run } from "effection";
import { validateEdgeEvidence } from "../../src/client/edge-evidence.ts";
import { PostgresDatabase } from "../../src/adapters/postgres/gateway/database.ts";
import { type Accepts, Authenticator, type Caller } from "../../src/core/app/authenticator.ts";
import type { PublicEdge } from "../../src/core/ports/accounts.ts";
import type { Tenant } from "../../src/core/ports/tenants.ts";
import type { Services } from "../../src/core/app/services.ts";
import type { Clock } from "../../src/core/ports/clock.ts";
import type { SchemaFetcher } from "../../src/core/ports/schema-fetcher.ts";
import type { EmailMessage } from "../../src/core/ports/mailer.ts";
import { EmailOutbox } from "../../src/email/outbox.ts";
import { useTestSchema } from "../fixtures/database.ts";
import { openFixture } from "../fixtures/lifecycle.ts";
import { initializeTestSchema } from "../fixtures/schema.ts";
import { testEdge } from "../helpers/edge.ts";

export const ORIGIN = "http://127.0.0.1:8000";
export const TEST = { sanitizeOps: false, sanitizeResources: false };

/** A clock a test sets: every logic time of the use cases is read from it. */
export class TestClock implements Clock {
  constructor(public at = Date.now()) {}
  now(): Date {
    return new Date(this.at);
  }
}

/** Schema OOBIs a test serves: each URL answers the bytes it was given, any other fails. */
export class TestSchemaFetcher implements SchemaFetcher {
  readonly served = new Map<string, Uint8Array>();
  fetch(oobi: URL): Promise<Uint8Array> {
    const raw = this.served.get(oobi.href);
    return raw ? Promise.resolve(raw) : Promise.reject(new Error("HTTP 404"));
  }
}

/** A random edge's public evidence and its signer. */
export function newEdge() {
  const { signer, wire } = testEdge();
  return { signer, evidence: validateEdgeEvidence(wire) };
}

/**
 * The application services over a fresh PostgreSQL schema, with no transport: the use cases, an
 * `Authenticator` and the email outbox a test reads the proofs from, all on one test clock.
 */
export async function appWorld(name: string) {
  return await openFixture(function* () {
    const { sql } = yield* useTestSchema(name, 4);
    yield* call(() => initializeTestSchema(sql));
    const db = new PostgresDatabase(sql), clock = new TestClock();
    const emails = new EmailOutbox(db, {
      key: crypto.getRandomValues(new Uint8Array(32)),
      origin: ORIGIN,
      clock,
    });
    const schemas = new TestSchemaFetcher();
    const services: Services = { db, clock, urls: publicUrls(ORIGIN), emails, schemas };
    const authenticator = new Authenticator(db, clock);
    /** Deliver every queued email; return them. */
    const deliver = async () => {
      const sent: EmailMessage[] = [];
      const mailer = {
        *send(message: EmailMessage) {
          sent.push(message);
          yield* call(() => Promise.resolve());
        },
      };
      while (await run(() => emails.processOne(mailer)));
      return sent;
    };
    return { sql, db, clock, emails, schemas, services, authenticator, deliver };
  });
}

/** The proof token an emailed link carries. */
export function tokenOf(message: EmailMessage): string {
  return new URL(message.url).searchParams.get("token")!;
}

/**
 * The caller the Authenticator admits for `edge` signing in `tenant` now, as a transport hands it
 * the verified signer: an associated edge, or with `proposed` the edge a body proposes.
 */
export function signedBy(
  authenticator: Authenticator,
  clock: TestClock,
  tenant: Tenant,
  edge: PublicEdge,
  accepts: Accepts = "edge",
): Promise<Caller> {
  const claim = authenticator.claim(tenant, {
    signerAid: edge.aid,
    keyId: edge.key,
    proposedEdge: accepts === "proposed" ? edge : undefined,
    accepts,
  });
  if (!claim) throw new Error(`No claim for ${edge.aid}`);
  return run(function* () {
    const caller = yield* authenticator.authenticate(tenant, claim, clock.at / 1000);
    if (!caller) throw new Error(`${edge.aid} is not authorized`);
    return caller;
  });
}
