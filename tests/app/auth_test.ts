/**
 * The auth use cases called directly with a `Caller` and plain data: no request, no signature, no
 * status code. That they run this way is the proof the driving port is transport-neutral.
 */
import { strict as assert } from "node:assert";
import { run } from "effection";
import {
  changePassword,
  confirmRecovery,
  requestRecovery,
  requestSignup,
  verifyEmail,
} from "../../src/core/app/auth.ts";
import { signupOperationStatus } from "../../src/core/app/account.ts";
import type { Caller } from "../../src/core/app/authenticator.ts";
import { CoreError } from "../../src/core/errors.ts";
import type { PublicEdge } from "../../src/core/ports/accounts.ts";
import { PROOF_LIFETIME_MS } from "../../src/recovery/proof.ts";
import { seedAccount } from "../helpers/accounts.ts";
import { appWorld, newEdge, signedBy, TEST, tokenOf } from "./world.ts";

/** The code of the `CoreError` `operation` threw. */
async function refusal(operation: () => Promise<unknown>): Promise<string> {
  try {
    await operation();
  } catch (error) {
    if (error instanceof CoreError) return error.code;
    throw error;
  }
  assert.fail("expected a refusal");
}

Deno.test({
  ...TEST,
  name:
    "sign-up asks for an email proof as the proposed edge, and the proof opens the enrollment " +
    "until the clock passes its expiry",
  fn: async () => {
    const fixture = await appWorld("app_signup");
    try {
      const { sql, clock, services, authenticator, deliver } = fixture.value;
      const tenant = await run(() => authenticator.tenant("default"));
      // A proposed edge no account holds or revoked: the caller is the edge itself.
      const proposed = (edge: PublicEdge): Caller => ({
        signer: "proposed",
        tenant,
        signerAid: edge.aid,
        edge,
      });

      const first = newEdge().evidence, operationId = crypto.randomUUID();
      const asked = { email: "new@example.test", operationId };
      await run(() => requestSignup(services, proposed(first), asked));
      assert.deepEqual(await run(() => signupOperationStatus(services, operationId)), {
        state: "email_requested",
      });
      const [mail] = await deliver();
      assert.equal(mail.kind, "verification");
      // Only the proposed edge asks: a manager or an account's edge is the wrong signer.
      const manager: Caller = { signer: "manager", tenant, signerAid: "E".repeat(44) };
      assert.equal(
        await refusal(() => run(() => verifyEmail(services, manager, { token: "t", operationId }))),
        "wrong_signer",
      );

      const proof = { token: tokenOf(mail), operationId };
      await run(() => verifyEmail(services, proposed(first), proof));
      const status = await run(() => signupOperationStatus(services, operationId));
      assert.equal(status?.state, "enrolling");
      assert.equal(typeof status?.step, "string");
      const [account] = await sql`SELECT a.status FROM accounts a JOIN profiles p USING(account_id)
        WHERE p.email='new@example.test'`;
      assert.equal(account.status, "pending");
      // The accepted verification again answers the same.
      await run(() => verifyEmail(services, proposed(first), proof));

      // A second sign-up whose proof the clock has let expire opens nothing.
      const late = newEdge().evidence, lateId = crypto.randomUUID();
      await run(() =>
        requestSignup(services, proposed(late), {
          email: "late@example.test",
          operationId: lateId,
        })
      );
      const [lateMail] = await deliver();
      clock.at += PROOF_LIFETIME_MS + 1;
      assert.equal(
        await refusal(() =>
          run(() =>
            verifyEmail(services, proposed(late), { token: tokenOf(lateMail), operationId: lateId })
          )
        ),
        "proof_expired",
      );
    } finally {
      await fixture.close();
    }
  },
});

Deno.test({
  ...TEST,
  name:
    "recovery asks and confirms as the new edge; a password change rotates as the active edge; " +
    "both count attempts per minute",
  fn: async () => {
    const fixture = await appWorld("app_recovery");
    try {
      const { sql, clock, services, authenticator, deliver } = fixture.value;
      const tenant = await run(() => authenticator.tenant("default"));
      // The start of one minute: the attempts cannot straddle a window.
      clock.at = 60_000 * Math.ceil(clock.at / 60_000);
      const old = newEdge().evidence;
      const accountId = await seedAccount(sql, { email: "owner@example.test", edge: old });

      const next = newEdge().evidence;
      const asNew = await signedBy(authenticator, clock, tenant, next, "proposed");
      const operationId = crypto.randomUUID();
      await run(() =>
        requestRecovery(services, asNew, { email: "owner@example.test", operationId })
      );
      const [mail] = await deliver();
      assert.equal(mail.kind, "recovery");
      await run(() => confirmRecovery(services, asNew, { token: tokenOf(mail), operationId }));
      const [rotation] = await sql`SELECT kind, account_id FROM operations WHERE id=${operationId}`;
      assert.deepEqual({ ...rotation }, { kind: "rotate", account_id: accountId });

      // Three recovery requests an email a minute, whether or not it has an account.
      for (let i = 0; i < 2; i++) {
        await run(() =>
          requestRecovery(services, asNew, {
            email: "owner@example.test",
            operationId: crypto.randomUUID(),
          })
        );
      }
      assert.equal(
        await refusal(() =>
          run(() =>
            requestRecovery(services, asNew, {
              email: "owner@example.test",
              operationId: crypto.randomUUID(),
            })
          )
        ),
        "attempts_exceeded",
      );

      // A password change takes an edge whose account is ready; a pending edge has none.
      const pendingEdge: Caller = {
        signer: "edge",
        tenant,
        signerAid: next.aid,
        account: undefined,
      };
      const change = { edge: newEdge().evidence, operationId: crypto.randomUUID() };
      assert.equal(
        await refusal(() => run(() => changePassword(services, pendingEdge, change))),
        "edge_inactive",
      );
      const other = newEdge().evidence;
      await seedAccount(sql, { email: "other@example.test", edge: other });
      const asEdge = await signedBy(authenticator, clock, tenant, other);
      await run(() => changePassword(services, asEdge, change));
      const [changed] = await sql`SELECT kind FROM operations WHERE id=${change.operationId}`;
      assert.equal(changed.kind, "rotate");
      const notices = (await deliver()).map((message) => message.kind);
      assert.ok(notices.includes("password-change"), notices.join());
      // Two more in the minute are counted (the open rotation refuses them); the fourth is not.
      for (let i = 0; i < 2; i++) {
        await refusal(() =>
          run(() =>
            changePassword(services, asEdge, {
              edge: newEdge().evidence,
              operationId: crypto.randomUUID(),
            })
          )
        );
      }
      assert.equal(
        await refusal(() =>
          run(() =>
            changePassword(services, asEdge, {
              edge: newEdge().evidence,
              operationId: crypto.randomUUID(),
            })
          )
        ),
        "attempts_exceeded",
      );
    } finally {
      await fixture.close();
    }
  },
});
