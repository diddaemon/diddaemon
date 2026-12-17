/**
 * The Tenancy API's use cases called directly with a manager's `Caller` and plain data: no
 * request and no transport. The operator registers and updates tenants; a manager pins schemas,
 * grants profiles, and starts and reads its own tenant's enrollments and rotations.
 */
import { strict as assert } from "node:assert";
import { run } from "effection";
import { validateEdgeEvidence } from "../../src/client/edge-evidence.ts";
import type { ManagerCaller } from "../../src/core/app/authenticator.ts";
import {
  deleteSignupGrant,
  enrollAccount,
  grantSignup,
  listSchemas,
  listSignupGrants,
  listTenants,
  managedOperation,
  manageTenant,
  pinSchema,
  readAccountGrant,
  registerTenant,
  replaceAccountGrant,
  rotateAccount,
  tenantUsage,
  updateTenant,
} from "../../src/core/app/tenancy.ts";
import { CoreError } from "../../src/core/errors.ts";
import { validateControllerEvidence } from "../../src/tenancy/evidence.ts";
import { testEdge } from "../helpers/edge.ts";
import { address, membership } from "../helpers/schemas.ts";
import { appWorld, newEdge, ORIGIN, TEST } from "./world.ts";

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

/** A controller AID made from a random key: its signed inception's evidence. */
function controller() {
  return validateControllerEvidence(validateEdgeEvidence(testEdge().wire).inceptionBase64);
}

/** The world, with the operator and a registered tenant's manager as callers. */
async function tenancyWorld(name: string) {
  const fixture = await appWorld(name);
  const { services, authenticator } = fixture.value;
  const operatorTenant = await run(() => authenticator.tenant("default"));
  const operator: ManagerCaller = {
    signer: "manager",
    tenant: operatorTenant,
    signerAid: "E".repeat(44),
  };
  const acme = controller();
  const registered = await run(() =>
    registerTenant(services, operator, { name: "acme", title: "Acme", evidence: acme })
  );
  const acmeTenant = await run(() => authenticator.tenant("acme"));
  const manager: ManagerCaller = { signer: "manager", tenant: acmeTenant, signerAid: acme.aid };
  return { fixture, operator, manager, registered, acme };
}

Deno.test({
  ...TEST,
  name: "the operator registers, lists and updates tenants; a manager may not",
  fn: async () => {
    const { fixture, operator, manager, registered, acme } = await tenancyWorld(
      "app_tenancy_tenants",
    );
    try {
      const { services } = fixture.value;
      assert.equal(registered.created, true);
      assert.deepEqual(registered.tenant.agency, {
        custody: `${ORIGIN}/keri/custody/acme`,
        agent: `${ORIGIN}/keri/agent/acme`,
      });
      const again = await run(() =>
        registerTenant(services, operator, { name: "acme", title: "Acme", evidence: acme })
      );
      assert.equal(again.created, false);
      assert.equal(
        await refusal(() =>
          run(() =>
            registerTenant(services, operator, {
              name: "acme",
              title: "Acme",
              evidence: controller(),
            })
          )
        ),
        "tenant_exists",
      );
      assert.equal(
        await refusal(() =>
          run(() =>
            registerTenant(services, operator, {
              name: "default",
              title: "Mine",
              evidence: controller(),
            })
          )
        ),
        "invalid_name",
      );
      const names = (await run(() => listTenants(services, operator))).map((t) => t.name);
      assert.deepEqual(names.sort(), ["acme", "default"]);
      assert.equal(await refusal(() => run(() => listTenants(services, manager))), "not_operator");

      // A manager reads its own tenant; only the operator names another, and updates any.
      const own = await run(() => manageTenant(services, manager, "acme"));
      assert.equal(own.tenant.name, "acme");
      assert.equal(
        await refusal(() => run(() => manageTenant(services, manager, "default"))),
        "not_operator",
      );
      assert.equal(
        await refusal(() => run(() => manageTenant(services, operator, "nope"))),
        "unknown_tenant",
      );
      assert.equal(
        await refusal(() => run(() => updateTenant(services, own, { title: "Acme Co" }))),
        "not_operator",
      );
      const asOperator = await run(() => manageTenant(services, operator, "acme"));
      const suspended = await run(() =>
        updateTenant(services, asOperator, { status: "suspended", requests_per_minute: 7 })
      );
      assert.deepEqual([suspended.status, suspended.requests_per_minute], ["suspended", 7]);
      const operatorTenant = await run(() => manageTenant(services, operator, "default"));
      assert.equal(
        await refusal(() =>
          run(() => updateTenant(services, operatorTenant, { status: "suspended" }))
        ),
        "operator_bound",
      );

      const usage = await run(() => tenantUsage(services, own, "2026-11"));
      assert.deepEqual([usage.tenant, usage.period], ["acme", "2026-11"]);
      assert.deepEqual(usage.accounts, { edge: 0, service: 0 });
    } finally {
      await fixture.close();
    }
  },
});

Deno.test({
  ...TEST,
  name: "a manager pins schemas by bytes or by a fetched OOBI whose SAID must match",
  fn: async () => {
    const { fixture, manager } = await tenancyWorld("app_tenancy_schemas");
    try {
      const { services, schemas } = fixture.value;
      const acme = await run(() => manageTenant(services, manager, "acme"));
      const byBytes = await run(() =>
        pinSchema(services, acme, { name: "address", source: { raw: address.raw } })
      );
      assert.equal(byBytes.created, true);
      assert.equal(byBytes.schema.said, address.said);

      // The OOBI is fetched through the SchemaFetcher port; its last segment must be the SAID.
      const oobi = new URL(`https://schemas.example/oobi/${membership.said}`);
      schemas.served.set(oobi.href, membership.raw);
      const fetched = await run(() =>
        pinSchema(services, acme, { name: "membership", source: { oobi } })
      );
      assert.equal(fetched.schema.said, membership.said);
      const mislabeled = new URL(`https://schemas.example/oobi/${address.said}`);
      schemas.served.set(mislabeled.href, membership.raw);
      assert.equal(
        await refusal(() =>
          run(() => pinSchema(services, acme, { name: "other", source: { oobi: mislabeled } }))
        ),
        "invalid_schema",
      );
      const missing = new URL("https://schemas.example/oobi/none");
      assert.equal(
        await refusal(() =>
          run(() => pinSchema(services, acme, { name: "gone", source: { oobi: missing } }))
        ),
        "invalid_schema",
      );
      assert.equal(
        await refusal(() =>
          run(() => pinSchema(services, acme, { name: "address", source: { raw: membership.raw } }))
        ),
        "schema_name_taken",
      );
      const listed = (await run(() => listSchemas(services, acme))).map((s) => s.name);
      assert.deepEqual(listed.sort(), ["address", "membership"]);
    } finally {
      await fixture.close();
    }
  },
});

Deno.test({
  ...TEST,
  name: "a manager grants profiles, enrolls an account, reads it and its grant, and rotates it",
  fn: async () => {
    const { fixture, operator, manager } = await tenancyWorld("app_tenancy_accounts");
    try {
      const { services } = fixture.value;
      const acme = await run(() => manageTenant(services, manager, "acme"));
      const holder = {
        lead: "edge" as const,
        capabilities: ["hold" as const],
        schemas: null,
        displayName: null,
      };
      const granted = await run(() => grantSignup(services, acme, "grant@example.test", holder));
      assert.deepEqual(granted, {
        email: "grant@example.test",
        lead: "edge",
        capabilities: ["hold"],
        schemas: null,
        display_name: null,
      });
      assert.equal((await run(() => listSignupGrants(services, acme))).length, 1);
      assert.equal(await run(() => deleteSignupGrant(services, acme, "grant@example.test")), true);
      assert.equal(await run(() => deleteSignupGrant(services, acme, "grant@example.test")), false);

      // The manager enrolls an account; the same operation and edge again answers the same.
      const edge = newEdge().evidence, operationId = crypto.randomUUID();
      const enrollment = { email: "held@example.test", edge, operationId, profile: holder };
      await run(() => enrollAccount(services, manager, "acme", enrollment));
      await run(() => enrollAccount(services, manager, "acme", enrollment));
      const other = { ...enrollment, edge: newEdge().evidence };
      assert.equal(
        await refusal(() => run(() => enrollAccount(services, manager, "acme", other))),
        "operation_conflict",
      );
      // Even the operator starts and reads only its own tenant's enrollments.
      assert.equal(
        await refusal(() => run(() => enrollAccount(services, operator, "acme", enrollment))),
        "wrong_signer",
      );
      const view = await run(() =>
        managedOperation(services, manager, "acme", "enroll", operationId)
      );
      assert.equal(view.state, "enrolling");
      assert.equal(view.edge.aid, edge.aid);
      assert.equal(view.account.email, "held@example.test");
      assert.equal(
        await refusal(() =>
          run(() => managedOperation(services, manager, "acme", "rotate", operationId))
        ),
        "not_found",
      );
      assert.equal(
        await refusal(() => run(() => managedOperation(services, manager, "acme", "enroll", "x"))),
        "not_found",
      );

      // The enrolled account's grant; another email has none.
      const grant = await run(() => readAccountGrant(services, acme, "held@example.test"));
      assert.deepEqual(grant.capabilities, ["hold"]);
      assert.equal(
        await refusal(() => run(() => readAccountGrant(services, acme, "none@example.test"))),
        "no_account",
      );
      assert.equal(
        await refusal(() =>
          run(() =>
            replaceAccountGrant(services, acme, "none@example.test", {
              capabilities: ["hold"],
              schemas: null,
              displayName: null,
            })
          )
        ),
        "no_account",
      );

      // A rotation needs a ready account of the email.
      const rotation = {
        email: "held@example.test",
        edge: newEdge().evidence,
        operationId: crypto.randomUUID(),
      };
      assert.equal(
        await refusal(() => run(() => rotateAccount(services, manager, "acme", rotation))),
        "no_account",
      );
    } finally {
      await fixture.close();
    }
  },
});
