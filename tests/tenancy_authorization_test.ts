/**
 * Who may do what with accounts' capabilities: every Tenancy route and every credential route that
 * checks a capability, against every kind of caller, refusals included. One table drives it.
 *
 * Threat cases. A tenant's manager may now state an account's profile at enrollment, grant
 * profiles to sign-ups in advance and replace an account's capabilities, schema restriction and
 * display name later. What must stay impossible, and the rule that makes it so:
 *
 * (a) A manager grants or reads within another tenant. Every grant route names its tenant in the
 *     path; a manager whose tenant is not that one is refused 403 `not_operator`, and only the
 *     operator (the manager of `default`) names any tenant. A manager's key signing under another
 *     tenant's header fails the signature gate (401): the header's tenant binds the key.
 * (b) A compromised manager key. It can do what the manager may: enroll accounts in its own tenant
 *     with any profile the service can run, grant `issue` and `verify` there, and so issue in the
 *     tenant's name. It cannot touch another tenant (a), cannot change an account's lead (an
 *     account grant carrying `lead` is refused 400 `lead_fixed`; the lead fixes the account's
 *     group and never changes), and cannot act as the operator (registering, listing, patching or
 *     suspending tenants is refused 403 `not_operator`). Its blast radius is its own tenant; the
 *     operator re-binds the tenant to a new AID to recover.
 * (c) A self-service sign-up gains `issue` or `verify` without a signup grant, or by naming a
 *     profile in its own request body. Sign-up and its email proof take exactly `{ email, edge,
 *     operation_id }` and `{ token, edge, operation_id }`: any profile field is refused 400. The
 *     profile is resolved when the proof creates the account, from the tenant's signup grant for
 *     the email or else the default, an edge-led holder (`hold` only).
 * (d) An account changes its own capabilities through an account-signed route. The Tenancy API
 *     takes its manager's signature only: any edge-signed request to `/v1/tenants*` is refused 403
 *     `wrong_signer`, and no other route writes a profile.
 * (e) A display name imitates another participant in the directory. Rule: display names are unique
 *     among a tenant's accounts that issue or verify, compared trimmed and case-insensitively. A
 *     profile that issues or verifies with a name another such account of the tenant (any status)
 *     shows is refused 409 `display_name_taken`, wherever it is written: a manager's enrollment, a
 *     signup grant, an account grant, and the account a sign-up's proof creates. One function
 *     owns it, `checkTenantProfile` in `src/tenancy/profiles.ts`. A holder's name is not listed
 *     and not constrained. Names of other tenants do not collide: each directory is its tenant's.
 * (f) A grant names a schema the tenant did not pin. The same function refuses it 400
 *     `invalid_profile`, a schema another tenant pinned included; at issuance a schema outside the
 *     account's own restriction is refused 403 `schema_not_granted`.
 * (g) Removing `issue` stops new issuance and nothing else. Rule: new credential work (issuing,
 *     requesting a presentation, checking presented bytes) needs the capability; acting on the
 *     account's own past work (listing, revoking or reading the operations of what it issued,
 *     reading its requests and their results) needs only a ready service-led account, whose agent
 *     does it, whatever its capabilities now (`CREDENTIAL_ACCESS` in `src/core/app/credentials.ts`). So the next
 *     issuance is refused 403 `capability_required`, while revoking what it issued, the safety
 *     action, still works. An edge-led account has no agent to act and is refused all of them.
 *     Re-checks of credentials already issued are unaffected: the kernel finds a credential's
 *     issuer by structure (a service-led account of the tenant with the issuer AID), not by its
 *     capability, shown end to end in `tests/kernel_credentials_test.ts` ("a service-led account issues,
 *     requests, verifies and revokes"), whose re-check runs after this route's store removed
 *     `issue`.
 */
import { publicUrls } from "../src/core/public-urls.ts";
import { strict as assert } from "node:assert";
import { systemClock } from "../src/core/ports/clock.ts";
import { call, run } from "effection";
import { validateEdgeEvidence } from "../src/client/edge-evidence.ts";
import { EmailOutbox } from "../src/email/outbox.ts";
import type { EmailMessage } from "../src/core/ports/mailer.ts";
import { createApp } from "../src/adapters/http/app.ts";
import { signHttpRequest } from "../src/signing/http.ts";
import { validateControllerEvidence } from "../src/tenancy/evidence.ts";
import { tenantStore } from "./helpers/unit-of-work.ts";
import { useTestSchema } from "./fixtures/database.ts";
import { openFixture } from "./fixtures/lifecycle.ts";
import { initializeTestSchema } from "./fixtures/schema.ts";
import { seedAccount } from "./helpers/accounts.ts";
import { testEdge } from "./helpers/edge.ts";
import { ADDRESS, address, ADDRESS_ATTRIBUTES, membership } from "./helpers/schemas.ts";
import { PostgresDatabase } from "../src/adapters/postgres/gateway/database.ts";

const ORIGIN = "http://127.0.0.1:8000";
const TEST = { sanitizeOps: false, sanitizeResources: false };

/** The managers: the operator (manager of `default`), acme's manager, and rival's manager. */
const MANAGERS = ["operator", "manager", "rival"] as const;
/** Accounts of acme, each signing with its active edge: by lead and capabilities. */
const ACCOUNTS = ["hold", "issue", "verify", "issue+verify", "none"] as const;
const CALLERS = [...MANAGERS, ...ACCOUNTS] as const;
type Manager = typeof MANAGERS[number];
type Account = typeof ACCOUNTS[number];
type Caller = typeof CALLERS[number];

/** A refusal or an answer: its status and the body's `code`, absent for most answers. */
type Outcome = readonly [status: number, code?: string];

const WRONG_SIGNER: Outcome = [403, "wrong_signer"];
const NOT_OPERATOR: Outcome = [403, "not_operator"];
const NO_CAPABILITY: Outcome = [403, "capability_required"];

/** The acme accounts the columns sign as: lead, capabilities, display name. */
const PROFILES: Record<Account, { lead: "edge" | "service"; capabilities: string[] }> = {
  hold: { lead: "edge", capabilities: ["hold"] },
  issue: { lead: "service", capabilities: ["issue"] },
  verify: { lead: "service", capabilities: ["verify"] },
  "issue+verify": { lead: "service", capabilities: ["issue", "verify"] },
  none: { lead: "service", capabilities: [] },
};
const emailOf = (account: Account) => `${account.replace("+", "-")}@example.test`;
const nameOf = (account: Account) => `Acme ${account}`;

/** A route as a Tenancy row: the managers' outcomes; every account signer is the wrong signer. */
function tenancy(managers: Record<Manager, Outcome>): Record<Caller, Outcome> {
  return { ...managers, ...Object.fromEntries(ACCOUNTS.map((a) => [a, WRONG_SIGNER])) } as Record<
    Caller,
    Outcome
  >;
}

/**
 * A route acting on the account's own past credential work: every service-led account gets
 * `allowed`, whatever its capabilities; the edge-led holder `capability_required`; every manager
 * is the wrong signer.
 */
function owned(allowed: Outcome): Record<Caller, Outcome> {
  const accounts = ACCOUNTS.map((
    a,
  ) => [a, PROFILES[a].lead === "service" ? allowed : NO_CAPABILITY]);
  return {
    ...Object.fromEntries(MANAGERS.map((m) => [m, WRONG_SIGNER])),
    ...Object.fromEntries(accounts),
  } as Record<Caller, Outcome>;
}

/** A route every caller gets the same answer from. */
function everyone(outcome: Outcome): Record<Caller, Outcome> {
  return Object.fromEntries(CALLERS.map((c) => [c, outcome])) as Record<Caller, Outcome>;
}

/**
 * A route as a credential row: the accounts with `capability` get `allowed` (or their override),
 * the others `capability_required`; every manager is the wrong signer.
 */
function credential(
  capability: "issue" | "verify",
  allowed: Outcome,
  overrides: Partial<Record<Account, Outcome>> = {},
): Record<Caller, Outcome> {
  const accounts = ACCOUNTS.map((a) => [
    a,
    overrides[a] ?? (PROFILES[a].capabilities.includes(capability) ? allowed : NO_CAPABILITY),
  ]);
  return {
    ...Object.fromEntries(MANAGERS.map((m) => [m, WRONG_SIGNER])),
    ...Object.fromEntries(accounts),
  } as Record<Caller, Outcome>;
}

interface Row {
  name: string;
  method: "GET" | "POST" | "PUT" | "DELETE";
  /** The path, or the path a caller requests. */
  path: string | ((caller: Caller) => string);
  /** A fresh body for each request a caller makes. */
  body?: (caller: Caller) => unknown;
  expect: Record<Caller, Outcome>;
}

/** A controller AID made from a random key: its signer and its evidence. */
function controller() {
  const { signer, wire } = testEdge();
  const evidence = validateControllerEvidence(validateEdgeEvidence(wire).inceptionBase64);
  return { signer, evidence };
}

/** A fresh AID-shaped identifier: an edge's prefix. */
const aid = () => validateEdgeEvidence(testEdge().wire).aid;
const freshEdge = () => validateEdgeEvidence(testEdge().wire).inceptionBase64;
const UNPINNED = "E" + "u".repeat(43);
/** An issuer root hosted anywhere, by its AID alone. */
const ISSUER_ELSEWHERE = "E" + "w".repeat(43);

async function world() {
  return await openFixture(function* () {
    const { sql } = yield* useTestSchema("tenancy_authorization", 4);
    yield* call(() => initializeTestSchema(sql));
    const operator = controller(), manager = controller(), rival = controller();
    const spare = controller();
    const tenants = tenantStore(sql);
    yield* call(() => tenants.ensureDefault(operator.evidence));
    for (const [name, who] of [["acme", manager], ["rival", rival], ["spare", spare]] as const) {
      yield* call(() => tenants.register({ name, title: name, evidence: who.evidence }));
    }
    const schemas = tenantStore(sql);
    yield* call(() => schemas.pin("acme", "address", address));
    yield* call(() => schemas.pin("acme", "membership", membership));
    yield* call(() => schemas.pin("rival", "membership", membership));

    const emails = new EmailOutbox(new PostgresDatabase(sql), {
      key: new Uint8Array(32),
      origin: ORIGIN,
      clock: systemClock,
    });
    const app = createApp({
      clock: systemClock,
      urls: publicUrls(ORIGIN),
      db: new PostgresDatabase(sql),
      emails,
    });

    /** A ready acme account signing with an active edge, its root, and its agents. */
    const account = async (
      email: string,
      profile: { lead: "edge" | "service"; capabilities: string[] },
      { displayName, tenant = "acme", schemas }: {
        displayName?: string;
        tenant?: string;
        schemas?: string[];
      } = {},
    ) => {
      const edge = testEdge(), evidence = validateEdgeEvidence(edge.wire), root = aid();
      const id = await seedAccount(sql, {
        email,
        tenant,
        edge: evidence,
        lead: profile.lead,
        capabilities: profile.capabilities as ("hold" | "issue" | "verify")[],
        displayName,
        aid: root,
      });
      if (schemas) await sql`UPDATE accounts SET schemas=${schemas} WHERE account_id=${id}`;
      await sql`INSERT INTO operations(id,kind,account_id,status,payload,deadline)
        VALUES(${crypto.randomUUID()},'enroll',${id},'done','{}',${new Date()})`;
      const role = profile.lead === "edge" ? "custody" : "agent";
      await sql`INSERT INTO role_agents(role,account_id,agent_aid) VALUES(${role},${id},${aid()})`;
      // A service-led account's edge named its agent its mailbox, so credential work may start.
      await sql`UPDATE edge_associations SET agent_authorized_at=now() WHERE account_id=${id}`;
      return { id, root, email, signer: edge.signer, edge: evidence.aid };
    };
    const signers = {} as Record<Account, Awaited<ReturnType<typeof account>>>;
    for (const name of ACCOUNTS) {
      signers[name] = yield* call(() =>
        account(emailOf(name), PROFILES[name], {
          displayName: name === "hold" ? undefined : nameOf(name),
          // The issuer and verifier with both may use only the address schema.
          schemas: name === "issue+verify" ? [ADDRESS] : undefined,
        })
      );
    }
    const subject = yield* call(() =>
      account("subject@example.test", PROFILES.verify, { displayName: "Acme Subject" })
    );
    const rotating = yield* call(() => account("rotating@example.test", PROFILES.hold));
    yield* call(() => account("rival-holder@example.test", PROFILES.hold, { tenant: "rival" }));
    // Another tenant's participant may show an acme participant's name.
    yield* call(() =>
      account("rival-issuer@example.test", PROFILES.issue, {
        tenant: "rival",
        displayName: nameOf("issue"),
      })
    );

    /** One request as `caller`; managers sign under their own tenant, accounts under acme. */
    const send = async (
      caller: Caller | {
        signer: ReturnType<typeof testEdge>["signer"];
        resource: string;
        tenant: string;
      },
      method: Row["method"],
      path: string,
      body?: unknown,
    ) => {
      const as = typeof caller === "object"
        ? caller
        : caller === "operator"
        ? { signer: operator.signer, resource: operator.evidence.aid, tenant: "default" }
        : caller === "manager"
        ? { signer: manager.signer, resource: manager.evidence.aid, tenant: "acme" }
        : caller === "rival"
        ? { signer: rival.signer, resource: rival.evidence.aid, tenant: "rival" }
        : { signer: signers[caller].signer, resource: signers[caller].edge, tenant: "acme" };
      const request = await signHttpRequest(
        new Request(
          ORIGIN + path,
          body === undefined ? { method } : {
            method,
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          },
        ),
        { ...as, maxBodyBytes: 16384 },
      );
      const response = await run(() => app(request));
      return { status: response.status, body: await response.json() };
    };
    return {
      sql,
      emails,
      send,
      operator,
      manager,
      rival,
      spare,
      signers,
      subject,
      rotating,
    };
  });
}

/** An enrollment body for a new email and edge, with `profile`. */
function enrollment(profile: Record<string, unknown>) {
  return () => ({
    email: `new-${crypto.randomUUID()}@example.test`,
    edge: freshEdge(),
    operation_id: crypto.randomUUID(),
    ...profile,
  });
}

const PERIOD = new Date().toISOString().slice(0, 7);

/** The table: rows are routes and threat cases, columns the callers. */
function rows(fixture: Awaited<ReturnType<typeof world>>["value"]): Row[] {
  const { signers, spare } = fixture;
  const grant = (email: string) => `/v1/tenants/acme/account-grants/${email}`;
  const issue = (
    schema: string,
    attributes: unknown,
    recipient: Record<string, string> = { aid: signers.hold.root },
  ) =>
  () => ({
    schema,
    recipient,
    attributes,
  });
  const request = (schema: string) => () => ({
    schema,
    holder: signers.hold.root,
    request_id: crypto.randomUUID(),
  });
  return [
    // --- Tenancy: tenants, operator only -------------------------------------------------------
    {
      name: "(b) register a tenant (operator only)",
      method: "POST",
      path: "/v1/tenants",
      // Registered already with this AID: answered as it is.
      body: () => ({ name: "spare", title: "spare", inception: spare.evidence.inceptionBase64 }),
      expect: tenancy({ operator: [200], manager: NOT_OPERATOR, rival: NOT_OPERATOR }),
    },
    {
      name: "list tenants",
      method: "GET",
      path: "/v1/tenants",
      expect: tenancy({ operator: [200], manager: NOT_OPERATOR, rival: NOT_OPERATOR }),
    },
    {
      name: "read acme",
      method: "GET",
      path: "/v1/tenants/acme",
      expect: tenancy({ operator: [200], manager: [200], rival: NOT_OPERATOR }),
    },
    {
      name: "(b) patch or suspend acme",
      method: "POST",
      path: "/v1/tenants/acme",
      body: () => ({ title: "acme" }),
      expect: tenancy({ operator: [200], manager: NOT_OPERATOR, rival: NOT_OPERATOR }),
    },
    {
      name: "read acme's usage",
      method: "GET",
      path: `/v1/tenants/acme/usage?period=${PERIOD}`,
      expect: tenancy({ operator: [200], manager: [200], rival: NOT_OPERATOR }),
    },
    // --- Tenancy: schemas -----------------------------------------------------------------------
    {
      name: "list acme's schemas",
      method: "GET",
      path: "/v1/tenants/acme/schemas",
      expect: tenancy({ operator: [200], manager: [200], rival: NOT_OPERATOR }),
    },
    {
      name: "pin a schema in acme (pinned already: answered as it is)",
      method: "POST",
      path: "/v1/tenants/acme/schemas",
      body: () => ({ name: "address", schema: address.sed }),
      expect: tenancy({ operator: [200], manager: [200], rival: NOT_OPERATOR }),
    },
    // --- Tenancy: signup grants -----------------------------------------------------------------
    {
      name: "list acme's signup grants",
      method: "GET",
      path: "/v1/tenants/acme/signup-grants",
      expect: tenancy({ operator: [200], manager: [200], rival: NOT_OPERATOR }),
    },
    {
      name: "(b) put a signup grant to issue and verify in acme",
      method: "PUT",
      path: "/v1/tenants/acme/signup-grants/granted@example.test",
      body: () => ({ lead: "service", capabilities: ["issue", "verify"], display_name: "Granted" }),
      expect: tenancy({ operator: [200], manager: [200], rival: NOT_OPERATOR }),
    },
    {
      name: "delete a signup grant in acme",
      method: "DELETE",
      path: "/v1/tenants/acme/signup-grants/gone@example.test",
      expect: tenancy({ operator: [200], manager: [200], rival: NOT_OPERATOR }),
    },
    // --- Tenancy: enrollments and rotations, the tenant's own manager only ----------------------
    {
      name: "enroll an edge-led holder in acme",
      method: "POST",
      path: "/v1/tenants/acme/accounts",
      body: enrollment({ lead: "edge", capabilities: ["hold"] }),
      expect: tenancy({ operator: WRONG_SIGNER, manager: [202], rival: WRONG_SIGNER }),
    },
    {
      name: "(b) enroll a service-led issuer and verifier in acme",
      method: "POST",
      path: "/v1/tenants/acme/accounts",
      body: () =>
        enrollment({
          lead: "service",
          capabilities: ["issue", "verify"],
          display_name: `Enrolled ${crypto.randomUUID()}`,
        })(),
      expect: tenancy({ operator: WRONG_SIGNER, manager: [202], rival: WRONG_SIGNER }),
    },
    {
      name: "read an enrollment of acme (none by this id)",
      method: "GET",
      path: `/v1/tenants/acme/accounts/${crypto.randomUUID()}`,
      expect: tenancy({ operator: WRONG_SIGNER, manager: [404], rival: WRONG_SIGNER }),
    },
    {
      name: "rotate an account of acme",
      method: "POST",
      path: "/v1/tenants/acme/rotations",
      body: () => ({
        email: "rotating@example.test",
        edge: freshEdge(),
        operation_id: crypto.randomUUID(),
      }),
      expect: tenancy({ operator: WRONG_SIGNER, manager: [202], rival: WRONG_SIGNER }),
    },
    {
      name: "read a rotation of acme (none by this id)",
      method: "GET",
      path: `/v1/tenants/acme/rotations/${crypto.randomUUID()}`,
      expect: tenancy({ operator: WRONG_SIGNER, manager: [404], rival: WRONG_SIGNER }),
    },
    // --- Tenancy: account grants ----------------------------------------------------------------
    {
      name: "read an account grant in acme",
      method: "GET",
      path: grant(emailOf("hold")),
      expect: tenancy({ operator: [200], manager: [200], rival: NOT_OPERATOR }),
    },
    {
      name: "read the grant of an email with no account in acme",
      method: "GET",
      path: grant("nobody@example.test"),
      expect: tenancy({
        operator: [404, "no_account"],
        manager: [404, "no_account"],
        rival: NOT_OPERATOR,
      }),
    },
    {
      name: "(b) replace an account grant in acme with issue and verify",
      method: "PUT",
      path: grant("subject@example.test"),
      body: () => ({ capabilities: ["issue", "verify"], display_name: "Acme Subject" }),
      expect: tenancy({ operator: [200], manager: [200], rival: NOT_OPERATOR }),
    },
    {
      name: "(b) change an account's lead",
      method: "PUT",
      path: grant(emailOf("hold")),
      body: () => ({ lead: "service", capabilities: ["issue"], display_name: "Promoted" }),
      expect: tenancy({
        operator: [400, "lead_fixed"],
        manager: [400, "lead_fixed"],
        rival: NOT_OPERATOR,
      }),
    },
    {
      name: "a grant the lead cannot run (an edge-led issuer)",
      method: "PUT",
      path: grant(emailOf("hold")),
      body: () => ({ capabilities: ["hold", "issue"], display_name: "Holder" }),
      expect: tenancy({
        operator: [400, "invalid_profile"],
        manager: [400, "invalid_profile"],
        rival: NOT_OPERATOR,
      }),
    },
    // --- (a) another tenant ---------------------------------------------------------------------
    {
      name: "(a) read an account grant in rival",
      method: "GET",
      path: "/v1/tenants/rival/account-grants/rival-holder@example.test",
      expect: tenancy({ operator: [200], manager: NOT_OPERATOR, rival: [200] }),
    },
    {
      name: "(a) replace an account grant in rival",
      method: "PUT",
      path: "/v1/tenants/rival/account-grants/rival-holder@example.test",
      body: () => ({ capabilities: ["hold"] }),
      expect: tenancy({ operator: [200], manager: NOT_OPERATOR, rival: [200] }),
    },
    {
      name: "(a) put a signup grant in rival",
      method: "PUT",
      path: "/v1/tenants/rival/signup-grants/x@example.test",
      body: () => ({ lead: "service", capabilities: ["issue"], display_name: "Rival X" }),
      expect: tenancy({ operator: [200], manager: NOT_OPERATOR, rival: [200] }),
    },
    {
      name: "(a) list rival's signup grants",
      method: "GET",
      path: "/v1/tenants/rival/signup-grants",
      expect: tenancy({ operator: [200], manager: NOT_OPERATOR, rival: [200] }),
    },
    {
      name: "(a) enroll an account in rival",
      method: "POST",
      path: "/v1/tenants/rival/accounts",
      body: enrollment({ lead: "edge", capabilities: ["hold"] }),
      expect: tenancy({ operator: WRONG_SIGNER, manager: WRONG_SIGNER, rival: [202] }),
    },
    // --- Tenancy: recipient grants and pinned issuers --------------------------------------------
    {
      name: "list acme's recipient grants",
      method: "GET",
      path: "/v1/tenants/acme/recipient-grants",
      expect: tenancy({ operator: [200], manager: [200], rival: NOT_OPERATOR }),
    },
    {
      name: "grant an issuer lookups of acme's holders",
      method: "PUT",
      path: `/v1/tenants/acme/recipient-grants/${ISSUER_ELSEWHERE}`,
      body: () => ({}),
      expect: tenancy({ operator: [200], manager: [200], rival: NOT_OPERATOR }),
    },
    {
      name: "read a recipient grant of acme (none to this issuer)",
      method: "GET",
      path: `/v1/tenants/acme/recipient-grants/${UNPINNED}`,
      expect: tenancy({ operator: [404], manager: [404], rival: NOT_OPERATOR }),
    },
    {
      name: "delete a recipient grant of acme",
      method: "DELETE",
      path: `/v1/tenants/acme/recipient-grants/${UNPINNED}`,
      expect: tenancy({ operator: [200], manager: [200], rival: NOT_OPERATOR }),
    },
    {
      name: "a recipient grant names an issuer by its AID",
      method: "PUT",
      path: "/v1/tenants/acme/recipient-grants/not-an-aid",
      body: () => ({}),
      expect: tenancy({ operator: [400], manager: [400], rival: NOT_OPERATOR }),
    },
    {
      name: "list acme's pinned issuers",
      method: "GET",
      path: "/v1/tenants/acme/issuers",
      expect: tenancy({ operator: [200], manager: [200], rival: NOT_OPERATOR }),
    },
    {
      name: "pin an issuer in acme",
      method: "PUT",
      path: `/v1/tenants/acme/issuers/${ISSUER_ELSEWHERE}`,
      body: () => ({
        name: "Elsewhere",
        oobi: `https://elsewhere.example/oobi/${ISSUER_ELSEWHERE}`,
      }),
      expect: tenancy({ operator: [200], manager: [200], rival: NOT_OPERATOR }),
    },
    {
      name: "pin an issuer by an OOBI of another AID",
      method: "PUT",
      path: `/v1/tenants/acme/issuers/${ISSUER_ELSEWHERE}`,
      body: () => ({ name: "Elsewhere", oobi: `https://elsewhere.example/oobi/${UNPINNED}` }),
      expect: tenancy({
        operator: [400, "invalid_oobi"],
        manager: [400, "invalid_oobi"],
        rival: NOT_OPERATOR,
      }),
    },
    {
      name: "read a pinned issuer of acme (none by this AID)",
      method: "GET",
      path: `/v1/tenants/acme/issuers/${UNPINNED}`,
      expect: tenancy({ operator: [404], manager: [404], rival: NOT_OPERATOR }),
    },
    {
      name: "unpin an issuer in acme",
      method: "DELETE",
      path: `/v1/tenants/acme/issuers/${UNPINNED}`,
      expect: tenancy({ operator: [200], manager: [200], rival: NOT_OPERATOR }),
    },
    {
      name: "(a) grant an issuer lookups of rival's holders",
      method: "PUT",
      path: `/v1/tenants/rival/recipient-grants/${ISSUER_ELSEWHERE}`,
      body: () => ({}),
      expect: tenancy({ operator: [200], manager: NOT_OPERATOR, rival: [200] }),
    },
    {
      name: "(a) pin an issuer in rival",
      method: "PUT",
      path: `/v1/tenants/rival/issuers/${ISSUER_ELSEWHERE}`,
      body: () => ({
        name: "Elsewhere",
        oobi: `https://elsewhere.example/oobi/${ISSUER_ELSEWHERE}`,
      }),
      expect: tenancy({ operator: [200], manager: NOT_OPERATOR, rival: [200] }),
    },
    // --- (d) an account's own grant -------------------------------------------------------------
    {
      name: "(d) an account replaces its own grant (managers: the subject's)",
      method: "PUT",
      path: (caller) =>
        grant(
          (ACCOUNTS as readonly string[]).includes(caller)
            ? emailOf(caller as Account)
            : "subject@example.test",
        ),
      body: (caller) => ({
        capabilities: ["issue", "verify"],
        display_name: (ACCOUNTS as readonly string[]).includes(caller)
          ? `Self ${caller}`
          : "Acme Subject",
      }),
      expect: tenancy({ operator: [200], manager: [200], rival: NOT_OPERATOR }),
    },
    {
      name: "(d) an account writes a signup grant for itself",
      method: "PUT",
      path: (caller) =>
        `/v1/tenants/acme/signup-grants/${
          (ACCOUNTS as readonly string[]).includes(caller)
            ? emailOf(caller as Account)
            : "self@example.test"
        }`,
      body: () => ({ lead: "service", capabilities: ["issue"], display_name: "Self Grant" }),
      expect: tenancy({ operator: [200], manager: [200], rival: NOT_OPERATOR }),
    },
    // --- (e) display names ----------------------------------------------------------------------
    {
      name: "(e) a signup grant imitating a participant's name",
      method: "PUT",
      path: "/v1/tenants/acme/signup-grants/imitator@example.test",
      body: () => ({ lead: "service", capabilities: ["verify"], display_name: " ACME ISSUE " }),
      expect: tenancy({
        operator: [409, "display_name_taken"],
        manager: [409, "display_name_taken"],
        rival: NOT_OPERATOR,
      }),
    },
    {
      name: "(e) an account grant imitating a participant's name",
      method: "PUT",
      path: grant("subject@example.test"),
      body: () => ({ capabilities: ["verify"], display_name: "acme verify" }),
      expect: tenancy({
        operator: [409, "display_name_taken"],
        manager: [409, "display_name_taken"],
        rival: NOT_OPERATOR,
      }),
    },
    {
      name: "(e) an enrollment imitating a participant's name",
      method: "POST",
      path: "/v1/tenants/acme/accounts",
      body: enrollment({ lead: "service", capabilities: ["issue"], display_name: "Acme Issue" }),
      expect: tenancy({
        operator: WRONG_SIGNER,
        manager: [409, "display_name_taken"],
        rival: WRONG_SIGNER,
      }),
    },
    {
      name: "(e) a holder's grant may repeat a participant's name",
      method: "PUT",
      path: "/v1/tenants/acme/signup-grants/namesake@example.test",
      body: () => ({ lead: "edge", capabilities: ["hold"], display_name: "Acme Issue" }),
      expect: tenancy({ operator: [200], manager: [200], rival: NOT_OPERATOR }),
    },
    // --- (f) schemas ----------------------------------------------------------------------------
    {
      name: "(f) a signup grant naming a schema acme did not pin",
      method: "PUT",
      path: "/v1/tenants/acme/signup-grants/unpinned@example.test",
      body: () => ({
        lead: "service",
        capabilities: ["issue"],
        display_name: "Unpinned",
        schemas: [UNPINNED],
      }),
      expect: tenancy({
        operator: [400, "invalid_profile"],
        manager: [400, "invalid_profile"],
        rival: NOT_OPERATOR,
      }),
    },
    {
      name: "(f) an account grant naming a schema acme did not pin",
      method: "PUT",
      path: grant("subject@example.test"),
      body: () => ({ capabilities: ["verify"], display_name: "Acme Subject", schemas: [UNPINNED] }),
      expect: tenancy({
        operator: [400, "invalid_profile"],
        manager: [400, "invalid_profile"],
        rival: NOT_OPERATOR,
      }),
    },
    {
      name: "(f) an enrollment naming a schema acme did not pin",
      method: "POST",
      path: "/v1/tenants/acme/accounts",
      body: enrollment({
        lead: "service",
        capabilities: ["verify"],
        display_name: `Unpinned ${crypto.randomUUID()}`,
        schemas: [UNPINNED],
      }),
      expect: tenancy({
        operator: WRONG_SIGNER,
        manager: [400, "invalid_profile"],
        rival: WRONG_SIGNER,
      }),
    },
    // --- The directory: public ------------------------------------------------------------------
    {
      name: "read acme's directory (unsigned route; signed too)",
      method: "GET",
      path: "/v1/tenants/acme/directory",
      expect: everyone([200]),
    },
    // --- Credentials: issuer --------------------------------------------------------------------
    {
      name: "issue to a holder",
      method: "POST",
      path: "/v1/issuer/credentials",
      body: issue(ADDRESS, ADDRESS_ATTRIBUTES),
      expect: credential("issue", [202]),
    },
    {
      name: "list its issued credentials (owner)",
      method: "GET",
      path: "/v1/issuer/credentials",
      expect: owned([200]),
    },
    {
      name: "revoke its credential (owner; none by this id)",
      method: "POST",
      path: `/v1/issuer/credentials/${crypto.randomUUID()}/revoke`,
      body: () => ({}),
      expect: owned([404]),
    },
    {
      name: "read its credential operation (owner; none by this id)",
      method: "GET",
      path: `/v1/credential-operations/${crypto.randomUUID()}`,
      expect: owned([404]),
    },
    {
      name: "recipient lookup: a ready holder by root AID",
      method: "POST",
      path: "/v1/issuer/credentials",
      body: issue(ADDRESS, ADDRESS_ATTRIBUTES, { aid: signers.hold.root }),
      expect: credential("issue", [202]),
    },
    {
      name: "recipient by email: email only discovers, it names no recipient",
      method: "POST",
      path: "/v1/issuer/credentials",
      body: issue(ADDRESS, ADDRESS_ATTRIBUTES, { email: emailOf("hold") }),
      expect: credential("issue", [400]),
    },
    {
      name: "discovery: a ready holder of the caller's tenant",
      method: "POST",
      path: "/v1/issuer/recipients/discover",
      body: () => ({ email: emailOf("hold") }),
      expect: credential("issue", [200]),
    },
    {
      name: "discovery: an account that does not hold",
      method: "POST",
      path: "/v1/issuer/recipients/discover",
      body: () => ({ email: emailOf("verify") }),
      expect: credential("issue", [404, "no_holder"]),
    },
    {
      name: "(a) discovery: another tenant's holder",
      method: "POST",
      path: "/v1/issuer/recipients/discover",
      body: () => ({ email: "rival-holder@example.test" }),
      expect: credential("issue", [404, "no_holder"]),
    },
    {
      name: "(a) discovery: another tenant's holder in a tenant that granted nothing",
      method: "POST",
      path: "/v1/issuer/recipients/discover",
      body: () => ({ tenant: "rival", email: "rival-holder@example.test" }),
      expect: credential("issue", [404, "no_holder"]),
    },
    {
      name: "(f) issue a schema outside the account's restriction",
      method: "POST",
      path: "/v1/issuer/credentials",
      body: issue(membership.said!, { memberName: "Alex" }),
      expect: credential("issue", [202], { "issue+verify": [403, "schema_not_granted"] }),
    },
    {
      name: "(f) issue a schema acme did not pin",
      method: "POST",
      path: "/v1/issuer/credentials",
      body: issue(UNPINNED, ADDRESS_ATTRIBUTES),
      expect: credential("issue", [400]),
    },
    // --- Credentials: verifier ------------------------------------------------------------------
    {
      name: "request a presentation from a holder",
      method: "POST",
      path: "/v1/verifier/requests",
      body: request(ADDRESS),
      expect: credential("verify", [202]),
    },
    {
      name: "(f) request a schema outside the account's restriction",
      method: "POST",
      path: "/v1/verifier/requests",
      body: request(membership.said!),
      expect: credential("verify", [202], { "issue+verify": [403, "schema_not_granted"] }),
    },
    {
      name: "read its presentation request (owner; none by this id)",
      method: "GET",
      path: "/v1/verifier/requests/none",
      expect: owned([404]),
    },
    {
      name: "verify presented bytes (malformed: refused after the capability check)",
      method: "POST",
      path: "/v1/verifier/verify",
      body: () => ({ presented: "!" }),
      expect: credential("verify", [400]),
    },
  ];
}

const label = ([status, code]: Outcome) => code ? `${status} ${code}` : `${status}`;

Deno.test({
  ...TEST,
  name: "every Tenancy and capability-checked credential route, against every caller",
  fn: async (t) => {
    const fixture = await world();
    try {
      const { send } = fixture.value;
      const table = rows(fixture.value);
      const report: string[] = [`| route | ${CALLERS.join(" | ")} |`];
      for (const row of table) {
        await t.step(row.name, async () => {
          const cells: string[] = [];
          for (const caller of CALLERS) {
            const path = typeof row.path === "function" ? row.path(caller) : row.path;
            const answer = await send(caller, row.method, path, row.body?.(caller));
            const [status, code] = row.expect[caller];
            assert.deepEqual(
              [answer.status, answer.body.code],
              [status, code],
              `${row.name} as ${caller}: ${JSON.stringify(answer.body)}`,
            );
            cells.push(label(row.expect[caller]));
          }
          report.push(`| ${row.name} | ${cells.join(" | ")} |`);
        });
      }
      console.log(report.join("\n"));
    } finally {
      fixture.value.emails.close();
      await fixture.close();
    }
  },
});

Deno.test({
  ...TEST,
  name:
    "threat cases outside the matrix: a borrowed header, a self-service profile, removing issue",
  fn: async (t) => {
    const fixture = await world();
    try {
      const { send, sql, manager, signers, emails } = fixture.value;

      await t.step("(a) a manager's key under another tenant's header fails the gate", async () => {
        for (const tenant of ["rival", "default"]) {
          const answer = await send(
            { signer: manager.signer, resource: manager.evidence.aid, tenant },
            "GET",
            `/v1/tenants/${tenant}/signup-grants`,
          );
          assert.equal(answer.status, 401, tenant);
        }
      });

      await t.step("(c) a sign-up names no profile and gets the default", async () => {
        const edge = testEdge(), evidence = validateEdgeEvidence(edge.wire);
        const as = { signer: edge.signer, resource: evidence.aid, tenant: "acme" };
        const email = "self@example.test", operation_id = crypto.randomUUID();
        const signup = { email, edge: evidence.inceptionBase64, operation_id };
        for (
          const extra of [
            { lead: "service" },
            { capabilities: ["issue"] },
            { display_name: "Self Issuer" },
            { schemas: null },
          ]
        ) {
          const refused = await send(as, "POST", "/v1/auth/signup", { ...signup, ...extra });
          assert.equal(refused.status, 400, JSON.stringify(extra));
        }
        assert.equal((await send(as, "POST", "/v1/auth/signup", signup)).status, 202);
        let delivered: EmailMessage | undefined;
        await run(() =>
          emails.processOne({
            *send(message) {
              delivered = message;
              yield* [];
            },
          })
        );
        const token = new URL(delivered!.url).searchParams.get("token")!;
        const proof = { token, edge: evidence.inceptionBase64, operation_id };
        const named = await send(as, "POST", "/v1/auth/verify-email", {
          ...proof,
          capabilities: ["issue"],
        });
        assert.equal(named.status, 400);
        assert.equal((await send(as, "POST", "/v1/auth/verify-email", proof)).status, 202);
        const [account] = await sql`SELECT a.lead, a.capabilities, a.schemas, p.display_name
          FROM accounts a JOIN profiles p USING(account_id)
          WHERE p.tenant='acme' AND p.email=${email}`;
        assert.deepEqual({ ...account }, {
          lead: "edge",
          capabilities: ["hold"],
          schemas: null,
          display_name: null,
        });
      });

      await t.step(
        "(e) a sign-up whose grant imitates a participant creates no account",
        async () => {
          // A grant written before the participant took the name; the proof checks it again.
          await sql`INSERT INTO signup_grants(tenant,email,lead,capabilities,display_name)
          VALUES('acme','late@example.test','service','{verify}','ACME VERIFY')`;
          const edge = testEdge(), evidence = validateEdgeEvidence(edge.wire);
          const as = { signer: edge.signer, resource: evidence.aid, tenant: "acme" };
          const operation_id = crypto.randomUUID();
          const signup = {
            email: "late@example.test",
            edge: evidence.inceptionBase64,
            operation_id,
          };
          assert.equal((await send(as, "POST", "/v1/auth/signup", signup)).status, 202);
          let delivered: EmailMessage | undefined;
          await run(() =>
            emails.processOne({
              *send(message) {
                delivered = message;
                yield* [];
              },
            })
          );
          const token = new URL(delivered!.url).searchParams.get("token")!;
          const proof = await send(as, "POST", "/v1/auth/verify-email", {
            token,
            edge: evidence.inceptionBase64,
            operation_id,
          });
          assert.deepEqual([proof.status, proof.body.code], [409, "display_name_taken"]);
          assert.equal(
            (await sql`SELECT 1 FROM profiles WHERE email='late@example.test'`).length,
            0,
          );
        },
      );

      await t.step(
        "(h) discovery into another tenant needs its grant and refuses as an unknown email " +
          "does; issuing to the OOBI it found needs no grant",
        async () => {
          // The issuer and verifier ("issue" is (g)'s, whose issuances it lists).
          const ISSUER = "issue+verify";
          const discover = (by: Record<string, string>, as: Caller = ISSUER) =>
            send(as, "POST", "/v1/issuer/recipients/discover", by);
          const issueTo = (recipient: Record<string, string>) =>
            send(ISSUER, "POST", "/v1/issuer/credentials", {
              schema: ADDRESS,
              recipient,
              attributes: ADDRESS_ATTRIBUTES,
            });
          const holder = { tenant: "rival", email: "rival-holder@example.test" };
          const unknown = { tenant: "rival", email: "nobody@example.test" };
          const noTenant = { tenant: "nowhere", email: "rival-holder@example.test" };
          const ungranted = await discover(holder);
          assert.equal(ungranted.status, 404);
          for (const other of [unknown, noTenant]) {
            const refused = await discover(other);
            assert.deepEqual([refused.status, refused.body], [404, ungranted.body]);
          }
          const grantPath = `/v1/tenants/rival/recipient-grants/${signers[ISSUER].root}`;
          const granted = await send("rival", "PUT", grantPath, {});
          assert.equal(granted.status, 200, JSON.stringify(granted.body));
          assert.equal(granted.body.issuer_aid, signers[ISSUER].root);
          const listed = await send("rival", "GET", "/v1/tenants/rival/recipient-grants");
          assert.ok(
            listed.body.grants.some((g: { issuer_aid: string }) =>
              g.issuer_aid === signers[ISSUER].root
            ),
          );
          const found = await discover(holder);
          assert.equal(found.status, 200, JSON.stringify(found.body));
          assert.match(found.body.oobi, new RegExp(`/oobi/${found.body.aid}/mailbox/`));
          // Another issuer of acme was not granted.
          const other = await discover(holder, "issue");
          assert.deepEqual([other.status, other.body], [404, ungranted.body]);
          // Granted, an unknown email still answers the same.
          assert.deepEqual((await discover(unknown)).body, ungranted.body);
          const removed = await send("rival", "DELETE", grantPath);
          assert.deepEqual(removed.body, { issuer_aid: signers[ISSUER].root, deleted: true });
          assert.deepEqual((await discover(holder)).body, ungranted.body);
          // The OOBI is enough to issue: no grant, and nothing pinned by the holder's tenant.
          const issued = await issueTo({ oobi: found.body.oobi });
          assert.equal(issued.status, 202, JSON.stringify(issued.body));
          assert.equal(issued.body.credential.holder, found.body.aid);
          // Discoveries into rival are limited, granted or not; the limit names no email.
          let limited;
          for (let i = 0; i < 70 && !limited; i++) {
            const answer = await discover(i % 2 ? holder : unknown);
            if (answer.status === 429) limited = answer;
            else assert.equal(answer.status, 404);
          }
          assert.equal(limited?.body.code, "rate_limited");
          // The issuer's own tenant is not limited by it.
          const own = await discover({ email: emailOf("hold") });
          assert.equal(own.status, 200, JSON.stringify(own.body));
          assert.equal((await issueTo({ oobi: own.body.oobi })).status, 202);
        },
      );

      await t.step(
        "(g) removing issue stops new issuance, not revoking what was issued",
        async () => {
          const issue = () =>
            send("issue", "POST", "/v1/issuer/credentials", {
              schema: ADDRESS,
              recipient: { aid: signers.hold.root },
              attributes: ADDRESS_ATTRIBUTES,
            });
          const issued = await issue();
          assert.equal(issued.status, 202, JSON.stringify(issued.body));
          const removed = await send(
            "manager",
            "PUT",
            `/v1/tenants/acme/account-grants/${emailOf("issue")}`,
            { capabilities: [], display_name: nameOf("issue") },
          );
          assert.deepEqual(removed.body, {
            email: emailOf("issue"),
            lead: "service",
            capabilities: [],
            schemas: null,
            display_name: nameOf("issue"),
          });
          const refused = await issue();
          assert.deepEqual([refused.status, refused.body.code], [403, "capability_required"]);
          assert.equal(refused.body.message, "This account does not have the issue capability.");
          // The agent issued it meanwhile (no agent runs here: its result is written as it would).
          const id = issued.body.operation_id;
          await sql`UPDATE operations SET status='done',
          outcome=${sql.json({ credential: "E" + "c".repeat(43), registry: "E" + "r".repeat(43) })}
          WHERE id=${id}`;
          // What it issued is still its own: listed, read, and revoked.
          const listed = await send("issue", "GET", "/v1/issuer/credentials");
          assert.equal(listed.status, 200, JSON.stringify(listed.body));
          assert.deepEqual(
            listed.body.credentials.map((c: { operation_id: string; state: string }) => [
              c.operation_id,
              c.state,
            ]),
            [[id, "issued"]],
          );
          const read = await send("issue", "GET", `/v1/credential-operations/${id}`);
          assert.deepEqual([read.status, read.body.state], [200, "issued"]);
          const revoked = await send("issue", "POST", `/v1/issuer/credentials/${id}/revoke`, {});
          assert.equal(revoked.status, 202, JSON.stringify(revoked.body));
          assert.equal(revoked.body.credential_operation, id);
          // Not a participant any more: the directory lists accounts that issue or verify.
          const directory = await send("manager", "GET", "/v1/tenants/acme/directory");
          assert.ok(
            !directory.body.participants.some((p: { aid: string }) => p.aid === signers.issue.root),
          );
        },
      );
    } finally {
      fixture.value.emails.close();
      await fixture.close();
    }
  },
});
