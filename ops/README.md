# Operations

How to run diddaemon, and the checks that guard the operations files. A short start is in
[docs/self-hosting.md](../docs/self-hosting.md).

## Files

| File                      | What it is                                                                       |
| ------------------------- | -------------------------------------------------------------------------------- |
| `compose.yaml`            | One host: the app, PostgreSQL and Caddy, with memory and process limits          |
| `Caddyfile`               | The reverse proxy: TLS, headers, body limits, unbuffered mailbox streams         |
| `app.env.example`         | Every setting the code reads, with placeholders                                  |
| `stripe-setup.md`         | Optional billing                                                                 |
| `validate.sh`             | Shell syntax, action pins, `app.env.example` against the code, Compose and Caddy |
| `test-caddy.sh IMAGE`     | The Caddyfile in front of a stand-in upstream                                    |
| `test-runtime.sh IMAGE`   | The runtime image: user, read-only filesystem, roles, restart                    |
| `test-browser.sh`         | The browser suite against an isolated backend                                    |
| `test-shard.sh N M`       | One of M shares of the whole test suite; CI runs four                            |
| `create-test-database.sh` | Makes an empty `_test` database for a check                                      |
| `build-package.sh`        | Builds `@diddaemon/client` into `package/dist`                                   |
| `perf/`                   | A load harness (see its README)                                                  |

Compose exposes only Caddy on ports 80 and 443. PostgreSQL stays on an internal network.

## What runs

One `app` container, started by `deno task start`, holds the whole service: the supervisor
(`src/runtime/main.ts`, HTTP and the email loop), the billing worker and the KERI role processes:
`registry` on loopback port 8100, `agent` on 8101 and `custody` on 8102. A start whose role ports
overlap (a moved `DIDDAEMON_*_PORT`) is refused before any process starts. The registry role holds
each tenant's registrar and observer of credential registry evidence. Caddy passes `/keri/*` to the
app, which forwards `/keri/agent/{tenant}/{AID}`, `/keri/custody/{tenant}/{AID}` and
`/keri/registry/{tenant}/{registrar|observer}` unchanged. Each tenant's observer pulls its registrar
through that public HTTPS path (a CA other than a public one is named by
`DIDDAEMON_REGISTRY_SOURCE_CA`). `/readyz` waits for PostgreSQL and every role process, and turns
unready again when a report of the agent or custody role has gone unsent for two minutes: that
role's loopback `/health` then answers 503 with `reports: "unsent"` and the age in seconds
(`reports: "unreadable"` if it cannot read its own store), and its log names how many are unsent and
the oldest one's subject. The age runs from when the subject first owed the gateway a report, so a
report that keeps changing ages too. The role goes on sending them; the failed sends it logs say why
they are not taken. Caddy starts without waiting for the app to be healthy, so an unready app still
answers; `docker compose up --wait` is what fails a deploy while it is unready. All state is in two
Compose volumes: `protocol_data` at `/var/lib/diddaemon` (the vault key file `runtime-secrets.json`,
one keystore per account under `roles/agent/{tenant}/{account}` and
`roles/custody/{tenant}/{account}`, with the custody account seed beside each keystore, and each
tenant's registrar and observer keystores under `roles/registry/{tenant}/`) and `postgres_data`. The
keystores of a role belong with that role's schema (`agents`, `inbox`, `reports`), which name them,
and are backed up and restored together; the gateway's `role_agents` and `agent_authorized_at` are
derived from the roles' facts, and a role queues its agent fact again at each opening. The vault key
beside the keystores opens every keystore: back up and wipe the two volumes together. Measured
limits are in `compose.yaml`.

## Registry publication

Every issuance publishes its credential's registry to the tenant's registrar twice: before the
Grant, and once the holder's key exchange anchors the issued update. Every revocation publishes it
after its anchor (`src/kernel/README.md`, Publication). An operation waiting on the registrar reads
`step: awaitingRegistrar` on its status route, with the registrar's last answer in
`operations.last_error`:

```sql
SELECT id, kind, account_id, last_error, updated_at FROM operations
WHERE status = 'open' AND step = 'awaitingRegistrar';
```

- The first publication of an issuance fails it at its deadline, or at once on a refusal (422).
- The issued update's publication and a revocation's never fail: the credential is already issued or
  revoked. A registrar that refuses them (422, the reason in `last_error`) is re-sent every second,
  forever, until someone fixes the registrar or its evidence. Find these with the query above and
  act on the reason.
- While an issue or revoke of an account is open, the account cannot rotate (`openRotation` refuses
  it), so a publication stuck this way also blocks the account's rotation.

The registry role's `GET /health` on its loopback port lists each tenant with `observer: "pulling"`
or `"no-https-source"`, and the role logs the second at start: a tenant's observer pulls only when
the registry role's public URL is HTTPS.

## One process per role

Run exactly one `agent` role process, exactly one `custody` role process and exactly one `registry`
role process against a given database and `protocol_data` volume. Nothing at runtime enforces this
(by design): each agent or custody process runs the open items of its inbox in the accounts' agents,
and each agent opens its account's LMDB keystore under `roles/{role}/{tenant}/{account}`; the
registry process opens every tenant's registrar and observer keystores under
`roles/registry/{tenant}/`. A second process for the same role would run the same operations and
open the same keystores, which keri-ts does not support. The database no longer serializes it: the
per-operation row claim and the account-row lock are gone.

What keeps it true:

- One `app` container per deployment. Never start a second copy beside it, for example with a manual
  `docker compose run` or a scaled service.
- The supervisor starts the `agent`, `custody` and `registry` roles once each.
- A blue/green or overlapping upgrade against the same volumes is unsupported: stop the old
  container before the new one starts, as a stop-then-start restart does.

### Rebuilding a role schema

A role's report `seq` comes from a sequence in its own schema, and the gateway applies a report only
above the highest `seq` it holds for the operation. A role schema that is dropped and rebuilt while
operations are open starts its sequence below that mark: the gateway answers the new reports
`stale`, and a terminal one is dropped (the role logs `terminal report ... answered stale`). Drain
first: wait until every open operation of the role has ended and its reports are sent, then rebuild.

The supervisor creates each role's database login and private schema at every start, with a fresh
random password that only that role's environment holds. A deployment that provisions its own logins
sets `DIDDAEMON_AGENT_DATABASE_URL`, `DIDDAEMON_CUSTODY_DATABASE_URL` and
`DIDDAEMON_REGISTRY_DATABASE_URL`; a role whose setting is present is not provisioned. The
`DATABASE_URL` login needs the right to create roles (`compose.yaml`'s `POSTGRES_USER` has it).

If two processes ever ran at once, stop both, restore the two volumes together from the last backup
taken before the overlap, and start one.

Each role process listens on loopback only (`127.0.0.1`, `DIDDAEMON_AGENT_PORT`,
`DIDDAEMON_REGISTRY_PORT` and `DIDDAEMON_CUSTODY_PORT`); the app forwards `/keri/agent/*`,
`/keri/custody/*` and `/keri/registry/*` to it. The agent role's listener also serves
`POST /internal/{tenant}/{account}/verify`, the app's re-check of presented bytes on an account's
agent. Every path under `/internal/`, on the app and on each role, answers only a request signed
with a pinned service AID: the gateway and each role process hold one in
`{DIDDAEMON_DATA_DIR}/gateway/identity` and `{DIDDAEMON_DATA_DIR}/{role}/identity`. The app pins
each role's AID when it first resolves its OOBI, and a role pins the app's the same way, at
`DIDDAEMON_GATEWAY_INTERNAL_URL` (the supervisor sets it); an AID set in `DIDDAEMON_<ROLE>_AID` or
`DIDDAEMON_GATEWAY_AID` is pinned ahead of the first start. A pin is never replaced: a different AID
at a pinned slot leaves `/readyz` unready, and an operator who really replaced a role deletes its
`role_identities` row. The app now runs with `--unstable-ffi`, as the roles do, for its identity's
keystore. Never publish the role ports, or route a public URL to a role port's whole surface, rather
than its `/keri/{role}` path.

## Checks

Run `bash ops/validate.sh` for shell syntax, action pins, the environment example against the code,
the Compose configuration and the Caddyfile (parsed and formatted by the pinned Caddy image). Run
`bash ops/test-caddy.sh IMAGE` for the Caddyfile in front of a stand-in upstream (unbuffered mailbox
streams, body limits, headers). `ops/test-runtime.sh IMAGE` needs an isolated test PostgreSQL
database (`DIDDAEMON_TEST_DATABASE_URL`) and checks the actual runtime user, filesystem
restrictions, the worker and role processes, the forwarded `/keri` prefixes, readiness, restart with
the secrets intact, and peak memory and threads against the Compose limits. `ops/test-browser.sh`
runs the browser suite against an isolated backend with captured email, including issuing,
accepting, presenting, verifying and revoking.

## Optional billing activation

Billing remains disabled when all Stripe settings are absent. Partial configuration fails startup.
Set the following only in the protected application environment (`app.env`):

- `STRIPE_MODE=test` for acceptance, then `live` only after live launch authorization and checks.
- `STRIPE_SECRET_KEY`: the matching mode's server key with customer, Checkout, subscription and
  customer portal access. Never place this key in the browser build or Git.
- `STRIPE_PRICE_ID`: one recurring price for the initial plan, quantity one. The server owns this
  catalog reference; clients cannot select arbitrary prices or customers.
- `STRIPE_WEBHOOK_SECRET`: the signing secret for `/v1/billing/webhook` on the public origin.

Configure the Stripe webhook destination for `checkout.session.completed` and
`customer.subscription.created`, `customer.subscription.updated`, and
`customer.subscription.deleted`. Configure the hosted customer portal to allow payment-method
updates and cancellation for the initial product. Neither a successful redirect nor a webhook
payload grants entitlement: the worker fetches current subscription authority, and periodically
reconciles known subscriptions and unresolved Checkout sessions when notifications are missed.

Before enabling payment enforcement for customers, run actual test-mode browser acceptance: create a
plan through hosted Checkout, return to the same account, observe provider-confirmed access, open
the portal, update/cancel, and observe reconciled access. Confirm recovery, revocation and export
remain available after paid access expires. Use Stripe test payment details only. Local SQL/provider
fixtures and signed-webhook tests do not replace this acceptance boundary.

Checkout and portal URLs are short-lived bearer capabilities, encrypted with purpose-separated keys
derived from the protected vault key. Preserve that key with the normal encrypted backup. Changing
it without migration makes existing sealed links unreadable. Restoring a backup must reconcile
current provider state before trusting cached paid access.

## Boundary check

`deno task boundaries` (`ops/check-boundaries.ts`) checks the dependency rules of the hexagonal
layout over every file under `src`: core, domain and KERI runtime code import no adapter and read no
environment; adapters import the core, never each other and never the KERI runtime; no process
reaches another's schema (gateway and role code import each other's store ports and adapters never,
and SQL under `src/adapters/postgres/role` and `.../gateway` names only its own side's tables);
nothing says `shard`; there is no function table and no `as unknown as`; and each role has one
router on the operation kind. There is no allowlist: any violation fails. `tests/boundaries_test.ts`
runs every rule over a fixture that breaks it.
