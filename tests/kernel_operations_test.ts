/**
 * Opening an operation: each one counts for its account's tenant and day, and a unique index holds
 * a repeated one. How an open operation runs and ends is covered by the stage tests
 * (tests/kernel_*_stages_test.ts, tests/kernel_stage_guards_test.ts).
 */
import { openOperationOn, reading } from "./helpers/unit-of-work.ts";
import { strict as assert } from "node:assert";
import { call, run } from "effection";
import type { Sql } from "postgres";
import {
  credentialDeadline,
  type IssuePayload,
  type RevokePayload,
} from "../src/kernel/operations.ts";
import { useTestSchema } from "./fixtures/database.ts";
import { initializeTestSchema } from "./fixtures/schema.ts";

/** A revocation's payload as far as a test needs it: the issuance it names. */
const revokePayload = (issue: string): RevokePayload => ({
  issue,
  issue_payload: {} as IssuePayload,
  root: "",
  members: [],
});

Deno.test("openOperation counts each opened operation for the account's tenant and day", async () => {
  await run(function* () {
    const { sql } = yield* useTestSchema("operations_usage", 2);
    yield* call(() => initializeTestSchema(sql as Sql));
    const account = crypto.randomUUID(), issue = crypto.randomUUID();
    yield* call(() =>
      sql`INSERT INTO accounts(account_id, lead, capabilities, tenant)
        VALUES(${account}, 'service', '{issue,verify}', 'default')`
    );
    const deadline = credentialDeadline(new Date());
    yield* call(async () => {
      const first = await openOperationOn(sql, {
        kind: "revoke",
        account,
        payload: revokePayload(issue),
        deadline,
      });
      assert.ok(first);
      // The unique index on a revocation's issue refuses a repeat, which is not counted.
      assert.equal(
        await openOperationOn(sql, {
          kind: "revoke",
          account,
          payload: revokePayload(issue),
          deadline,
        }),
        undefined,
      );
    });
    const period = new Date().toISOString().slice(0, 7);
    const usage = yield* reading(sql, (q) => q.usage.month("default", period));
    assert.deepEqual(usage, {
      requests: 0,
      enroll: 0,
      rotate: 0,
      issue: 0,
      revoke: 1,
      request: 0,
      verify: 0,
    });
    const [operation] = yield* call(() =>
      sql`SELECT status, deadline FROM operations WHERE payload->>'issue'=${issue}`
    );
    // A credential operation opens at once, with its deadline from the opener's clock.
    assert.equal(operation.status, "open");
    assert.equal(operation.deadline.getTime(), deadline.getTime());
  });
});
