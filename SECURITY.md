# Security

diddaemon holds keys for other people. Read this before you run it for real users.

## Status

- Custody and recovery have had no independent security review. The design and the code have been
  read only by the people who wrote them. Do not treat the custody of keys, the account seed or the
  recovery flow as audited.
- The known weaknesses below are open. They will be fixed later. Some will change how the client and
  the server behave.

## Report a vulnerability

Report it privately with GitHub private vulnerability reporting: open the Security tab of this
repository and choose "Report a vulnerability".

Do not open a public issue or pull request that describes a vulnerability. If you cannot use private
vulnerability reporting, open a public issue that says only that you have a security report and want
a private channel. Put no details in it.

## Intended behavior: open receipt and fetching of supplied OOBIs

Two properties of diddaemon are deliberate. KERIpy, KERIA and SignifyTS behave the same way, and
they are part of how KERI works, not defects to be fixed here.

- **The service fetches OOBIs and URLs that other parties supply.** An issuer names a recipient by
  any OOBI, and the issuer's agent fetches it. A holder's agent fetches the schema OOBI an issuer
  introduces in a signed `/introduce` reply; keri-ts takes such a reply from any signer whose key
  state it can verify. A tenant's observer fetches the registrar a pinned issuer's end role names.
  diddaemon does not filter these addresses: private, loopback and link-local addresses are fetched
  like any other, and there is no redirect policy. What bounds the work is the existing timeouts,
  size caps (64 KiB for a schema fetched for a tenant pin) and the growing retry pause (250 ms
  doubling to 30 s, until the operation's deadline). No error or API answer quotes what a fetched
  URL answered: a failure says the URL, the HTTP status or keri-ts's failure state, and a short
  reason. Network isolation belongs at the network layer. A host that can reach addresses you do not
  want it to reach must have its egress restricted by the network it runs on.
- **Anyone who knows a holder's OOBI may send it messages.** A holder's agent takes introductions,
  every IPEX message (apply, offer, agree, grant, admit, spurn) and challenge responses from any
  controller whose key state it can verify, with no tenant, account or grant on this host
  (`tests/kernel_stranger_test.ts`). It stores them for the holder's edge. diddaemon does not limit
  or filter senders. KRAM's timeliness and replay checks and the existing request bounds apply. An
  unsolicited Grant costs the holder's side this much: the CustodyAgent verifies the sender's key
  state and keeps it, ingests the Grant and keeps it, and stores one copy in the root's mailbox,
  which the browser downloads on its next poll; nothing is pruned (section 5 below). A Grant whose
  schema the holder's agent has not resolved waits in keri-ts's missing-schema escrow until the
  exchange's KRAM deadline, and while it waits the browser asks its own agent for that schema each
  time it lists offers. A sender that first introduces its schema OOBI makes the CustodyAgent fetch
  it, and its Grant then shows as an offer. Nothing is admitted without the holder's consent.

## Known weaknesses

### 1. The edge secret and the wallet seed are kept unencrypted in the browser

The client library keeps two values on the device so that a reload needs no password. It writes them
to the page origin's `localStorage` by default (`src/client/device-store.ts`). Neither is encrypted.

- The edge secret is the person's email, their edge identifier and the 16-byte stretched salt that
  the edge key is derived from. It is stored under `diddaemon/edge-secret/{origin}/{tenant}`. It is
  not the password. It is enough to derive the edge key, so it has the same power as the key. Anyone
  who holds it can sign as the person: every signed API call, and the lead signature on the account
  root of an edge-led account, until the root rotates.
- The wallet seed is the account's keystore seed, as custody delivered it. It is stored under
  `diddaemon/seed/{origin}/{tenant}/{edge AID}`. Anyone who holds it can open the person's wallet
  keystore (the browser's IndexedDB database, or any copy of it), and so read and use the
  credentials in it. The seed does not change when the password changes, so a copy of the seed keeps
  working after a password change.

Anyone who can read the browser profile's storage gets both. That includes malware on the device,
another person with access to the profile, and any script that runs in the page origin. A cross-site
scripting bug in diddaemon, or in any page served from the same origin, is therefore enough to take
over an account and its wallet.

What limits this today:

- The password is never stored and never sent.
- The edge key itself is never written to the wallet keystore. A session derives it again.
- `keepEdgeSecret(false)` stops the library from keeping the edge secret and deletes any kept copy.
  The page then asks for the password at each open. It does not stop the library from keeping the
  seed.
- A server or command-line caller can pass its own `storage`. With no working `localStorage`, the
  library keeps both values in process memory.
- The server sends a content security policy that allows no `unsafe-eval`
  (`src/adapters/http/security.ts`). This lowers the chance of script injection. It does not remove
  the risk.

### 2. A tenant manager can open unlimited enrollments, and failed enrollments are never cleaned up

A tenant manager is a relying party's server that manages one tenant through the Tenancy API. It
signs `POST /v1/tenants/{tenant}/accounts` to enroll an account. The manager's signature stands in
for the email proof, so the person need not have signed in.

Each enrollment creates keystores on the server within seconds, before the person signs in. Every
account gets a custody agent: a keystore on disk, a custodian identifier and a database row. An
account that issues or verifies also gets a service agent, with its own keystore.

Nothing limits how many enrollments a manager can open. The only bounds are:

- the tenant's `requests_per_minute`, which defaults to 1,000,000 (see weakness 5);
- one open enrollment per email address.

Nothing limits how many distinct email addresses a manager enrolls. A buggy or compromised tenant
server can create keystores on the host in bulk, and can fill its disk and memory.

A failed enrollment is never cleaned up. When an enrollment ends `failed`, its account stays
`pending`. Its keystores, its custodian, its database rows and its operation stay on the server
forever. No code removes them. Three cases leave this behind:

- A manager enrollment whose person never signs in fails at its deadline, one email-proof lifetime
  after it started.
- A manager retry after a failure releases the old account's profile and pending edge and enrolls a
  new account. The old account and its agents stay.
- A self-service sign-up that fails while it settles leaves the same.

Together these let a compromised manager, or a manager with a bug, exhaust the host. A reaper would
need to decide which accounts qualify (pending, failed, no active edge, no root inception
published), how long to wait, and what to remove. Removing a keystore is only safe while its agent
is not open.

### 3. Observer pulls slow sharply as credentials accumulate, which delays revocation

Each tenant has a registry role. For each tenant it runs a registrar and an observer. Verifiers read
other issuers' credential registries from the observer. The observer pulls the registrar every 5
seconds.

diddaemon gives each credential its own registry, because keri-ts starts issuance of a blindable
credential only from a registry with no updates. Each pull fetches the registrar's whole store, not
just what is new. Since `@keri-ts/observer` 2.2.11 an answer identical to the last accepted one is
not ingested again, but any change re-ingests the whole store. The answer grows by about 1.4 KB for
every credential ever issued, and the time to ingest it grows with the square of the number of
registries.

Measured in-process on keri-ts 2.2.11 with `@keri-ts/observer` 2.2.9. The figures come from the
upstream issue and were not measured again here:

| Registries | Pull answer | Pull and ingest |
| ---------- | ----------- | --------------- |
| 1          | 1.9 KB      | 22 ms           |
| 100        | 143 KB      | 2.2 s           |
| 1000       | 1.43 MB     | 200 s           |

At about 100 credentials a pull takes longer than the 5 second interval. A revocation reaches
verifiers only after the observer has pulled it. At best that is one interval plus one pull, about 5
seconds with a small store. As credentials accumulate it grows to minutes. Eventually the observer's
data is older than the observer's freshness limit (15 seconds by default), and verifiers answer
`unavailable`. A verifier never answers `issued` for a credential whose state it cannot read, so
this fails closed, but a revoked credential can still be accepted until the revocation arrives.

The upstream issue is kentbull/keri-ts#1135, an incremental observer pull. It is not fixed: skipping
unchanged answers removes the repeated cost at idle, not the cost of a pull that finds a change.

### 4. No independent review of custody and recovery

See Status. Custody holds one random seed for every account, releases it only to the root's current
edge, and countersigns the account root's rotations. The recovery and password-change flows rotate
the root to a new edge. None of this has been reviewed by anyone outside the project.

### 5. Other limits that affect security

These are documented in [docs/integration.md](docs/integration.md).

- **Rate limits are effectively off.** A signer may make 1,000,000 signed requests a minute, and a
  tenant's `requests_per_minute` also defaults to 1,000,000. These counts are kept in the memory of
  the HTTP process and reset when it restarts. The `/keri` routes and the unsigned routes are not
  limited this way. Only recovery requests (3 a minute per email), password changes (3 a minute per
  account) and the billing routes have lower limits. Put a rate limit in front of the service.
- **One vault key opens every keystore.** The vault key file (`runtime-secrets.json`) sits in the
  same volume as the keystores. Every keystore key derives from it, and custody keeps each account's
  seed beside that account's keystore. Anyone who can read the volume, or a backup of it, can open
  every account's keystores and use them. Encrypt backups and restrict the host.
- **Tenants are not an isolation boundary.** The agents of all tenants share one origin and one
  process for each role. Tenancy separates ownership, addressing and accounting. It does not isolate
  KERI keys or traffic between tenants.
- **The relay boundary is an origin, not a path.** Every agent of this service shares one origin, so
  a wallet's guard admits the whole origin. The wallet's reach is as wide as the embedding page's
  `connect-src`. Set `connect-src` to the diddaemon origin and nothing else.
- **Revocation can stay unseen by the holder.** A holder's credential reads `unknown` when its
  wallet cannot open the registry evidence, for example when a holder never answers a verifier's
  query. Treat `unknown` as not valid.
- **Role processes trust the loopback network.** The role listeners (ports 8100 to 8102) and
  `/internal/` answer only requests signed by a pinned service identity, but they are meant for
  loopback. Never publish a role port. The Caddyfile in `ops/` blocks `/internal/*`.
- **Email capture exposes tokens.** `DIDDAEMON_TEST_EMAIL_CAPTURE=1` serves sent emails, with their
  sign-up and recovery links, at `GET /__test/emails`. The app refuses it for any origin that is not
  loopback. Never set it on a deployed host.
- **Nothing is pruned.** The agent keeps every exchange and stored message, and a fresh device
  re-reads the root's mailbox from its start.
- **A pinned issuer decides where the observer connects.** A tenant's observer pulls the https
  location that the registrar named by a pinned issuer's `registrar` end role signed. A manager who
  pins an issuer, and that issuer, choose a URL the registry role then fetches and posts its KEL to.
  This is the intended behavior described above: restrict the host's egress at the network layer.
- **Introductions are bounded for all callers together.** A registrar takes 60 introductions a
  minute and holds 1000 introduced observers. A stranger who spends the minute delays other
  observers' introductions (and so their first pulls) by a minute at a time; one who introduces 1000
  AIDs makes the registrar forget observers it already took, which introduce themselves again when
  their pulls go stale. Registry evidence stays public either way.
- **Discovery by email can be counted against.** An issuer granted by a tenant may try 60 emails a
  minute there (`POST /v1/issuer/recipients/discover`), and learns which ones hold an account and
  their OOBIs. The grant guards only this discovery: issuing to an OOBI needs none.

## Supported versions

There are no releases yet. Security fixes go to the `main` branch.
