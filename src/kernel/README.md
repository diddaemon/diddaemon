# Identity kernel

An account root is a KERI group AID. Its members are identified by AID and role, stored in group key
order in `account_members`: `edge` (the user's browser key, non-transferable, so it never rotates;
`src/client/edge-evidence.ts`), `service` (a service-led account's service signer in that account's
own ServiceAgent) and one `custodian` (a per-account member in that account's own CustodyAgent).
Both are made at enrollment. An edge-led account is `[edge, custodian]`, a service-led account
`[service, edge, custodian]`. The account's **lead** (`AccountLead`: `edge` or `service`, stored on
the account and fixed at enrollment) is the role of the first member, and `members.ts` derives
everything structural from it in one place: `accountMembers(lead, parts)` the member list, key
order, weights and next keys, and `relayRole(lead)` the agent that relays for the account (`custody`
for an edge-led account, `agent` for a service-led one). The lead member comes first in key order
and proposes the account's credential exchanges: in keri-ts the member that proposes a group's Grant
runs its key exchange, with no election. Edge and service weigh "1", the custodian "0", so it can
never sign for the root; the next key is the custodian's alone, at "1", so nothing rotates the root
without it.

Every key event goes through keri-ts. The root's lead authors and signs its inception; custody signs
none and proposes nothing. An edge-led account's edge builds it with `rootInception`
(`src/keri/root.ts`) from its own key and the custodian's keys, signs it alone at index 0 and
delivers it; a service-led account's agent makes it as the service with `makeGroupHab`. One
signature at index 0 meets the threshold, so the root exists from then on. Custody computes the same
event from its own records (`expectedInception` in `keri.ts`), ingests the bytes it is handed,
requires the accepted key state to be that event, and joins with `joinGroupHab`. A service-led
account root's `agent` end role, naming its agent's identifier, is made with
`proposeGroupEndpointRole`. There are no pre-made roots.

## Custody on the Agency

The custody process runs an Agency (`src/agency/README.md`) of CustodyAgents per tenant, one agent
per account of the tenant, each its own keystore under `roles/custody/{tenant}/{account}` keyed from
the tenant's custody Agency key. The scan serves every tenant: each open operation carries its
account's tenant (`OperationRecord.tenant`, joined from `accounts`), and the scan hands it to that
tenant's Agency (`scan.ts`), which the Tenancy opens on the tenant's first operation when the tenant
was registered after the role started. One CustodyAgent's keystore holds:

- `agent`, the **agent identifier** the Agency makes: non-transferable, one key, located at
  `{custody URL}/{its AID}` by a location reply it signs, and nothing else;
- `custodian`, the account's **custodian member**: transferable, no location and no controller role
  of its own, and an `agent` end role naming the agent identifier;
- `account`, the root's group record once `joins` joins it, with the custodian as local member.

The kind is a relaying agent, and its runtime's workers run while it is open, their queries signed
by the custodian. An edge-led account's edge and root name it `mailbox`, so a `/fwd` from the edge
is ingested for the custodian or forwarded onward, and what third parties send the root is ingested
once by the custodian and stored once for the edge's mailbox polls. Every delivery goes through KRAM
with the server's windows like every agent's (`src/keri/kram.ts`; nothing ingests around it);
`joins` runs one escrow pass itself. It pins its tenant's credential schemas at opening (the
custodian escrows nothing on a schema, and the edge pins a later one from the tenant) and closes 60
seconds after its last use (a mailbox poll is a use while it is open). Its listener hands it CESR
`PUT`/`POST` to exactly its path, keri-ts's mailbox authorization at `POST {path}/mailboxes`, OOBI
reads at `GET {path}/oobi/...` and the seed request at `POST {path}/seed`, and answers 404 to
anything else, from memory. Custody's inbox takes an enrollment's request, and its feed opens the
account's CustodyAgent as a creation (or finds the one a failed run left, by its account); the a
rotation's request names an Agent that exists. Nothing of a credential operation runs in custody:
the issuing or verifying account's agent delivers its own introduction to the holder's CustodyAgent
(below). An Agent with an open inbox item is not idle, and after a restart the role feeds the
accounts that have open items, so exactly the Agents that have work reopen.

The custodian's **introduction** (`introduction` in `keri.ts`) is what a sender needs to reach it:
the custodian's KEL, the agent identifier's inception, the agent's location reply and the
custodian's `agent` end-role reply, as custody accepted them. A sender that ingests it delivers with
keri-ts's ordinary `postman.sendStream` to the custodian: the Poster takes the custodian's `agent`
role, finds the agent's location, and `PUT`s raw CESR to `{custody URL}/{agent AID}`.

## Service-led accounts on the Agency

The agent process runs an Agency of ServiceAgents (`src/roles/agent.ts`) per tenant, one per
service-led account of the tenant, each its own keystore under `roles/agent/{tenant}/{account}`
keyed from the tenant's agent Agency key. One ServiceAgent's keystore holds:

- `agent`, the **agent identifier**: non-transferable, located at `{agent URL}/{its AID}`, nothing
  else;
- `service`, the account's **service signer**: transferable, no location and no controller role of
  its own, and an `agent` end role naming the agent identifier. It is the root's lead;
- `account`, the root's group record with the service signer as local member, and the root's `agent`
  and `mailbox` end roles naming the agent identifier, all made by `author`;
- the account's credential registries, credentials, exchange state, and the pinned schemas.

Unlike custody, the kind runs its runtime's workers while open (delivery, operations, escrows, cue
routing; queries signed by the service signer): it leads the credential lane, whose operations send
messages and wait on other parties. It is opened by an operation for its account (the scan's `run`
creates it in `service`; every other agent-owned step and every credential flow runs in the Agent
that exists) or by a request to its path, and closes ten minutes after its last use. Two things keep
it open: an open operation it runs (a credential flow is its child until it ends; a ceremony in an
agent-owned phase is handed over on every pass, and each turn is a use), and keri-ts work in flight
(a live issuance, presentation, Unblind or group IPEX operation, or a message the Poster has not
sent). A message for a stopped agent starts it inside the request and is then handled. Its listener
hands it CESR `PUT`/`POST` to exactly its path, `POST` to `{path}/mailboxes`, and `GET` under
`{path}/oobi/`, and answers 404 to anything else, from memory.

No keystore on the server holds members of two accounts, so one Habery is never in both groups of
one credential exchange: a service-led account issuing to another on this host is two agents
exchanging over HTTP (`tests/kernel_credentials_test.ts`).

## Control plane

The gateway writes one `operations` row, an operation, when an email proof verifies (or a tenant's
manager enrolls an account), with the request it owes its first role in the `deliveries` outbox in
the same Unit of Work. From then on the roles tell it what they did: it applies each report in one
Unit of Work and writes nothing else onto the row. Root events reach custody as KERI messages, not
as rows. A rotation is one more operation (below). The row is small (`src/kernel/operations.ts`):
its kind, payload, `status` (`open`, `done`, `failed`), the `step` its roles last reported, their
typed `outcome`, `deadline`, `reason` and `last_error`, and each reporting role's high-water `seq`.
No operation has a `phase` or a `result`: every kind runs as stages over the roles' inboxes, and a
role reads its keystore to find where it is.

An enrollment runs as stages in the roles' Agents, over the roles' durable inboxes. Nothing durable
says which stage an item is in: every step reads its keystore, finds its own effect done after a
crash, and a restart feeds every open inbox item from `intake`.

```text
service-led:  gateway -> agent: inbox -> introductions -> authorings
                          \-> (the agent's report) -> gateway -> custody: inbox -> proposals -> offers -> joins
edge-led:     gateway -> custody: inbox -> proposals -> offers (nothing to offer) -> joins
```

| Stage           | Role    | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| --------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `introductions` | agent   | Service-led only. The Agent opened as a creation (its Agency, on the request that makes it, makes the ServiceAgent with its service signer, or finds the one a failed run left); learn the edge and report the service signer's AID and introduction (step `service`). The gateway hands it to custody as custody's request.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `proposals`     | custody | The CustodyAgent opened as a creation: learn the edge (and the service signer from the request), compute the inception the root must have from the members' keys, and report it (a `proposal`, step `custodian`) with the members and their introductions. The gateway records the root and its members for the pairing read in the Unit of Work that applies the report. Custody writes no account table.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `offers`        | custody | Service-led only. Deliver the custodian's introduction to the service signer, then propose the unsigned inception to it as an `/multisig/icp` exn whose `smids` are the members in key order and whose `rmids` are `groupKeys(members).rmids`, the custodian alone, that is, the members the root's next keys commit to (step `settle`). An edge-led account's edge reads the same proposal from the pairing read.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `authorings`    | agent   | Service-led only. Learn the root custody reported to the gateway (a signed `GET /internal/operations/{id}/root`, 404 until custody has reported it, asked again after a growing pause) and wait for the `/multisig/icp` held in the keystore that is that root (its group and embedded inception), names exactly this agent's service signer, the enrolling edge and a custodian that sent it. An agent never acts on a proposal alone: any other proposal, from anyone who reaches its path, is held and ignored, and so is one no inbox item asks for. Require the inception its members' own keys make to be the proposed one before making anything; make the root as its lead (`makeGroupHab`, accepted at once; a re-run finds it); make the agent identifier the root's `agent` and `mailbox` end roles on S's signature alone (counterparties reach and query the root by `{agent URL}/{agent AID}/oobi/{root}/agent/{agent AID}`, `{agent URL}` being `/keri/agent/{tenant}`; the account's edge relays through the agent and rejoins by `.../oobi/{root}/mailbox/{agent AID}`); deliver the root to the custodian at its agent's path; end the item (step `author`). Custody reads none of the root's end roles. |
| `joins`         | custody | Wait until the CustodyAgent's store holds the root accepted at the proposed inception (the lead's delivery is ingested at the agent's path; one escrow pass); join the root as the custodian (`joinGroupHab`, harmless to repeat); end the item with the root's KEL (step `done`). The gateway activates the account and its edge and finishes the operation in the Unit of Work that applies this report.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

The agent's own `done` says only that it authored; the gateway ends an enrollment on custody's. An
item is failed at its deadline by the role that holds it (on its own clock), at once by a
`PermanentError` (a proposal that is not the agent's own inception, an inception whose members have
no key state), and by the gateway's deadline stage a grace after its deadline when no role ended it.

An edge-led account's browser follows the account through `GET /v1/edges/{edgeAid}/pairing`, which
names the root and the SAID of the inception it must have and carries the custodian's introduction.
It computes the event, checks both, signs it, and delivers it with the Poster of its throwaway edge
store (the wallet does not exist yet) to the custodian's agent: an HTTP `PUT` of raw CESR
(`application/cesr`) to `/keri/custody/{tenant}/{agent AID}`, which the gateway forwards unchanged
to the custody listener. The agent delivers a service-led account's the same way, from the service.
The CustodyAgent accepts the inception in that request, before custody has joined the root; `joins`
only reads the result. Anything delivered that is not the expected inception signed by the lead
(another prefix, a forged signature, a rotation) never gives the root that key state, so the
enrollment waits until its deadline (below); nothing on the delivery path tells it apart cheaply.
Once the account is ready, every browser (an edge-led account's, a service-led account's, or a fresh
device of either) asks the custodian for the account seed, opens its wallet with it, and adopts the
accepted root from the pairing KEL with `joinGroupHab`; it signs nothing more for it.

The pairing, sign-up and managed-operation reads are the gateway's own rows, which the reports
filled: a role that is down changes none of their answers.

## The account seed

Each CustodyAgent makes one random 32-byte keystore seed for its account when it is created
(`custodyKind.create` in `src/roles/custody.ts`), edge-led and service-led accounts' alike, and
keeps it in `account-seed` beside the keystore, sealed to the keystore's own key
(`Encrypter({ verkey: aeid
})`, opened with the keystore seed). It is not derived from any password
and never changes, a rotation included. Custody releases it on `POST {custody URL}/{agent AID}/seed`
(`application/cesr` both ways; `src/keri/seed.ts` is the wire): the request is an `exn` on
`/custody/seed` naming the root, signed by the edge, which the agent's Exchanger authenticates as it
ingests it. The release rule reads the agent's own store only: the root is joined there as the
custodian's group, and the sender is its current edge member, the one non-transferable key among the
root's current signing keys (index 0 of an edge-led account's `[edge, custodian]`, index 1 of a
service-led account's `[service, edge, custodian]`; the service signer and the custodian are
transferable). Anything else is 403: a stranger, an edge a rotation replaced, the new edge of a
rotation not committed or abandoned, a body naming the edge with no signature or another key's. The
reply is the response: the custodian's KEL, then an `/essr/req` exchange signed by the custodian and
sealed to the edge's key. The KEL is in it because a rotation's `custodian` step rotates the
custodian member at any moment, and the old edge stays the root's edge until the commit: an edge
whose copy of the custodian's KEL came from a pairing read just before that step could not otherwise
verify the reply. The gateway forwards it and reads nothing. `tests/kernel_seed_test.ts` covers both
account kinds and that interleaving.

A service-led account's root is still `[service, edge, custodian]` at `["1","1","0"]`, so the shared
two-key builder does not describe it; custody computes it with the same `incept` options. The edge
signs nothing at enrollment, so every store holds only the service's signature at index 0.

## Rotation

A rotation replaces the root's edge with a new one: recovery after a forgotten password and password
change (`src/registration/README.md`). The kernel exposes
`openRotation(stores, account, edgeInception, { id, deadline })` (`rotation.ts`): given a ready
account, the new edge's signed inception and when the rotation gives up, it writes the new edge's
association `pending` and a `rotate` operation in the caller's transaction, which also commits what
goes with the request's proof (the recovery proof marked used, the password-change notice), and
returns the operation's id (the caller's operation id; the same id asked again for the same account
and edge returns it). The deadline is when the authority of the request that opens it ends, which
only the opener knows: the recovery email proof's expiry, or a password change's signed request's
lifetime (`PROOF_LIFETIME_MS`, 15 minutes, in `src/recovery/proof.ts`, the same lifetime an emailed
proof has). The lead authors, custody countersigns last:

```text
rotate, edge-led:      custody proposes, the new edge signs, custody countersigns
rotate, service-led:   custody proposes, the agent authors, custody countersigns, the agent adopts
```

A rotation is a request to custody and, for a service-led account, to its agent, both written in the
Unit of Work that opens it. Its payload carries what neither role reads a table for: the root, the
head custody must hold (the root's last establishment event) and the account's current members by
role. Custody's stages (`stages/custody-rotate.ts`, inbox -> `intake` -> `rotations` -> `offers` ->
`settlements`) and the agent's rotate item (`stages/agent-rotate.ts`, at the head of its
`rootWrites`) run it.

| Stage         | Role    | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rotations`   | custody | Require custody's copy of the root to be at the request's head; ingest the new edge's inception; rotate the custodian member only while its current key is still the one in the root's key list; compute the rotation the root must have (`expectedRotation` in `keri.ts`); report a `proposal` with its SAID, the members, the custodian's introduction (now carrying its rotated KEL) and the root's KEL, which the gateway records for the pairing read. Custody signs nothing for the root here. A rerun after the root was accepted at the rotation finds its event (`acceptedRotation`) and proposes it again.                                                                                                                                                                                                                                                               |
| `offers`      | custody | Service-led accounts: deliver the custodian's rotated KEL to the service signer, then propose the unsigned rotation to it as a `/multisig/rot` exn whose `smids` are the new members in key order and whose `rmids` are `groupKeys(members).rmids` (the custodian alone; any other list is held as a change of members).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| rotate item   | agent   | Service-led accounts. Each poll reads what the gateway says of the rotation (a signed `GET /internal/operations/{id}/rotation`: whether it ended, and the root and rotation custody reported). The gateway having ended it fails the item and releases the head of `rootWrites`. Otherwise find the `/multisig/rot` held for that root, those members and that rotation, sent by the custodian; require the agent's copy of the root at the head custody rotates and the rotation its own keys make to be the one proposed; sign it as the service signer with `rotateGroupHab` (index 0; it waits in escrow) unless the keystore holds it signed; deliver it to the custodian at its agent's path. It leaves the head when its own copy of the root is at the rotation (custody delivers the root's KEL once it countersigned) and the members follow, or at the item's deadline. |
| `settlements` | custody | Wait for the lead's signature at index 0 on the expected SAID, verified against that event's first key; only then countersign with `rotateGroupHab` (the identical event, signed at the custodian's index with prior-next index 0), run one escrow pass, hand a service-led account's agent the root's KEL and report the outcome with the root's KEL. The gateway applies it in one Unit of Work: the old edge revoked (removal head: the rotation), the new one activated, the head and members updated, the operation `done`.                                                                                                                                                                                                                                                                                                                                                   |

An edge-led account's new edge follows the rotation through its pairing read (its association is
`pending`, which the pairing read accepts): `rotation.expected` names the SAID; it computes
`rootRotation` from the root's KEL and the custodian's rotated KEL in the pairing, checks the SAID,
signs alone at index 0 and delivers it to the custodian's agent as it delivers an inception. A
service-led account's new edge signs nothing: the service signer leads, so the accepted rotation
carries the service's signature at index 0 and custody's at index 2, and none from either edge. An
edge-led account's carries the new edge's at 0 and custody's at 1. Custody sends nothing: the
countersigned rotation returns as the root's KEL, to the edge in the pairing read and to the agent
by custody's delivery.

**Why custody signs last.** If custody signed first, an unfinished rotation would leave an event
carrying custody's signature that its edge could complete later, after another rotation at the same
sequence number, giving two valid events there. Here an abandoned rotation leaves a rotated
custodian member, a `pending` association and no signature of custody's on any root event. The next
rotation finds the custodian's current key already outside the root's key list, so it does not
rotate it again, and computes another event at the same sequence number. Custody countersigns only
the event it computed, so anything else delivered (another key, another prior event, the expected
event signed by the old edge) is never countersigned and the rotation waits until its deadline (the
one its opener supplies, below).

**Re-runs.** `rotations` rotates the custodian only while the guard holds, so a crash after the
member rotated rotates nothing on the re-run. `settlements` signs nothing once the custodian's
signature is held or the root is at the rotation, so a crash after the countersignature and before
the report only reports on the re-run. The agent's item finds its own signature and delivers again.

**Custody's commit point.** Custody judges liveness from its own inbox, so before it stores a
signature of its own on the root it reports `settled` and waits until the gateway has taken that
report (`reportAccepted`). The gateway answers `ended` if the rotation is over, which ends custody's
item before anything is signed; if it takes the report, the deadline stage never fails the rotation
and an agent-side failure does not end it, and only custody ends it. A signature found in custody's
keystore, on restart too, makes the item past failing (`markCommitted`, read before the deadline
check): it is finished at any deadline, with the gateway applying `rotateEdge` on custody's `done`,
which must name the rotation custody proposed. Custody also checks the event it computes itself is
the proposed one before signing, so it never stores a signature on another.

**Abandoned rotations.** A rotation the agent authored and custody never countersigned stays in
keri-ts's `pses` (there is no expiry, and nothing removes it but the root moving past it; the kernel
never edits those sub-dbs: kentbull/keri-ts#1136 asks for one), and every later anchor of the root
parks behind it. Two things keep that recoverable: the agent learns from the gateway when the
rotation ended (the rotate item fails and the head of `rootWrites` is released), and a rotation run
again for the same edge computes the same event, which the agent finds already signed in its
keystore and delivers to custody again instead of authoring another, so custody countersigns the
escrowed event and the root moves on. `tests/kernel_rotation_test.ts` proves it: abandon after
authoring, run it again, and an issuance completes.

**Rotation and the work that writes to the root exclude each other.** `openRotation` refuses while
the account has an open rotation (also a unique index) or an open issue or revoke operation
(`ROOT_WRITING_KINDS`: both anchor registry events in the root's KEL). Custody ends the rotation
before the agent has adopted it, so the gateway's status alone does not hold the next root write
back: the agent's rotate item at the head of `rootWrites` does, until its own copy of the root is at
the rotation. So nothing is anchored on a root while its keys change. A verifier's request and a
re-check anchor nothing: they run alongside a rotation and do not delay one, so a request waiting on
its holder does not hold up a rotation. `openRotation` refuses a key that is or was an edge
anywhere, except the same new edge asking again after its rotation failed; the `pending` association
of an abandoned rotation is replaced.

After a rotation the browser client deletes its wallet store and signs in as the new edge on an
empty one: it rejoins the root and pulls what the custodian holds; the kernel takes no part, and no
store ever holds both edges.

## Failure

An operation ends `done` or `failed`; neither is listed again. Every operation has one `deadline`,
set from the Clock when it opens. A stage waits or throws; waiting is not failing. A throw is
recorded as the operation's `last_error` (reported by the role) and the item is tried again, unless
the operation fails:

- **Permanent error.** A step or flow throws `PermanentError` for what cannot succeed on retry:
  invalid evidence, an unknown recipient, an issuance keri-ts has ended (`interrupted`, `expired`,
  `abandoned`, `failed`). The message becomes the operation's `reason` at once.
- **Deadline.** At the deadline a waiting operation fails with
  `Gave up: the deadline {time} passed`, and a throwing one with
  `Gave up: the deadline {time} passed: {last
  error}`. An enrollment's is its sign-up's email
  proof's expiry (`expires_at`, 15 minutes after the sign-up): the lead's signed inception is a KEL
  event, which KRAM does not govern, and the proof is the sign-up's authority. A rotation's is the
  expiry of the proof that opened it, supplied to `openRotation` by the route that opens it. An
  issuance's and a request's is a fixed budget (10 minutes, `CREDENTIAL_BUDGET_MS`) until its
  exchange opens, then the exchange's KRAM deadline as keri-ts reports it (below). A revocation's is
  the same budget for its anchor.

There is no count of throws. A failed operation keeps the step its roles last reported. A failed
enrollment leaves its account `pending`, its CustodyAgent (keystore and registry row) with an unused
custodian and, for a service-led account, its ServiceAgent with an unused service signer; no shared
root is lost. The account is released when the email enrolls again (sign-up or manager, 14r): its
profile and pending edge association are deleted, and its account row, operation and agents stay
unused. A failed rotation leaves the root as it was and the new edge `pending`; another rotation can
be opened.

## Credentials

A service-led account with the `issue` or `verify` capability issues, revokes and requests
credentials through signed routes (`src/adapters/http/credentials.ts`; `src/core/app/credentials.ts`
checks the account's capabilities, `CREDENTIAL_ACCESS`); each opens one operation the agent role's
scan hands to the account's own Agent, which runs it as one **flow** (all three kinds are now
stages, `src/kernel/stages`; a verifier's request is `applies`, `exchanges` and `verdicts`, whose
decision is reported before the Admit and written by the gateway as `verifier_results` when the
operation ends; the paragraphs below describe the flow they replaced), as the root's elected lead S:
a generator that reads top to bottom and waits in process on keri-ts's pure status reads, as
`kli multisig
incept` loops on the Counselor. It holds no Unit of Work while it waits: it opens a
short one to record what it made and the status keri-ts reports (`result`, shown by the routes, with
keri-ts's own phase as `step`), and one to end. A restart, or a transient throw, reruns it from the
top, and each call finds what it made (the registry by name, the anchor it authored, the Grant,
Apply and Agree in `exns`), so nothing is authored twice (`tests/kernel_flows_test.ts`). S weighs
"1", so every group event and message it proposes completes in the agent alone; the edge and the
custodian receive the proposals and nothing is pushed to them, because nothing later reads their
state.

| Flow      | Top to bottom                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `issue`   | Make the credential's own registry and anchor its inception (keri-ts 2.2.0 starts DH issuance only from a registry with no updates, so a registry holds one credential); publish it to the tenant's registrar (below); learn the holder (below); `proposeGroupIssuance` once; follow `issuanceStatus` to `done`, approving what the round asks S to sign (below), recording it with the Grant's KRAM deadline; the holder approves the key exchange and admits from its own wallet. Fails when keri-ts ended it or a restart cut it before the key exchange (below). |
| `revoke`  | Unless the registry already reads `revoked`, stage the update that opens to `revoked` with `RegistryAuthor.stage` and the registry's custody and anchor it; publish the registry to the tenant's registrar (below). Nothing goes to the holder: it learns of it only from a verifier's Unblind query.                                                                                                                                                                                                                                                                |
| `request` | Learn the holder; propose the group's IPEX Apply for the schema, carrying the caller's `request_id`, and take the exchange's KRAM deadline keri-ts computes from it; when the holder's Offer is accepted, Agree once; when the holder's Grant arrives, read the issuer's registry from the tenant's observer (below), Unblind it, write `verifier_results` with the state the evidence and disclosures give and the bytes, then Admit only when it is `issued`. Fails when keri-ts reads the exchange expired.                                                       |

**Approving a round.** keri-ts signs nothing for a group member by itself: during an issuance the
group's DH query (`qry`), a holder group's DH reply (`rpy`) and the blinded registry update with its
anchoring root event (`bup`) each wait until the member's host approves them. diddaemon's policy is
one module, `src/keri/round-approval.ts`: for a member whose keys it holds it approves those three,
for the Grant that member consented to through diddaemon, and nothing else. The `exchanges` stage
applies it for the service signer, to the Grant of its own operation, whenever `issuanceStatus`
reads `needs: "approval"`; `acceptCredential` (`src/client/credentials.ts`) applies it for the
holder's edge, to the offer the person accepted. The account's other members take no part in the
round, so nothing is asked of them. A proposal keri-ts refuses is recorded with its reason in the
operation's outcome (`refusal`) and as its last error, and is not approved again while keri-ts lists
it as refused; the operation goes on until its deadline. Once the registry update is signed the
operation is `settled`: it takes effect whatever the operation says, so the deadline no longer fails
it.

keri-ts also leaves it to the host not to sign two root events at one sequence number. `rootWrites`
and `exchanges` both author root events, so they take turns (`stages/root-turn.ts`), and neither
signs while another root event is pending. A registry update whose place another event took is
listed again under the next one, and approved then.

**Publication.** Publishing a registry is an explicit line of the flow, never a side effect: after
an issuance's registry inception, before anything goes to the holder; after its issued update is
anchored, before the operation is done; and after a revocation's anchor. The agent sends its
tenant's registrar (`src/roles/registry.ts`) one signed `tels/publish` (`src/keri/publication.ts`):
the root's KEL and the registry's accepted TEL with no opening attached (keri-ts keeps the opening a
group proposal carries to its members as public; it reaches no one else), signed by its endpoint
identifier, with no Unit of Work open. The line is passed when the registrar's answer names the
registry's local head; until then `step` is `awaitingRegistrar` and the last answer is the
operation's last error. A registrar that is down, pending (202), or does not yet know the agent
(401: its KEL; 403: its allowlist, refreshed each second) is a wait, and a repeat is safe, so a
rerun after a crash sends again. A refusal (422) of the inception fails an issuance. The issued
update's and a revocation's publications never fail: they keep sending past the operation's
deadline.

**Learning the holder, and the introduction.** The flow resolves the holder group's OOBI (an
edge-led holder's mailbox OOBI, served by its CustodyAgent), which gives its current KEL and route,
and the holder's agent's own controller OOBI. It then delivers the account's introduction to that
agent with the kernel's `deliver` (a Poster stream, as `author` delivers the root to custody): the
root's KEL, the agent identifier's KEL and location, and the root's `agent` end role. With it the
agent that relays for the holder's edge forwards the edge's answers (the key exchange, the Admit,
the Offer and the Grant) to the account. Nothing of the account's operation runs in the holder's
agent, and no agent opens another's keystore.

**`verify` is not an operation.** A re-check of presented bytes is one synchronous call from the
gateway to the calling account's own ServiceAgent, `POST /internal/{tenant}/{account}/verify` on the
agent role's listener, outside the `/keri/agent/` prefix the gateway forwards from the internet. The
Agent runs `verifyPresentation` (one Grant, SAIDs, sender signatures against held key state, then
the credential's state from evidence, below) and counts it in `tenant_usage` (`verify`). It writes
only the issuer's public evidence it reads into its own store.

**A verifier decides from evidence.** When this account issued the credential, its own registry and
the root that blinds every update decide. Otherwise the agent reads the registry from its tenant's
observer (`src/keri/observation.ts`: one signed `tels` query as its endpoint identifier, answered in
the HTTP response, aborted when the flow halts). A 200 is evidence only when it carries the
registry's inception and an unbroken update chain ending at the head its `Observer-Registry-Head`
header names; the agent takes only the issuer's KEL and that registry's events into its own store,
and the answer counts only when that head is then the agent's accepted head. The observer down,
stale or pending (503), not knowing the registry (404), not yet knowing the agent (401, 403), or a
200 that is empty, broken, malformed or behind the head the agent already holds is `unavailable`,
never a state; a live presentation reads it up to three times (at most 12.5 s) first. An answered
update that competes with one the agent holds, both anchored by the issuer, is `duplicity`: a hard
failure (an `invalid` re-check; a request recorded `failed` with the rejection as its reason, then
failed). The registry's inception must name the credential's issuer; no agent opens another
account's keystore.

**What an observer can still do.** The header and the chain check catch an answer that is empty,
broken or behind what the verifier holds, but not one that withholds an update the verifier has
never seen: an observer that answers a consistent chain ending one update short (a revocation it
hides) reads as current. A verifier trusts its tenant's observer to be fresh; it is the tenant's own
component, and a stale one shows as 503 once its last pull is older than 15 s.

**Blinding: holder Unblind.** Only a holder's disclosure opens an update. With the observer's
evidence in its store, the verifier requests an Unblind before it answers the Grant (an Admit or
Spurn closes it), and keri-ts asks the holder to open every accepted update the Grant did not: a
revocation it was never sent among them, which the holder derives from the registry root it holds
(and so learns). The verifier decides from the openings the Grant's accepted proofs then carry, and
keeps the ones it verified in its own store (`RegistryStore.retainOpening`): they open the registry
up to the head it verified. A later `verify` has no live presentation to unblind: while the head is
where the verifier verified it, the disclosed state holds; once the head moved past it, the state is
`unknown`, never `issued` or `revoked`, until a new presentation discloses it. keri-ts ends the
Unblind at the Grant's KRAM deadline, the request's; a holder that has not answered by then leaves
it `unavailable`. Only an `issued` credential is admitted; any other is recorded `failed` with its
state as the reason and no answer: keri-ts refuses a revoked one's Admit, and a Grant that answers
an Agree cannot be Spurned.

**State is TEL content.** Every read of a credential's state (`src/keri/credential-state.ts`, shared
with the client's wallet list) is keri-ts's `vetBinds` over the registry's accepted events
(`acceptedRegistryEvidence`), with the openings the reader holds: the issuer's and the holder's
derived from the registry root each holds, plus those the issuer's Grant carried, and a verifier's
retained and disclosed ones (above). The state is what the latest update binding the credential
opens to. A registry's sequence number, head or update count decides nothing: keri-ts authors
updates that change no state (`vacate`). An update the reader cannot open reads `unknown`, a missing
anchor `unavailable`, and evidence that does not verify is refused with keri-ts's reason.

**KRAM lifetimes.** Every message of an IPEX exchange carries its sender's date, and the agent's
KRAM (`src/keri/kram.ts`, the agent's windows) refuses one dated after the exchange's opening
message's date plus the agent's `exchangeLifetimeMs`; keri-ts ends its own operations on the
exchange at that moment (`Exchanger.exchangeDeadline`). That is the operation's deadline from the
moment the exchange opens. An issuance reads `expired` and fails with "Issuance expired: the Grant's
exchange deadline passed while it was waiting for ...", which names what it still waited for; the
outcome's `expired_phase` is the same as a field (`src/keri/issuance-expiry.ts` turns keri-ts's
phases into both). A request's reason is keri-ts's: it fails while it waits on the Offer or the
Grant with "Request expired: The presentation reached its original exchange deadline" (keri-ts's
reading of the verifier's last message). When keri-ts no longer holds the exchange's record (KRAM
prunes it `retentionMs` after the lifetime, so only after an agent was down that long), the deadline
taken at the Apply stands in: "Request expired: the exchange reached its KRAM deadline {time}". A
holder's answer dated after the deadline is refused by the agent's KRAM silently: the delivery still
answers 204. The issuer's or verifier's agent stays open while an exchange is live, because its flow
is the Agent's child until it ends.

**Restarts.** keri-ts keeps live exchanges in memory; after a reopen only what the stores prove
survives. The lifecycle never stops an agent with work in flight, so only a process restart cuts
one. An issuance whose holder had finished the key exchange is resumed by keri-ts. One cut before it
has no live operation, yet keri-ts 2.2.2 reads a group issuer's pending Grant `active` and
`awaitingExchangeConsent` until its deadline (`issuance.ts:940-945`); the rerun flow fails it at
once as interrupted, and authors no second Grant. One keri-ts reports `interrupted` or `expired`
fails with keri-ts's reason.
