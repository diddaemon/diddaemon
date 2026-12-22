# diddaemon

Account service for client-controlled KERI edges. Its identity kernel (`src/kernel`, see its
[README](src/kernel/README.md)) creates account roots and runs service-led accounts' credential work
as durable intents on the keri-ts 2.2.11 library workflows (`keri-ts`, `@keri-ts/hosting`,
`@keri-ts/wallet`), which are pinned here.

## What the service does today

- **Signed edge requests.** The browser derives an edge key from the password and canonical email
  with a versioned Argon2id profile, then signs every request with it. Passwords and derivation
  inputs stay in client memory. The edge is a non-transferable key. The wallet never stores the key,
  and each session derives it again and holds it in memory while it is open. By default the client
  library does keep the stretched salt the key is derived from, unencrypted, in the browser's
  `localStorage`, so that a reload needs no password. Anyone who can read that salt can derive the
  edge key (see [SECURITY.md](SECURITY.md)). See the
  [derivation flow](docs/client-edge-key-derivation.md) and the
  [request signing format](docs/http-request-signing.md). Requests are bound to method, path, query,
  exact body and the configured `PUBLIC_ORIGIN`. There are no sessions or cookies.
- **Signup email proof.** `POST /v1/auth/signup` stores an expiring proof for one canonical email,
  one validated edge inception and one operation id, and queues an encrypted email through the
  durable outbox. `POST /v1/auth/verify-email` checks the emailed token against the same edge and
  operation. Verification creates the account: custody names its root, and the root's lead authors
  the inception and delivers it to the custodian (an edge-led account's browser,
  `completeEnrollment` in `src/client/session.ts`; a service-led account's agent). The account's
  profile, its lead and what it may do with credentials, is resolved when the proof creates it: from
  the tenant's signup grant for the email, else the default (an edge-led holder).
- **Billing.** Optional Stripe checkout, portal, verified webhooks and provider reconciliation.
  Billing stays disabled until its complete configuration is present.
- **Rate limits, secrets and process ownership.** The supervisor in `src/runtime/main.ts` owns the
  HTTP listener, the email loop and the billing worker process.

The browser client (`src/client/session.ts`, used by the web UI in `web/`) keeps a keri-ts web
wallet in IndexedDB whose edge identifier signs with the password-derived key, held only while a
session is open; signing up ends with the account root a group the wallet's edge is a signing member
of. The wallet's keystore opens with the account seed, which custody generates, holds and releases
only to the root's current edge; the client library keeps that seed and the edge secret on the
device so a reload needs no password ([integration](docs/integration.md), section 2).
`tests/browser/iam-demo.spec.ts` is its acceptance spec. `src/client/credentials.ts` adds
credentials: the wallet of an account that holds accepts the credentials issuers send and answers a
verifier's request (Apply, Offer, Agree, Grant), and the issuer and verifier calls of a service-led
account wrap the signed routes. A tenant's participants (its accounts that issue or verify) and the
schemas are listed at `GET /v1/tenants/{tenant}/directory`; a relying party's server manages its
tenant, and what each account may do, through the Tenancy API ([integration](docs/integration.md),
section 10). `tests/browser/wallet-demo.spec.ts` is the credential lane's acceptance spec: an
issuer, a verifier and a holder in three browser contexts.

## Security

Read [SECURITY.md](SECURITY.md) before you run this for real people. It lists what is known to be
weak, and how to report a vulnerability.

## Self-hosting

[docs/self-hosting.md](docs/self-hosting.md) runs diddaemon on one host with Docker Compose.

## Integrating

[docs/integration.md](docs/integration.md) is the interface for a web application on another origin:
the client library, signed HTTP API, configuration, CSP needs, the limits of this build and failure
behavior.

## Fresh state

`migrations/001_baseline.sql` initializes an empty PostgreSQL database. There is no migration path
from earlier builds.

## Development

Deno 2.9.10 and the dependencies are pinned in the manifests and locks.

```sh
deno task check
deno task test
deno task lint
deno task fmt:check
npm run build:web
```

SQL tests need `DIDDAEMON_TEST_DATABASE_URL` naming an isolated database that ends in `_test`; run
them with `deno task test:storage`, `deno task test:runtime-worker` or `deno task test:all`. Browser
acceptance runs the real HTTP service with loopback-only email capture through
`ops/test-browser.sh`. See [the test guide](tests/README.md).

`deno task start` requires `DATABASE_URL`, `PUBLIC_ORIGIN`, `DIDDAEMON_DATA_DIR`,
`DIDDAEMON_SECRET_FILE` and a domain-restricted `RESEND_API_KEY`. Fresh secret initialization is
explicit through `DIDDAEMON_INITIALIZE_SECRETS=1`. `PUBLIC_ORIGIN` is the trusted external signed
destination; forwarded headers cannot override it. See [operations](ops/README.md).

## Client package

The browser client, request signing and the Tenancy API caller are published as
[`@diddaemon/client`](package/README.md).

## License

Licensed under the [Apache License, Version 2.0](LICENSE).
