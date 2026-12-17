/**
 * The credential use cases called directly with an edge's `Caller` and plain data: no request,
 * no transport and no running agent. A use case opens or reads the operations the account's agent
 * would run; here nothing runs them, so a test ends one by hand where it needs it ended.
 */
import { strict as assert } from "node:assert";
import { run } from "effection";
import type { Caller } from "../../src/core/app/authenticator.ts";
import {
  admitCredentialWork,
  credentialOperation,
  discoverRecipient,
  issue,
  listIssued,
  readRequest,
  requestPresentation,
  revoke,
  usableSchema,
  verify,
} from "../../src/core/app/credentials.ts";
import { CoreError } from "../../src/core/errors.ts";
import type { VerifyResult } from "../../src/kernel/operations.ts";
import { seedAccount } from "../helpers/accounts.ts";
import { ADDRESS, address, ADDRESS_ATTRIBUTES } from "../helpers/schemas.ts";
import { tenantStore, write } from "../helpers/unit-of-work.ts";
import { appWorld, newEdge, signedBy, TEST } from "./world.ts";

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

/**
 * The world with a service-led issuer and verifier whose root has an agent, an edge-led holder
 * whose root has a CustodyAgent, and `address` pinned in `default`.
 */
async function credentialWorld(name: string) {
  const fixture = await appWorld(name);
  const { sql, clock, authenticator } = fixture.value;
  await tenantStore(sql).pin("default", "address", address);
  const tenant = await run(() => authenticator.tenant("default"));

  const issuerEdge = newEdge().evidence, issuerRoot = newEdge().evidence.aid;
  const issuerAccount = await seedAccount(sql, {
    email: "issuer@example.test",
    edge: issuerEdge,
    lead: "service",
    capabilities: ["issue", "verify"],
    displayName: "Issuer",
    aid: issuerRoot,
  });
  await write(sql, (s) => s.agents.register("agent", issuerAccount, newEdge().evidence.aid));
  const issuer: Caller = await signedBy(authenticator, clock, tenant, issuerEdge);

  const holderEdge = newEdge().evidence, holderRoot = newEdge().evidence.aid;
  const holderAccount = await seedAccount(sql, {
    email: "holder@example.test",
    edge: holderEdge,
    aid: holderRoot,
  });
  await write(sql, (s) => s.agents.register("custody", holderAccount, newEdge().evidence.aid));
  const holder: Caller = await signedBy(authenticator, clock, tenant, holderEdge);

  /** The issuer's edge names its agent its mailbox. */
  const authorizeIssuerEdge = () =>
    sql`UPDATE edge_associations SET agent_authorized_at=now() WHERE account_id=${issuerAccount}`;
  return {
    fixture,
    issuer,
    holder,
    holderEdge,
    holderRoot,
    authorizeIssuerEdge,
  };
}

Deno.test({
  ...TEST,
  name:
    "a service-led account issues, lists and revokes; a holder and an unauthorized edge may not",
  fn: async () => {
    const world = await credentialWorld("app_credentials_issue");
    const { fixture, issuer, holder, holderRoot } = world;
    try {
      const { sql, services } = fixture.value;
      // An edge-led holder does no credential work; a service-led account reads its own.
      assert.equal(
        await refusal(() => run(() => admitCredentialWork(services, holder, "listIssued"))),
        "capability_required",
      );
      const lister = await run(() => admitCredentialWork(services, issuer, "listIssued"));
      assert.deepEqual(await run(() => listIssued(services, lister)), []);
      // Issuing sends group messages, which its edge must first let its agent send.
      assert.equal(
        await refusal(() => run(() => admitCredentialWork(services, issuer, "issue"))),
        "edge_not_authorized",
      );
      await world.authorizeIssuerEdge();
      const actor = await run(() => admitCredentialWork(services, issuer, "issue"));

      assert.equal(
        await refusal(() => run(() => usableSchema(services, actor, "E".repeat(44)))),
        "schema_not_pinned",
      );
      assert.equal(
        await refusal(() => run(() => usableSchema(services, actor, "not a said"))),
        "schema_not_pinned",
      );
      const schema = await run(() => usableSchema(services, actor, ADDRESS));
      // Email only discovers a recipient: the holder's root and the OOBI its CustodyAgent serves.
      const finder = await run(() => admitCredentialWork(services, issuer, "discoverRecipient"));
      assert.equal(
        await refusal(() =>
          run(() => discoverRecipient(services, finder, { email: "nobody@example.test" }))
        ),
        "no_holder",
      );
      const found = await run(() =>
        discoverRecipient(services, finder, { email: "holder@example.test" })
      );
      assert.equal(found.aid, holderRoot);
      assert.match(found.oobi, new RegExp(`/oobi/${holderRoot}/mailbox/`));
      assert.equal(
        await refusal(() =>
          run(() =>
            issue(services, actor, {
              schema,
              recipient: { aid: holderRoot },
              attributes: { name: "Alex Holder" },
            })
          )
        ),
        "invalid_credential",
      );
      const issued = await run(() =>
        issue(services, actor, {
          schema,
          recipient: { oobi: new URL(found.oobi), aid: found.aid },
          attributes: ADDRESS_ATTRIBUTES,
        })
      );
      assert.equal(issued.kind, "issue");
      assert.equal(issued.state, "pending");
      assert.equal(issued.step, null);
      assert.ok("credential" in issued && issued.credential.holder === holderRoot);

      const reader = await run(() => admitCredentialWork(services, issuer, "credentialOperation"));
      const read = await run(() => credentialOperation(services, reader, issued.operation_id));
      assert.deepEqual(read, issued);
      assert.equal(
        await refusal(() => run(() => credentialOperation(services, reader, crypto.randomUUID()))),
        "not_found",
      );

      // Only an issued credential is revoked; once it is, its listing follows the revocation.
      const revoker = await run(() => admitCredentialWork(services, issuer, "revoke"));
      assert.equal(
        await refusal(() => run(() => revoke(services, revoker, issued.operation_id))),
        "not_issued",
      );
      await sql`UPDATE operations SET status='done' WHERE id=${issued.operation_id}`;
      const revocation = await run(() => revoke(services, revoker, issued.operation_id));
      assert.deepEqual([revocation.kind, revocation.state], ["revoke", "pending"]);
      const again = await run(() => revoke(services, revoker, issued.operation_id));
      assert.equal(again.operation_id, revocation.operation_id);
      const [listed] = await run(() => listIssued(services, lister));
      assert.deepEqual([listed.state, listed.revocation], ["revoking", revocation.operation_id]);
      assert.equal(
        await refusal(() => run(() => revoke(services, revoker, revocation.operation_id))),
        "not_found",
      );
    } finally {
      await fixture.close();
    }
  },
});

Deno.test({
  ...TEST,
  name: "a verifier asks a holder root for a presentation once per request id, and re-checks bytes",
  fn: async () => {
    const world = await credentialWorld("app_credentials_verify");
    const { fixture, issuer, holderEdge, holderRoot } = world;
    try {
      const { services } = fixture.value;
      await world.authorizeIssuerEdge();
      const asker = await run(() => admitCredentialWork(services, issuer, "requestPresentation"));
      const schema = await run(() => usableSchema(services, asker, ADDRESS));
      assert.equal(
        await refusal(() =>
          run(() =>
            requestPresentation(services, asker, {
              schema,
              holder: { aid: holderEdge.aid },
              requestId: "r-1",
            })
          )
        ),
        "holder_not_root",
      );
      const ask = { schema, holder: { aid: holderRoot }, requestId: "r-1" };
      const requested = await run(() => requestPresentation(services, asker, ask));
      assert.deepEqual(requested, {
        request_id: "r-1",
        holder: holderRoot,
        schema: ADDRESS,
        state: "requested",
      });
      assert.equal(
        await refusal(() => run(() => requestPresentation(services, asker, ask))),
        "request_id_taken",
      );

      const reader = await run(() => admitCredentialWork(services, issuer, "readRequest"));
      const read = await run(() => readRequest(services, reader, "r-1"));
      assert.deepEqual([read.state, read.step, read.result], ["requested", null, null]);
      assert.equal(
        await refusal(() => run(() => readRequest(services, reader, "r-2"))),
        "not_found",
      );

      // The re-check goes to the account's own agent, through the AgentVerifier port.
      const checker = await run(() => admitCredentialWork(services, issuer, "verify"));
      assert.equal(
        await refusal(() => run(() => verify(services, checker, "AAAA"))),
        "verify_unavailable",
      );
      const answer = { status: "verified" } as unknown as VerifyResult;
      const asked: string[] = [];
      const answering = {
        ...services,
        verifier: {
          verify(_tenant: string, account: string, presented: string) {
            asked.push(`${account}:${presented}`);
            return Promise.resolve(answer);
          },
        },
      };
      assert.equal(await run(() => verify(answering, checker, "AAAA")), answer);
      assert.deepEqual(asked, [`${checker.account.account_id}:AAAA`]);
      const silent = {
        ...services,
        verifier: { verify: () => Promise.reject(new Error("no answer")) },
      };
      assert.equal(
        await refusal(() => run(() => verify(silent, checker, "AAAA"))),
        "verify_unanswered",
      );
    } finally {
      await fixture.close();
    }
  },
});

Deno.test({
  ...TEST,
  name: "an issuance and a revocation are refused while a rotation of the account is open",
  fn: async () => {
    const world = await credentialWorld("app_credentials_rotating");
    const { fixture, issuer, holderRoot } = world;
    try {
      const { sql, services } = fixture.value;
      await world.authorizeIssuerEdge();
      const actor = await run(() => admitCredentialWork(services, issuer, "issue"));
      const schema = await run(() => usableSchema(services, actor, ADDRESS));
      const [{ account_id: account }] = await sql<{ account_id: string }[]>`
        SELECT account_id FROM profiles WHERE email='issuer@example.test'`;
      // A done issuance to revoke, and a rotation that is open.
      const issued = crypto.randomUUID();
      await sql`INSERT INTO operations(id, kind, account_id, status, payload, deadline)
        VALUES(${issued}, 'issue', ${account}, 'done', '{}', now() + interval '1 hour')`;
      await sql`INSERT INTO operations(id, kind, account_id, payload, deadline)
        VALUES(${crypto.randomUUID()}, 'rotate', ${account}, '{}',
          now() + interval '1 hour')`;

      assert.equal(
        await refusal(() =>
          run(() =>
            issue(services, actor, {
              schema,
              recipient: { aid: holderRoot },
              attributes: ADDRESS_ATTRIBUTES,
            })
          )
        ),
        "rotation_open",
      );
      const revoker = await run(() => admitCredentialWork(services, issuer, "revoke"));
      assert.equal(
        await refusal(() => run(() => revoke(services, revoker, issued))),
        "rotation_open",
      );
      const [{ n }] = await sql<{ n: number }[]>`
        SELECT count(*)::int AS n FROM operations WHERE kind IN ('issue','revoke')
          AND status='open'`;
      assert.equal(n, 0, "nothing opened, nothing owed to the agent");
      const [{ owed }] = await sql<
        { owed: number }[]
      >`SELECT count(*)::int AS owed FROM deliveries`;
      assert.equal(owed, 0);

      // Once the rotation is over the revocation opens. A repeat while another rotation is open
      // answers the first, as it does without one, and opens nothing.
      await sql`DELETE FROM operations WHERE kind='rotate'`;
      const first = await run(() => revoke(services, revoker, issued));
      await sql`INSERT INTO operations(id, kind, account_id, payload, deadline)
        VALUES(${crypto.randomUUID()}, 'rotate', ${account}, '{}',
          now() + interval '1 hour')`;
      const again = await run(() => revoke(services, revoker, issued));
      assert.equal(again.operation_id, first.operation_id);
      const [{ revocations }] = await sql<{ revocations: number }[]>`
        SELECT count(*)::int AS revocations FROM deliveries`;
      assert.equal(revocations, 1);
    } finally {
      await fixture.close();
    }
  },
});
