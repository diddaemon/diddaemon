# Email proofs: sign-up, recovery, password change and manager rotation

Every flow here runs inside the tenant the signed request's `DIDDaemon-Tenant` header names. An
account belongs to one tenant for life, and an email is unique per tenant, so one email can hold an
account in each tenant; an edge key stays unique per host. Every emailed link carries `tenant`,
which the verify and recover pages sign as.

## Sign-up

Signed signup binds a canonical email, a validated public edge inception and `operation_id` in one
JSON body, and nothing else: a sign-up names no profile, so the client never chooses what its
account may do. The profile (the account's lead, its capabilities, its schema restriction and its
display name: `AccountProfile`, `src/account-profile.ts`) is resolved later, when the email proof
creates the account (below): it is the tenant's **signup grant** for the email, else the default, an
edge-led account that holds. A tenant's manager registers a grant with
`PUT /v1/tenants/{tenant}/signup-grants/{email}`; `default`'s are written at each start from
`DIDDAEMON_SIGNUP_GRANTS="email=lead:capability[,capability]:Display Name;..."`, and an entry
removed from that setting is not deleted. `Registrations.request` issues the expiring email proof in
the tenant (`ProofStore.issueSignup`), with the edge evidence, and records its sealed email
(`EmailOutbox.recordSignup`) in the route's one Unit of Work; nothing when the email already has an
account in the tenant, unless that account's enrollment failed: then it is a retry and gets a fresh
proof like any sign-up (the outbox sends it while the failed account is the email's only one). It
creates no account or private key material. The proposed edge signs both signup and verification
HTTP requests, so the email link alone is not account authority.

`POST /v1/auth/verify-email` supplies exactly `token`, the same `edge`, and the same `operation_id`.
`Registrations.enroll` checks that the token belongs to that signup in the header's tenant and has
not expired, and that neither the email (in the tenant) nor the edge key (on the host) is already
enrolled. In the route's Unit of Work it then resolves the profile with `signupProfile`
(`src/tenancy/signup-grants.ts`: the tenant's grant for the email as it is now, so a grant changed
since the sign-up was requested takes effect, else `DEFAULT_SIGNUP_PROFILE`; the grant is not
consumed, so a released and repeated sign-up gets the same profile), creates the pending account
with it and its profile row in the tenant, the pending edge association, marks the proof it claimed
(`ProofStore.claimSignup`) used, and writes the enroll operation the identity kernel advances
(`../kernel/README.md`). Repeating the accepted verification returns the same account, until a retry
has released it (below): then the old proof and operation are refused `proof_mismatch`.

A sign-up whose enrollment `failed` (its deadline, for one) is retried the same way the manager's
is: `openEnrollment` releases the failed account first (below), so the email and an edge key may
enroll again under a new operation id and a new emailed proof; the consumed proof is never reused.
An open or done enrollment is never released: `enrolling`, `account_exists`. Two retries at once
leave one account: they serialize on the failed account's profile row, and the loser meets
`profiles_tenant_email_key` (409 `account_exists`). The request rate limits are the same. The
retried account gets the profile the tenant's signup grant (else the default) gives now, not the
failed account's: nothing records whether a manager chose that profile, so a manager-enrolled
account that failed and is retried by sign-up loses its chosen capabilities and lead. A manager that
wants them kept retries through its own route.

Both this and the manager's enrollment below go through `openEnrollment`, the one place an account
gets its profile. It asks the tenant whether it may store the profile (`checkTenantProfile`,
`src/tenancy/profiles.ts`: the lead supports each capability, each schema is one the tenant pinned,
and a display name an account that issues or verifies shows is not another such account's, trimmed
and case-insensitively) and throws `ProfileRefused` otherwise. At sign-up verify-email answers it
with its code, as every route does (`src/adapters/http/errors.ts`): 400 `invalid_profile`, 409
`display_name_taken`.

## Manager enrollment

`POST /v1/tenants/{tenant}/accounts`, signed by the tenant's manager, enrolls an account with no
email proof: the manager vouches for the email, as it does for a manager rotation. The body is
`{email, edge, operation_id, lead, capabilities}` and optionally `display_name` and `schemas`: the
manager states the account's profile, and signup grants are not read. The edge is derived from the
tenant's name, the email and the password as at sign-up, so the person signs in with the same
password and finishes enrollment through the pending edge's pairing read. The enroll operation's id
is the operation id, and it is due by a proof's lifetime. As at sign-up, an earlier enrollment of
the email that failed is released: its profile and never-activated edge association are deleted, so
a new operation can enroll the email and the same edge key again as a new account. The failed
account's row, its operation and its agents (role keystores, `role_agents` and each role's own
`agents` row, marked `abandoned_at`) stay: nothing prunes them, and deleting a role's `agents` row
would drop the guard that stops its keystore being reopened.

A service-led account's agent authors its root, so its enrollment finishes without its edge, but the
account does no credential work until its edge names the agent its mailbox: every group event and
exchange the agent sends goes to every member of the root, and the agent reaches the edge only from
then on. The edge does it when it signs in (`completeEnrollment`) or, with no wallet, by
`authorizeAgent(session)` (`src/client/session.ts`); a manager's rotation to a new edge needs the
same of the new edge. The agent reports it as it serves the authorization, and at each opening
(`reportAuthorizedEdges` in `src/agency/openings.ts`), as an `authorized` fact the gateway applies
to its own `edge_associations.agent_authorized_at`: no role writes that column. Until then the
manager's enrollment or rotation reads `awaiting_edge` and the issue, revoke and
presentation-request routes answer 409 `edge_not_authorized`.

Development email capture accepts only `example.test`. Otherwise sign-up is open: every tenant,
`default` included, accepts any verified email.

## Recovery and password change

Both replace the account root's edge by a rotation (`../kernel/README.md`, Rotation); they differ in
what proves the request. The gateway checks the proof; custody checks only the event.

`POST /v1/auth/recovery` (a forgotten password) is signed by the **new** edge, derived from the
email and the new password, and carries exactly `email`, its inception `edge` and `operation_id`.
`Recoveries.request` issues, for a ready account with that email in the tenant, a recovery proof
(the account, the new edge, the expiry) and records its sealed email in one Unit of Work; for an
email with no ready account it stores and sends nothing. The answer is
`202 {operation_id, state: "email_requested"}` either way, and one email in one tenant gets three
requests a minute (`RECOVERY_REQUESTS_PER_MINUTE`), known or not. A reused `operation_id` is ignored
as silently. The emailed link is `/recover?operation_id&email&token`, under `/t/{tenant}` for a
tenant other than `default`.

`POST /v1/auth/recovery/confirm` is signed by the same new edge and carries exactly `token`, `edge`
and `operation_id`. `Recoveries.confirm` (`src/recovery/recoveries.ts`) requires the proof to be
that operation's, asked for by that edge for an account of the header's tenant, unexpired and unused
(`ProofStore.claimRecovery`); then, in the same Unit of Work, it opens the rotation (`openRotation`,
operation id, bounded by the proof's expiry) and marks the proof used by it. Confirming the used
proof again for the same operation and edge answers the same; anything else, and every refusal of
`openRotation` (a rotation, issuance or revocation open, a key already enrolled), is 409 and leaves
the proof unused.

`POST /v1/auth/password` is signed by the account's **current** (old) edge and carries exactly the
new edge's inception `edge` and `operation_id`; the inception is signed by the new key, so it is the
proof of possession. In one Unit of Work `Recoveries.changePassword` opens the rotation, bounded by
`PROOF_LIFETIME_MS` from the request (the lifetime of a proof on a request: the old edge's signature
authorizes the change for as long as an emailed link would), and queues a notice to the account's
address with no proof in it, only `/recover` (`EmailOutbox.recordPasswordNotice`, once per
operation). One account asks three times a minute (`PASSWORD_CHANGES_PER_MINUTE`). The old edge
keeps signing until custody commits the rotation; then it is revoked and every signed route answers
it 401.

Both answer `202 {operation_id, state: "rotating"}`; the new edge follows the rotation through its
pairing read (its association is `pending`, which the pairing read accepts).

## Manager-started rotation

A tenant's manager replaces the sign-in key of one of its accounts, a rotation of its root to a new
edge, with `POST /v1/tenants/{tenant}/rotations` (`src/adapters/http/tenancy.ts`), signed by the
tenant's AID, carrying exactly the account's `email`, the new edge's inception `edge` (derived in
the person's browser from the email and the password they choose for it) and `operation_id`. The
manager's signature is the proof: in one Unit of Work (`Recoveries.startManagerRotation`), for the
tenant's ready account with that email, it opens the rotation (`openRotation`, operation id the
operation id, bounded by `PROOF_LIFETIME_MS`) and queues a notice to the account naming the tenant's
title, with no link to confirm, only `/recover` (`EmailOutbox.recordManagerRotationNotice`, kind
`manager-rotation`, once per operation). It answers
`202 {operation_id, state: "rotating",
status_url}`, the same again for the same operation and edge;
404 `no_account` when the tenant has no ready account with that email; 409 for every refusal of
`openRotation`. `GET /v1/tenants/{tenant}/rotations/{operation_id}` reads it: `state` (`rotating`,
`done` or `failed`), `step`, `reason` when failed, the account (`id`, `email`, root `aid`) and the
new edge (`aid` and its association `status`, absent once a later rotation replaced a failed one's
edge). Only the tenant's own manager starts or reads its rotations; the new edge finishes the
rotation through its pairing read as above.
