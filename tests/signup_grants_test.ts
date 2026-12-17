import { afterEach, beforeEach, describe, it } from "@std/testing/bdd";
import { call } from "effection";
import { strict as assert } from "node:assert";
import { openFixture } from "./fixtures/lifecycle.ts";
import { useTestSchema } from "./fixtures/database.ts";
import { initializeTestSchema } from "./fixtures/schema.ts";
import { DEFAULT_SIGNUP_PROFILE } from "../src/account-profile.ts";
import { ProfileRefused } from "../src/core/errors.ts";
import { signupGrantsFromEnv, signupGrantsSetting } from "../src/runtime/main.ts";
import { putSignupGrant, signupProfile } from "../src/tenancy/signup-grants.ts";
import type { AccountProfile } from "../src/account-profile.ts";
import type { Sql } from "postgres";
import { read, tenantStore, write } from "./helpers/unit-of-work.ts";

/** A tenant's signup grants over `sql`, each call in a Unit of Work of its own. */
function signupGrants(sql: Sql) {
  return {
    list: (tenant: string) => read(sql, (q) => q.tenants.signupGrants(tenant)),
    get: (tenant: string, email: string) => read(sql, (q) => q.tenants.signupGrant(tenant, email)),
    put: (tenant: string, email: string, profile: AccountProfile) =>
      write(sql, (s) => putSignupGrant(s, tenant, email, profile)),
    delete: (tenant: string, email: string) =>
      write(sql, (s) => s.tenants.deleteSignupGrant(tenant, email)),
  };
}
import { ADDRESS, address, membership } from "./helpers/schemas.ts";

function setUp() {
  return openFixture(function* () {
    const { sql } = yield* useTestSchema("signup_grants");
    yield* call(() => initializeTestSchema(sql));
    return sql;
  });
}

const issuer = {
  lead: "service" as const,
  capabilities: ["issue" as const],
  schemas: null,
  displayName: "Example Issuer",
};

describe("SignupGrants", () => {
  let environment: Awaited<ReturnType<typeof setUp>> | undefined;
  beforeEach(async () => {
    environment = await setUp();
  });
  afterEach(async () => {
    await environment?.close();
    environment = undefined;
  });

  it("puts, replaces, lists, reads and deletes a tenant's grants by email", async () => {
    const sql = environment!.value, grants = signupGrants(sql);
    await sql`INSERT INTO tenants(name,title) VALUES('acme','Acme')`;
    await tenantStore(sql).pin("acme", "address", address);
    assert.deepEqual(await grants.list("acme"), []);
    assert.equal(await grants.get("acme", "issuer@example.test"), undefined);

    assert.deepEqual(await grants.put("acme", "issuer@example.test", issuer), {
      email: "issuer@example.test",
      ...issuer,
    });
    const restricted = {
      lead: "service" as const,
      capabilities: ["issue" as const, "verify" as const],
      schemas: [ADDRESS],
      displayName: "Restricted",
    };
    await grants.put("acme", "issuer@example.test", restricted);
    await grants.put("acme", "holder@example.test", DEFAULT_SIGNUP_PROFILE);
    assert.deepEqual(await grants.list("acme"), [
      { email: "holder@example.test", ...DEFAULT_SIGNUP_PROFILE },
      { email: "issuer@example.test", ...restricted },
    ]);
    // Grants are the tenant's own.
    assert.deepEqual(await grants.list("default"), []);

    assert.equal(await grants.delete("acme", "issuer@example.test"), true);
    assert.equal(await grants.delete("acme", "issuer@example.test"), false);
    assert.deepEqual(
      (await grants.list("acme")).map((g) => g.email),
      ["holder@example.test"],
    );
  });

  it("refuses a profile the service cannot run, and a schema the tenant has not pinned", async () => {
    const sql = environment!.value, grants = signupGrants(sql);
    await tenantStore(sql).pin("default", "address", address);
    for (
      const profile of [
        { ...issuer, lead: "edge" as const },
        { ...DEFAULT_SIGNUP_PROFILE, lead: "service" as const, displayName: "X" },
        { ...issuer, displayName: null },
        { ...issuer, displayName: " " },
        { ...issuer, capabilities: ["issue" as const, "issue" as const] },
        { ...issuer, schemas: [ADDRESS, membership.said!] },
      ]
    ) {
      await assert.rejects(
        () => grants.put("default", "x@example.test", profile),
        ProfileRefused,
        JSON.stringify(profile),
      );
    }
    assert.deepEqual(await grants.list("default"), []);
  });

  it("gives a sign-up its tenant's grant for the email, or the default profile", async () => {
    const sql = environment!.value, grants = signupGrants(sql);
    await grants.put("default", "issuer@example.test", issuer);
    assert.deepEqual(
      await read(sql, (q) => signupProfile(q.tenants, "default", "issuer@example.test")),
      {
        email: "issuer@example.test",
        ...issuer,
      },
    );
    assert.deepEqual(
      await read(sql, (q) => signupProfile(q.tenants, "default", "someone@example.test")),
      DEFAULT_SIGNUP_PROFILE,
    );
  });
});

describe("DIDDAEMON_SIGNUP_GRANTS", () => {
  it("names each grant's email, lead, capabilities and display name", () => {
    assert.deepEqual(signupGrantsSetting(""), []);
    assert.deepEqual(
      signupGrantsSetting(
        " Issuer@Example.test=service:issue:Example Issuer ; ;" +
          "ver@example.test=service:verify, issue:Verifying: Org;holder@example.test=edge:hold:A",
      ),
      [
        { email: "issuer@example.test", ...issuer },
        {
          email: "ver@example.test",
          lead: "service",
          capabilities: ["verify", "issue"],
          schemas: null,
          displayName: "Verifying: Org",
        },
        {
          email: "holder@example.test",
          lead: "edge",
          capabilities: ["hold"],
          schemas: null,
          displayName: "A",
        },
      ],
    );
  });

  it("refuses an entry without an email, a known lead, a known capability or a name", () => {
    for (
      const entry of [
        "=service:issue:Name",
        "not-an-email=service:issue:Name",
        "a@example.test=custodian:issue:Name",
        "a@example.test=issue:Name",
        "a@example.test=service:issuer:Name",
        "a@example.test=service::Name",
        "a@example.test=service:issue:",
        "a@example.test=service:issue:  ",
        "a@example.test",
      ]
    ) {
      assert.throws(() => signupGrantsSetting(entry), /DIDDAEMON_SIGNUP_GRANTS/, entry);
    }
  });

  it("reads the setting from the environment and refuses to start on the removed demo roles", () => {
    const env = (values: Record<string, string>) => (key: string) => values[key];
    assert.deepEqual(signupGrantsFromEnv(env({})), []);
    assert.deepEqual(
      signupGrantsFromEnv(env({ DIDDAEMON_SIGNUP_GRANTS: "a@example.test=edge:hold:A" })).length,
      1,
    );
    assert.deepEqual(signupGrantsFromEnv(env({ DIDDAEMON_DEMO_ROLES: "" })), []);
    assert.throws(
      () =>
        signupGrantsFromEnv(env({
          DIDDAEMON_DEMO_ROLES: "a@example.test=issuer:Example",
          DIDDAEMON_SIGNUP_GRANTS: "a@example.test=service:issue:Example",
        })),
      /DIDDAEMON_DEMO_ROLES was removed.*DIDDAEMON_SIGNUP_GRANTS.*email=lead:capability\[,capability\]:Display Name/,
    );
  });
});
