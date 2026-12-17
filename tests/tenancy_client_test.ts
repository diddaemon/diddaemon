/**
 * The caller's library against a served app: the operator, holding a plain seed signer,
 * registers `acme`; acme's server, holding its AID in a keri-ts LMDB keystore, reads its tenant and
 * usage, starts and reads a rotation of one of its accounts, enrolls an account with its profile,
 * reads and replaces its accounts' grants, and puts, lists and deletes its signup grants.
 */
import { publicUrls } from "../src/core/public-urls.ts";
import { strict as assert } from "node:assert";
import { systemClock } from "../src/core/ports/clock.ts";
import { call } from "effection";
import { createHabery } from "keri-ts/db/lmdb";
import { validateEdgeEvidence } from "../src/client/edge-evidence.ts";
import { EmailOutbox } from "../src/email/outbox.ts";
import { serveHttp } from "../src/adapters/http/server.ts";
import { validateControllerEvidence } from "../src/tenancy/evidence.ts";
import {
  deleteSignupGrant,
  enrollAccount,
  habInception,
  habSigner,
  listSignupGrants,
  listTenants,
  putAccountGrant,
  putSignupGrant,
  readAccountGrant,
  readEnrollment,
  readRotation,
  readTenant,
  readUsage,
  registerTenant,
  startRotation,
  TenancyError,
  tenantClient,
  updateTenant,
} from "../src/tenancy/client.ts";
import { tenantStore } from "./helpers/unit-of-work.ts";
import { useTestSchema } from "./fixtures/database.ts";
import { openFixture } from "./fixtures/lifecycle.ts";
import { initializeTestSchema } from "./fixtures/schema.ts";
import { seedAccount } from "./helpers/accounts.ts";
import { testEdge } from "./helpers/edge.ts";
import { PostgresDatabase } from "../src/adapters/postgres/gateway/database.ts";

Deno.test({
  sanitizeOps: false,
  sanitizeResources: false,
  name: "the library registers a tenant, reads it and its usage, and enrolls and rotates accounts",
  fn: async () => {
    // The signed destination is the configured origin, so the port is chosen before serving.
    const probe = Deno.listen({ hostname: "127.0.0.1", port: 0 });
    const port = probe.addr.port;
    probe.close();
    const origin = `http://127.0.0.1:${port}`;
    const dir = await Deno.makeTempDir({ prefix: "diddaemon-tenant-client-" });
    const operatorEdge = testEdge();
    const fixture = await openFixture(function* () {
      const { sql } = yield* useTestSchema("tenancy_client", 4);
      yield* call(() => initializeTestSchema(sql));
      const evidence = validateControllerEvidence(
        validateEdgeEvidence(operatorEdge.wire).inceptionBase64,
      );
      yield* call(() => tenantStore(sql).ensureDefault(evidence));
      const emails = new EmailOutbox(new PostgresDatabase(sql), {
        key: new Uint8Array(32),
        origin,
        clock: systemClock,
      });
      yield* serveHttp({
        urls: publicUrls(origin),
        hostname: "127.0.0.1",
        port,
        clock: systemClock,
        db: new PostgresDatabase(sql),
        emails,
      });
      // acme's server: one transferable single-key AID in its own keystore.
      const hby = yield* createHabery({
        name: "acme",
        headDirPath: dir,
        skipConfig: true,
        bran: "tenantClientTestBran0123",
      });
      return { sql, emails, hby, hab: hby.makeHab("acme"), evidence };
    });
    try {
      const { sql, hab, evidence } = fixture.value;
      const operator = tenantClient({
        origin,
        tenant: "default",
        aid: evidence.aid,
        signer: operatorEdge.signer,
      });
      const registered = await registerTenant(operator, {
        name: "acme",
        title: "Acme",
        inception: habInception(hab),
      });
      assert.equal(registered.aid, hab.pre);
      assert.ok(hab.pre.startsWith("E"), "a transferable, self-addressing AID");
      assert.deepEqual((await listTenants(operator)).map((t) => t.name), ["acme", "default"]);
      assert.equal(
        (await updateTenant(operator, "acme", { requests_per_minute: 600 })).requests_per_minute,
        600,
      );

      const acme = tenantClient({ origin, tenant: "acme", ...habSigner(hab) });
      const view = await readTenant(acme);
      assert.deepEqual([view.name, view.status, view.agency.custody], [
        "acme",
        "active",
        `${origin}/keri/custody/acme`,
      ]);
      // A manager is no operator: the refusal arrives as a TenancyError with the API's code.
      await assert.rejects(
        () => listTenants(acme),
        (error) =>
          error instanceof TenancyError && error.status === 403 &&
          error.code === "not_operator",
      );

      const email = "holder@example.test";
      const account = await seedAccount(sql, {
        email,
        tenant: "acme",
        edge: validateEdgeEvidence(testEdge().wire),
      });
      const edge = validateEdgeEvidence(testEdge().wire);
      const operationId = crypto.randomUUID();
      const started = await startRotation(acme, {
        email,
        edge: edge.inceptionBase64,
        operationId,
      });
      assert.deepEqual(started, {
        operation_id: operationId,
        state: "rotating",
        status_url: `/v1/tenants/acme/rotations/${operationId}`,
      });
      const rotation = await readRotation(acme, operationId);
      assert.deepEqual(
        [rotation.state, rotation.account.id, rotation.edge],
        ["rotating", account, { aid: edge.aid, status: "pending" }],
      );

      // A new holder, enrolled with no email proof; the existing one is refused.
      const fresh = validateEdgeEvidence(testEdge().wire);
      const enrollId = crypto.randomUUID();
      assert.deepEqual(
        await enrollAccount(acme, {
          email: "new@example.test",
          edge: fresh.inceptionBase64,
          operationId: enrollId,
          lead: "edge",
          capabilities: ["hold"],
        }),
        {
          operation_id: enrollId,
          state: "enrolling",
          status_url: `/v1/tenants/acme/accounts/${enrollId}`,
        },
      );
      const enrollment = await readEnrollment(acme, enrollId);
      assert.deepEqual(
        [enrollment.state, enrollment.step, enrollment.account.email, enrollment.edge],
        ["enrolling", "custodian", "new@example.test", { aid: fresh.aid, status: "pending" }],
      );
      await assert.rejects(
        () =>
          enrollAccount(acme, {
            email,
            edge: validateEdgeEvidence(testEdge().wire).inceptionBase64,
            operationId: crypto.randomUUID(),
            lead: "edge",
            capabilities: ["hold"],
          }),
        (error) =>
          error instanceof TenancyError && error.status === 409 &&
          error.code === "account_exists",
      );

      const period = new Date().toISOString().slice(0, 7);
      const usage = await readUsage(acme, period);
      // The tenant read, the refused list (counted before routing), the rotation, its read, the
      // enrollment, its read, the refused enrollment and this read; the rotation and the enrollment
      // each opened one operation.
      assert.deepEqual(
        [usage.usage.requests, usage.usage.rotate, usage.usage.enroll],
        [8, 1, 1],
      );
      // Ready accounts only: the new one is still enrolling.
      assert.deepEqual(usage.accounts, { edge: 1, service: 0 });
      assert.equal((await readUsage(operator, period, "acme")).tenant, "acme");

      // A service-led account's finished enrollment awaits its edge until the edge authorizes its agent
      // (the agent records it, src/roles/agent.ts); then it is done.
      await sql`UPDATE accounts SET lead='service', capabilities='{issue}'
        WHERE account_id=${enrollment.account.id}`;
      await sql`UPDATE operations SET status='done' WHERE id=${enrollId}`;
      await sql`UPDATE edge_associations SET status='active', activation_head='Ehead'
        WHERE edge_aid=${fresh.aid}`;
      const awaiting = await readEnrollment(acme, enrollId);
      assert.deepEqual(
        [awaiting.state, awaiting.edge],
        ["awaiting_edge", { aid: fresh.aid, status: "active", agent_authorized: false }],
      );
      await sql`UPDATE edge_associations SET agent_authorized_at=now() WHERE edge_aid=${fresh.aid}`;
      const done = await readEnrollment(acme, enrollId);
      assert.deepEqual(
        [done.state, done.edge],
        ["done", { aid: fresh.aid, status: "active", agent_authorized: true }],
      );

      // Account grants: read with the lead, replaced without it; the operator names the tenant.
      assert.deepEqual(await readAccountGrant(acme, "new@example.test"), {
        email: "new@example.test",
        lead: "service",
        capabilities: ["issue"],
        schemas: null,
        display_name: null,
      });
      const verifier = {
        email: "new@example.test",
        lead: "service" as const,
        capabilities: ["issue" as const, "verify" as const],
        schemas: null,
        display_name: "Acme Verifier",
      };
      assert.deepEqual(
        await putAccountGrant(acme, "new@example.test", {
          capabilities: ["issue", "verify"],
          display_name: "Acme Verifier",
        }),
        verifier,
      );
      assert.deepEqual(await readAccountGrant(operator, "new@example.test", "acme"), verifier);
      await assert.rejects(
        () => readAccountGrant(acme, "nobody@example.test"),
        (error) =>
          error instanceof TenancyError && error.status === 404 && error.code === "no_account",
      );
      // No other participant may show the same name, whatever its case.
      await assert.rejects(
        () =>
          putSignupGrant(acme, "else@example.test", {
            lead: "service",
            capabilities: ["verify"],
            display_name: "ACME VERIFIER",
          }),
        (error) =>
          error instanceof TenancyError && error.status === 409 &&
          error.code === "display_name_taken",
      );

      // Signup grants: put (by an email the path encodes), list, refuse, delete; the operator
      // names the tenant.
      const issuer = {
        email: "issuer+acme@example.test",
        lead: "service" as const,
        capabilities: ["issue" as const],
        schemas: null,
        display_name: "Acme Issuer",
      };
      assert.deepEqual(
        await putSignupGrant(acme, "Issuer+Acme@example.test", {
          lead: "service",
          capabilities: ["issue"],
          display_name: "Acme Issuer",
        }),
        issuer,
      );
      assert.deepEqual(await listSignupGrants(acme), [issuer]);
      assert.deepEqual(await listSignupGrants(operator, "acme"), [issuer]);
      await assert.rejects(
        () =>
          putSignupGrant(acme, "holder@example.test", { lead: "edge", capabilities: ["issue"] }),
        (error) =>
          error instanceof TenancyError && error.status === 400 &&
          error.code === "invalid_profile",
      );
      assert.equal(await deleteSignupGrant(acme, issuer.email), true);
      assert.equal(await deleteSignupGrant(acme, issuer.email), false);
      assert.deepEqual(await listSignupGrants(acme), []);
    } finally {
      fixture.value.emails.close();
      await fixture.run(function* ({ hby }) {
        yield* hby.close(true);
      });
      await fixture.close();
      await Deno.remove(dir, { recursive: true });
    }
  },
});
