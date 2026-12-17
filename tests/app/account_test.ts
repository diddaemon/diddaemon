/**
 * The account, pairing, directory and operation use cases called directly with a `Caller`, and
 * the unsigned public reads with plain values: no request and no transport.
 */
import { strict as assert } from "node:assert";
import { run } from "effection";
import { readAccount, readPairing } from "../../src/core/app/account.ts";
import { requestSignup, verifyEmail } from "../../src/core/app/auth.ts";
import { health, readConfig, readDirectory, schemaBytes } from "../../src/core/app/public.ts";
import { CoreError } from "../../src/core/errors.ts";
import { SERVER_KRAM } from "../../src/keri/kram.ts";
import { seedAccount } from "../helpers/accounts.ts";
import { ADDRESS, address } from "../helpers/schemas.ts";
import { tenantStore } from "../helpers/unit-of-work.ts";
import { appWorld, newEdge, ORIGIN, signedBy, TEST, tokenOf } from "./world.ts";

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
  name: "an active edge reads its account; an enrolling edge follows its pairing and no other's",
  fn: async () => {
    const fixture = await appWorld("app_account");
    try {
      const { sql, clock, services, authenticator, deliver } = fixture.value;
      const tenant = await run(() => authenticator.tenant("default"));

      const active = newEdge().evidence;
      const accountId = await seedAccount(sql, { email: "ready@example.test", edge: active });
      const asActive = await signedBy(authenticator, clock, tenant, active);
      assert.deepEqual(readAccount(asActive), {
        email: "ready@example.test",
        identity: { id: accountId, aid: null, status: "ready", head: null },
        edge: { aid: active.aid },
      });

      // A sign-up's edge, pending until its enrollment completes, reads its pairing.
      const edge = newEdge().evidence, operationId = crypto.randomUUID();
      const proposed = await signedBy(authenticator, clock, tenant, edge, "proposed");
      await run(() =>
        requestSignup(services, proposed, { email: "pairs@example.test", operationId })
      );
      const [mail] = await deliver();
      await run(() => verifyEmail(services, proposed, { token: tokenOf(mail), operationId }));
      const pending = await signedBy(authenticator, clock, tenant, edge, "edge-or-pending");
      assert.equal(await refusal(() => Promise.resolve(readAccount(pending))), "edge_inactive");
      const pairing = await run(() => readPairing(services, pending, edge.aid));
      assert.equal(pairing.account.status, "pending");
      assert.equal(pairing.account.lead, "edge");
      // An edge-led enrollment waits first for its custodian.
      assert.equal(pairing.enrollment.state, "custodian");
      assert.equal(pairing.rotation, null);
      // No root, members or relay until the custodian has joined.
      assert.deepEqual([pairing.group, pairing.members, pairing.agent], [null, [], null]);
      assert.equal(
        await refusal(() => run(() => readPairing(services, pending, active.aid))),
        "not_this_edge",
      );
    } finally {
      await fixture.close();
    }
  },
});

Deno.test({
  ...TEST,
  name: "the public reads: a tenant's directory and schema bytes, the config and health",
  fn: async () => {
    const fixture = await appWorld("app_public");
    try {
      const { sql, db, services } = fixture.value;
      await sql`INSERT INTO tenants(name,title) VALUES('acme','Acme')`;
      await tenantStore(sql).pin("acme", "address", address);
      const [root, agent] = ["EB", "EC"].map((p) => p.padEnd(44, "A"));
      const id = crypto.randomUUID();
      await sql`INSERT INTO accounts(account_id,lead,capabilities,status,aid,tenant)
        VALUES(${id},'service','{issue}','ready',${root},'acme')`;
      await sql`INSERT INTO profiles(account_id,email,tenant,display_name)
        VALUES(${id},'org@example.test','acme','Acme Org')`;
      await sql`INSERT INTO operations(id,kind,account_id,status,payload,deadline)
        VALUES(${crypto.randomUUID()},'enroll',${id},'done','{}',${new Date()})`;
      await sql`INSERT INTO role_agents(role,account_id,agent_aid) VALUES('agent',${id},${agent})`;

      const directory = await run(() => readDirectory(services, "acme"));
      assert.deepEqual(directory.participants, [{
        aid: root,
        name: "Acme Org",
        capabilities: ["issue"],
        oobi: `${ORIGIN}/keri/agent/acme/${agent}/oobi/${root}/agent/${agent}`,
        // An issuer's root OOBI with every end role it published, which another tenant pins it by.
        registry_oobi: `${ORIGIN}/keri/agent/acme/${agent}/oobi/${root}`,
      }]);
      assert.deepEqual(directory.schemas.map((s) => [s.said, s.name, s.oobi]), [
        [ADDRESS, "address", `${ORIGIN}/v1/tenants/acme/oobi/${ADDRESS}`],
      ]);
      assert.equal(
        await refusal(() => run(() => readDirectory(services, "nobody"))),
        "unknown_tenant",
      );

      const bytes = await run(() => schemaBytes(services, "acme", ADDRESS));
      assert.deepEqual(bytes, address.raw);
      assert.equal(await run(() => schemaBytes(services, "default", ADDRESS)), undefined);

      assert.equal(readConfig(undefined), undefined);
      assert.deepEqual(readConfig(SERVER_KRAM), {
        exchangeLifetimeMs: SERVER_KRAM.exchangeLifetimeMs,
      });

      assert.equal(await run(() => health(db)), "ok");
      const starting = { serving: () => Promise.resolve(false) };
      const serving = { serving: () => Promise.resolve(true) };
      assert.equal(await run(() => health(db, starting)), "starting");
      assert.equal(await run(() => health(db, serving)), "ok");
    } finally {
      await fixture.close();
    }
  },
});
