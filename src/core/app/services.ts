import type { EmailOutbox } from "../../email/outbox.ts";
import type { AgentVerifier } from "../ports/agent-verifier.ts";
import type { Clock } from "../ports/clock.ts";
import type { SchemaFetcher } from "../ports/schema-fetcher.ts";
import type { PublicUrls } from "../public-urls.ts";
import type { GatewayDatabase } from "../ports/gateway-stores.ts";

/**
 * What the application services run on, as values a composition root builds once: the storage
 * engine each use case opens its own Unit of Work on, the clock every logic time comes from, the
 * public URLs (the origin and each role's) the KERI URLs a use case returns are under, the email outbox the auth and
 * tenancy use cases record their notices in, where a pinned schema's OOBI is fetched, and the
 * accounts' ServiceAgents that re-check presented bytes (absent on a host that runs no agent).
 */
export interface Services {
  db: GatewayDatabase;
  clock: Clock;
  urls: PublicUrls;
  emails: EmailOutbox;
  schemas: SchemaFetcher;
  verifier?: AgentVerifier;
}
