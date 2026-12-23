# Reading the diddaemon tests

Read these in order:

1. `edge_derivation_test.ts` and `http_signing_test.ts`: the client edge derivation, its frozen
   fixture vectors, and signed HTTP request verification.
2. `registration_test.ts`, `email_outbox_test.ts` and `http_app_test.ts`: the signup email proof,
   the durable outbox and the routed application.
3. `billing_*_test.ts` and `http_billing_test.ts`: durable Stripe flows against real PostgreSQL.
4. `runtime_process_test.ts`, `runtime_worker_shutdown_test.ts`, `http_server_test.ts` and
   `sql_effects_ownership_test.ts`: process and effect ownership.

5. `kernel_enroll_stages_test.ts`: enrollment as stages with the gateway, the agent role and custody
   each on a database of its own: both leads enroll, each role killed at each boundary of its stages
   completes with one root, a request delivered again is one inbox item, no Unit of Work of a role
   is open when it sends to the other, a proposal no inbox item asks for is not acted on and one
   that is not the agent's own inception fails the enrollment, and the pairing and sign-up reads
   answer from the gateway's rows with both roles down.
6. `kernel_members_test.ts`, `kernel_operations_test.ts`, `kernel_enrollment_test.ts`,
   `kernel_credentials_test.ts` and `kernel_rejoin_test.ts`: the new identity kernel's member list,
   a failing ceremony step contained and retried until its deadline, enrollment end to end through
   the roles, the app and a device standing in for the browser (`helpers/kernel.ts`) that authors
   its root's inception, an idle CustodyAgent reopened, deliveries to custody that are not the
   expected inception, the enrollment deadline, and a service-led account's credential lane: issue,
   request and present with the holder answering the Unblind, re-check, revoke, and present again;
   and a second wallet store of the same edge-led account that re-joins the root and accepts a new
   credential after the first store accepted one. `kernel_refill_test.ts` also wipes a device that
   shared a credential before and after its revocation, and checks the new store lists both requests
   as answered (not open) after the refill, refuses to answer them again, and that a refill pushes a
   thread custody lost; `refill_threads_test.ts` is the pure per-message thread comparison and the
   pull and push plan. `kernel_rotation_test.ts` rotates an edge-led and a service-led account's
   root to a new edge (the lead authors, custody countersigns last) with the CustodyAgent closed
   between steps, and covers crashed steps re-run, an abandoned rotation, events that are not the
   expected one, and credential work waiting for a rotation. `kernel_flows_test.ts` runs the
   credential operations as Agent flows across agent restarts (after the registry anchor with the
   holder unreachable, after the Grant, and a request waiting on its holder) and checks that no
   second anchor, Grant or Apply is authored; a holder OOBI that never resolves failing at its
   deadline on the role's test Clock; an issuance opened before the holder's root names its mailbox
   waiting for that route and completing, and one whose holder never names it failing at its
   deadline with that reason; and `verify` as the agent's read outside the forwarded prefix.
   `kernel_round_approval_test.ts` checks that a round is approved for the Grant a member consented
   to through diddaemon and for no other, on the holder's and the issuer's side
   (`round_approval_test.ts` is the policy alone). `kernel_seed_test.ts` releases the account seed
   for both leads to the root's edge alone, before and after a rotation, and checks the reply opens
   only with the edge's key. `device_store_test.ts` covers what the client library keeps on the
   device. `account_lead_test.ts` pins what an account's lead decides (members, key order, relay,
   step chains), `signup_grants_test.ts` the signup grants and the `DIDDAEMON_SIGNUP_GRANTS`
   setting, and `tenancy_authorization_test.ts` who may do what with accounts' capabilities: the
   threat cases of a manager's grants and a table of every Tenancy and credential route against
   every kind of caller, refusals included.

`browser/iam-demo.spec.ts` signs an edge-led account up in Chromium through the browser wallet
against the real backend, follows enrollment to the account page, checks that the browser delivered
the root's inception and that custody's copy carries the edge's signature at index 0 and no other,
and signs in again after a reload. `browser/wallet-demo.spec.ts` signs up an issuer and a verifier
(service-led accounts that `DIDDAEMON_SIGNUP_GRANTS` in `ops/test-browser.sh` grants `issue` and
`verify`) and a holder, issues the holder a credential, accepts it in the wallet, shares it on the
verifier's request, and re-checks it before and after a revocation, under the app's `script-src` (no
`'unsafe-eval'`). `browser/reconstitution.spec.ts` wipes a holder's browser after it accepted a
credential, signs in again, and presents the credential from the wallet refilled from custody
(`reconcile` in `src/client/session.ts`).

`ports/` holds one contract module per persistence port (`*.contract.ts`), each taking a factory for
a fresh `Database`; `ports/postgres_test.ts` runs every contract on PostgreSQL and
`ports/memory_test.ts` on the single-writer memory engine in `support/memory/` (test-only, never
shipped), with `onContention: "throw"` so a second writer fails instead of waiting. Billing, the
outbox and the query ports run their contracts on PostgreSQL only. Races in a contract are ordered
with barriers the test holds, never with sleeps.

## Setup, scenario, cleanup

Resource-heavy Deno cases use `@std/testing/bdd`. `beforeEach` acquires a fresh environment;
`afterEach` awaits its release. Each independently configured case has its own hooks. Pure
calculations and tests whose subject is resource acquisition or cancellation can keep `Deno.test`:
adding a second owner would obscure what they prove.

```text
beforeEach → openFixture → acquire resources → publish fixture values
                                               ↓
                                      actions and assertions
                                               ↓
afterEach  → close        → stop children → await resource cleanup
```

`fixtures/lifecycle.ts` keeps one Effection 3 operation alive across the hooks. `value` contains the
ready environment. `run` executes a generator within that environment. `close` ends the owner, joins
its children, and reports background or cleanup failures. Fixture setup failure closes everything
acquired so far before rejecting. The lifecycle tests demonstrate these guarantees, including
reverse cleanup order and a failing finalizer.

Acquire dependencies first: directory/database, then custodian secrets, then servers/workers.
Effection releases children in reverse acquisition order. Retain explicit process joins and SQL
drains where an underlying promise or OS process can outlive cancellation. A stopped JavaScript
caller is not proof that external work ended.

## What belongs where

| Location                        | Responsibility                                                                                    |
| ------------------------------- | ------------------------------------------------------------------------------------------------- |
| Hooks and environment fixture   | Temporary storage, migrations, synthetic secrets, initial service composition                     |
| Test body                       | Inputs, protocol transitions, failure injection, explicit restart/reconnect, important assertions |
| Small helper                    | One request, one wire encoding, one observation, or one bounded wait                              |
| Local cleanup inside a scenario | End a lifetime whose closure is itself under test                                                 |

Database fixtures use a unique schema for in-process clients and a unique database when real
subprocesses receive a connection URL. `connect` preserves caller-specific timeouts, callbacks and
application names while retaining schema isolation. Read-only observers remain separate from
writers. Migration tests execute their subject migrations in the body; ordinary schema preparation
belongs in setup.

## Other runners

Browser fixtures retain Playwright hooks and its per-test page/context ownership. Shared in-memory
bundles and HTTP listeners use `browser/fixture-server.ts`; mutable transport counters are reset for
each case. The browser launcher `ops/test-browser.sh` requires an empty database.

Diddaemon's own Python operations tests retain `unittest` and context managers. Shell harnesses
retain exit traps and explicit joins.

## Running

Run the `deno task test:*` groups with their permissions. SQL gates require
`DIDDAEMON_TEST_DATABASE_URL` naming a disposable `_test` database; fixtures create and drop their
own databases from it. Keep sanitizers, actual processes and deadlines.

## Local dependency and native-store setup

Use the locked dependency installation: `deno install --frozen`. keri-ts brings its LMDB addon
prebuilt (`@keri-ts/lmdb-js`, data format version 1); nothing compiles. Do not replace the
dependency tree while tests are running. `npm run check:browser` checks the browser harness
separately from Deno.

`report_pool_test.ts` runs a role's report stage on a real connection pool: a pass that is waiting
for a connection when the pool's connection closes still gets one and sends its report. A report
that stays unsent, whatever held it, is what `reports_test.ts` turns into a 503 on the role's
health.
