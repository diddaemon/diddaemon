# Owned execution

Effection is the orchestration model. A service scope owns its listener and worker process; a
request or browser workflow owns its waiting and network resources. Pure validation, serialization,
and cryptographic transforms remain ordinary functions. Promise-based libraries are adapted at
explicit boundaries; they do not own detached background work.

Durable intent and execution lifetime solve different problems. PostgreSQL preserves accepted work
(email deliveries, billing provider intents) across a process crash. Effection scopes bound the work
currently executing, propagate cancellation, and join cleanup.

## Processes

Configuration is read once. `settings.ts` reads the environment at startup, in the two roots
(`main.ts` and `../roles/process.ts`), into values: the role ports, store URLs and pinned AIDs, the
gateway's internal URL, the KRAM windows and `PublicUrls` (the public origin and each role's public
URL, `../core/public-urls.ts`). The core, the domain and the roles take those values and read no
`Deno.env`; the core builds OOBI and agent URLs from `PublicUrls`.

`main.ts` composes the HTTP server and the email delivery loop, and owns its child processes:
`worker.ts`, which runs the billing queues when Stripe is configured, and `../roles/process.ts` once
for each KERI role: `agent`, `custody` and `registry` (LMDB stores, loopback ingress; run with
`--unstable-ffi`). Custody is one process, as the agent and the registry are: it holds about 250
open agents before its event loop lags, runs every account's enrollments and rotations from its
inbox, and a crash of it fails the parent as any child does. The HTTP app forwards `/keri/agent/*`
to the agent role and `/keri/custody/*` to custody, at the same path and with no database read; the
role listener answers 404 for an AID it does not hold. A role process holds no gateway database: its
environment has its own `DIDDAEMON_<ROLE>_DATABASE_URL` and neither `DATABASE_URL` nor another
role's, and what it needs of the gateway (its tenants, a tenant's service agents and pinned schemas,
an enrollment's root) arrives in a request or by a signed read of `/internal/`. `/readyz` waits for
every role. Each role listener serves the path of its public URL (`DIDDAEMON_<ROLE>_URL`, default
`PUBLIC_ORIGIN/keri/<role>`) and answers 404 outside it. The custody process runs a Tenancy
(`../agency/README.md`): one listener and an Agency per tenant, each Agency one CustodyAgent per
account of the tenant, each its own keystore under `roles/custody/{tenant}/{account}`, reached at
`{URL}/{tenant}/{agent AID}`, where it takes CESR POST/PUT deliveries (a browser edge delivers the
root's inception and rotation to the account's custodian there) and, at
`{URL}/{tenant}/{agent AID}/seed`, a CESR POST asking for the account seed, and nothing else. The
agent process runs a Tenancy of ServiceAgents in the same way: one per service-led account, under
`roles/agent/{tenant}/{account}`, reached at `{URL}/{tenant}/{agent AID}`, where it takes CESR
POST/PUT and OOBI reads; its workers run while it is open, it starts on a request or an operation
and stops ten minutes after its last use, never with keri-ts work in flight. Both keep only their
role key and zero the vault key once they have derived it. A deployment may route the agent role's
public URL, or custody's, straight to its port without the app. Every custody agent and ServiceAgent
runs KRAM, keri-ts's timeliness and replay protection, with one set of windows (`../keri/kram.ts`,
`SERVER_KRAM`), each overridable per deployment in milliseconds: `DIDDAEMON_KRAM_CLOCK_DRIFT_MS`
(default 300000, how far a sender's clock may be from ours), `DIDDAEMON_KRAM_SINGLE_KEY_LAG_MS`
(5000) and `DIDDAEMON_KRAM_MULTI_KEY_LAG_MS` (60000, how old a message signed by one key or by a
group may arrive), `DIDDAEMON_KRAM_EXCHANGE_LIFETIME_MS` (900000, how long an exchange an issuer or
verifier opens stays answerable) and `DIDDAEMON_KRAM_RETENTION_MS` (3600000, how long past those
KRAM keeps its records). `kramWindowsFromEnv` (`settings.ts`) reads them; a value keri-ts or the
browser wallet cannot honour stops the role. KRAM persists its windows in each agent's store: a
raised window takes effect only after the raise has elapsed there, a lowered one at once, and the
drift of an existing store never changes. The custody and agent processes also run the identity
kernel's stages (`../kernel/README.md`) over their own inboxes. A child that exits unexpectedly
fails the parent. `ownProcess` requests termination, writes a stop byte on the lifetime pipe and
closes it, escalates after a bounded grace period, and joins actual child exit. The parent stops its
worker before closing PostgreSQL and zeroing secret buffers. The worker stops cleanly on the stop
byte and treats EOF before it as loss of its parent, failing closed; the pipe keeps that order where
a signal cannot.

## Signed requests

Every protected HTTP request names its tenant in the `DIDDaemon-Tenant` header and is verified
against the current edge association of an account of that tenant, or, on the Tenancy API, against
the tenant's bound AID. The signature binds method, encoded path, raw query, exact body digest,
configured destination, resource, timestamp, content type, the tenant header, and any idempotency
header present. Operation UUIDs live in signed JSON bodies. An edge's request timestamps are
serialization metadata: there is no freshness window or replay ledger. A manager's request must be
created within five minutes of the host clock (`../../docs/http-request-signing.md`). Rate limits
count per signer (1,000,000 a minute, effectively off while performance is measured) and per tenant,
in the HTTP process (`../core/app/admission.ts`).

## Cleanup and failure boundaries

`withOwnership` tracks admitted SQL promises and child ownership. `joined` registers an effect with
that owner. Shutdown closes admission, cancels child scopes, drains started SQL and nested owners,
then releases leases. Cancelling an Effection call alone cannot cancel an arbitrary database
promise. The owner must wait for it before releasing authority.

Effection's `Task.halt()` returns a lazy future. Consume it with `yield*` or `await` to begin
cancellation. Provider teardown starts one idempotent shutdown promise synchronously. Process
shutdown and actual exit remain joined even when sending a termination signal fails.
