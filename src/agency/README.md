# The Agency and the role Tenancy

`useAgency` supervises one tenant's per-account KERI Agents in one role. It owns a registry in
memory and the opening and closing of Agents, and nothing else. An Agent owns its keystore: the
operations it runs and the requests it serves are its own children, and nothing else touches its
keystore. `useTenancy` (`tenancy.ts`) is what the custody process and the agent process each open:
the one loopback listener and an Agency per tenant. An agent is one account's Habery under
`<dataDir>/roles/<role>/<tenant>/<account>`, its composed runtime (one per Habery), its protocol
handler, and an endpoint identifier: non-transferable, named `agent`, located at
`{public URL}/{tenant}/{its AID}`, with a `controller` end role naming itself, so its controller
OOBI is `{public URL}/{tenant}/{AID}/oobi/{AID}/controller`. Every runtime relays: it has a mailbox
store and `relaying` on (an edge that names the agent `mailbox` delivers through it), KRAM, and
keri-ts's default v2 registry store beside the keystore.

An Agent **type** (`AgentType`: `serviceAgentType` in `src/roles/agent.ts`, `custodyType` in
`src/roles/custody.ts`) is data the Agent dispatches on: the idle time, whether keri-ts's live
operations keep it open, whether it runs the credential flows and answers `verify`, and the route
table its requests are matched against. The Agent opens itself: `openKeystore()` (`keystore.ts`; at
creation it also records the registry row in a Unit of Work of its own), then its role's opening
(`openService` or `openCustody` in `openings.ts`, chosen statically by role: the service signer or
the custodian and account seed at creation, the tenant's schemas pinned, edge authorizations
recorded), each in its own Unit of Work, before it serves or runs anything. Custody's opening still
registers its edge-route handlers with keri-ts's Exchanger, as it did before this design.

An agent's `directory` is its keystore's; custody keeps the account seed there.

The Agency's calls are plain and return values:

- `wake(account, creating)`, from the role's feed of accounts with work (`src/roles/network.ts`):
  the role accepts each request into its inbox, and this opens the account's Agent (an enrollment's
  request makes it, `creating`) and tells its stages to read the inbox. The Agent's own stages
  (`src/kernel/stages/service-network.ts` for the agent role, `custody-network.ts` for custody) run
  every kind of operation, rotations included.
- `verify(account, bytes)`, from the role listener's internal route: re-check presented bytes on the
  account's ServiceAgent as its child, a pure read, and count it in the tenant's usage.
- `serve(request, aid, suffix)` returns the response as soon as it exists; a streamed body keeps the
  Agent counted as busy until it ends.
- `open(account)` opens an Agent with no work, for the agent role's edge-authorization reconcile.
- `agentForTest(account)` holds an Agent open for a test's scope. `ops/check-boundaries` refuses its
  name anywhere else under `src`.

There is no lock and no queue: one account's operations run as sibling children of one Agent. The
stages open a Unit of Work only after their I/O, for their short writes.

## Tenancy

`useTenancy` reads every tenant at start and opens its Agency, with the Agency's public base
`{public URL}/{tenant}`, its directory and its key. `agency(tenant)` returns that Agency; a tenant
registered after start is read from `tenants` and its Agency opened then, once, in the Tenancy's
scope; an unknown name throws `UnknownTenant`. No signal is needed: an agent exists only after an
enrollment's stage created it through `agency(tenant)`, so until then there is no path under the
tenant to serve. Leaving the Tenancy's scope stops the listener, closes each Agency and zeroes the
role key.

## The role's map of agents

Table `agents(account_id, tenant, agent_aid UNIQUE, authorized_at)` in the role's own private
schema; an Agency's rows are its tenant's. `openKeystore` commits the row on its own once the
keystore exists, in the same Unit of Work as the report of the fact that tells the gateway (an
`agent` fact on the facts route, `src/core/app/reports.ts`), and the Agency only then routes the
AID: a keystore is not transactional, so the map records it whatever becomes of the step that made
it, and memory never names an agent the map does not. The Agency loads its tenant's rows at start
and is their only writer, so a request is routed, or refused, from memory. The keystore is found by
the account, so a creation that crashed before its row was written is found again on retry and
yields the same AID, and the fact is written only with a new row. The gateway's `role_agents` is its
own record, written only when it applies that fact.

## Listener

The Tenancy owns it. `/health` answers `{ role, tenants, known, open }`, summed over the Agencies.
`/keri/{role}/{tenant}/{44-character AID}{suffix}` goes to the tenant's Agency's `serve`, which
hands it to that agent if the AID is in that Agency's registry and the type routes the method and
suffix; anything else, an AID under another tenant's segment or an unknown tenant included, is 404
before any file is opened. The request reaches the agent's own protocol handler with its path
unchanged, or the type's route. The response goes back as soon as it exists, and the request counts
as the Agent's child until the body ends or the caller cancels it: a mailbox poll is a stream the
agent writes from its open stores until the poller closes it.

One route is not under `/keri/{role}/`: `POST /internal/{tenant}/{account}/verify` with
`{presented}` (canonical base64) is the gateway's re-check of presented bytes on the account's
ServiceAgent (`Agency.verify`), answered with the agent's verdict, 404 for an account with no agent
in the tenant (or a type that does not verify). The gateway forwards only `/keri/{role}/*` from the
internet, so nothing forwards to it. The role listener binds loopback only (`127.0.0.1`), and every
path under `/internal/` answers only a request signed with the gateway's service AID
(`src/core/app/internal.ts`): 401 for one that is missing, wrongly signed, stale or replayed. The
role pins that AID in its `peers` the first time it resolves the gateway's OOBI
(`DIDDAEMON_GATEWAY_INTERNAL_URL`), or takes `DIDDAEMON_GATEWAY_AID` ahead of time. The gateway
authorizes first: the signed request names the account, and the route needs its `verify` capability
(`CREDENTIAL_ACCESS`, `src/core/app/credentials.ts`) before the gateway calls the agent. Anything
else on the host could ask an account's agent to re-check bytes; it learns only that read's answer.

## Invariants

- **One opening at a time.** An agent's slot is closed, opening, open or closing. Callers that find
  it opening wait for that opening; callers that find it closing wait for the close and then open it
  again. Only a closed slot starts an opening.
- **One keystore, one opener.** An idle Agent marks its slot closing in the same synchronous step in
  which it finds nothing running, and a start for that account first awaits the close, so one
  process never opens a keystore twice.
- **No use of a closed store.** Every stage, request and test hold is a child the Agent counts, and
  nothing starts on a closing Agent. A fault's close waits for its children before the stores close.
- **Nothing idle stays open.** An Agent with nothing running closes `type.idleMs` after its last
  use; a child's end counts as a use, and so does keri-ts work in flight when the type holds it. The
  clock is injected (`AgencyClock`).
- **Failures stay local.** A failed opening goes to the callers waiting on it and leaves the slot
  closed; a failed request answers 500. A runtime worker that fails is logged and closes only its
  agent, as an idle close does once its children end; the next call opens it again. A failed close
  fails the Agency.
- **Shutdown in order.** Leaving the Tenancy's scope refuses new requests and waits for those in
  flight; leaving an Agency's refuses new work, then closes each Agent, halting its stages (a Unit
  of Work in flight rolls back; the next start's feed finds the operation's inbox item again and a
  flow reruns from the top), workers, handler, type's resources, runtime and stores, and zeroes its
  copy of the agency key.

## Keys

The process keeps `roleKey(vault key, role)` (`src/runtime/secrets.ts`) in place of the vault key,
and only the Tenancy holds it. Each Agency holds its own key,
`agencyKey = HKDF-SHA256(role key, "diddaemon/agency/v1/{role}/{tenant}")` (`keys.ts`). An account's
keystore seed is `HKDF-SHA256(agency key, "diddaemon/keystore/v1/{role}/{account}")`, passed with
its public half as `createHabery({ seed, aeid })`: a key, not a passcode, so it is not stretched at
each opening. One tenant's Agency key opens none of another tenant's keystores.
