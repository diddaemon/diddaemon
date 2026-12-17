/**
 * The Authenticator decides who a verified caller is with no transport: a test hands it what a
 * transport resolved (the signer AID, the key, the proposed edge, the signer the use case takes)
 * and the `created` time the transport verified.
 */
import { strict as assert } from "node:assert";
import { run } from "effection";
import { CallerRefused, RateLimited } from "../../src/core/errors.ts";
import {
  type Accepts,
  type Caller,
  MANAGEMENT_FRESHNESS_SECONDS,
} from "../../src/core/app/authenticator.ts";
import type { Tenant } from "../../src/core/ports/tenants.ts";
import { seedAccount } from "../helpers/accounts.ts";
import { appWorld, newEdge, TEST } from "./world.ts";

const MANAGER = { aid: "E".padEnd(44, "M"), key: "D".padEnd(44, "K") };

/** The refusal code `operation` threw. */
async function refusal(operation: () => Promise<unknown>): Promise<string> {
  try {
    await operation();
  } catch (error) {
    if (error instanceof CallerRefused || error instanceof RateLimited) return error.code;
    throw error;
  }
  assert.fail("expected a refusal");
}

Deno.test({
  ...TEST,
  name: "the Authenticator admits a tenant's manager, a proposed edge and an associated edge, " +
    "and refuses the rest",
  fn: async () => {
    const fixture = await appWorld("app_authenticator");
    try {
      const { sql, clock, authenticator } = fixture.value;
      await sql`INSERT INTO tenants(name,title,aid,signer_key,inception,requests_per_minute)
        VALUES('acme','Acme',${MANAGER.aid},${MANAGER.key},'x',1000)`;
      await sql`INSERT INTO tenants(name,title) VALUES('rival','Rival')`;
      const tenant = await run(() => authenticator.tenant("acme"));
      const now = () => clock.at / 1000;
      /** The caller `authenticate` gives for one request, or null. */
      const authenticate = (
        request: { signerAid: string; keyId: string; accepts: Accepts; proposedEdge?: never },
        on: Tenant = tenant,
        created = now(),
      ) => {
        const claim = authenticator.claim(on, request);
        if (!claim) return Promise.resolve(null);
        return run(() => authenticator.authenticate(on, claim, created));
      };

      assert.equal(
        await refusal(() => run(() => authenticator.tenant("nobody"))),
        "unknown_tenant",
      );

      // The manager: the tenant's bound AID with its signer key, fresh.
      const manager = { signerAid: MANAGER.aid, keyId: MANAGER.key, accepts: "manager" as const };
      assert.equal((await authenticate(manager))?.signer, "manager");
      assert.equal(await authenticate({ ...manager, keyId: "D".padEnd(44, "X") }), null);
      const stale = now() - MANAGEMENT_FRESHNESS_SECONDS - 1;
      assert.equal(await refusal(() => authenticate(manager, tenant, stale)), "stale_request");

      // A proposed edge: the body's edge with this AID and key, never revoked.
      const proposed = newEdge().evidence;
      const claimed = authenticator.claim(tenant, {
        signerAid: proposed.aid,
        keyId: proposed.key,
        proposedEdge: proposed,
        accepts: "proposed",
      });
      assert.equal(claimed?.signer, "proposed");
      const proposedCaller = await run(() => authenticator.authenticate(tenant, claimed!, now()));
      assert.deepEqual(proposedCaller && "edge" in proposedCaller && proposedCaller.edge, proposed);
      const other = newEdge().evidence;
      assert.equal(
        authenticator.claim(tenant, {
          signerAid: proposed.aid,
          keyId: other.key,
          proposedEdge: proposed,
          accepts: "proposed",
        }),
        null,
      );
      const revoked = newEdge().evidence;
      await seedAccount(sql, {
        email: "revoked@example.test",
        tenant: "acme",
        edge: revoked,
        association: "revoked",
      });
      const revokedClaim = authenticator.claim(tenant, {
        signerAid: revoked.aid,
        keyId: revoked.key,
        proposedEdge: revoked,
        accepts: "proposed",
      })!;
      assert.equal(await run(() => authenticator.authenticate(tenant, revokedClaim, now())), null);

      // An edge: active in this tenant with this key; pending only for the pairing read.
      const active = newEdge().evidence, pending = newEdge().evidence;
      const accountId = await seedAccount(sql, {
        email: "active@example.test",
        tenant: "acme",
        edge: active,
      });
      await seedAccount(sql, {
        email: "pending@example.test",
        tenant: "acme",
        edge: pending,
        status: "pending",
        association: "pending",
      });
      const edge = (aid: string, keyId: string, accepts: Accepts = "edge") => ({
        signerAid: aid,
        keyId,
        accepts,
      });
      const activeCaller = await authenticate(edge(active.aid, active.key));
      assert.equal(activeCaller?.signer, "edge");
      assert.equal(
        activeCaller?.signer === "edge" && activeCaller.account?.account_id,
        accountId,
      );
      assert.equal(await authenticate(edge(active.aid, pending.key)), null);
      assert.equal(await authenticate(edge(pending.aid, pending.key)), null);
      const pendingCaller = await authenticate(edge(pending.aid, pending.key, "edge-or-pending"));
      assert.equal(pendingCaller?.signer, "edge");
      assert.equal(pendingCaller?.signer === "edge" && pendingCaller.account, undefined);
      const rival = await run(() => authenticator.tenant("rival"));
      assert.equal(await authenticate(edge(active.aid, active.key), rival), null);

      // Admission: the signer must be the one the use case takes.
      const admit = (caller: Caller | null, accepts: Accepts) =>
        run(() => authenticator.admit(caller!, accepts));
      await admit(activeCaller, "edge");
      const managerCaller = await authenticate(manager);
      await admit(managerCaller, "manager");
      assert.equal(await refusal(() => admit(managerCaller, "edge")), "wrong_signer");
      assert.equal(await refusal(() => admit(activeCaller, "manager")), "wrong_signer");
      // A manager's admission writes the counted requests before the Tenancy API reads them.
      const [usage] = await sql`SELECT sum(count)::integer AS n FROM tenant_usage
        WHERE tenant='acme' AND metric='requests'`;
      assert.ok(usage.n >= 2);

      // A suspended tenant refuses every signer, after its key checks.
      await sql`UPDATE tenants SET status='suspended' WHERE name='acme'`;
      const suspended = await run(() => authenticator.tenant("acme"));
      assert.equal(
        await refusal(() => authenticate(edge(active.aid, active.key), suspended)),
        "tenant_suspended",
      );
    } finally {
      await fixture.close();
    }
  },
});

Deno.test({
  ...TEST,
  name: "admission charges each request to its tenant's per-minute limit on the injected clock",
  fn: async () => {
    const fixture = await appWorld("app_admission");
    try {
      const { sql, clock, authenticator } = fixture.value;
      await sql`INSERT INTO tenants(name,title,requests_per_minute) VALUES('tiny','Tiny',2)`;
      const active = newEdge().evidence;
      await seedAccount(sql, { email: "a@example.test", tenant: "tiny", edge: active });
      const tenant = await run(() => authenticator.tenant("tiny"));
      // The start of one minute: the requests cannot straddle a window.
      clock.at = 60_000 * Math.ceil(clock.at / 60_000);
      const claim = authenticator.claim(tenant, {
        signerAid: active.aid,
        keyId: active.key,
        accepts: "edge",
      })!;
      const caller = (await run(() => authenticator.authenticate(tenant, claim, clock.at / 1000)))!;
      await run(() => authenticator.admit(caller, "edge"));
      await run(() => authenticator.admit(caller, "edge"));
      try {
        await run(() => authenticator.admit(caller, "edge"));
        assert.fail("the third request of the minute was admitted");
      } catch (error) {
        assert.ok(error instanceof RateLimited, String(error));
        assert.equal(error.retryAfter, 60);
      }
      // The next minute admits again.
      clock.at += 60_000;
      await run(() => authenticator.admit(caller, "edge"));
    } finally {
      await fixture.close();
    }
  },
});
