import { strict as assert } from "node:assert";
import { call } from "effection";
import { openFixture } from "./fixtures/lifecycle.ts";
import { useTestSchema } from "./fixtures/database.ts";
import { initializeTestSchema } from "./fixtures/schema.ts";
import { seedAccount } from "./helpers/accounts.ts";
import { validateEdgeEvidence } from "../src/client/edge-evidence.ts";
import { testEdge } from "./helpers/edge.ts";
import { reading, writing } from "./helpers/unit-of-work.ts";
import { withinRateLimit } from "../src/core/app/admission.ts";

Deno.test({
  name: "fresh schema holds only the retained tables and edge authority follows association state",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const fixture = await openFixture(function* () {
      const { sql, schema } = yield* useTestSchema("edge_storage", 4);
      yield* call(() => initializeTestSchema(sql));
      return { sql, schema };
    });
    try {
      await fixture.run(function* (f) {
        const tables = yield* call(() =>
          f.sql`SELECT table_name FROM information_schema.tables WHERE table_schema=${f.schema}
            ORDER BY table_name`
        );
        assert.deepEqual(
          tables.map((t) => t.table_name as string).filter((name) =>
            name !== "applied_migrations" && !name.startsWith("billing_")
          ),
          [
            "account_members",
            "accounts",
            "deliveries",
            "edge_associations",
            "email_outbox",
            "operations",
            "pinned_issuers",
            "profiles",
            "rate_limits",
            "recipient_grants",
            "recovery_proofs",
            "role_agents",
            "role_identities",
            "signup_grants",
            "signup_requests",
            "tenant_schemas",
            "tenant_usage",
            "tenants",
            "verifier_results",
          ],
        );
        // A delivery's target is its role alone, and a role's slot is its name.
        const columns = yield* call(() =>
          f.sql`SELECT column_name FROM information_schema.columns
            WHERE table_schema=${f.schema} AND table_name='deliveries' ORDER BY column_name`
        );
        assert.deepEqual(columns.map((c) => c.column_name as string), [
          "attempts",
          "body",
          "last_error",
          "not_before",
          "operation_id",
          "role",
          "seq",
        ]);
        const pin = (slot: string, aid: string) =>
          f.sql`INSERT INTO role_identities(slot, aid, pinned_at) VALUES (${slot}, ${aid}, now())`;
        yield* call(() =>
          assert.rejects(pin("custody/0", "E" + "a".repeat(43)), { code: "23514" })
        );
        yield* call(() => pin("custody", "E" + "b".repeat(43)));
        const edge = validateEdgeEvidence(testEdge().wire);
        const accountId = yield* call(() =>
          seedAccount(f.sql, { email: "edge@example.test", edge })
        );
        assert.equal(
          (yield* reading(
            f.sql,
            (q) => q.accounts.edge(edge.aid).then((standing) => standing?.account),
          ))?.account_id,
          accountId,
        );
        for (const state of ["pending", "revoked"] as const) {
          yield* call(() =>
            f.sql`UPDATE edge_associations SET status=${state},
              activation_head=${state === "pending" ? null : "E".repeat(44)},
              removal_head=${state === "revoked" ? "E".repeat(44) : null}
              WHERE edge_aid=${edge.aid}`
          );
          assert.equal(
            yield* reading(
              f.sql,
              (q) => q.accounts.edge(edge.aid).then((standing) => standing?.account),
            ),
            undefined,
            state,
          );
        }
        assert.equal(
          yield* reading(f.sql, (q) => q.accounts.keyRevoked(edge.keyFingerprint)),
          true,
        );
        yield* call(() =>
          f.sql`UPDATE edge_associations SET status='active',activation_head=${"E".repeat(44)},
            removal_head=NULL WHERE edge_aid=${edge.aid}`
        );
        yield* call(() =>
          f.sql`UPDATE accounts SET status='pending' WHERE account_id=${accountId}`
        );
        assert.equal(
          yield* reading(
            f.sql,
            (q) => q.accounts.edge(edge.aid).then((standing) => standing?.account),
          ),
          undefined,
          "a pending account does not authorize its edge",
        );
        const minute = new Date();
        const attempt = () => writing(f.sql, (s) => withinRateLimit(s, "storage-test", 1, minute));
        assert.equal(yield* attempt(), true);
        assert.equal(yield* attempt(), false);
      });
    } finally {
      await fixture.close();
    }
  },
});
