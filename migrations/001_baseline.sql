-- Fresh product schema for accounts, signed-edge access, email proofs and billing.
-- A tenant: an external owner of accounts. Its name is its id (the URL segment, the header value,
-- the keystore directory), so it never changes. `default` is the self-service host.
CREATE TABLE tenants (
    name text PRIMARY KEY CHECK(name ~ '^[a-z][a-z0-9-]{1,30}[a-z0-9]$'),
    title text NOT NULL,
    -- The bound AID, its signing key and the signed inception that bound it (base64 CESR).
    -- All null only for an unbound `default`.
    aid text,
    signer_key text,
    inception text,
    status text NOT NULL DEFAULT 'active' CHECK(status IN ('active','suspended')),
    requests_per_minute integer NOT NULL DEFAULT 1000000 CHECK(requests_per_minute > 0),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK((aid IS NULL) = (signer_key IS NULL) AND (aid IS NULL) = (inception IS NULL))
);
INSERT INTO tenants(name, title) VALUES('default', 'diddaemon');

-- The credential schemas a tenant pinned: its raw SAIDified JSON Schema bytes under a name unique
-- in the tenant. Every agent of the tenant pins them; the tenant serves them as data OOBIs.
CREATE TABLE tenant_schemas (
    tenant text NOT NULL REFERENCES tenants(name),
    said text NOT NULL,
    name text NOT NULL,
    raw bytea NOT NULL,
    pinned_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant, said),
    UNIQUE (tenant, name)
);

-- Daily counters per tenant and metric.
CREATE TABLE tenant_usage (
    tenant text NOT NULL REFERENCES tenants(name),
    day date NOT NULL,
    metric text NOT NULL,
    count bigint NOT NULL CHECK(count >= 0),
    PRIMARY KEY (tenant, day, metric)
);

-- An account's profile is its own: `lead` is the role of the member that leads its root's group
-- (src/kernel/members.ts) and never changes; `capabilities` is what it may do with credentials and
-- `schemas` the only pinned schema SAIDs it uses (NULL: every schema its tenant pinned). Which
-- capabilities a lead supports is checked in code at every grant (src/account-profile.ts).
CREATE TABLE accounts (
    status text DEFAULT 'pending' NOT NULL CHECK(status IN ('pending','ready')),
    lead text NOT NULL CHECK(lead IN ('edge','service')),
    capabilities text[] NOT NULL CHECK(capabilities <@ ARRAY['hold','issue','verify']),
    schemas text[],
    tenant text NOT NULL REFERENCES tenants(name),
    aid text,
    head text,
    account_id uuid NOT NULL
);

CREATE TABLE billing_checkouts (
    operation_id uuid NOT NULL,
    account_id uuid NOT NULL,
    price_id text NOT NULL,
    customer_request_id uuid NOT NULL,
    checkout_request_id uuid NOT NULL,
    state text NOT NULL,
    created_at bigint NOT NULL,
    retry_after bigint DEFAULT 0 NOT NULL,
    session_id text,
    envelope jsonb,
    expires_at bigint,
    reconciliation_after bigint DEFAULT 0 NOT NULL,
    reconciled_at bigint,
    CONSTRAINT billing_checkouts_check CHECK ((((state = 'ready'::text) AND (session_id IS NOT NULL) AND (envelope IS NOT NULL) AND (expires_at IS NOT NULL)) OR (state <> 'ready'::text))),
    CONSTRAINT billing_checkouts_state_check CHECK ((state = ANY (ARRAY['queued'::text, 'ready'::text, 'expired'::text, 'needs_review'::text])))
);

CREATE TABLE billing_customers (
    account_id uuid NOT NULL,
    customer_id text NOT NULL,
    price_id text NOT NULL
);

CREATE TABLE billing_events (
    event_id text NOT NULL,
    customer_id text NOT NULL,
    subscription_id text NOT NULL,
    complete boolean DEFAULT false NOT NULL,
    received_at bigint NOT NULL,
    retry_after bigint DEFAULT 0 NOT NULL
);

CREATE TABLE billing_portals (
    operation_id uuid NOT NULL,
    account_id uuid NOT NULL,
    customer_id text NOT NULL,
    provider_request_id uuid NOT NULL,
    state text NOT NULL,
    created_at bigint NOT NULL,
    expires_at bigint NOT NULL,
    retry_after bigint DEFAULT 0 NOT NULL,
    envelope jsonb,
    CONSTRAINT billing_portals_check CHECK ((expires_at > created_at)),
    CONSTRAINT billing_portals_check1 CHECK (((state <> 'ready'::text) OR (envelope IS NOT NULL))),
    CONSTRAINT billing_portals_state_check CHECK ((state = ANY (ARRAY['queued'::text, 'ready'::text, 'expired'::text])))
);

CREATE TABLE billing_subscriptions (
    subscription_id text NOT NULL,
    customer_id text NOT NULL,
    state jsonb NOT NULL,
    checked_at bigint NOT NULL,
    retry_after bigint DEFAULT 0 NOT NULL
);

CREATE TABLE email_outbox (
    id uuid NOT NULL,
    account_id uuid,
    kind text NOT NULL,
    proof_digest text NOT NULL,
    expires_at bigint NOT NULL,
    envelope jsonb,
    state text DEFAULT 'queued'::text NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    available_at bigint NOT NULL,
    lease_id uuid,
    lease_until bigint,
    last_error text,
    created_at bigint NOT NULL,
    registration_id uuid,
    CONSTRAINT email_outbox_attempts_check CHECK (((attempts >= 0) AND (attempts <= 8))),
    CONSTRAINT email_outbox_check CHECK ((((state = ANY (ARRAY['queued'::text, 'sending'::text])) AND (envelope IS NOT NULL)) OR (state = ANY (ARRAY['accepted'::text, 'expired'::text, 'failed'::text])))),
    CONSTRAINT email_outbox_context_check CHECK ((((kind = 'registration'::text) AND (account_id IS NULL) AND (registration_id IS NOT NULL)) OR ((kind = ANY (ARRAY['recovery'::text, 'password-change'::text, 'manager-rotation'::text])) AND (account_id IS NOT NULL) AND (registration_id IS NULL)))),
    CONSTRAINT email_outbox_kind_check CHECK ((kind = ANY (ARRAY['registration'::text, 'recovery'::text, 'password-change'::text, 'manager-rotation'::text]))),
    CONSTRAINT email_outbox_last_error_check CHECK ((last_error = ANY (ARRAY['provider-unavailable'::text, 'invalid-envelope'::text]))),
    CONSTRAINT email_outbox_state_check CHECK ((state = ANY (ARRAY['queued'::text, 'sending'::text, 'accepted'::text, 'expired'::text, 'failed'::text])))
);

CREATE TABLE rate_limits (
    minute bigint NOT NULL,
    key text NOT NULL,
    attempts integer NOT NULL
);

CREATE TABLE signup_requests (
    operation_id uuid NOT NULL UNIQUE,
    edge_aid text NOT NULL,
    edge_key text NOT NULL,
    edge_fingerprint text NOT NULL,
    edge_inception text NOT NULL,
    tenant text NOT NULL REFERENCES tenants(name),
    id uuid NOT NULL,
    email text NOT NULL,
    token_digest text NOT NULL,
    expires_at bigint NOT NULL,
    used_operation uuid,
    account_id uuid,
    CONSTRAINT signup_requests_check CHECK ((((used_operation IS NULL) AND (account_id IS NULL)) OR ((used_operation IS NOT NULL) AND (account_id IS NOT NULL))))
);

ALTER TABLE ONLY accounts
    ADD CONSTRAINT accounts_pkey PRIMARY KEY (account_id);

ALTER TABLE ONLY billing_checkouts
    ADD CONSTRAINT billing_checkouts_checkout_request_id_key UNIQUE (checkout_request_id);

ALTER TABLE ONLY billing_checkouts
    ADD CONSTRAINT billing_checkouts_customer_request_id_key UNIQUE (customer_request_id);

ALTER TABLE ONLY billing_checkouts
    ADD CONSTRAINT billing_checkouts_pkey PRIMARY KEY (operation_id);

ALTER TABLE ONLY billing_customers
    ADD CONSTRAINT billing_customers_customer_id_key UNIQUE (customer_id);

ALTER TABLE ONLY billing_customers
    ADD CONSTRAINT billing_customers_pkey PRIMARY KEY (account_id);

ALTER TABLE ONLY billing_events
    ADD CONSTRAINT billing_events_pkey PRIMARY KEY (event_id);

ALTER TABLE ONLY billing_portals
    ADD CONSTRAINT billing_portals_pkey PRIMARY KEY (operation_id);

ALTER TABLE ONLY billing_portals
    ADD CONSTRAINT billing_portals_provider_request_id_key UNIQUE (provider_request_id);

ALTER TABLE ONLY billing_subscriptions
    ADD CONSTRAINT billing_subscriptions_pkey PRIMARY KEY (subscription_id);

ALTER TABLE ONLY email_outbox
    ADD CONSTRAINT email_outbox_pkey PRIMARY KEY (id);

ALTER TABLE ONLY email_outbox
    ADD CONSTRAINT email_outbox_proof_digest_key UNIQUE (proof_digest);

ALTER TABLE ONLY rate_limits
    ADD CONSTRAINT rate_limits_pkey PRIMARY KEY (minute, key);

ALTER TABLE ONLY signup_requests
    ADD CONSTRAINT signup_requests_pkey PRIMARY KEY (id);

ALTER TABLE ONLY signup_requests
    ADD CONSTRAINT signup_requests_token_digest_key UNIQUE (token_digest);

ALTER TABLE ONLY signup_requests
    ADD CONSTRAINT signup_requests_used_operation_key UNIQUE (used_operation);

CREATE INDEX checkout_reconciliation_pending ON billing_checkouts USING btree (reconciliation_after) WHERE ((session_id IS NOT NULL) AND (reconciled_at IS NULL));

CREATE INDEX email_outbox_pending ON email_outbox USING btree (available_at) WHERE (state = ANY (ARRAY['queued'::text, 'sending'::text]));

CREATE UNIQUE INDEX one_checkout_per_account ON billing_checkouts USING btree (account_id) WHERE (state = ANY (ARRAY['queued'::text, 'ready'::text, 'needs_review'::text]));

CREATE UNIQUE INDEX one_portal_per_account ON billing_portals USING btree (account_id) WHERE (state = ANY (ARRAY['queued'::text, 'ready'::text]));

CREATE INDEX pending_billing_events ON billing_events USING btree (retry_after, received_at) WHERE (NOT complete);

ALTER TABLE ONLY billing_checkouts
    ADD CONSTRAINT billing_checkouts_account_id_fkey FOREIGN KEY (account_id) REFERENCES accounts(account_id);

ALTER TABLE ONLY billing_customers
    ADD CONSTRAINT billing_customers_account_id_fkey FOREIGN KEY (account_id) REFERENCES accounts(account_id);

ALTER TABLE ONLY billing_portals
    ADD CONSTRAINT billing_portals_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES billing_customers(customer_id);

ALTER TABLE ONLY billing_portals
    ADD CONSTRAINT billing_portals_account_id_fkey FOREIGN KEY (account_id) REFERENCES accounts(account_id);

ALTER TABLE ONLY billing_subscriptions
    ADD CONSTRAINT billing_subscriptions_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES billing_customers(customer_id);

ALTER TABLE ONLY email_outbox
    ADD CONSTRAINT email_outbox_account_id_fkey FOREIGN KEY (account_id) REFERENCES accounts(account_id);

ALTER TABLE ONLY email_outbox
    ADD CONSTRAINT email_outbox_registration_id_fkey FOREIGN KEY (registration_id) REFERENCES signup_requests(id);

ALTER TABLE ONLY signup_requests
    ADD CONSTRAINT signup_requests_account_id_fkey FOREIGN KEY (account_id) REFERENCES accounts(account_id);

-- `display_name` is the name an account shows other participants; code requires one when the
-- account issues or verifies.
CREATE TABLE profiles (
    account_id uuid PRIMARY KEY REFERENCES accounts(account_id),
    tenant text NOT NULL REFERENCES tenants(name),
    email text NOT NULL,
    display_name text,
    UNIQUE(tenant, email)
);

-- The profile a tenant's manager grants a self-service sign-up of `email` in advance. It is read
-- once, when the email proof creates the account, and copied onto the account; it is not consumed.
-- Without one a sign-up gets the default profile (src/account-profile.ts).
CREATE TABLE signup_grants (
    tenant text NOT NULL REFERENCES tenants(name),
    email text NOT NULL,
    lead text NOT NULL CHECK(lead IN ('edge','service')),
    capabilities text[] NOT NULL CHECK(capabilities <@ ARRAY['hold','issue','verify']),
    schemas text[],
    display_name text,
    PRIMARY KEY (tenant, email)
);

-- One emailed recovery proof: the account, the new edge it was asked for, when it expires, and,
-- once confirmed as that edge, the rotation it opened (the proof is then used).
CREATE TABLE recovery_proofs (
    digest text PRIMARY KEY CHECK(digest ~ '^[0-9a-f]{64}$'),
    operation_id uuid NOT NULL UNIQUE,
    account_id uuid NOT NULL REFERENCES accounts(account_id),
    email text NOT NULL,
    edge_aid text NOT NULL,
    edge_inception text NOT NULL,
    expires_at bigint NOT NULL,
    rotation uuid
);

CREATE TABLE edge_associations (
    edge_aid text PRIMARY KEY,
    account_id uuid NOT NULL REFERENCES accounts(account_id),
    public_key text NOT NULL,
    key_fingerprint text NOT NULL UNIQUE,
    inception text NOT NULL CHECK(octet_length(inception) <= 8192),
    status text NOT NULL CHECK(status IN ('pending','active','revoked')),
    activation_head text,
    removal_head text,
    -- When a service-led account's edge named the account's agent its mailbox, as the agent
    -- accepted it. Until then the agent cannot reach that member of the root, so the account does
    -- no credential work. Only the gateway writes it, when it applies the agent role's
    -- `authorized` fact (src/core/app/reports.ts `applyFact`); it is derived from that fact. An
    -- edge-led account's edge never has it set.
    agent_authorized_at timestamptz,
    CHECK(status <> 'active' OR activation_head IS NOT NULL),
    CHECK(status <> 'revoked' OR removal_head IS NOT NULL)
);
CREATE UNIQUE INDEX one_active_client_edge ON edge_associations(account_id) WHERE status='active';
CREATE UNIQUE INDEX one_pending_client_edge ON edge_associations(account_id) WHERE status='pending';

-- Identity kernel. An account's root is a group of its lead (edge, or service and edge) and one
-- custodian, incepted at enrollment. Members are stored in group key order; nothing assumes a
-- position.
CREATE TABLE account_members (
    account_id uuid NOT NULL REFERENCES accounts(account_id),
    position integer NOT NULL CHECK(position >= 0),
    role text NOT NULL CHECK(role IN ('edge','service','custodian')),
    aid text NOT NULL,
    introduction text,
    PRIMARY KEY (account_id, position),
    UNIQUE (account_id, aid),
    CHECK((role = 'edge') = (introduction IS NULL))
);

-- The gateway's record of each account's KERI agents (src/agency), one row per agent. Only the
-- gateway writes it, when it applies the `agent` fact a role reports (`applyFact`); it is derived
-- from the roles' facts, which each role queues again at every opening of the agent. The role's
-- own map of agents is in its private schema. The keystore is found by name,
-- `roles/{role}/{tenant}/{account_id}`, so no path is stored.
CREATE TABLE role_agents (
    role text NOT NULL CHECK(role IN ('custody','agent')),
    account_id uuid NOT NULL REFERENCES accounts(account_id),
    agent_aid text NOT NULL UNIQUE CHECK(agent_aid ~ '^[A-Za-z0-9_-]{44}$'),
    PRIMARY KEY (role, account_id)
);

-- The kernel's operations (src/kernel/operations.ts). The gateway opens one per enrollment (one per
-- account), rotation of the account's root to a new edge (at most one open per account), issuance,
-- revocation and presentation request, and writes the deliveries that put it in its roles'
-- inboxes. The roles run it as stages and report what they did; there is no program counter and
-- no result blackboard here: `step` is the text a role last reported (no code branches on it) and `outcome` the typed
-- record of what it made. `done` and `failed` are terminal: `reason` says why it failed. Every
-- operation gives up at its `deadline`, which the gateway's deadline stage enforces unless
-- `settled`; `last_error` is the latest throw a role reported, retried until then. A report
-- applies only above its role's `seq` (`agent_seq`, `custody_seq`).
CREATE TABLE operations (
    id uuid PRIMARY KEY,
    kind text NOT NULL CHECK(kind IN ('enroll','rotate','issue','revoke','request')),
    account_id uuid NOT NULL REFERENCES accounts(account_id),
    payload jsonb NOT NULL,
    status text NOT NULL DEFAULT 'open' CHECK(status IN ('open','done','failed')),
    deadline timestamptz NOT NULL,
    reason text,
    last_error text,
    step text,
    outcome jsonb,
    settled boolean NOT NULL DEFAULT false,
    agent_seq bigint NOT NULL DEFAULT 0,
    custody_seq bigint NOT NULL DEFAULT 0,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK((status = 'failed') = (reason IS NOT NULL))
);
CREATE INDEX open_operations ON operations(account_id) WHERE status = 'open';
CREATE UNIQUE INDEX one_enrollment ON operations(account_id) WHERE kind='enroll';
CREATE UNIQUE INDEX one_open_rotation ON operations(account_id)
    WHERE kind='rotate' AND status = 'open';
CREATE UNIQUE INDEX one_request_id ON operations(account_id, (payload->>'request_id'))
    WHERE kind='request';
CREATE UNIQUE INDEX one_revocation ON operations((payload->>'issue')) WHERE kind='revoke';

-- The gateway's outbox of requests to the role processes. A row is written in the Unit of
-- Work that opens its operation and deleted when the role answers 2xx or the operation ends; a
-- failed send moves `not_before` and keeps the row. `seq` is the written order.
CREATE TABLE deliveries (
    seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
    operation_id uuid NOT NULL REFERENCES operations(id),
    role text NOT NULL CHECK(role IN ('agent','custody','registry')),
    body jsonb NOT NULL,
    attempts integer NOT NULL DEFAULT 0,
    not_before timestamptz NOT NULL,
    last_error text,
    PRIMARY KEY (operation_id, role)
);
CREATE INDEX due_deliveries ON deliveries(not_before, seq);

-- The service AID of each role process the gateway pinned, by slot: `agent`,
-- `custody` or `registry`. Written once, at the first resolution of the role's OOBI (or from
-- DIDDAEMON_<ROLE>_AID); a different AID at a pinned slot is refused, never written over it.
CREATE TABLE role_identities (
    slot text PRIMARY KEY CHECK(slot ~ '^(agent|custody|registry)$'),
    aid text NOT NULL UNIQUE CHECK(aid ~ '^[A-Za-z0-9_-]{44}$'),
    pinned_at timestamptz NOT NULL
);

-- What a verifying account was shown for one of its requests, written once by the agent when
-- the holder's Grant is accepted: the verdict, the credential and the exact presented CESR.
CREATE TABLE verifier_results (
    account_id uuid NOT NULL REFERENCES accounts(account_id),
    request_id text NOT NULL,
    status text NOT NULL CHECK(status IN ('verified','failed')),
    reason text,
    credential_state text NOT NULL CHECK(credential_state IN ('issued','revoked','unavailable','unknown')),
    credential text NOT NULL,
    issuer text NOT NULL,
    schema text NOT NULL,
    attributes jsonb NOT NULL,
    grant_said text NOT NULL,
    presented text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (account_id, request_id),
    CHECK((status = 'failed') = (reason IS NOT NULL))
);
