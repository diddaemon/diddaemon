# Integrating with diddaemon

For a web application on another origin (a relying party, RP) that uses diddaemon as its identity
and credential service. Everything here is read from the code at the commit that last changed this
file; file references are relative to the repository root. Measured numbers come from the test suite
on one laptop (local PostgreSQL, one process per role) and are indicative only.

## 1. What this build is

An account is a KERI group AID (the account root). Members, in key order (`src/kernel/members.ts`):

| Structure   | Members in key order     | Lead                                           |
| ----------- | ------------------------ | ---------------------------------------------- |
| Edge-led    | edge, custodian          | the edge (the browser wallet)                  |
| Service-led | service, edge, custodian | the service (the account's own `ServiceAgent`) |

The **lead** is the role of the member that leads the group (`AccountLead` in
`src/kernel/members.ts`, `"edge"` or `"service"`). It is chosen when the account is enrolled and
never changes; the account's members, its relaying agent and its enrollment and rotation steps all
follow from it. What an account may **do** is a separate fact, its **capabilities**: `hold` (accept
and present credentials), `issue` and `verify`. A service-led account that issues or verifies is a
**participant** of its tenant, as the directory lists it. Every authorization check reads the
capabilities, never the lead, except that the agent acts for the account only when it is
service-led. Which capabilities a lead's runtime implements today, and the only combinations the
service accepts:

| Lead    | Supported capabilities |
| ------- | ---------------------- |
| edge    | `hold`                 |
| service | `issue`, `verify`      |

A profile naming another capability for its lead is refused `invalid_profile` (`SUPPORTED` in
`src/account-profile.ts`). A self-service sign-up with no signup grant gets the default profile: an
edge-led account that holds (section 10.5).

- The **edge** is the person's key, derived in the browser from email and password: a
  non-transferable Ed25519 key (`B`), which is also its AID, so it never rotates. It is held in
  memory for the session. Its key is never written to the wallet keystore, but the library keeps the
  stretched salt it is derived from on the device by default (section 2). For an edge-led account
  the browser wallet is the only ordinary signer.
- The **service** is a service-led account's service signer, made at enrollment in the account's own
  `ServiceAgent` (a keystore of its own in the agent process, `src/roles/agent.ts`); it signs for
  the account. Like the custodian it has no location of its own: it names its agent's **agent
  identifier** (non-transferable, `B`) with an `agent` end role and is reached at
  `{agent URL}/{agent AID}`. The root names the same agent identifier as both its `agent` and its
  `mailbox` end role: counterparties and the directory use the `agent` OOBI (a `mailbox` role is
  never a query attester in keri-ts, so a party that knew the root only by it could not fetch a
  later event of it), and the account's edge rejoins by the `mailbox` OOBI.
- The **custodian** is one per-account member in the custody role, made at enrollment in that
  account's own CustodyAgent (a keystore of its own, `src/roles/custody.ts`). It has no location of
  its own: it names the CustodyAgent's **agent identifier** (non-transferable, `B`, signs only its
  own location) with an `agent` end role, and is reached at that identifier's path,
  `{custody URL}/{agent AID}`. Its CustodyAgent also holds the account's keystore seed and releases
  it only to the root's current edge (section 2, "The account seed"). It holds weight "0" now, so it
  can never sign for the root, and its next key is the root's only next key (threshold "1"), so
  nothing can rotate the root without it. Custody signs no inception: the root's lead authors and
  signs it at enrollment (section 6 and `src/kernel/README.md`), and custody checks it is the event
  it expects and joins. There are no pre-made roots and no proposals of root events.
- **Lead** = first in key order. The lead proposes the account's credential exchanges, and in
  keri-ts the member that proposes a group's Grant runs its key exchange. So an edge-led holder's
  wallet is the one that proposes its Offer, Grant and Admit; a service-led issuer's or verifier's
  agent proposes its Grant, Apply, Agree and Admit with no browser involved. Edge and service weigh
  "1": the lead alone completes an event.
- **Rotation of the root to a new edge** is built in the kernel only (`src/kernel/README.md`,
  "Rotation"): the root's lead authors it (an edge-led account's new edge; a service-led account's
  service signer) and custody countersigns last, only the event it computed and only once the lead's
  signature is on it. Recovery after a forgotten password and password change open it (section 2,
  "Recovery and password change"; section 4). While one is open the pairing read carries `rotation`
  (below), and a service-led account's credential operations made meanwhile wait for it.
- **The wallet's refill** (section 2): the account's agent holds what the wallet holds, so a browser
  without the wallet's store, or whose store a password change or recovery deleted, opens an empty
  wallet and refills it from the agent. Two devices of one account both work.
- **Not built in this version:** email change.

**Account OOBIs** (`agentOobi` and `mailboxOobi`, `src/core/public-urls.ts`, both taking the tenant;
`R` is the root, `AGa` a service-led account's `ServiceAgent` identifier and `AGc` an edge-led
account's CustodyAgent identifier):

| Account     | OOBI                                         |
| ----------- | -------------------------------------------- |
| Service-led | `{agent URL}/{AGa}/oobi/{R}/agent/{AGa}`     |
| Edge-led    | `{custody URL}/{AGc}/oobi/{R}/mailbox/{AGc}` |

`{agent URL}` and `{custody URL}` are the account's tenant's bases,
`PUBLIC_ORIGIN/keri/agent/{tenant}` and `PUBLIC_ORIGIN/keri/custody/{tenant}` (`agentUrl` in
`src/core/public-urls.ts`; the role part defaults from `DIDDAEMON_<ROLE>_URL`, which the gateway and
each role process read once at startup into one `PublicUrls` value, `src/runtime/settings.ts`). The
tenant is in every agent's path and so in every OOBI (section 10). An edge-led account's root names
its CustodyAgent as its `mailbox` only, so a counterparty cannot query its rotation; nothing in the
product needs it.

Processes (`deno task start`, `src/runtime/main.ts`): the HTTP app, a billing worker, and the role
processes, loopback only, ports from `DIDDAEMON_<ROLE>_PORT`: `registry` (:8100), `agent` (:8101)
and `custody` (:8102). The app forwards each role's `/keri/{role}` path to it.

## 2. Client library (`src/client`)

**Packaging.** Other repositories consume the npm package `@diddaemon/client` (`package/README.md`):
`session.ts`, `credentials.ts`, `device-store.ts`, `edge.ts`, `edge-evidence.ts` and `email.ts` of
`src/client`, `src/signing/http.ts`, and the Tenancy API caller `src/tenancy/client.ts` with
`src/tenancy/name.ts`, each at `@diddaemon/client/<name>`: the six client files by their bare names
(`session`, `credentials`, ...), the others by their directory and name (`signing/http`,
`tenancy/client`, `tenancy/name`). `ops/build-package.sh` compiles them to JavaScript with
declarations; the `cesr` alias of the sources is `cesr-ts` there, so a consumer needs no alias or
TypeScript setting. Its dependencies are pinned to the versions the app pins (keri-ts 2.3.0,
@keri-ts/wallet 2.3.0, cesr-ts 2.3.0, effection 3.6.0, @noble/hashes 2.5.1). Inside this repository,
`web/` imports the sources by relative path (`../../src/client/session.ts`), with the `cesr` alias
in `web/vite.config.ts` and `allowImportingTsExtensions` in `web/tsconfig.json`. Deno refuses npm
packages younger than its minimum dependency age; this build's `deno.lock` was written with
`deno install --minimum-dependency-age 0` when a pinned package was newer than that age.

**From Node** (a server signing for a service-led account, section 4; a server that is a tenant's
manager uses `src/tenancy/client.ts`, section 10). `deriveEdge` (`src/client/edge.ts`, taking
`{tenant, email, password}`) and `signHttpRequest` (`src/signing/http.ts`) run on Node 24 with no
wallet and no browser API: Node 24 strips the TypeScript types itself (no build step; the sources
use only erasable syntax), and their import graph is `cesr`, `@noble/hashes`, `keri-ts/runtime`
(Node's `import` export) and diddaemon's own `src/client/edge-evidence.ts`, `email.ts` and
`src/keri/protocol.ts`. Nothing in it is Deno-only or browser-only. The one thing Node does not
resolve, when importing the sources, is the bare `cesr` alias; the package has none. Derivation
takes about one second there. Do not import `session.ts` or `credentials.ts` on a server: they open
the IndexedDB web wallet.

**Session lifecycle** (`session.ts`; `apiBase` is the diddaemon origin):

```text
openSession({apiBase, tenant, ...}) -> signUp -> [email link] verifyEmail -> completeEnrollment -> (use) -> close
openSession({tenant, existing:true}) -> signIn -> (use) -> close
```

| Export                                                                                                                | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| --------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `openSession({apiBase, tenant, email?, password?, existing?, storage?}): Promise<Session>`                            | `tenant` is required: the tenant the account is in (section 10), sent as the covered `DIDDaemon-Tenant` header on every signed call and mixed into the edge derivation. With `email` and `password`: validates them and derives the edge for that tenant (one Argon2id stretch). With no password: derives the edge from the edge secret the library keeps for `apiBase` and `tenant` (for `email`, when given), or throws `PasswordRequiredError`. On a device that keeps the account seed for this edge it opens the wallet now, with no call to custody: the IndexedDB web wallet, with the edge's signer held (`heldSigners`) and delivering through the account's agent kept beside the seed, adopting the edge's inception keyless on first use. A kept seed refused 401 (the edge is no longer the account's) clears what the library kept for the edge and throws. Otherwise the wallet opens in `completeEnrollment` or `signIn` once custody releases the seed. With `existing: true` and no seed here, a signed pairing read must succeed first or it throws `ApiError` 401 and keeps nothing. `storage` is where it keeps the edge secret and the seed (below).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `signOut(session): Promise<void>`                                                                                     | Clears what the library keeps for the session's edge (its edge secret and seed), then closes the session. The wallet's IndexedDB store stays: the account's agent holds what the wallet holds, so nothing is lost either way.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `keepEdgeSecret(keep: boolean)`                                                                                       | The library's one switch. Off: it deletes every edge secret it kept, keeps none, and asks for the password at each open (`PasswordRequiredError`). The seed is still kept. On by default.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `Session`                                                                                                             | `{apiBase, email (canonical), edge: {aid, key, keyFingerprint, inception, inceptionBase64}, wallet: WebWallet, close()}`. `wallet` throws until the wallet is open (it opens with the account seed). `close()` closes the wallet and the throwaway edge store, then zeroes the signer and the edge secret in memory; it keeps the stored values.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `signUp(session, {operationId?}): Promise<string>`                                                                    | Posts `/v1/auth/signup` with `{email, edge, operation_id}` and nothing else: no mailbox evidence. Returns the operation id; diddaemon then emails a link.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `verifyEmail(session, {token, operationId})`                                                                          | Posts `/v1/auth/verify-email` for the token and operation id taken from the email link.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `completeEnrollment(session, {onProgress?, timeoutMs=180000}): Promise<AccountSummary>`                               | Polls pairing until custody names the root. For an edge-led account it then computes the root's inception (`rootInception` in `src/keri/root.ts`, from its own key and the custodian's keys in the custodian's verified KEL), checks its prefix and SAID are the ones the pairing names, signs it alone at index 0 and delivers it to the custodian through the throwaway edge store, whose keri-ts runtime relays through the account's agent (the pairing read's `agent`; the store first makes that agent the edge's mailbox); a service-led account's edge signs nothing. Then it waits for `status: ready`; on a device without the seed it requests the account seed from the custodian ("The account seed", below) and opens the wallet with it. When the wallet holds another edge as the root's member (the root rotated to this edge since), the browser's store is deleted and the wallet opens empty. When the wallet holds no root: an edge-led account enrolling here adopts the root from the pairing KEL (`joinGroupHab`); anything else rejoins it by the root's OOBI at the agent (`groups.rejoin`). Then the wallet takes the relay's onboarding steps until none is missing, and reads the root's mailbox OOBI at the agent: keri-ts accepts the root's `mailbox` reply in the wallet before it reaches the agent and keeps no outbox of it, so when the agent serves no route to the root (a page that navigated away mid-delivery) the wallet posts its accepted reply to the agent again and waits, within `timeoutMs`, until the agent serves it. An edge-led account's rejoin that wrote the root's record means the wallet holds none of its credentials, so it is reconciled with custody ("The wallet's refill", below) before this resolves. It waits for no proposal and approves nothing. Stages: `preparing, signing (edge-led), settling, joining, agent, ready`. Throws `Error("Timed out waiting for ...")`. |
| `signIn(session, options?): Promise<AccountSummary>`                                                                  | Reads pairing; if the wallet the session opened with the stored seed holds the root's accepted key state with its edge's key in it and its edge as the root's member, returns it after one relay check and the same read of the root's mailbox OOBI at the agent (delivering the reply again when the agent serves none; an agent that holds it is sent nothing), and reconciles an edge-led account's wallet with custody in the background. Otherwise continues through `completeEnrollment`, which requests the seed and, on a browser without the wallet's store, rejoins the root and reconciles before it resolves. `ApiError` 401 for no such edge (also what a wrong password gives), 403 when custody refuses this edge the seed or the refill; on either the library forgets what it kept for the edge.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `AccountSummary`                                                                                                      | `{id, lead: "edge"\|"service", capabilities: ("hold"\|"issue"\|"verify")[], status, group (root AID), members: [{role: "edge"\|"service"\|"custodian", aid, you}]}`; members are `[edge, custodian]` for an edge-led account or `[service, edge, custodian]` for a service-led one                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `signRequest(session, Request): Promise<Request>` / `signedFetch(session, input, init?)`                              | Sign a request with the edge key (section 3) / fetch it; relative inputs resolve against `apiBase`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `apiCall<T>(session, path, body?)`                                                                                    | One signed JSON call (POST when `body` given). Non-2xx throws `ApiError(status, message, retryAfter)`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `recover(session, {operationId?}): Promise<string>`                                                                   | Asks to recover the account after a forgotten password. The session is opened with the email and the **new** password (`openSession({apiBase, tenant, email, password})`, not `existing`), so its edge is the new edge, which signs `POST /v1/auth/recovery` carrying its inception. The answer does not say whether the email has an account. Returns the operation id; if the account exists the email links to `/recover?operation_id&email&token` (under `/t/{tenant}` for a tenant other than `default`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `confirmRecovery(session, {token, operationId}, options?): Promise<AccountSummary>`                                   | On any device, from the emailed link, with a session opened from the email and the same new password. Posts `/v1/auth/recovery/confirm`, which opens the root's rotation to this edge; follows it through this edge's pairing read; for an edge-led account computes `rootRotation` from the root's KEL and the custodian's rotated KEL in the pairing data, checks its SAID is the one named, signs it at index 0 and delivers it to the custodian from the throwaway edge store (a service-led account's agent authors its own; the edge signs nothing); waits for the commit; deletes this browser's wallet store; then `signIn`, which requests the seed as the root's new edge, opens an empty wallet, rejoins the root and refills the wallet from custody: it holds every credential custody holds. Work in flight on the device is dropped. `OperationFailedError` if the rotation fails; `ApiError` 409 if the link is invalid, expired or used, or the account has a rotation, issuance or revocation open. Progress: `requesting`, `authorizing` (edge-led accounts), `committing`, then `signIn`'s stages.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `changePassword(session, {currentPassword, newPassword}, options?): Promise<AccountSummary>`                          | For a signed-in session. Checks `currentPassword` derives this session's edge (`WrongPasswordError`), derives the new edge, posts `/v1/auth/password` signed by the **current** edge carrying the new edge's inception (the server emails the account a notice), then completes the rotation as `confirmRecovery` does. The old password works until custody commits. Then the session's `edge` is the new one, the kept edge secret is the new one's, the kept seed moves to the new edge, and this browser's wallet store is deleted and refilled from custody as the new edge; work in flight on the device is dropped. If the rotation fails the session keeps its edge. `options.operationId` makes a retry idempotent.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `WrongPasswordError`                                                                                                  | See `changePassword`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `walletHealth(session)`, `adoptEdge(hby, edge)`, `edgeAlias(edge)`, `ACCOUNT_ALIAS` ("account"), `reconcile(session)` | `walletHealth`: keri-ts's wallet health (`ok`, `relay-unresolved`, `relay-unauthorized`, `signer-unavailable` with identifiers, `stopped` with a cause, `latched`), or `{status: "custody-unreachable"}` while keri-ts reads `ok` and the account's agent did not answer the last reconcile. `reconcile` is the refill below; sign-in calls it. The rest are internals.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

**What the library keeps on the device, and sign-in with and without it**
(`src/client/device-store.ts`). A relying party stores nothing; the library keeps two values per
diddaemon origin and tenant, both unencrypted for now, in the session's `storage`: by default the
page origin's `localStorage`. A runtime with no working `localStorage` (Node without
`--localstorage-file`) keeps them in process memory instead, gone when the process exits; a server
or CLI that wants them elsewhere passes `storage`, any object with Web Storage's `getItem`,
`setItem`, `removeItem`, `key` and `length` (`DeviceStorage`). `keepEdgeSecret(keep, storage?)`
sweeps the storage given, `localStorage` by default.

| Key                                                   | Value                                                                                                                                                                                                                                                    | Written                                                                | Cleared                                                                                      |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `diddaemon/edge-secret/{apiBase origin}/{tenant}`     | JSON `{email, edge, salt}`: the 16-byte stretched salt the edge key derives from (base64url), never the password; the last account signed in                                                                                                             | when the wallet opens, unless `keepEdgeSecret(false)`                  | `signOut`; `keepEdgeSecret(false)`; a 401 or 403 for that edge; replaced by the next sign-in |
| `diddaemon/seed/{apiBase origin}/{tenant}/{edge AID}` | JSON `{seed, root, relay}`: the account's keystore seed (qb64 Ed25519 seed) as custody delivered it, unwrapped, the account root, which names the wallet's store (`diddaemon-{root}`), and the account's agent the wallet relays through (`{aid, oobi}`) | when custody's reply opens; moved to the new edge by a password change | `signOut`; a 401 or 403 for that edge                                                        |

- **With both** (a reload, a new tab): `openSession({apiBase, tenant})` derives the edge from the
  kept salt and opens the wallet with the kept seed; `signIn` reads pairing. No password, no call to
  custody.
- **With the password and no seed** (a new device, cleared storage, after sign-out):
  `openSession({apiBase, tenant, email, password, existing: true})` derives the edge; `signIn` reads
  pairing, asks the custodian for the seed and opens the wallet with it. One HTTP exchange more than
  before (10 to 25 ms measured).
- **Switched off** (`keepEdgeSecret(false)`): every open needs the password; the seed is still kept,
  so it still makes no call to custody.
- **Refused:** a device whose edge is no longer the root's edge (replaced by a rotation) gets 403
  from custody, or 401 from the API; the library then clears both values for that edge. So a second
  browser still holding the old edge secret after a password change or a recovery lands on the
  sign-in form at its next `signIn`, with nothing kept.

**Recovery and password change.** Both rotate the account root to a new edge derived from the email
and the new password; custody countersigns last, so the old edge stays the root's, and keeps
working, until the rotation commits, and is refused everywhere after. The seed never changes.

1. _Forgotten password, of an edge-led or a service-led account._ On any device:
   `s =
   await openSession({apiBase, tenant, email, password: newPassword})`; `await recover(s)`;
   close it. The person opens the emailed link `/recover?operation_id&email&token` (under
   `/t/{tenant}` for a tenant other than `default`) on any device and types the new password again;
   `s = await openSession({apiBase, tenant, email, password: newPassword})`;
   `await confirmRecovery(s, {token, operationId})`. An edge-led account's new edge authors the
   rotation; a service-led account's service signer does, and its edge signs nothing. The session
   ends signed in as the new edge with the account's wallet: the seed from custody, this browser's
   wallet store deleted, and the wallet refilled from custody, so it holds every credential it held.
2. _Password change, signed in._ `await changePassword(s, {currentPassword, newPassword})`. The
   session ends signed in as the new edge, the edge secret kept is the new one's, and the wallet is
   refilled from custody as the new edge.

**The wallet's refill** (`reconcile` in `session.ts`; an edge-led account's wallet only). The
account's agent (its CustodyAgent) holds what the wallet holds. After a recovery or a password
change, or on a browser without the wallet's store, the wallet opens empty under the seed, rejoins
the root by its OOBI and reconciles with the agent on three sealed routes at the agent's path
(`src/keri/refill.ts`). Every request and every answer is ESSR (`src/keri/essr.ts`), so the gateway
and every hop carry ciphertext only: a request is the edge's KEL, an `/essr/req` exchange signed by
the edge to the custodian, and a box sealed to the custodian's current key, holding an `exn` naming
the root and signed by the edge (the same rule as `/seed`) and the request's payload; an answer is
the same from the custodian to the edge, its `exn` citing the SAID of the request's, which the
client checks. Every request carries `CESR-DESTINATION: {custodian AID}`, as KERIpy sets it; it is
advisory, and custody answers 400 to a header naming anyone else and never trusts it in place of the
signed `dest`. A box sealed to a key that is not the custodian's current one answers 409 with the
custodian's KEL, which the client ingests if it is the custodian's before it asks once more. A
request that is not sealed answers 400, a refusal is plain text with its status. The routes:
`/status` (what the agent holds: disclosures, presentation threads and registry roots; a thread is a
verifier's request the root answered with every accepted exchange that followed), `/pull`
(`{root, grants, presentations, roots}`, all three lists required: the Grants' disclosure streams,
then the named Applies' thread streams, as one CESR stream, and a root copy of each registry the
wallet lacks) and `/push` (the disclosure and thread streams the wallet holds and the agent lacks,
in pushes of at most 512 KiB before sealing). `restoreHistory` then `finishRefill` in
`src/keri/refill.ts` run it in this order: disclosures first, then threads (100 Applies a pull,
compared per message; a thread that does not import is logged and pulled again at the next
reconcile, and blocks nothing), then the registry roots, then the push. Once the threads are in,
`Session.reconciled` is true, and until then `listRequests` lists no unanswered request, since the
wallet may hold the verifier's Apply from its mailbox without the answer it already gave. Import and
rebuild are idempotent, so an interrupted reconcile is repeated whole. Nothing of the wallet is
signed again: the root, its credentials, registries and exchange history come back from the agent.
An operation bound to the replaced edge (an issuance or an Unblind in flight) ends. When `/status`
does not answer, `walletHealth` reads `custody-unreachable` and the wallet keeps what it holds. A
service-led account's wallet is not reconciled: its agent holds its state.

What a relying party's page does: offer "forgot password" (email and new password, then a "check
your email" answer that does not depend on the email), a page at the link that asks for the new
password again and calls `confirmRecovery`, and a password change form (current and new password) on
the account page. Show the account from the `AccountSummary` and the wallet.

What a reader of the browser profile can do: with the edge secret, sign as the person (every signed
API call, and the root's lead signature for an edge-led account) until the root rotates; with the
seed, open the wallet's keystore, now and in any copy of it, because the seed never changes. This is
a known limit; see [SECURITY.md](../SECURITY.md). The edge key itself is never written to the wallet
keystore, but the edge secret is enough to derive it.

**The account seed.** Custody makes one random 32-byte keystore seed per account when it creates the
account's CustodyAgent, and keeps it sealed beside that agent's keystore. It is not derived from the
password and does not change when the password does. Custody releases it to one party only: the
account root's current edge member in custody's own copy of the root, on a request that key signed.
The request is `POST {custodian url}/seed` (`{custodian url}` is the custodian member's `url` in the
pairing read, `PUBLIC_ORIGIN/keri/custody/{tenant}/{agent AID}`), `Content-Type:
application/cesr`
and `CESR-DESTINATION: {custodian AID}` (advisory; custody answers 400 to another AID): a KERI 1.0
`exn` on route `/custody/seed` with attribute `{root}` signed by the edge. The answer is
`application/cesr`: the custodian member's KEL, then an `/essr/req` exchange signed by the custodian
and sealed to the edge's key, whose inner `exn` (`/custody/seed/reply`) carries
`{root, seed, request}`, `request` the SAID of the request's `exn`; or 403. The client opens it with
keri-ts's `EssrRecipient` in the throwaway store and checks the sender is the account's custodian
and the reply cites the request it sent, so a captured reply opens for no other request
(`src/keri/seed.ts`). The custodian's KEL is in the reply because custody rotates the custodian
member as soon as a password change or a recovery opens a rotation, and the old edge stays the
root's edge until the commit: before this build, a device that read the pairing data just before
that step and asked for the seed just after could not verify the reply (`SeedReplyRefused`, "The
seed reply did not open: unaccepted", surfaced by `signIn` as a plain `Error`, not an `ApiError`); a
retry worked. `tests/kernel_seed_test.ts` pins that interleaving. The gateway forwards the path and
the bytes unchanged and can read neither. A cross-origin page needs `connect-src` for the
custodian's URL, which is on `apiBase` when custody is forwarded.

**Credentials** (`credentials.ts`). Holder side (an edge-led account that holds):
`readDirectory(apiBase, tenant): Directory` (unsigned `GET /v1/tenants/{tenant}/directory`:
`{participants: Participant[], schemas: CredentialSchema[]}`, a `Participant` being
`{aid, name, capabilities, oobi}`), `listOffers(session): Offer[]` (the offers that can still be
accepted, each with its `deadline`; resolves the OOBI of each participant it has no route to, even
one whose KEL it already holds, and resolves from the account's agent the schema of each Grant that
waits on one; call it before `acceptCredential`), `acceptCredential(session, offer): HeldCredential`
(signs the root's reply in the key exchange, which accepting the offer consents to; resolves after
the wallet's admission and a `reconcile`, which pushes the credential to custody),
`listCredentials(session): HeldCredential[]` (`status: issued|revoked|unknown`: the state the
registry evidence this wallet holds opens to, never its update count; `unknown` when it holds an
update it cannot open or verify), `listRequests(session): PresentationRequest[]` (keri-ts's
`credentials.applies(group, { includeAnswered: true })`: the accepted Applies addressed to the root,
`answered` once an Offer or Spurn answered it, each with its `deadline`; an unanswered one is listed
until its deadline, and only once `session.reconciled`; an answered one restored from custody has a
null `deadline`),
`presentCredential(session, request, credential,
{timeoutMs=60000, unblindMs=10000})` (Offer, wait
for the verifier's Agree through `credentials.agreeFor(offer)`, Grant, then consent to the
verifier's Unblind; an `OperationFailedError` before anything is signed when the request is already
answered or not in this wallet). `Session.reconciled` is whether the open wallet has been reconciled
with custody since it opened (always true for a service-led account). Past an offer's or a request's
deadline, `acceptCredential` and `presentCredential` reject at once with `ExchangeExpiredError`
(section 8, KRAM). Issuer and verifier side (a service-led account's session; the routes need the
capability, section 4): `discoverRecipient(session, {email, tenant?})`, `issueCredential`,
`revokeCredential(session, operationId)`, `listIssued`,
`requestPresentation(session, {schema, holder, requestId})`, `readPresentation(session, requestId)`,
`verifyStored(session, presentedBase64)`. Types mirror section 4.

**Where state lives in the browser.** IndexedDB: the keri-ts web wallet named
`diddaemon-<root AID>`, one per account, its keeper encrypted under the account seed (it holds the
edges' KELs but never their keys; held credentials and account group state live here), and nothing
else. Before the wallet exists, the session works in a throwaway keri-ts store in memory under a
random seed, holding the edge; it authors and delivers the root's inception and requests the seed,
so the sealed reply never enters the wallet, and it is gone when the wallet opens or the session
closes. `localStorage`: the edge secret and the seed, above. The password is never stored or sent.
The origin of the page matters: storage is per origin, so the RP origin and the diddaemon origin
each keep their own copy; both are refilled from the one copy custody holds.

**One writer per wallet.** keri-ts's IndexedDB store holds a single-writer lock per wallet within
one origin (a second opener of the same wallet in another tab is refused while the first is open;
`@keri-ts/wallet` README). A session on the RP's origin and one on diddaemon's origin each keep
their own store, and each reconciles it with custody at sign-in. A second device signed in to the
same account does not stop the first.

**Passwords and emails** (`src/client/edge.ts`, `src/client/email.ts`). Password: NFC-normalized, no
trimming or case folding, at least 15 Unicode code points, at most 1024 UTF-8 bytes, no malformed
surrogates. Email: leading/trailing space and tab trimmed, lower-cased, non-empty ASCII with no
internal whitespace or control characters, at most 254 characters, must match
`^[^\s@]+@[^\s@]+\.[^\s@]+$`. Both feed the edge derivation (`docs/client-edge-key-derivation.md`:
Argon2id 64 MiB, 3 passes, 4 lanes, one stretch per purpose), so a changed email, password or tenant
is a different edge and a different account: the tenant name is part of the public salt (label
`diddaemon/edge-derivation/v2`), so one person with one email and password has an unrelated edge in
each tenant. `openSession` with a password runs one stretch; expect seconds, not milliseconds, on a
phone. `tests/fixtures/edge_derivation.json` holds the independent vectors (KERIpy and libargon2,
generated by `tests/fixtures/edge_derivation.py`): the input normalization, framing, public salt,
the 16-byte stretched salt, the path-`00` seed and public key, and the `B` edge's AID, inception and
signed inception wire; `tests/edge_derivation_test.ts` reproduces them.

## 3. Signed requests

No cookies or sessions. Each authenticated call is signed by the edge key, or, on the Tenancy API,
by a tenant's own AID (`src/signing/http.ts`, `docs/http-request-signing.md`). The signature is over
a base built from these covered fields, in order: `@method`, `@path`, `signify-resource`,
`signify-timestamp`, `signify-query`, `content-digest`, `signify-destination`, then `content-type`,
`idempotency-key` and `diddaemon-tenant` when present. The tenant header is required on every signed
`/v1` request.

| Header                | Value                                                                                   |
| --------------------- | --------------------------------------------------------------------------------------- |
| `Signify-Resource`    | the edge AID (the signer)                                                               |
| `Signify-Timestamp`   | ISO time, `YYYY-MM-DDTHH:MM:SS.mmm000+00:00`                                            |
| `Signify-Query`       | the URL's query string including `?`, or empty                                          |
| `Content-Digest`      | `sha-256=:<base64 of the exact body>:` (empty body included)                            |
| `Signify-Destination` | the request's origin; must equal the server's `PUBLIC_ORIGIN`                           |
| `DIDDaemon-Tenant`    | the tenant the request acts in, 3 to 32 characters (`default` for diddaemon's own page) |
| `Signature-Input`     | `signify=("@method" "@path" ...);created=<unix>;keyid="<edge key qb64>";alg="ed25519"`  |
| `Signature`           | `indexed="?0";signify="<CESR non-indexed Ed25519 signature>"`                           |

`Content-Type: application/json` is required and covered on every POST. Bodies are at most 16384
bytes (a GET has none). The header is covered, so a request signed for one tenant cannot be replayed
under another's, and a request without it, or with a malformed name, is refused 400
`tenant_required` (there is no implicit `default`); a tenant that does not exist is 404
`unknown_tenant`. An edge request has no age limit, expiry or replay check; a manager's does
(below). The server resolves the signer in this order: the tenant's bound AID (a **manager**, its
key from the tenant row), the edge a sign-up or recovery route's body proposes, and otherwise the
**edge** association, which must belong to the header's tenant (status `active`; a pairing read also
accepts `pending`) with `keyid` equal to its key. A manager's request must be fresh: `created`
within 5 minutes of the host's clock, else 401 `stale_request`. A manager on an edge route or an
edge on a Tenancy route is 403 `wrong_signer`. A suspended tenant's signed requests are 403
`tenant_suspended`. Unsigned or badly signed: 401 `Request signature is missing or invalid.`

**Limits.** A signer (an edge, or a manager) may make 1,000,000 signed requests a minute (limits are
effectively off while performance is measured), and a tenant `requests_per_minute` (1,000,000 unless
the operator sets another) across all its signers, both counted in fixed one-minute windows in the
HTTP process. Past either, the answer is 429 `rate_limited` with `Retry-After` (seconds; exposed to
allowed browser origins) and, in the UI, "Too many requests. Please wait." Behind the Caddyfile in
`ops/` every request arrives from one peer, so the limit is by signer and tenant and no longer by
connection: one browser's burst does not slow another. The `/keri` surface and unsigned routes are
not limited. Use `signRequest` rather than re-implementing this; the reference fixtures are in
`tests/http_signing_test.ts`.

## 4. HTTP API

All JSON. Errors are `{"message": ...}`, with a `code` where a client acts on it. A body over its
limit is refused 413. CORS and CSP: section 5. Every signed route below carries `DIDDaemon-Tenant`
(section 3); the Tenancy API is section 10.

**Unauthenticated**

| Route                                                              | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /v1/config`                                                   | `{kram: {exchange_lifetime_ms}}`. `exchange_lifetime_ms` is the server agents' exchange lifetime (`DIDDAEMON_KRAM_EXCHANGE_LIFETIME_MS`), which the browser wallet holds exchanges open for (section 8, KRAM). There is no shared agent: each service-led account has its own, named in the directory and the pairing read.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `GET /v1/tenants/{tenant}/directory`                               | `{participants: [{aid, name, capabilities, oobi, registry_oobi?}], schemas: [{said, name, title, fields, oobi}], issuers: [{aid, name, oobi}], observer}`; `observer` is the tenant's observer, `PUBLIC_ORIGIN/keri/registry/{tenant}/observer`, where `GET {observer}/registries/{registry}` answers anyone with the issuer's KEL and that registry's TEL (200 `application/cesr` with `Observer-Registry-Head`, 404 for a registry it does not hold, 503 while its observation is pending or stale); a participant that issues also has `registry_oobi`, its root's OOBI `{agent URL}/{agent AID}/oobi/{root}` with every end role the root published (its registrar's included), which another tenant pins it by; `issuers` are the issuers of other tenants or deployments the tenant pinned (section 10.10); `participants` are the tenant's ready accounts that issue or verify, in AID order (an account with neither capability is not listed, even with a display name; 404 `unknown_tenant` for an unknown tenant), and the schemas the tenant pinned (section 10.5), in pinning order; `fields` are dot paths of string attributes. A participant's `name` is its display name and its `oobi` is its root's OOBI under its own agent, `{agent URL}/{agent AID}/oobi/{root}/agent/{agent AID}` (`{agent URL}` is `PUBLIC_ORIGIN/keri/agent/{tenant}`). A schema's `oobi` is the tenant's data OOBI, `PUBLIC_ORIGIN/v1/tenants/{tenant}/oobi/{said}`. |
| `GET /v1/tenants/{tenant}/oobi/{said}`                             | A schema the tenant pinned: its raw bytes (`application/schema+json`), a data OOBI whose last path segment is the SAID. 404 for a SAID the tenant did not pin or an unknown tenant. CORS as `/v1`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `GET /v1/operations/{uuid}`                                        | Signup progress: `{operation_id, state: email_requested\|enrolling\|account_ready\|failed, step?, reason?, status_url}`; 404 unknown.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `GET /healthz`, `GET /readyz`                                      | `{status: "ok"}`. `/readyz` also waits for each KERI role's loopback health check (503 `{status: "starting"}` until they answer).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `GET /keri/agent/{tenant}/{agentAid}/oobi/{root}/agent/{agentAid}` | A service-led account root's OOBI (CESR), served by that account's own agent through the root's `agent` end role. CORS as `/v1`. A stopped agent is started by the request.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `GET /keri/agent/{tenant}/{agentAid}/oobi/{schemaSaid}`            | Schema bytes (`application/schema+json`) of a schema the tenant pinned, from any of its service-led accounts' agents, each of which pins the tenant's schemas when it opens.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

**Signed by the edge**

| Route                                                                     | Body                                                                                            | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /v1/auth/signup`                                                    | exactly `{email, edge (base64 CESR inception), operation_id (uuid)}`                            | 202 `{operation_id, state: "email_requested", status_url}`. The body names no profile (any other field is 400): the profile is chosen by the server when the email proof creates the account, from the tenant's signup grant for the email, else the default, an edge-led account that holds (section 10.5). 400 `invalid_email` for an address that is not one. 409 `operation_conflict` for the operation id reused with another email or edge. Capture mode: 403 unless `@example.test`. Otherwise any tenant accepts any email it can verify.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `POST /v1/auth/verify-email`                                              | exactly `{token (43 chars), edge, operation_id}`                                                | 202 `{operation_id, state: "enrolling", status_url}`; 409 with a code: `proof_mismatch` for a used or conflicting proof, `proof_expired` (links last 15 minutes), `account_exists` or `enrolling` for an email that has an account (also when another verification of it commits first; an email whose enrollment failed is not refused: sign up again with a new `operation_id` and a new proof, and verifying it releases the failed account, as a manager's new operation does; the new account's profile is the signup grant's or the default, not a profile a manager chose for the failed one), `edge_taken` for a key already enrolled or revoked, `display_name_taken` (below). 409 `signup_grant_refused` when the email's signup grant names a profile the tenant can no longer store.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `POST /v1/auth/recovery`                                                  | exactly `{email, edge (the new edge's inception), operation_id}`; signed by that new edge       | 202 `{operation_id, state: "email_requested"}` whether or not the email has an account; nothing is stored or sent for one that has none. 429 after three requests a minute for one email. The emailed proof expires in 15 minutes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `POST /v1/auth/recovery/confirm`                                          | exactly `{token, edge, operation_id}`; signed by the new edge that asked                        | 202 `{operation_id, state: "rotating"}`: the rotation (id `operation_id`) is open, bounded by the proof's expiry. Again for the same operation and edge: the same. 409 with a code: `proof_mismatch` for another edge or operation or a used proof, `proof_expired`, `operation_conflict`, `rotation_open` or `root_busy` for a rotation, issuance or revocation open, `edge_taken` for a key already enrolled, `account_not_ready`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `POST /v1/auth/password`                                                  | exactly `{edge (the new edge's inception), operation_id}`; signed by the account's current edge | 202 `{operation_id, state: "rotating"}`; a notice (no link to confirm) goes to the account's address. The rotation must commit within 15 minutes of the request. Again with the same operation: the same. 409 as above; 429 after three a minute for one account.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `GET /v1/edges/{edgeAid}/pairing`                                         | none; must sign as that edge (else 403)                                                         | `{account: {id, lead, capabilities, status}, group: {aid (the root, once custody names it), kel (null until custody holds the accepted inception)} \| null, members: [{role, aid, url, introduction}], agent: {aid, oobi} \| null, enrollment: {state, expected (SAID of the inception the root must have, or null), reason}, rotation: {state, expected (SAID of the rotation the root must have next, or null), reason} \| null}`; 401 if no account. `enrollment.state` is the step the account's roles last reported while it is open, and `done` or `failed` after: `service` (a service-led account's agent introducing its service signer), `custodian` (custody proposing the root), `settle` (custody waiting for the lead's inception) and `author` (a service-led account's agent authoring it). Read it as a progress word, not a state machine: only `failed` and `done` mean anything to a client, and a client waits for `expected` to name the inception. The pairing is the gateway's own rows, which the roles' reports filled. `rotation` is the account's latest rotation: `custodian`, `author` (service-led accounts), `settle`, `adopt` (service-led accounts), `done` or `failed`. During one the new edge, whose association is `pending`, may read it too; the custodian's `introduction` then carries its rotated KEL and `group.kel` the root's KEL up to the head the rotation follows, which is what an edge-led account's new edge computes `rootRotation` from before it signs at index 0 and delivers the event as it delivers an inception. `agent` is the account's relay: an edge-led account's CustodyAgent, a service-led account's `ServiceAgent`, with its controller OOBI `{agent path}/oobi/{agent AID}/controller`; null until it exists. Once custody countersigns, `group.kel` carries the rotation, the members name the new edge, the new edge is `active` and the old one revoked (its signed requests answer 401). The routes above open a rotation. The custodian's `url` is its agent's, `{custody URL}/{agent AID}`, and its `introduction` is the custodian's KEL (where the edge reads its current key and next-key digest), the agent identifier's inception, the agent's location reply and the custodian's `agent` end role naming that identifier: what keri-ts's Poster needs to deliver to the custodian at the agent's path. A service-led account's service member is the same shape at its own agent: `url` `{agent URL}/{agent AID}`, `introduction` the service signer's KEL, its agent identifier's inception and location, and its `agent` end role. |
| `GET /v1/account`                                                         | none                                                                                            | `{email, identity: {id, aid, status, head}, edge: {aid}}`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `GET /v1/billing`, `POST /v1/billing/checkout`, `POST /v1/billing/portal` |                                                                                                 | Stripe billing, only when configured.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

The verification link is `PUBLIC_ORIGIN/verify-email?operation_id=..&email=..&token=..` for tenant
`default` and `PUBLIC_ORIGIN/t/{tenant}/verify-email?operation_id=..&email=..&token=..` for any
other (the recovery link, `/recover`, likewise): it always opens diddaemon's own page, whatever
origin signed up, and the page signs as the tenant its path names. `verifyEmail` accepts the token
and operation id from anywhere, but nothing lets the RP change the link target.

**Issuer routes** (an account with the `issue` capability; others get 403 `capability_required`,
`This account does not have the issue capability.`)

| Route                                     | Body                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /v1/issuer/credentials`             | exactly `{schema (SAID), recipient, attributes}` and, optionally, `operation_id` (the caller's UUID). `recipient` is exactly one of `{oobi}`, any http(s) OOBI of the holder root from any host (`.../oobi/{AID}` with at most two segments after it), and `{aid}`, a root AID the account's agent already resolved or a root or edge AID of a holder this host serves. Email names no recipient: find the OOBI with `POST /v1/issuer/recipients/discover` | 202 operation. The same `operation_id` again answers that issuance as it stands, without issuing twice; 409 `operation_id_taken` when it names another operation. 400 for a schema the tenant has not pinned, 403 `schema_not_granted` for one outside the account's own schema restriction (section 10.5); 400 for `d`/`i`/`dt` in attributes (service sets them), or attributes failing the schema (nested objects as the schema says; no extra fields); 400 for a recipient of another shape. A recipient the agent cannot learn ends the operation `failed` with the reason (section 8). |
| `POST /v1/issuer/recipients/discover`     | exactly `{email}` (a holder of the caller's tenant) or `{tenant, email}` (a holder of another tenant that granted the issuer's root, section 10.10)                                                                                                                                                                                                                                                                                                        | 200 `{aid, oobi}`: the holder's root and the OOBI its CustodyAgent serves. 404 `no_holder` when no ready account with `hold` matches, and the same 404 in another tenant without its grant or for an unknown tenant. 429 `rate_limited` past 60 discoveries a minute into one other tenant.                                                                                                                                                                                                                                                                                                  |
| `GET /v1/issuer/credentials`              |                                                                                                                                                                                                                                                                                                                                                                                                                                                            | `{credentials: [operation + revocation, issued_at]}`, `state` also `revoking`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `POST /v1/issuer/credentials/{op}/revoke` | `{}`                                                                                                                                                                                                                                                                                                                                                                                                                                                       | 202 operation; 404 unknown; 409 unless the credential is `issued`. Repeating returns the same operation.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `GET /v1/credential-operations/{op}`      |                                                                                                                                                                                                                                                                                                                                                                                                                                                            | One operation.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

Operation:
`{operation_id, kind: issue\|revoke, state: pending\|issued\|failed\|revoked, reason? (failed), step,
credential: {schema, holder, attributes, said, registry}, exchange, expired_phase,
credential_operation (revoke), status_url}`.
`issued` appears only after the holder accepts (section 6). `expired_phase` is what an issuance
whose offer ran out of time still waited for, else null (section 8). `step` is keri-ts's own phase
of the workflow the operation's agent last waited on, or `null` before it began one: the registry
anchor's Counselor stage (`signatures`, ...), the holder's OOBI (`pending`), the introduction
(`delivering`), the issuance (`awaitingExchangeConsent`, `exchangingKeys`, ..., `issued`, `shared`,
`admitted`). It is shown for progress and in a failure; it is not a stable enumeration (it follows
keri-ts), so branch on `state`, not on `step`. Earlier builds named diddaemon's own steps here.

**Verifier routes** (an account with the `verify` capability; others get 403 `capability_required`,
`This account does not have the verify capability.`)

| Route                                    | Body                                                                                                                                                                                                 | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /v1/verifier/requests`             | exactly `{schema, holder, request_id}`; `holder` is the holder root as a bare root AID, `{aid}` or `{oobi}` as for an issuer's recipient; `request_id` matches `[A-Za-z0-9_.:-]{1,128}`, your own id | 202 `{request_id, holder, schema, state: "requested", status_url}`; 409 `request_id` reused; 400 `holder_not_root` for an edge AID of a holder this host serves; 400/404 as above.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `GET /v1/verifier/requests/{request_id}` |                                                                                                                                                                                                      | `{request_id, holder, schema, state, step, reason, apply, deadline, offer, agree, result}`; `state`: `requested\|awaiting_offer\|awaiting_presentation\|verified\|failed`; `step` is what the verifier's agent last reported: keri-ts's own phase, or `delivering` (the introduction), `awaitingObserver`, `active` (the Unblind) and, once decided, `presented` (the presentation's `delivering`/`delivered`, the Unblind's `active`, ...).                                                                                                                                                                                                                                      |
| `POST /v1/verifier/verify`               | exactly `{presented}` (canonical base64)                                                                                                                                                             | `{status: valid\|revoked\|unknown\|invalid\|unavailable, reason?}`: the state the issuer's registry, read from the tenant's observer, opens to with the disclosures the verifying account kept from presentations it accepted (its own registry when it issued the credential). `unknown`: the registry's head moved past what was disclosed; request a new presentation. `unavailable`: the observer is down, stale or does not know the registry. `invalid` includes registry evidence that does not verify (duplicity above all). Answered in the request by the account's own agent (no operation; counted as the tenant's `verify` usage); 503 when the agent cannot answer. |

`result` (null until the holder presents):
`{status: verified\|failed, reason, credential_state:
issued\|revoked\|unavailable\|unknown, credential, issuer, schema, attributes, grant, presented
(base64 CESR of the presented Grant, keep it for verify), admit, admit_error}`.
A presentation is admitted only when its credential reads `issued`; otherwise it is recorded
`failed` with its state as the reason (`revoked`, `unknown` or `unavailable`).

**Capabilities and credential work.** Whether an account may issue or verify is a fact on the
account, its capabilities, which the tenant's manager states (section 10.5): at enrollment, through
a signup grant for the email, or by replacing the account's grant later. The client cannot choose; a
self-service sign-up without a signup grant holds and nothing more. The rule for these routes
(`CREDENTIAL_ACCESS` in `src/core/app/credentials.ts`):

- **New work needs the capability.** `POST /v1/issuer/credentials` needs `issue`;
  `POST /v1/verifier/requests` and `POST /v1/verifier/verify` need `verify`. Without it the answer
  is 403 `capability_required`, as it is for an account that is not ready.
- **Acting on the account's own past work needs only a service-led account.** Listing what it
  issued, revoking it, reading an operation and reading its requests and their results are done by
  the account's agent, whatever the account's capabilities are now. So removing `issue` stops the
  next issuance and never the revocation of what the account already issued, and re-checks of
  credentials it issued are unaffected. An edge-led account has no agent to act and is refused every
  issuer and verifier route.
- **A schema may be restricted.** An account whose `schemas` is not null may issue and request only
  those SAIDs: 403 `schema_not_granted` otherwise; a schema the tenant has not pinned is 400.
- **An issuer may issue to any identifier whose OOBI it has.** A credential's recipient (and a
  presentation request's holder) is named by an OOBI of its root, from any host, or by an AID the
  account's agent already resolved or this host serves. No tenant, account or grant decides it: the
  holder need not be on this host or have an account anywhere. The account's agent resolves the OOBI
  and finds where the holder takes messages from the root's end roles: its `mailbox` (else `agent`)
  is introduced to the account, else the root's own `controller` location takes the messages. Email
  is only a way to discover an OOBI: `POST /v1/issuer/recipients/discover` answers a holder's root
  and OOBI in the caller's tenant, or in another tenant only when it granted the issuer's root
  (section 10.10); without the grant, for an unknown tenant and for an unknown email the answer is
  the same 404 `no_holder`.

**A server-side caller operates a service-led account's credentials as its edge.** The routes above
are called with requests signed by that account's edge key; `@diddaemon/client/issuer`
(`createIssuerClient`, section 10.10) does this from a server. That key is derived from the
account's tenant, email and password (`deriveEdge` in `src/client/edge.ts`, signing with
`signHttpRequest` and the tenant), so a relying-party server that wants to call them needs that
tenant, email and password, or the salt `stretchEdgeSalt(tenant, email, password)` makes from them
(section 2). This works from Node 24 with no wallet (section 2, "From Node"): against a local
diddaemon, a Node script derived the issuer's and verifier's edges and got 200 from
`GET /v1/issuer/credentials`, 202 from `POST /v1/issuer/credentials` and
`POST /v1/verifier/requests`, and read the verified result. Nothing issues API keys, tokens or
delegated credentials.

## 5. Deployment and configuration

| Setting                        | Meaning                                                                                                                                                                                                                                                                     |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PUBLIC_ORIGIN`                | Canonical external origin. Signed requests must name it as destination; `/v1/config` and the email links use it. Forwarded headers are ignored.                                                                                                                             |
| `DIDDAEMON_ALLOWED_ORIGINS`    | Comma-separated browser origins besides `PUBLIC_ORIGIN` allowed to call `/v1/*` and `/keri/*`. Others get 403 `Origin not allowed.` Allowed ones get `Access-Control-Allow-Origin`, methods `GET, POST`, the signature headers, and `Retry-After` exposed.                  |
| `DIDDAEMON_SIGNUP_GRANTS`      | The signup grants of tenant `default`, `email=lead:capability[,capability]:Display Name;...`, upserted at every start (section 9); a grant the setting no longer names is not deleted. Other tenants' grants are their managers'.                                           |
| `DIDDAEMON_EMAIL_FROM`         | The sender of signup and recovery emails. Default `diddaemon <no-reply@HOST>`, HOST being the host of `PUBLIC_ORIGIN`. The mail provider must be allowed to send from that domain.                                                                                          |
| `DIDDAEMON_OPERATOR_INCEPTION` | The signed inception (base64 CESR) of the operator's AID, the manager of tenant `default`, read at every start. Public data. Unset: `default` is unbound and the operator routes answer 403 `not_operator` (section 10).                                                    |
| `DIDDAEMON_<ROLE>_PORT`        | Role ports.                                                                                                                                                                                                                                                                 |
| `DIDDAEMON_<ROLE>_URL`         | A role's public URL, for `AGENT` and `CUSTODY`; default `PUBLIC_ORIGIN/keri/<role>`; a tenant's base is this URL plus `/{tenant}`. The role listener serves this URL's path itself, so a route from any origin straight to the role's port works with no app in between.    |
| `DIDDAEMON_KRAM_*_MS`          | The server agents' KRAM windows, in milliseconds (section 8, KRAM): `CLOCK_DRIFT` (300000), `SINGLE_KEY_LAG` (5000), `MULTI_KEY_LAG` (60000), `EXCHANGE_LIFETIME` (900000) and `RETENTION` (3600000). A value keri-ts cannot honour stops the app, custody and agent roles. |

Public forwards on `PUBLIC_ORIGIN` (`src/adapters/http/keri-forward.ts`, path unchanged; each role
listener serves its public URL's path itself and answers 404 elsewhere, so the same paths work on a
direct route; the app's forwarding assumes the default `/keri/<role>` paths):
`/keri/agent/{tenant}/{agent AID}` (one per service-led account: the account's `ServiceAgent`, which
takes CESR `POST`/`PUT` with `application/cesr` at exactly that path, the IPEX and group messages
holders and members send its root and service signer, and `GET` of OOBIs under `/oobi/`: its root's
`agent` and `mailbox` OOBIs and the schemas, and a CESR `POST` to `{that path}/mailboxes`; any other
method, content type, suffix or unknown AID answers 404, decided by the agent listener),
`/keri/custody/{tenant}/{agent AID}` (one per account: the account's CustodyAgent, which takes CESR
`POST`/`PUT` with `application/cesr` at exactly that path, a CESR `POST` to `{that path}/mailboxes`
(keri-ts's mailbox authorization), `GET` of OOBIs under `/oobi/`, and a CESR `POST` to
`{that path}/seed`, `/status`, `/pull` and `/push`, the seed request and the refill; any other
method, content type, suffix or unknown AID answers 404, decided by the custody listener itself so a
direct route has the same surface). The custodian's `agent` end role names that agent, so deliveries
for the custodian reach it there. The browser reaches both: the agent's OOBIs and IPEX deliveries,
and custody, where an edge-led account's edge delivers the root's inception and rotation (a keri-ts
Poster `PUT`) and every edge asks for the seed.

**Cross-origin calls.** Every URL the client library fetches answers an allowed origin by the same
rule: `/v1/config`, `/v1/tenants/{tenant}/directory` and the signed `/v1/*` routes
(`src/adapters/http/app.ts`), and `/keri/agent/*` (the participants' OOBIs
`/keri/agent/{tenant}/{agent AID}/oobi/{root}/agent/{agent AID}`, schema OOBIs
`/keri/agent/{tenant}/{agent AID}/oobi/{said}`, IPEX deliveries; `tests/http_signing_test.ts`), the
tenant's schema OOBIs `/v1/tenants/{tenant}/oobi/{said}`, `/keri/custody/{tenant}/{agent AID}` CESR
posts (`src/adapters/http/keri-forward.ts`). Checked from a page on a second local origin: sign-in,
`listOffers`, `acceptCredential`, `listRequests` and `presentCredential` all completed with no CORS
failure. `GET /__test/emails` (capture mode) has no CORS; read it from the test process, not the
page. Chromium blocks a page on a public address from calling a diddaemon on a loopback address
(local network access) before CORS applies; locally, serve both from loopback (section 9).

**Schemas.** diddaemon defines no credential schema. A schema belongs to its issuer. A tenant lists
the schemas its issuers and verifiers use by SAID (section 10.5): its manager, or the operator,
gives the schema inline or by a data OOBI the issuer serves, and diddaemon keeps the bytes. That
list is how an issuer gets the bytes it issues against and a verifier the bytes it requests by; it
never decides what a wallet may receive, hold or present. Every service-led account's agent pins its
tenant's list when it opens, and one listed later reaches the open agent when it makes the Grant or
the Apply. The tenant serves each at `/v1/tenants/{tenant}/oobi/{said}` and the directory lists
them.

A wallet or agent that has resolved a credential's schema handles that credential; resolving is
fetching the schema by its data OOBI and checking the bytes against the SAID, which keri-ts does.
Before the Grant, the issuer's agent introduces the schema's data OOBI at its own agent,
`{agent URL}/oobi/{said}`, to the agent that takes the holder's messages in a `/introduce` reply its
endpoint signs, as it introduces itself, and then sends the Grant along the same route. It sets no
condition on the holder's side: whoever has resolved a holder's OOBI may send it a Grant, and the
holder resolves the schema itself. Because the introduction goes first, the holder normally holds
the schema before the Grant arrives; a Grant that arrives first waits in keri-ts's missing-schema
escrow until the holder resolves it. Bytes that are not the SAID's are refused by the holder and
pinned nowhere. A holder that never resolves the schema never answers the Grant, and keri-ts ends
the issuance as expired at the Grant's exchange deadline. The issuer's root's other members, its
edge and its custodian, keep their own copies of the Grant, so the issuer's agent introduces the
schema to each of them the same way before the Grant. A CustodyAgent pins no tenant list. The
browser wallet resolves from the account's own agent, `{agent path}/oobi/{said}`: the schema of each
Grant that waits in keri-ts's missing-schema escrow when it lists offers, and, when a fresh browser
restores the wallet from custody, the schemas custody's `/status` names for the credentials it holds
(`schemas` in the refill status), whether its tenant lists them or not. The browser receives the
Grant from its mailbox before it can know the schema, so keri-ts escrows it there until `listOffers`
resolves it. A schema the issuer route checks is an ACDC v2 schema whose attribute section `a` is a
`oneOf` of its SAID and an object of properties; attribute fields are its string leaves.

**What a holder elsewhere needs.** The issue and request stages read no table for the holder: they
learn it from its OOBI, from any host, and find where it takes messages from its root's end roles
and the locations its OOBI gave. A holder that is not a diddaemon account is reached when its root's
OOBI names a `mailbox`, `agent` or `controller` endpoint that takes CESR over HTTP. The Grant is
delivered through that endpoint, which must take a `/fwd` for the root (a mailbox) or the Grant
itself (an agent or the controller). Nothing is asked of the endpoint beyond that: it need not serve
the schema (`tests/kernel_outside_holder_test.ts` issues to a plain keri-ts controller that serves
none). The holder needs KRAM on, as keri-ts requires for the DH key exchange of an issuance.
`src/keri/schemas.ts` holds only the generic parsing and pinning. A tenant, `default` included, has
no schema until its manager or the operator pins one.

**Content-Security-Policy for the embedding page** (diddaemon's own is in
`src/adapters/http/security.ts`). The client library needs `script-src 'self' 'wasm-unsafe-eval'`
and nothing looser: the hashing and Argon2 code in keri-ts and cesr-ts compiles WebAssembly, and
nothing in the bundle generates JavaScript (no `new Function(`, no direct `eval(`, checked in the
built bundle on keri-ts 2.2.3, which, as 2.2.2 did, validates schemas with `@cfworker/json-schema`
4.1.6, an interpreter). Do not add `'unsafe-eval'`: signup, sign-in, enrollment, accepting,
presenting and re-checking credentials all run under diddaemon's own policy, which has none
(`tests/browser/*.spec.ts` in Chromium). `connect-src` must include the diddaemon origin (`/v1/*`,
`/keri/agent`, `/keri/custody`; the browser sends the covered `DIDDaemon-Tenant` header, which the
CORS allow-list names) and nothing else: the wallet relays everything through the account's agent on
that origin and refuses every other. IndexedDB, localStorage and `crypto.subtle` need no CSP entry.

## 6. Three-party flow

Parties: the issuer (a browser session on a service-led account with `issue`), the verifier
(likewise, with `verify`) and the holder (an edge-led account with `hold`). The RP's UI drives all
three; `apiBase` is the diddaemon origin.

1. **Each account:** `s = await openSession({apiBase, tenant, email, password})`; `signUp(s)`; user
   opens the emailed link and the page calls `verifyEmail(s, {token, operationId})`;
   `completeEnrollment(s)` until `ready` (an edge-led account's edge signs and posts the root's
   inception; a service-led account's agent authors it, and its edge adopts the accepted root).
   Later visits: `openSession({..., tenant, existing: true})` then `signIn(s)`; on a device that
   kept the edge secret and the seed, `openSession({apiBase, tenant})` with no password, then
   `signIn(s)`.
2. **Directory:** `readDirectory(apiBase, tenant)` gives the SAIDs of the schemas the tenant's
   issuers and verifiers use, each participant's root OOBI under its own agent and its capabilities,
   and each schema's data OOBI; the holder's root AID is `AccountSummary.group`.
3. **Issue:** issuer: `discoverRecipient(i, {email})` for the holder's `{aid, oobi}` when only its
   email is known, then `issueCredential(i, {schema, recipient: {oobi} or {aid}, attributes})`
   (`POST /v1/issuer/credentials`), poll `listIssued` or `GET /v1/credential-operations/{op}`; state
   stays `pending` (`exchange.state: "active"`, waiting on the holder). Holder: `listOffers(h)` then
   `acceptCredential(h, offer)`; the issuer's operation turns `issued`.
4. **Request and present:** verifier: `requestPresentation(v, {schema, holder, requestId})`, with
   `holder` the root AID, `{aid}` or `{oobi}`. Holder: `listRequests(h)` shows it, then
   `presentCredential(h, request, credential)`. Verifier polls `readPresentation(v, requestId)`
   until `verified` (or `failed`); keep `result.presented`. `failed` with no `result` and a
   top-level `reason` means the request itself failed (section 8).
5. **Re-check:** `verifyStored(v, result.presented)` returns the state the issuer's registry, as the
   tenant's observer holds it, opens to with the disclosures the verifier kept: `valid` while the
   registry's head is where the presentation disclosed it, `unknown` once it moved past (a
   revocation, or any later update), `unavailable` while the observer cannot answer. Treat `unknown`
   and `unavailable` as not valid; a new presentation request resolves `unknown`.
6. **Revoke:** issuer `revokeCredential(i, operationId)`; `listIssued` reaches `revoked`;
   `verifyStored` by the issuer now returns `revoked`, and by any other verifier `unknown`, after
   the observer's next pull. A new request and presentation of the same credential ends `failed`,
   reason revoked, at any verifier of the tenant: the verifier's Unblind asks the holder to open the
   revocation, and the holder's wallet then learns it. That verifier's `verifyStored` then returns
   `revoked`. Holder: `refreshCredentialStates(h)` then `listCredentials(h)` reads `revoked` after
   the observer's next pull, with no verifier asking.

## 7. Limits of this build that wait on keri-ts

| Limit                                     | Where                                           | Waits for                                                                                                                                                                                                                                                                            |
| ----------------------------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| One registry per credential               | issuance flow, `src/kernel/credentials.ts`      | keri-ts starts DH issuance only from a registry with no updates; treated as permanent (not re-verified on 2.2.3)                                                                                                                                                                     |
| Observer pull grows with every credential | each tenant's observer, `src/roles/registry.ts` | An incremental observer pull in keri-ts (kentbull/keri-ts#1135). Every 5 s pull re-ingests the registrar's whole store: about 1.4 KB per credential ever issued, 2.2 s at 100 registries and 200 s at 1000, so a revocation reaches verifiers after up to one interval plus one pull |

A verifier reads another issuer's registry only from the tenant's observer, which pulls only over
HTTPS (`observerSourceFromEnv`, `src/runtime/settings.ts`): on a plain-HTTP origin no observer
pulls, so every presentation of a credential another account issued reads `unavailable` and is not
admitted, and so does its re-check. A holder that never answers an Unblind keeps a revoked
credential at `unknown`: treat `unknown` as not valid.

The edge is non-transferable. Its key is held in memory while a session is open; the stretched salt
it derives from is kept on the device by default (section 2, SECURITY.md).
`/keri/custody/{tenant}/{agent AID}` takes CESR `POST`/`PUT` deliveries and, at `/seed`, the seed
request, and nothing else (section 5): it is how the custodian, a KERI peer of its account group,
receives the group's events. The root's inception and rotations are delivered there too, by the
root's lead.

**Known limits of the custodian-held wallet**:

- A relaying agent has no outbox and no acknowledgement. `sent` at the edge means the agent accepted
  the message; a failed onward send is logged at the agent and lost. It ends as the other party's
  exchange expiring, and `acceptCredential` and `presentCredential` do not wait for the agent to
  send it on.
- An unreachable member stalls its group's delivery queue: while an edge-led account's CustodyAgent
  is down, its account's group messages wait (`walletHealth` reads `custody-unreachable`).
- The relay boundary is an origin, not a path. Every agent of this service shares one origin, so a
  wallet's guard admits the whole origin; its reach is as wide as the page's `connect-src`.
- A `mailbox` role is never a query attester, hence a service-led account's root names its agent as
  both `agent` and `mailbox`; an edge-led account's root names `mailbox` only.
- Delegation, TEL receipting, witness TOTP and well-known authentication are refused behind a relay.
  The product uses none.
- Presentation history is restored by `listApplyThreads` and `exportApplyThread`, with its limits: a
  presentation the group opened with no Apply is not history, and a wallet that already sent a
  second, refused Offer keeps an incomplete thread, logged at each reconcile.
- A retained import refuses a Grant that re-presents a credential naming a presentation registry
  (keri-ts issue 1061). Direct issuance Grants are not affected.
- The `kramRefused` cue is transient, and after a restart an ejected expired Grant reads as unknown.
- Nothing is pruned: the agent keeps every exchange and stored message, and a fresh device re-reads
  the root's mailbox from its start.

## 8. Limits, timings and failure behavior

Measured before the custodian-held wallet, so the sign-in, enrollment and password-change figures
predate the refill and are indicative only (`tests/browser/*` on keri-ts 2.2.3, Chromium, two
workers, the two full runs of the final check; ranges are across them): an edge-led account's signup
to ready 6.9-8.0 s; a service-led account's 9.8-10.9 s, because it creates two agents (its
`ServiceAgent` and its CustodyAgent: keri-ts creating an empty keystore and two identifiers each);
confirm to ready 4.6-4.7 s for an edge-led account; a reload signs in from the kept values in
0.18-0.27 s; sign in with the password and no kept seed 1.2 s; a fresh device 1.0-1.4 s, of which
the seed request is 18-24 ms; issue to offer at the holder 1.9 s; accept to issued 2.8 s; request to
request at the holder 1.8 s; share to verified 2.6 s; re-check 0.2-0.8 s; revoke 2.3 s; re-check
after revoke 0.2-0.3 s; password change, submit to committed (two Argon2id stretches, the request,
the rotation authored and countersigned), 3.3-3.4 s; recovery, confirming the link to the account
page on a fresh device (one stretch, the rotation, the seed, a new wallet adopting the root), 2.6 s.
In the kernel test, request to the new edge active: an edge-led account's password change 0.8 s and
recovery 0.8 s, a service-led account's 1.1 s and 1.6 s. A stopped `ServiceAgent` opens in 9-14 ms,
answers its root's OOBI in about 20 ms against 4-5 ms warm, and takes a CESR delivery in about 60 ms
(not re-measured on 2.2.3). Fixed bounds: enrollment wait 180 s (client), an issuance's or a
request's 10 minutes until its exchange opens and a revocation's 10 minutes to anchor, offer or
agree waits 60 s (client), email links 15 min, 1,000,000 signed requests a minute per signer and
`requests_per_minute` per tenant (section 3), management requests within 5 minutes of the host
clock, 16 KiB bodies. An offered credential and a verifier's request stay answerable for the
exchange lifetime (15 min by default; KRAM, below).

### KRAM: how long an offer or a request stays answerable

KRAM is keri-ts's timeliness and replay protection. Every IPEX message, query and reply carries its
sender's date; each receiver refuses one that is older than its clock drift plus its lag, dated
further ahead than the drift, already seen, or dated after the exchange it belongs to closed. An
exchange closes at the date on its opening message (the issuer's Grant, the verifier's Apply) plus
the receiver's exchange lifetime, and keri-ts ends its own work on the exchange then. Each party
applies its own windows to what reaches it; nothing is negotiated. Every custody agent and
`ServiceAgent` runs KRAM with one configuration (`serverKramConfig` in `src/keri/kram.ts`,
overridable per deployment with `DIDDAEMON_KRAM_*_MS`, section 5). Exchange messages (`xip`, `exn`)
have their own row: both lags equal the exchange lifetime, because custody reads them from a mailbox
relay, and an issuer's Grant ships its whole KEL, which the edge relays event by event. The windows
below apply to everything else:

| Window               | Default | Bounds                                                                                                    |
| -------------------- | ------- | --------------------------------------------------------------------------------------------------------- |
| `clockDriftMs`       | 5 min   | How far a sender's clock may be from the agent's, either way. A holder's device clock is not ours.        |
| `singleKeyLagMs`     | 5 s     | How old, beyond the drift, a message signed by one key may arrive.                                        |
| `multiKeyLagMs`      | 60 s    | The same for a message a group signs (account roots are groups).                                          |
| `exchangeLifetimeMs` | 15 min  | How long an exchange an issuer or verifier opens stays answerable, from its opening message's date.       |
| `retentionMs`        | 1 h     | How long past those KRAM keeps its records, so an agent restarted within it still reads an expiry as one. |

Custody agents and `ServiceAgent`s take exchange messages the same way the wallet does, kept for the
retention. The browser wallet shares one number with the server: the exchange lifetime, which
`/v1/config` publishes and the client reads once per session before it opens the wallet or the
throwaway edge store (`walletKramConfig` in `src/keri/kram.ts`). keri-ts picks a message's row by
its exact route, then its message type, then the catchall, and requires each row's lags to fit
inside its lifetime. The wallet has three rows:

| Row          | Drift | Lags                | Lifetime            | Kept past it | Carries                                                                                                       |
| ------------ | ----- | ------------------- | ------------------- | ------------ | ------------------------------------------------------------------------------------------------------------- |
| `xip`, `exn` | 5 min | the server lifetime | the server lifetime | 1 day        | Exchange messages: the Grant, Apply or Offer that opens one, every later IPEX step, a group's `/multisig/*`.  |
| `~`          | 5 min | 1 day               | 1 day               | none         | Everything else it reads from its mailbox (keri-ts's `WALLET_KRAM_CACHES`): a holder may sign in hours later. |

The lags equal the lifetime because that is the most keri-ts allows and the least that takes every
message the wallet can still answer: an exchange message is taken up to the lifetime plus the drift
after its date, so a Grant or Apply that waited in the mailbox is listed while it is open. One read
later than that is refused, and its exchange is already closed. The record kept a day past the
deadline lets keri-ts read an exchange as expired rather than unknown.

**Retuning.** Changing `DIDDAEMON_KRAM_EXCHANGE_LIFETIME_MS` takes a restart, and a wallet reads the
new value when it next opens (a session open across the restart keeps the old one until then). KRAM
stores its rows in the wallet at first use and applies a change at the next open: a shorter lifetime
at once; a longer one only once the increase has elapsed on that device (keri-ts stages a raised
window so a restart cannot reopen what it already closed). Until then the wallet closes exchanges
early, the safe side: a holder is never shown an offer as answerable after the server stopped
listening, only sometimes not shown one the server still holds. An exchange open across the change
may end at either lifetime on either side (keri-ts records an exchange's deadline from its opening,
but checks each later message against the current row), so retune when none is open, or expect those
to fail. The drift of an existing row never changes; it is the wallet's own constant, not the
server's.

So an issuer's offer or a verifier's request stays answerable for 15 minutes from when its agent
made it, on both sides, and that agent stays running that long. The deadline is in the reads:
`exchange.deadline` on `GET /v1/credential-operations/{op}` while the issuance is open, `deadline`
on `GET /v1/verifier/requests/{id}` once the Apply is made. At the deadline the operation turns
`failed`. An issuance fails in step `expired`, its `expired_phase` names what it still waited for,
and its reason says the same in words:

```text
Issuance expired: the Grant's exchange deadline passed while it was waiting for the holder's key exchange reply
```

| `expired_phase`       | The reason ends with                  | What had not happened                                                                                          |
| --------------------- | ------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `holder_key_exchange` | `the holder's key exchange reply`     | The holder's wallet did not answer. It answers when the person accepts, so an offer nobody accepted ends here. |
| `holder_consent`      | `the holder's consent`                | The key exchange had not begun.                                                                                |
| `group_approval`      | `the approval of the group's members` | The issuing root's members had not signed the Grant, the key exchange query or the registry update.            |
| `registry_update`     | `the issuer's registry update`        | The holder answered, and the issuer's agent had not made the registry update that issues the credential.       |

`expired_phase` is null for an issuance that did not expire. Branch on it, never on the text of the
reason. An issuance reads `issued` once the registry update is anchored, so one whose holder never
admits the credential afterwards does not expire.

A request fails in step `agree` or `presentation` with this reason (keri-ts's own words):

```text
Request expired: The presentation reached its original exchange deadline
```

Issue again or ask again with a new `request_id`. On the holder's side the same deadline is in the
client: `Offer.deadline` and `PresentationRequest.deadline` (ISO 8601; null only for an answered
request whose record keri-ts has pruned or that was restored from custody), and `listOffers` and
`listRequests` stop listing an unanswered one at it. An answer after it would reach nobody: the
issuer's or verifier's agent refuses an Offer or a presented Grant dated past it without telling the
sender (the delivery answers 204), and the wallet's own KRAM drops it too, so keri-ts would wait on
it with no outcome. The client does not send it: `acceptCredential` and `presentCredential` reject
at once with `ExchangeExpiredError` (an `OperationFailedError`) whose `deadline` is the exchange's
and whose `reason` is keri-ts's: `lifetime`, KRAM's refusal of a message dated past its exchange's
deadline (the deadline passed before the answer began, or while `presentCredential` waited for the
verifier's Agree), or keri-ts's own text when it ended the exchange expired while the answer was
under way. The wallet page shows the deadline on each offer and request ("Answer by 10:42 (expires
in 14 min)"), and once it passes, that the issuer or verifier no longer accepts an answer. A Grant
presented inside the lifetime whose Unblind the holder answers too late is recorded `failed` with
`credential_state: unavailable`.

**A wrong clock.** The lifetime check has no drift allowance: KRAM compares the answer's date (the
holder's device clock) with the opening's date (the issuing or verifying agent's clock); the drift
only bounds how far a message's date may be from the receiver's clock. A device whose clock is
behind sees an offer dated in its future (it takes one up to 5 minutes ahead) and cannot answer it
until its clock passes the offer's date: until then the answer is refused as dated before its
exchange opened, by the issuer's or verifier's agent (the delivery answers 204) and by the wallet's
own KRAM, and keri-ts reports no outcome, so the answer times out with no reason. A device whose
clock is ahead loses that much of the window: its answers are dated later, and the client's
countdown, on the same clock, ends early by as much, so the two agree. A clock more than 5 minutes
behind cannot take an offer or a request at all; one more than 5 minutes ahead has every answer
refused as dated too far ahead. diddaemon corrects no clock; a holder whose answers fail must set
the device's clock.

What a caller must handle:

- **Operations end `failed`; they do not stay `pending` forever.** Every operation has one deadline.
  A rotation's step runs in a transaction; an enrollment, an issuance, a revocation and a verifier's
  request run as stages in the roles' Agents, which hold no transaction while they wait
  (`src/kernel/stages`). A throw is recorded and retried until the deadline. An operation turns
  `failed`, with a `reason` string and its `step`, at once when something cannot succeed on retry
  (invalid evidence, an unknown recipient, an issuance keri-ts ended), or at its deadline: an
  issuance or a verifier's request 10 minutes after it opened until its exchange opens, then the
  exchange's KRAM deadline (above); a revocation 10 minutes after it opened; an enrollment still
  waiting for the lead's signed inception when its sign-up's email proof expires (15 minutes after
  the sign-up; a delivered event that is not the expected inception is not told apart and ends there
  too). A holder that is ready but not yet reachable is not an unknown recipient: an edge-led
  account is ready before its browser names its agent the root's `mailbox`, and until then the
  holder's OOBI gives no route. The issuance or request learns the holder again after a growing
  pause, and one still without a route at its deadline fails with
  `Gave up: the deadline {time} passed: The holder is not reachable yet: ...`. A holder OOBI that
  does not answer, or answers 5xx, is likewise tried again until the deadline, which fails it with
  `... The holder's OOBI {url} failed: transport-failed` (or the status). One that answers another
  status fails at once (`Unknown recipient: the holder's OOBI {url} failed: http-404`), as do an
  OOBI that resolves without the named AID's key state
  (`The OOBI {url} does not carry the key state of
  {AID}`) and a bare AID the agent never resolved
  (`This account's agent has not resolved {AID}: name the recipient by its OOBI`). No reason quotes
  what a fetched URL answered. A rotation ends at the deadline its opener sets: the recovery proof's
  expiry, or 15 minutes after a password change's request; one that fails leaves the root as it was,
  the old password working, and custody has signed nothing for it. There is no count of repeated
  errors. `failed` is final and answers 200 like any finished operation; no route retries it. The
  reads that show it: `GET /v1/credential-operations/{op}`, `GET /v1/issuer/credentials`
  (`state: failed`, `reason`; a failed revocation reads `failed` with `Revocation failed: ...`, and
  the credential's registry state is then uncertain), `GET /v1/verifier/requests/{id}`
  (`state: failed`, top-level `reason`, `result: null`; a presentation the verifier refused is
  `failed` with `result.reason` instead), `GET /v1/operations/{id}` and the pairing read's
  `enrollment.reason`. What to do: stop polling, show `reason`, and start over with a new call
  (issue again, a new `request_id`). The client library's waits reject with `OperationFailedError`
  (`reason`): `completeEnrollment`, `signIn`, `acceptCredential`, `presentCredential` (for a
  wallet-side exchange keri-ts ended; `ExchangeExpiredError` past its deadline), and the new
  `waitForOperation(session, operationId)` and `waitForPresentation(session, requestId)`, which poll
  a service-led account's routes.
- **A failed signup is not recoverable by signing up again.** The account stays `pending` and keeps
  its email and edge key, so confirming a new signup with them is refused with 409 (the message says
  an earlier sign-up could not be completed). It leaves behind that account's CustodyAgent (a
  keystore directory and its registry row) and an unused custodian. There is no reset route in this
  build.
- **`ServiceAgent`s start on demand and stop when idle; a restart cuts what is in flight.** Each
  service-led account's agent runs only while it has work: a request to its path or an open
  operation of its account starts it (a stopped agent answered its root's OOBI in about 20 ms
  against 5 ms warm), and it stops ten minutes after its last use. It never stops by idle time while
  an operation of its account is open (the kernel loop uses it on every pass) or while keri-ts still
  runs one of its exchanges or holds a message for delivery; a caller sees nothing of the lifecycle
  but those milliseconds. A process restart is different: keri-ts resumes a group's issuance from
  its stores, so it completes without being reissued. One that keri-ts reports ended fails with
  keri-ts's reason, or, once expired, with the reason above that names what it waited for. Reissue a
  failed one (`tests/kernel_credentials_test.ts` restarts the agent mid-issuance).
- **No one sends the holder a revocation; its wallet reads it.** `HeldCredential.status` is the last
  state the wallet learned. `refreshCredentialStates(h)` reads the registry of each held credential
  from the tenant's observer (`GET {observer}/registries/{registry}`, open to anyone: the issuer's
  KEL and the registry's TEL, no opening) into the wallet's own store, which verifies it and opens
  the revocation from the registry root it holds; call it before `listCredentials` wherever the list
  should follow the issuer. It resolves with the registries that gave no evidence (the observer
  down, stale, or not holding the registry yet), whose credentials keep their last state. Without it
  the wallet still learns a revocation when a verifier that knows it asks the wallet to open it (the
  Unblind query), and every verifier of the tenant knows it once the tenant's observer pulled it, so
  a presentation is refused as revoked either way.
- A signup returns 202 before anything is verified; email delivery is a separate durable outbox.
- A held credential is in the wallet's IndexedDB, and the account's agent holds a copy of what the
  wallet holds (a result not yet pushed is pushed at the next sign-in). A failed issuance does not
  release the one-registry-per-credential registry.
- `/readyz` answers ok only once the database and every KERI role answer; until then it is 503
  `starting`. Wait for it before the first signup after a cold start.

## 9. Local recipe

diddaemon on one machine next to an RP development server on a second local origin, with email
capture instead of delivery. Run from the repository root (the baseline migration and `web/dist` are
read relative to it); needs Deno, Node and a local PostgreSQL.

```sh
createdb diddaemon_local_test                 # capture mode needs a name ending in _test
export DATABASE_URL=postgres://localhost:5432/diddaemon_local_test
export DIDDAEMON_DATA_DIR="$PWD/.data/local"  # role stores; .data/ is git-ignored
export DIDDAEMON_SECRET_FILE="$DIDDAEMON_DATA_DIR/runtime.json"
export DIDDAEMON_INITIALIZE_SECRETS=1         # create the secret file on first start
export DIDDAEMON_ENV=test DIDDAEMON_TEST_EMAIL_CAPTURE=1
export HOST=127.0.0.1 PORT=8000 PUBLIC_ORIGIN=http://127.0.0.1:8000
export DIDDAEMON_AGENT_PORT=8101 DIDDAEMON_CUSTODY_PORT=8102
export DIDDAEMON_ALLOWED_ORIGINS=http://127.0.0.1:5173
export DIDDAEMON_SIGNUP_GRANTS="issuer@example.test=service:issue:Example Issuer;verifier@example.test=service:verify:Example Verifier"
npm ci && npm run build:web                   # diddaemon's own signup and confirm pages
deno task start
# Ready when the database and the roles answer.
until curl -fsS http://127.0.0.1:8000/readyz > /dev/null; do sleep 1; done
```

- **Capture mode.** `DIDDAEMON_TEST_EMAIL_CAPTURE=1` starts only with `DIDDAEMON_ENV=test`, a
  loopback `HOST`, a loopback `PUBLIC_ORIGIN` and a database whose name ends in `_test`
  (`src/runtime/main.ts`, `createApp`). Nothing is sent. Signup then accepts only `@example.test`
  addresses (403 otherwise). The messages are kept in memory (the last 1000) and are gone after a
  restart.
- **Reading the confirmation link.** `GET $PUBLIC_ORIGIN/__test/emails?email=<address>` answers
  `{"messages": [{"email", "kind": "verification", "url", ...}]}`; take the last message of kind
  `verification`. Its `url` is
  `PUBLIC_ORIGIN/verify-email?operation_id=<uuid>&email=<address>&token=<43 chars>`. Open it in a
  browser (diddaemon's page asks for the password and confirms), or pass `token` and `operation_id`
  to `verifyEmail` in the session that signed up. The route sets no CORS headers, so read it from
  the test process, not from the RP page:

  ```sh
  curl -s "http://127.0.0.1:8000/__test/emails?email=alex@example.test" |
    jq -r '[.messages[] | select(.kind == "verification")][-1].url'
  ```

  `tests/browser/account-flow.ts` (`emailLink`) does the same from Playwright.
- **`DIDDAEMON_ALLOWED_ORIGINS`.** Exact origins, comma-separated, no path or trailing slash;
  `http://localhost:5173` and `http://127.0.0.1:5173` are different origins. Keep the RP page on a
  loopback address too: Chromium refuses a public page's calls to a loopback diddaemon.
- **`DIDDAEMON_SIGNUP_GRANTS`.** Entries separated by `;`, each
  `email=lead:capability[,capability]:Display Name` (`signupGrantsSetting`, `src/runtime/main.ts`,
  which writes them as the signup grants of tenant `default` at every start). The lead is `edge` or
  `service`; the capabilities are `hold`, `issue` and `verify`, as that lead supports them (an
  edge-led account holds, a service-led account issues and verifies); the name is everything after
  the second `:` and is required. The email is lower-cased. A malformed entry, or a profile the
  service cannot run (another lead's capability, a name another participant of `default` already
  shows), stops startup. Those emails get that profile when they sign up through the ordinary flow
  (diddaemon's `/signup` page or `signUp`); each may use every schema `default` pinned. One issuer
  and one verifier are shown above. The grants are upserted: an entry the setting no longer names is
  **not** deleted, and stays until it is deleted through the Tenancy API (`deleteSignupGrant`, as
  the operator); an account already created from a grant keeps its profile either way. `default`
  starts with no schema: pin one as the operator (section 10.5), which needs
  `DIDDAEMON_OPERATOR_INCEPTION`.
- **Capture mode** accepts only `@example.test` addresses for sign-up. Outside it, anyone with a
  verified email may sign up to any tenant.
- **Ports.** `PORT` is the only public listener; the two role ports are loopback only. To run a
  second instance on the same machine, change all three and use another database and data directory.
- **Readiness.** `/readyz` answers ok once the database and the agent and custody roles answer
  (`src/runtime/main.ts`).
- **Starting over.** Stop the process, then `dropdb diddaemon_local_test` and
  `rm -rf "$DIDDAEMON_DATA_DIR"` together: the role stores and the database rows refer to each
  other.

## 10. Tenancy: a relying party as a tenant

Read from the code on main (`src/adapters/http/tenancy.ts`, `src/tenancy/*`,
`src/account-profile.ts`, `src/accounts.ts`, `src/adapters/http/app.ts`). A relying party that runs
its own server is a **tenant**. The browser client (sections 2 to 6) is unchanged for a person; what
tenancy adds is a tenant name every signed call carries, and a Tenancy API the relying party's
server signs with an AID of its own. The examples use a tenant named `acme`.

### 10.1 The model

- A **tenant** is one row: an immutable lowercase name (3 to 32 characters,
  `^[a-z][a-z0-9-]{1,30}[a-z0-9]$`, so it can never be read as a 44-character AID), a title, the AID
  bound to it, a status (`active` or `suspended`) and a `requests_per_minute` limit. The row holds
  tenant policy only and says nothing about the tenant's accounts. The name is the id: it is the
  header value, the URL segment, the keystore directory and a frame in the edge derivation, so it
  cannot change.
- `default` is reserved. Self-service accounts on a deployment are tenant `default`, and its AID is
  the **operator**'s, read from `DIDDAEMON_OPERATOR_INCEPTION` at every start. The operator
  registers the other tenants with the same library a tenant's server uses; there is no admin flag
  and no command line.
- An **account** belongs to one tenant for life. An email is unique per tenant, so one person can
  hold an account in two tenants; an edge key is unique per host, which the tenant-salted derivation
  (section 2) keeps from ever colliding for one person and password.
- An account's **profile** is stored on the account and nowhere else: its `lead` (`edge` or
  `service`, fixed at enrollment), its `capabilities` (`hold`, `issue`, `verify`), its `schemas`
  (the pinned schema SAIDs it may issue and request; null means every schema the tenant pinned) and
  its display name (required when it issues or verifies). Every "may this account do X" check reads
  this profile. It comes from one of three places, and the account's own row is the authority
  afterwards:
  - **Manager enrollment** (`POST /v1/tenants/{tenant}/accounts`) states it in the request body.
  - **Self-service sign-up** gets the tenant's **signup grant** for the email if the manager
    registered one, else the default profile: `lead: "edge"`, `capabilities: ["hold"]`, no schema
    restriction, no display name. A grant is how a service-led account whose owner signs up in a
    browser (and so derives its own edge, which a manager cannot do for it) is authorized in
    advance.
  - **An account grant** replaces an existing account's capabilities, schema restriction and display
    name later. The lead never changes.
- A profile is resolved when the account is **created**: for a sign-up, in the transaction in which
  the email proof verifies (`Registrations.enroll`, `src/registration/registrations.ts`), not when
  the sign-up was requested, so a grant changed between the two takes effect. A signup grant is
  **not consumed**: it is read at each sign-up of its email and copied onto the account, so a
  released and repeated sign-up gets the same profile. Changing or deleting a grant afterwards does
  not touch an account that exists; use its account grant for that.
- **Which capabilities each lead supports today** (`SUPPORTED`, `src/account-profile.ts`): an
  edge-led account `hold`, a service-led account `issue` and `verify`. A profile naming another
  capability for its lead is refused `invalid_profile`. The model is independent of the structure;
  the runtime is not yet, and one table says where it stops.
- **Display names are unique** among a tenant's accounts that issue or verify, compared trimmed and
  case-insensitively, so one participant cannot pass for another in the tenant's directory. A
  profile that issues or verifies with a name another such account of the tenant shows (in any
  status) is refused 409 `display_name_taken`, wherever it is written: a manager's enrollment, a
  signup grant, an account grant and the account a sign-up's proof creates. A grant is checked
  against the tenant's accounts, not against other grants, so two signup grants may name the same
  display name and the second sign-up is then refused. A holder's name is not listed and not
  constrained, and another tenant's names never collide. The check is `checkTenantProfile`,
  `src/tenancy/profiles.ts`, and it runs under a lock per tenant.
- The tenant's **manager** is the signer whose AID is the tenant's bound AID. The host trusts the
  key in the AID's signed inception and does not follow rotations: a tenant AID that rotates or
  loses its key is re-bound by the operator (`updateTenant` with a new `inception`). Make a
  transferable AID and do not rotate it. A manager's blast radius is its own tenant: it can enroll
  accounts there with any profile the service can run and grant `issue` and `verify`, so a
  compromised manager key can issue in the tenant's name; it cannot reach another tenant, change an
  account's lead or act as the operator.
- Each tenant has its own Agency in the custody and agent processes: its accounts' agents are at
  `PUBLIC_ORIGIN/keri/{role}/{tenant}/{agent AID}` and its keystores under
  `roles/{role}/{tenant}/{account}`. This is ownership, addressing and accounting. It is not a KERI
  isolation boundary: agents of all tenants share one origin and one process per role (section 7).

### 10.2 Holding the tenant's AID on the relying party's server

The caller library is `src/tenancy/client.ts`. Its imports are `cesr`, `src/signing/http.ts` and
`src/account-profile.ts` (the capability vocabulary), nothing Deno-only or browser-only, and it runs
under Deno and Node 24. Install `@diddaemon/client/tenancy/client`
(`npm install @diddaemon/client`). The server needs:

- Node 24, `keri-ts` 2.3.0 and `effection` 3.6.0 (keri-ts runs inside an Effection scope);
- an LMDB keystore: `createHabery` from `keri-ts/db/lmdb` opens one on disk through the `lmdb` npm
  package, with a passcode (`bran`) the server keeps secret.

```ts
import { call, run } from "effection";
import { createHabery } from "keri-ts/db/lmdb";
import {
  habInception,
  habSigner,
  readTenant,
  tenantClient,
} from "@diddaemon/client/tenancy/client";

await run(function* () {
  const hby = yield* createHabery({
    name: "acme",
    headDirPath: "/var/lib/acme/keri",
    skipConfig: true,
    bran: process.env.ACME_KEYSTORE_BRAN!,
  });
  try {
    // One transferable, single-key identifier; the same one on every start.
    const hab = hby.habByName("acme") ?? hby.makeHab("acme");
    const inception = habInception(hab); // what the operator registers (10.3)
    const acme = tenantClient({
      origin: "https://diddaemon.example.org",
      tenant: "acme",
      ...habSigner(hab), // { aid, signer }
    });
    console.log(hab.pre, yield* call(() => readTenant(acme)));
  } finally {
    yield* hby.close(true);
  }
});
```

`tests/node/tenant-client.ts` is this recipe as a runnable script
(`node tests/node/tenant-client.ts` under Node 24): it opens the keystore, makes the AID, exports
its inception and signs one request that diddaemon's verifier accepts. The library takes a signer
and an AID, not a Habery, so a plain Ed25519 seed (a non-transferable `B` identifier) works as well
if LMDB gives trouble. Do not import `session.ts` or `credentials.ts` on a server (section 2).

The library's exports (each function that names a tenant takes it last and defaults to the client's
own; only the operator may name another):

| Who      | Functions                                                                                                              |
| -------- | ---------------------------------------------------------------------------------------------------------------------- |
| Any      | `tenantClient({origin, tenant, aid, signer})`, `habSigner(hab)`, `habInception(hab)` (refuses an AID that has rotated) |
| Operator | `registerTenant`, `updateTenant`, `listTenants`                                                                        |
| Manager  | `readTenant`, `readUsage`, `pinSchema`, `listSchemas`                                                                  |
| Manager  | `listSignupGrants`, `putSignupGrant`, `deleteSignupGrant`, `readAccountGrant`, `putAccountGrant`                       |
| Manager  | `enrollAccount`, `readEnrollment`, `startRotation`, `readRotation`                                                     |

A refused request throws `TenancyError` with `status`, `message` and `code`. The types it exports
include `TenantView`, `TenantPatch`, `TenantUsage`, `PinnedSchema`, `SignupGrant`, `AccountGrant`,
`Grant` (`{capabilities, display_name?, schemas?}`), `EnrollmentStarted`, `EnrollmentView`,
`RotationStarted`, `RotationView`, and `AccountLead` and `Capability`, the same types
`@diddaemon/client/session` exports.

It also exports two values, `@diddaemon/client/session` too, so a server need not copy the
vocabulary: `CAPABILITIES`, the readonly list `["hold", "issue", "verify"]` that `Capability` is
derived from, and `SUPPORTED_CAPABILITIES`, the table from each lead to the capabilities its runtime
implements (`edge`: `hold`; `service`: `issue`, `verify`), which is what the service refuses a
profile against. They come from `src/account-profile.ts`.

### 10.3 Registration (by the operator)

A relying party sends the operator four things, none secret:

| What                   | Notes                                                                                                                                               |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| The AID's inception    | `habInception(hab)`: the AID's signed inception event, base64 CESR. One Ed25519 key (`D` or `B` prefix), threshold 1, no witnesses, not delegated.  |
| A tenant **name**      | 3 to 32 lowercase characters; permanent (for example `acme`).                                                                                       |
| A **title**            | 1 to 200 characters; shown to the person in the notice email of a manager-started key replacement (for example "Acme").                             |
| Its browser **origin** | Added to `DIDDAEMON_ALLOWED_ORIGINS` by the operator (a redeploy) so the relying party's pages may call `/v1/*` and `/keri/*`. A server needs none. |

The operator's server runs the library with the operator's own AID, whose inception is the value of
`DIDDAEMON_OPERATOR_INCEPTION`:

```ts
const operator = tenantClient({ origin, tenant: "default", ...habSigner(operatorHab) });
await registerTenant(operator, {
  name: "acme",
  title: "Acme",
  inception, // from the relying party
});
```

Registering the same name with the same AID again answers 200 with the same tenant; with another AID
it is 409 `tenant_exists`. The AID is not unique to a tenant: one AID may manage a staging and a
live tenant. Registration binds the tenant and lists no accounts. A new tenant has only the default
sign-up profile, an edge-led holder. To have issuers and verifiers, its manager pins the schemas
(10.5), then either enrolls those accounts (`enrollAccount`, with a profile) or grants their emails
a signup grant (`putSignupGrant`) and lets their owners sign up in a browser.

### 10.4 Signing a Tenancy request

A Tenancy request is signed exactly like an edge request (section 3), by the tenant's AID instead of
an edge: `signify-resource` is the tenant's AID, `keyid` its key, and `DIDDaemon-Tenant` is the
tenant's name (`default` for the operator), covered by the signature. `signHttpRequest` does it; the
library's calls set all of it. The host clock matters: a manager's `created` must be within 5
minutes of the host's, else 401 `stale_request` (`docs/http-request-signing.md`). A stock KERI
signer with the default four covered fields is refused, because the covered list must be exact.
Under `/v1/tenants` the server accepts `GET`, `POST`, `PUT` and `DELETE` (every other `/v1` route
takes `GET` and `POST`); a `PUT` body is bounded like a `POST` body, at 16 KiB.

The gate answers, in order: 400 `tenant_required` (header missing or malformed), 404
`unknown_tenant`, 401 (signature, or a signer the tenant does not know), 401 `stale_request`, 403
`tenant_suspended`, 429 `rate_limited`, then 403 `wrong_signer` for a manager on an edge route or an
edge on a Tenancy route.

### 10.5 The Tenancy API

All JSON; errors `{message, code?}`. `{tenant}` is the caller's tenant, except where the operator
(the manager of `default`) may name another.

**Tenant view:**
`{name, title, aid, status, requests_per_minute, agency: {custody, agent},
created_at}`.
`agency.custody` and `agency.agent` are the tenant's two base URLs,
`PUBLIC_ORIGIN/keri/custody/{tenant}` and `PUBLIC_ORIGIN/keri/agent/{tenant}`.

| Route (signer)                                                           | Body                                                                                                                                                                                                                                                                                                                                                           | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /v1/tenants/{tenant}` (manager; operator: any)                      |                                                                                                                                                                                                                                                                                                                                                                | 200 tenant view. 404 `unknown_tenant`. 403 `not_operator` for another tenant by a manager.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `GET /v1/tenants/{tenant}/usage?period=YYYY-MM` (manager; operator: any) |                                                                                                                                                                                                                                                                                                                                                                | 200 `{tenant, period, usage: {requests, enroll, rotate, issue, revoke, request, verify}, accounts: {edge, service}, agents: {custody, agent}}`: the month's counters (requests admitted, operations opened by kind), the ready accounts by lead and the agents, counted when asked. 400 for a missing or malformed `period`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `POST /v1/tenants/{tenant}/accounts` (manager)                           | exactly `{email, edge, operation_id, lead, capabilities}` and, optionally, `display_name` and `schemas`: the new account's email, its first edge's signed inception (base64 CESR) derived with `deriveEdge({tenant, email, password})` exactly as at sign-up, the caller's UUID, and the account's profile (`lead` has no default; `capabilities` may be `[]`) | 202 `{operation_id, state: "enrolling", status_url}`. No email proof: the manager's signature vouches for the email, and the enrollment runs at once. The account gets the profile in the body: signup grants are not read. The browser then finishes as after sign-up: it signs in with that password, follows the pending edge's pairing read and calls `completeEnrollment`. A service-led account does credential work only once its edge has named the account's agent its mailbox: `completeEnrollment` does it, and a caller with no wallet calls `authorizeAgent(session)` as the edge. Until then the enrollment reads `awaiting_edge` and the issue, revoke and presentation-request routes answer 409 `edge_not_authorized`. The same operation and edge again answers the same. 400 for an invalid email, UUID or edge, and 400 `invalid_profile` for a profile the service cannot run (below). 409 `display_name_taken` (below); `account_exists` when the email has an account (rotate it with R2), `enrolling` while another enrollment of the email runs, `edge_taken` for a key already enrolled or revoked, `enrollment_failed` when this operation failed, `operation_conflict` for the operation id used by another request. An earlier failed enrollment of the email is released, so a new operation retries it. 403 `wrong_signer` for another tenant's name. |
| `GET /v1/tenants/{tenant}/accounts/{operation_id}` (manager)             |                                                                                                                                                                                                                                                                                                                                                                | 200 `{operation_id, state: "enrolling"\|"awaiting_edge"\|"done"\|"failed", step, reason? (failed), account: {id, email, aid}, edge: {aid, status?, agent_authorized? (service-led)}}`, as R4. `awaiting_edge`: a service-led account is ready but its edge has not named its agent its mailbox (above). `account.email` is null and `edge.status` absent once a later enrollment released this failed one. 404 unless an enrollment with that id belongs to an account of this tenant.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `POST /v1/tenants/{tenant}/rotations` (manager, R2)                      | exactly `{email, edge, operation_id}`: the account's email, the new edge's signed inception (base64 CESR, as `session.edge.inceptionBase64`), the caller's UUID                                                                                                                                                                                                | 202 `{operation_id, state: "rotating", status_url}`. The same operation and edge again answers the same, whatever the rotation's state. 400 for an invalid email, UUID or edge. 404 `no_account` when the tenant has no ready account with that email. 409 for a rotation, issuance or revocation already open on the account, the key already enrolled or revoked, or the operation id used by another request. 403 `wrong_signer` for another tenant's name.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `GET /v1/tenants/{tenant}/rotations/{operation_id}` (manager, R4)        |                                                                                                                                                                                                                                                                                                                                                                | 200 `{operation_id, state: "rotating"\|"awaiting_edge"\|"done"\|"failed", step, reason? (failed), account: {id, email, aid}, edge: {aid, status?: "pending"\|"active"\|"revoked", agent_authorized? (service-led)}}`. `awaiting_edge`: a service-led account's new edge has not yet named its agent its mailbox (`authorizeAgent`). `step` is the kernel step it is at, or failed in. `edge.status` is absent once a later rotation replaced a failed one's never-activated edge. 404 unless a rotation with that id belongs to an account of this tenant.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

**Profiles and grants.** A manager grants within its own tenant and the operator within any; another
tenant named by a manager is 403 `not_operator`, an unknown tenant (named by the operator) 404
`unknown_tenant`, and an edge signing any of these is 403 `wrong_signer` at the gate (10.4). Grants
are addressed by email, percent-encoded in the path, because every other manager route names an
account by email and a manager never learns the account id of a self-service sign-up. The view of a
signup grant and of an account grant is the same,
`{email, lead, capabilities, schemas, display_name}`, with `schemas` and `display_name` null when
absent.

| Route (signer)                                                               | Body                                                                                  | Answer                                                                                                                                                                                                                                                                                                                                                                           |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /v1/tenants/{tenant}/signup-grants` (manager; operator: any)            |                                                                                       | 200 `{grants: [view]}` by email.                                                                                                                                                                                                                                                                                                                                                 |
| `PUT /v1/tenants/{tenant}/signup-grants/{email}` (manager; operator: any)    | exactly `{lead, capabilities}` and, optionally, `display_name` and `schemas`          | 200 the grant's view; a grant for the email is replaced. 400 `invalid_profile`; 409 `display_name_taken`. Sign-ups of the email from then on get this profile; accounts that exist are untouched.                                                                                                                                                                                |
| `DELETE /v1/tenants/{tenant}/signup-grants/{email}` (manager; operator: any) |                                                                                       | 200 `{email, deleted}`, `deleted` false when there was no grant. Later sign-ups of the email get the default profile.                                                                                                                                                                                                                                                            |
| `GET /v1/tenants/{tenant}/account-grants/{email}` (manager; operator: any)   |                                                                                       | 200 the account's own grant: its lead, capabilities, schemas and display name. 404 `no_account` when the tenant has no account with that email (any status).                                                                                                                                                                                                                     |
| `PUT /v1/tenants/{tenant}/account-grants/{email}` (manager; operator: any)   | exactly `{capabilities}` and, optionally, `display_name` and `schemas`; **no `lead`** | 200 the account's new grant. It replaces the capabilities, the schema restriction and the display name together; omitting `schemas` or `display_name` clears them. The account's next request is authorized by it; credentials it already issued keep their state. 400 `lead_fixed` when the body has `lead`; 404 `no_account`; 400 `invalid_profile`; 409 `display_name_taken`. |

**Refusal codes of the profile and grant routes**

| Code                 | Status | When                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| -------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `invalid_profile`    | 400    | `lead` is neither `edge` nor `service`; `capabilities` is not a list of `hold`, `issue` and `verify`; the lead does not support one of them (`SUPPORTED`, above) or the list repeats one; `display_name` is not a string or null, or is blank; an account that issues or verifies has no display name; `schemas` is not null or a list of 44-character SAIDs, or names a schema the tenant has not pinned (another tenant's included). A body with other or missing fields is 400 without a code. |
| `display_name_taken` | 409    | The display name of an account that issues or verifies is already shown by another account of the tenant that issues or verifies (trimmed, case-insensitive). At sign-up it is the answer of `POST /v1/auth/verify-email` (with the code) when the grant for the email can no longer be stored.                                                                                                                                                                                                   |
| `lead_fixed`         | 400    | An account grant carries `lead`: the lead fixes the account's group and never changes.                                                                                                                                                                                                                                                                                                                                                                                                            |
| `no_account`         | 404    | The tenant has no account with that email (account grant), or no ready one (rotation).                                                                                                                                                                                                                                                                                                                                                                                                            |
| `not_operator`       | 403    | A manager names another tenant's tenant view, usage, schemas, signup grants or account grants, or calls an operator-only route; and every operator route when `DIDDAEMON_OPERATOR_INCEPTION` is unset.                                                                                                                                                                                                                                                                                            |
| `wrong_signer`       | 403    | An edge signs a Tenancy route; or a manager starts or reads another tenant's enrollments and rotations (`accounts`, `rotations`: only a tenant's own manager does, the operator included).                                                                                                                                                                                                                                                                                                        |
| `unknown_tenant`     | 404    | The tenant the header or the path names is not registered.                                                                                                                                                                                                                                                                                                                                                                                                                                        |

A sign-up never carries a profile: `POST /v1/auth/signup` takes exactly
`{email, edge,
operation_id}` and `POST /v1/auth/verify-email` exactly
`{token, edge, operation_id}`, and any other field is 400. So a self-service sign-up cannot gain
`issue` or `verify` except through a grant the manager registered for its email.

Operator-only (header `default`; others get 403 `not_operator`, and without
`DIDDAEMON_OPERATOR_INCEPTION` nobody is the operator):

| Route                       | Body                                                                    | Answer                                                                                                                                                                                                                                                  |
| --------------------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /v1/tenants`          | exactly `{name, title, inception}`                                      | 201 tenant view; 200 the same for the same name and AID again. 409 `tenant_exists`; 400 `invalid_name` (also `default`), `invalid_inception`.                                                                                                           |
| `GET /v1/tenants`           |                                                                         | `{tenants: [view]}`                                                                                                                                                                                                                                     |
| `POST /v1/tenants/{tenant}` | a non-empty subset of `{title, status, requests_per_minute, inception}` | 200 tenant view. `status` is `active` or `suspended` (a suspended tenant's signed requests answer 403 `tenant_suspended`); `inception` re-binds the AID. 400 for `status` or `inception` on `default` (the environment binds it). 404 `unknown_tenant`. |

`requests_per_minute` is a positive whole number.

**Schemas.** A tenant pins the credential schemas its issuers and verifiers use; every service-led
account's agent of the tenant gets them (section 5, Schemas). The list says nothing of what a wallet
may receive, hold or present: a holder takes any credential whose schema it resolved. Schema view:
`{said, name, title, fields, oobi}`, with `oobi` the tenant's data OOBI below.

| Route (signer)                                               | Body                                       | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------------------------ | ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /v1/tenants/{tenant}/schemas` (manager; operator: any) | exactly `{name, oobi}` or `{name, schema}` | 201 schema view; 200 the same for the same SAID and name again. `oobi` is an http or https data OOBI whose last path segment is the SAID, fetched once (10 s, 64 KiB at most); `schema` is the SAIDified JSON object (the signed body is at most 16 KiB). `name` is 1 to 64 of `A-Za-z0-9_.-`, unique in the tenant. 400 `invalid_schema`: unparseable, not an ACDC schema the issuer route can check, a SAID other than the OOBI's, or a fetch that failed or was too big. 409 `schema_name_taken`: the name pinned to another SAID, or the SAID under another name. 404 `unknown_tenant`; 403 `not_operator` for another tenant by a manager. |
| `GET /v1/tenants/{tenant}/schemas` (manager; operator: any)  |                                            | 200 `{schemas: [view]}` in pinning order.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `GET /v1/tenants/{tenant}/oobi/{said}` (unsigned)            |                                            | 200 the raw schema bytes (`application/schema+json`); 404 otherwise. Holders and verifiers outside diddaemon resolve it as a data OOBI.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

A profile's `schemas`, when not null, is the list of pinned schema SAIDs the account may issue and
request (null: every schema the tenant pinned); issuing or requesting another is 403
`schema_not_granted`, one the tenant has not pinned 400. There is no unpin: credentials already
issued keep validating, and an account's restriction stops new issuance. The library has
`pinSchema(client, {name, oobi} | {name, schema}, tenant?)` and `listSchemas(client, tenant?)`
(`src/tenancy/client.ts`).

**The library's calls for profiles and grants** (`src/tenancy/client.ts`):

| Call                                                                                             | Route and result                                                                                        |
| ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------- |
| `listSignupGrants(client, tenant?): SignupGrant[]`                                               | `GET .../signup-grants`                                                                                 |
| `putSignupGrant(client, email, {lead, capabilities, display_name?, schemas?}, tenant?)`          | `PUT .../signup-grants/{email}`: the `SignupGrant`                                                      |
| `deleteSignupGrant(client, email, tenant?): boolean`                                             | `DELETE .../signup-grants/{email}`: whether there was one                                               |
| `readAccountGrant(client, email, tenant?): AccountGrant`                                         | `GET .../account-grants/{email}`; `TenancyError` 404 `no_account`                                       |
| `putAccountGrant(client, email, {capabilities, display_name?, schemas?}, tenant?): AccountGrant` | `PUT .../account-grants/{email}`; the type has no `lead`, so `lead_fixed` is for a caller that adds one |
| `enrollAccount(client, {email, edge, operationId, lead, capabilities, display_name?, schemas?})` | `POST .../accounts`: `EnrollmentStarted`                                                                |

A manager enrolling a holder and an issuer, and granting a verifier's sign-up:

```ts
await enrollAccount(acme, {
  email: "alex@acme.example",
  edge: alexEdge, // deriveEdge({ tenant: "acme", email, password }).inceptionBase64
  operationId: crypto.randomUUID(),
  lead: "edge",
  capabilities: ["hold"],
});
await enrollAccount(acme, {
  email: "issuer@acme.example",
  edge: issuerEdge,
  operationId: crypto.randomUUID(),
  lead: "service",
  capabilities: ["issue"],
  display_name: "Acme Issuer",
  schemas: [addressSaid], // optional: only this pinned schema
});
await putSignupGrant(acme, "verifier@acme.example", {
  lead: "service",
  capabilities: ["verify"],
  display_name: "Acme Verifier",
});
// Later: the issuer may also verify, and may use every schema again.
await putAccountGrant(acme, "issuer@acme.example", {
  capabilities: ["issue", "verify"],
  display_name: "Acme Issuer",
});
```

### 10.6 What the browser client sees of tenancy

The browser client changes in these ways:

- `openSession({apiBase, tenant, ...})`: `tenant` is required, kept as `Session.tenant`, and sent as
  `DIDDaemon-Tenant` on every signed call (`signRequest`, `signedFetch`, `apiCall`). diddaemon's own
  pages pass `default`.
- The edge derivation takes the tenant: `deriveEdge({tenant, email, password})`,
  `stretchEdgeSalt(tenant, email, password)`, `edgePublicSalt(tenant, email)`. The same email and
  password give a different edge in each tenant (section 2; `docs/client-edge-key-derivation.md`).
  Accounts derived without a tenant are not reachable: none survives the wipe.
- The device store's `localStorage` keys carry the tenant: `diddaemon/edge-secret/{origin}/{tenant}`
  and `diddaemon/seed/{origin}/{tenant}/{edge AID}` (section 2), so one origin signed in to two
  tenants keeps two separate sessions.
- Schemas are their issuers', not compiled in: the directory lists the ones the tenant's issuers and
  verifiers use, with their data OOBIs `/v1/tenants/{tenant}/oobi/{said}`. The wallet does not read
  that list: it resolves the schema of each credential from the account's agent (section 5,
  Schemas).
- `readDirectory(apiBase, tenant)` reads the unsigned `GET /v1/tenants/{tenant}/directory`,
  `{participants, schemas}`: the ready accounts of the tenant that issue or verify, and the pinned
  schemas. The pairing read and `AccountSummary` carry the account's `lead` and `capabilities`, so a
  page shows a wallet to an account that holds and an issuer or verifier console to one that issues
  or verifies.
- Agent URLs and OOBIs carry the tenant: `/keri/{role}/{tenant}/{AID}`, a service-led account's OOBI
  is `/keri/agent/{tenant}/{AGa}/oobi/{R}/agent/{AGa}` and an edge-led account's
  `/keri/custody/{tenant}/{AGc}/oobi/{R}/mailbox/{AGc}`. The client follows the URLs the pairing
  read and the directory give it; it builds none itself. The header is ignored on `/keri/*`: the
  path names the tenant there.
- Issuing and requesting take any holder by OOBI, whatever its tenant or host. Discovery by email
  stays inside the caller's tenant unless another tenant opts in: `{tenant, email}` is answered only
  by a tenant that granted the issuer's root (otherwise 404 `no_holder`). The participants are the
  caller's tenant's, and `learnDirectory` also resolves the directory's pinned `issuers` (section
  10.10).

### 10.7 Web paths

diddaemon's own pages serve every tenant under a path prefix: `/t/{tenant}/signup`, `/login`,
`/verify-email`, `/recover` and `/account`. Tenant `default` keeps the unprefixed paths. The page
reads the tenant from the prefix (a name that is not a valid tenant name is not found), signs as it,
and every emailed link (verification, recovery, password-change and manager-rotation notices)
carries it: `PUBLIC_ORIGIN/t/acme/verify-email?operation_id=..&email=..&token=..`. There is no
`?tenant=` query. A relying party that hosts its own pages calls `openSession` with its tenant and
ignores these.

### 10.8 Limits

- Per signer: 1,000,000 signed requests a minute, for each edge and for a manager alike.
- Per tenant: `requests_per_minute` (1,000,000 by default; the operator sets it with `updateTenant`)
  across all the tenant's signed requests, the manager's included.
- Past either: 429 `rate_limited` with `Retry-After` in seconds. The counters are in the HTTP
  process, in one-minute windows; nothing limits the `/keri` surface or unsigned routes.
- Per email, three recovery requests a minute; per account, three password changes a minute (section
  4), per tenant.
- A manager's request must be within 5 minutes of the host's clock.
- Usage is counted per tenant and day (`requests` for each admitted signed request, and each
  operation opened by kind) and read by `readUsage`. There are no prices, plans or invoices; Stripe
  billing stays per account.

### 10.9 A manager replacing an account's sign-in key, end to end

For a relying party that wants to replace the key a person signs in with itself, instead of the
self-service recovery email. The key is derived in the person's own browser from the email and a
password they choose for it, so the relying party's server never learns the password.

1. **The page derives the new edge.** The relying party's page asks the person for the password of
   the new key and opens `s = await openSession({apiBase, tenant: "acme", email, password})`. This
   derives the new edge for the tenant. The page sends `s.edge.inceptionBase64` to the relying
   party's server and keeps its session open.
2. **R2: the server starts the replacement.** The server calls
   `startRotation(acme, {email, edge: inception, operationId})` with a UUID of its own. In one
   transaction diddaemon opens a rotation of that tenant's ready account to the new edge (bounded to
   15 minutes, as every proof is) and queues a notice email (kind `manager-rotation`) to the
   account's address, naming the tenant's title and carrying no link to confirm: its only link is
   the ordinary `/recover` page (`/t/{tenant}/recover`), should the person not expect the change.
   The answer is 202 `{operation_id, state: "rotating", status_url}`. Asking again with the same
   operation and edge answers the same, so a lost answer is safe to retry. The old edge keeps
   working until the rotation commits.
3. **R3: the page completes it.** Once R2 answers, the page calls
   `await finishRotation(s, {onProgress?, timeoutMs?})` (`src/client/session.ts`): the tail of
   `confirmRecovery`, without its confirm POST. It follows the rotation through the new edge's
   pairing read (the new edge's association is `pending`, which the pairing read accepts); an
   edge-led account's new edge authors the rotation event and delivers it to the custodian, a
   service-led account's agent authors its own; it waits until custody has countersigned and the new
   edge is the root's; it deletes this browser's wallet store; then it calls `signIn`, which asks
   custody for the seed as the root's new edge, opens an empty wallet, rejoins the root and refills
   the wallet from custody. It resolves with the `AccountSummary`, the new edge the root's member.
   Progress: `authorizing` (edge-led accounts), `committing`, then `signIn`'s stages. It throws
   `OperationFailedError` if the rotation fails. The person ends signed in with every credential
   custody holds, which is every credential they accepted: `acceptCredential` pushes each to custody
   before it resolves (if custody did not answer then, `walletHealth` read `custody-unreachable` and
   the next reconcile pushes it). `tests/browser/manager-rotation.spec.ts` and its page,
   `tests/browser/fixtures/manager-rotation.ts`, run this flow.

4. **R4: the server reads the outcome.** `readRotation(acme, operationId)` answers
   `{operation_id, state, step, reason?, account: {id, email, aid}, edge: {aid, status?}}`. `state`
   is `rotating` while it runs, `done` once custody committed (the new edge's `status` is `active`,
   and the old edge is revoked and answers 401 everywhere), or `failed` with `reason` and the `step`
   it failed in. A relying party polls it, or watches the page's own completion.

A rotation, issuance or revocation already open on the account makes R2 answer 409; the person can
then be asked to try again shortly. An account that is not ready, or an email the tenant has no
account for, is 404 `no_account`. An account of a tenant can also still recover by email or change
its own password without the relying party: this flow adds a path, it does not close one.

### 10.10 Issuing to and verifying across tenants

An issuer in one tenant (here `state`) may issue to a holder of another tenant (here `residents`),
or of no tenant or host at all, by the holder's OOBI: no grant is asked. `residents` opts in only to
two things:

1. **A recipient grant** lets the issuer's root discover `residents`'s holders by email
   (`POST /v1/issuer/recipients/discover` with `{tenant: "residents", email}`), which answers the
   holder's root and OOBI. Without it the answer is 404 `no_holder`, the same as for an unknown
   email or tenant. Discoveries into another tenant are limited to 60 a minute for each issuer root
   and tenant, counted before anything is read: past it, 429 `rate_limited`, which says nothing of
   the grant or the email. The grant guards discovery only: an issuer that has the holder's OOBI
   from anywhere issues to it without one.
2. **A pinned issuer** names an issuer the tenant's verifiers trust, by root AID, a display name and
   an OOBI. The tenant's observer resolves the OOBI and pulls the registrar that the issuer's own
   signed `registrar` end role names, at the https location that registrar signed. An issuer pinned
   by an OOBI that carries no `registrar` role (an `agent` OOBI) adds no source; nothing is reached
   by deployment or by tenant name. Unpinning stops the pulls on the next enrolment tock, and the
   tenant's verifiers then read the issuer's credentials `unavailable`.

| Route (signer: the tenant's manager; operator: any)  | Body                                                                      | Answer                                                                                         |
| ---------------------------------------------------- | ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `GET /v1/tenants/{tenant}/recipient-grants`          |                                                                           | 200 `{grants: [{issuer_aid, granted_at}]}`                                                     |
| `GET /v1/tenants/{tenant}/recipient-grants/{aid}`    |                                                                           | 200 `{issuer_aid, granted_at}`; 404 when not granted                                           |
| `PUT /v1/tenants/{tenant}/recipient-grants/{aid}`    | exactly `{}`                                                              | 200 `{issuer_aid, granted_at}`; granting again keeps the first time                            |
| `DELETE /v1/tenants/{tenant}/recipient-grants/{aid}` |                                                                           | 200 `{issuer_aid, deleted}`                                                                    |
| `GET /v1/tenants/{tenant}/issuers`                   |                                                                           | 200 `{issuers: [{aid, name, oobi, pinned_at}]}`                                                |
| `GET /v1/tenants/{tenant}/issuers/{aid}`             |                                                                           | 200 `{aid, name, oobi, pinned_at}`; 404 when not pinned                                        |
| `PUT /v1/tenants/{tenant}/issuers/{aid}`             | exactly `{name, oobi}`: `name` 1 to 200 characters, `oobi` an http(s) URL | 200 `{aid, name, oobi, pinned_at}`; pinning again replaces name and OOBI, keeps the first time |
| `DELETE /v1/tenants/{tenant}/issuers/{aid}`          |                                                                           | 200 `{aid, deleted}`                                                                           |

`{aid}` is a root AID (400 otherwise). The OOBI must be at most 2048 characters and its path must
contain `oobi/{aid}` for the same AID, with at most two segments after it: 400 `invalid_oobi`
otherwise. Pin the issuer by the `registry_oobi` its own tenant's directory lists. The Tenancy
caller (`src/tenancy/client.ts`) has `listRecipientGrants`, `readRecipientGrant`, `grantRecipient`,
`deleteRecipientGrant`, `listPinnedIssuers`, `readPinnedIssuer`, `pinIssuer` and `unpinIssuer`.

**Registrars.** On a host whose registry role has an HTTPS source, each tenant's registrar signs its
own location, `{source}/{tenant}/registrar/`, and a `controller` end role, and serves:

- `GET /keri/registry/{tenant}/registrar/oobi/{aid}/controller`: its controller OOBI (KEL, signed
  location, role), to anyone.
- `GET /keri/registry/{tenant}/registrar/aid`: `{aid, located}`, which the tenant's agents read.
- `POST /keri/registry/{tenant}/registrar/introductions`: an observer's KEL as `application/cesr`,
  after which that observer may pull the registrar's registries. 200 `{observer}`; 415 for another
  content type; 413 past 32 KiB; 400 unless the body is exactly the key events of one AID from its
  inception and they verify; 429 with `Retry-After` past 60 introductions a minute, counted for all
  callers together. A registrar holds at most 1000 introduced observers and forgets the one
  introduced longest ago first; it holds them in memory, so an observer introduces itself again when
  its pulls go stale.

Registry evidence is public: any observer may introduce itself and read. The bounds protect the
service, not the evidence.

An issuer's root makes its tenant's registrar its `registrar` once, at enrolment, on its agent's
signature as it does `agent` and `mailbox`: nothing stands between a revocation and its publication.
A root enrolled on a host with no HTTPS source (or before this build) names no registrar, and
verifiers elsewhere cannot follow it; it needs a new enrolment.

**Issuing from a server.** `@diddaemon/client/issuer` signs in as a service-led account from its
tenant, email and password and discovers, issues, lists and revokes. Discovery and issuing are two
calls: issue to an OOBI you hold, or discover one by email first.

```ts
import { createIssuerClient, DiddaemonError } from "@diddaemon/client/issuer";

const issuer = await run(() => createIssuerClient({ origin, tenant: "state", email, password }));
const { oobi } = await run(() =>
  issuer.discover({ tenant: "residents", email: "alex@example.test" })
);
await run(() =>
  issuer.issue({
    schema,
    attributes,
    operationId: crypto.randomUUID(), // reuse it on a retry
    recipient: { oobi },
  })
);
await run(() => issuer.revoke(operationId)); // returns once the revocation is done
```

`createIssuerClient` answers `DiddaemonError` 400 `invalid_login` for a password the edge derivation
refuses, 401 for a wrong one and 409 `account_not_ready` for an account still enrolling. Every route
refusal is a `DiddaemonError` with the HTTP status and the service's code; a host that does not
answer is status 0, code `unreachable`; a failed revocation is 409 `revocation_failed`. It does not
authorize the account's agent: an account a manager enrolled still needs `authorizeAgent` (or
`completeEnrollment`) once, else issuing is 409 `edge_not_authorized`.
