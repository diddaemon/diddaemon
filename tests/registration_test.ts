import { strict as assert } from "node:assert";
import { systemClock } from "../src/core/ports/clock.ts";
import { call } from "effection";
import { openFixture } from "./fixtures/lifecycle.ts";
import { useTestSchema } from "./fixtures/database.ts";
import { initializeTestSchema } from "./fixtures/schema.ts";
import { seedAccount } from "./helpers/accounts.ts";
import { Registrations } from "../src/registration/registrations.ts";
import { RegistrationRejected } from "../src/core/errors.ts";
import { EmailOutbox } from "../src/email/outbox.ts";
import { validateEdgeEvidence } from "../src/client/edge-evidence.ts";
import { testEdge } from "./helpers/edge.ts";
import type { EmailMessage } from "../src/core/ports/mailer.ts";
import { putSignupGrant } from "../src/tenancy/signup-grants.ts";
import { reading, write, writing } from "./helpers/unit-of-work.ts";
import { PostgresDatabase } from "../src/adapters/postgres/gateway/database.ts";

Deno.test({
  name:
    "email proof verification binds token, edge, operation and tenant, creates the account once with its tenant's grant and rejects taken identities",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const fixture = await openFixture(function* () {
      const { sql } = yield* useTestSchema("registration", 4);
      yield* call(() => initializeTestSchema(sql));
      const emails = new EmailOutbox(new PostgresDatabase(sql), {
        key: crypto.getRandomValues(new Uint8Array(32)),
        origin: "http://127.0.0.1:8000",
        clock: systemClock,
      });
      const registrations = new Registrations(emails, systemClock);
      /** Verify a sign-up's email proof in a Unit of Work of its own, as the route does. */
      const enroll = (tenant: string, token: string, edgeAid: string, operationId: string) =>
        write(sql, (s) => registrations.enroll(s, tenant, token, edgeAid, operationId));
      return { sql, registrations: { enroll }, emails };
    });
    try {
      await fixture.run(function* (f) {
        /** Request a signup for a fresh edge and return what a mailbox would receive. */
        function* requestSignup(email: string, tenant = "default") {
          const evidence = validateEdgeEvidence(testEdge().wire);
          const operationId = crypto.randomUUID();
          yield* writing(
            f.sql,
            (s) =>
              new Registrations(f.emails, systemClock).request(
                s,
                tenant,
                email,
                evidence,
                operationId,
              ),
          );
          let delivered: EmailMessage | undefined;
          yield* f.emails.processOne({
            *send(message) {
              delivered = message;
              yield* [];
            },
          });
          assert.ok(delivered);
          const token = new URL(delivered.url).searchParams.get("token")!;
          assert.equal(
            new URL(delivered.url).pathname,
            (tenant === "default" ? "" : `/t/${tenant}`) + "/verify-email",
          );
          return { evidence, operationId, token };
        }
        const signup = yield* requestSignup("verify@example.test");
        const { evidence, operationId, token } = signup;
        // The tenant's manager grants the email a profile after the sign-up was requested and
        // before its proof: the proof reads the grant as it is then.
        yield* writing(f.sql, (s) =>
          putSignupGrant(s, "default", "verify@example.test", {
            lead: "edge",
            capabilities: ["hold"],
            schemas: null,
            displayName: "Stale",
          }));
        yield* writing(f.sql, (s) =>
          putSignupGrant(s, "default", "verify@example.test", {
            lead: "service",
            capabilities: ["verify"],
            schemas: null,
            displayName: "Verifying Org",
          }));

        const other = validateEdgeEvidence(testEdge().wire);
        yield* call(() =>
          assert.rejects(f.registrations.enroll("default", token, other.aid, operationId))
        );
        yield* call(() =>
          assert.rejects(
            f.registrations.enroll("default", token, evidence.aid, crypto.randomUUID()),
          )
        );
        yield* call(() =>
          assert.rejects(
            f.registrations.enroll("default", "x".repeat(43), evidence.aid, operationId),
          )
        );
        const accountId = yield* call(() =>
          f.registrations.enroll("default", token, evidence.aid, operationId)
        );
        // The accepted verification repeats to the same account, even after the proof expires.
        yield* call(() =>
          f.sql`UPDATE signup_requests SET expires_at=0 WHERE operation_id=${operationId}`
        );
        assert.equal(
          yield* call(() => f.registrations.enroll("default", token, evidence.aid, operationId)),
          accountId,
        );
        const [account] = yield* call(() =>
          f.sql`SELECT a.lead, a.capabilities, a.schemas, p.display_name, a.tenant, a.status,
              p.email, e.status AS edge, i.status AS operation, i.payload
            FROM accounts a JOIN profiles p USING(account_id) JOIN edge_associations e
            USING(account_id) JOIN operations i USING(account_id)
            WHERE a.account_id=${accountId}`
        );
        assert.deepEqual(account, {
          lead: "service",
          capabilities: ["verify"],
          schemas: null,
          display_name: "Verifying Org",
          tenant: "default",
          status: "pending",
          email: "verify@example.test",
          edge: "pending",
          operation: "open",
          payload: { edge_aid: evidence.aid, edge: evidence.inceptionBase64 },
        });

        const expired = yield* requestSignup("expired@example.test");
        yield* call(() =>
          f.sql`UPDATE signup_requests SET expires_at=0 WHERE operation_id=${expired.operationId}`
        );
        yield* call(() =>
          assert.rejects(
            f.registrations.enroll(
              "default",
              expired.token,
              expired.evidence.aid,
              expired.operationId,
            ),
          )
        );

        const taken = yield* requestSignup("taken@example.test");
        yield* call(() =>
          seedAccount(f.sql, {
            email: "taken@example.test",
            edge: validateEdgeEvidence(testEdge().wire),
          })
        );
        yield* call(() =>
          assert.rejects(
            f.registrations.enroll("default", taken.token, taken.evidence.aid, taken.operationId),
            RegistrationRejected,
          )
        );

        const enrolled = yield* requestSignup("enrolled@example.test");
        yield* call(() =>
          seedAccount(f.sql, { email: "someone@example.test", edge: enrolled.evidence })
        );
        yield* call(() =>
          assert.rejects(
            f.registrations.enroll(
              "default",
              enrolled.token,
              enrolled.evidence.aid,
              enrolled.operationId,
            ),
            /already enrolled/,
          )
        );

        // The same email enrolls separately in another tenant, and only under that tenant.
        yield* call(() => f.sql`INSERT INTO tenants(name,title) VALUES('acme','Acme')`);
        const elsewhere = yield* requestSignup("verify@example.test", "acme");
        yield* call(() =>
          assert.rejects(
            f.registrations.enroll(
              "default",
              elsewhere.token,
              elsewhere.evidence.aid,
              elsewhere.operationId,
            ),
            RegistrationRejected,
          )
        );
        const second = yield* call(() =>
          f.registrations.enroll(
            "acme",
            elsewhere.token,
            elsewhere.evidence.aid,
            elsewhere.operationId,
          )
        );
        assert.notEqual(second, accountId);
        const tenants = yield* call(() =>
          f.sql`SELECT a.tenant, p.tenant AS profile, a.lead, a.capabilities, p.display_name
            FROM accounts a JOIN profiles p
            USING(account_id) WHERE p.email='verify@example.test' ORDER BY a.tenant`
        );
        // A grant is the tenant's own: in `acme`, with none, the sign-up gets the default profile.
        assert.deepEqual(
          tenants.map((t) => [t.tenant, t.profile, t.lead, t.capabilities, t.display_name]),
          [
            ["acme", "acme", "edge", ["hold"], null],
            ["default", "default", "service", ["verify"], "Verifying Org"],
          ],
        );
        // The grant is not consumed by the sign-up it gave its profile to.
        assert.equal(
          (yield* reading(f.sql, (q) => q.tenants.signupGrant("default", "verify@example.test")))
            ?.displayName,
          "Verifying Org",
        );
      });
    } finally {
      fixture.value.emails.close();
      await fixture.close();
    }
  },
});
