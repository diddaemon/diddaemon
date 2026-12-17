-- A role process's own store: the baseline each of the agent, custody and registry roles
-- applies to its private schema, with its own database login, which has grants on nothing else.
-- Every table is unqualified: the connection's search_path is the role's schema. Nothing here
-- refers to a gateway table, and the gateway reads none of these.

-- The requests the role accepted, oldest first by `seq`. There is no phase, stage, state or
-- queue column: an item stays until its outcome, and a stage re-derives its place from the
-- keystore. `ended_at` makes an ended item a tombstone, so a request delivered again after its
-- outcome is not accepted twice; tombstones are pruned after a day.
CREATE TABLE inbox (
    operation_id uuid PRIMARY KEY,
    seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
    kind text NOT NULL CHECK(kind IN ('enroll','rotate','issue','revoke','request')),
    account_id uuid NOT NULL,
    tenant text NOT NULL,
    payload jsonb NOT NULL,
    deadline timestamptz NOT NULL,
    ended_at timestamptz
);
CREATE INDEX open_inbox ON inbox(seq) WHERE ended_at IS NULL;

-- The reports the role owes the gateway, one row per subject: an operation id, or an account fact
-- such as account/<id>/agent. A newer report replaces the older and takes a higher `seq`
-- (from one sequence, so a subject's `seq` rises even if its row was deleted and written again).
-- A terminal report (an operation's outcome or failure) is never replaced: the first one wins.
-- `sent_seq` is the highest `seq` the gateway answered 2xx. The row stays until the gateway
-- acknowledges the final report.
CREATE SEQUENCE report_seq;
CREATE TABLE reports (
    subject text PRIMARY KEY,
    account_id uuid NOT NULL,
    seq bigint NOT NULL UNIQUE DEFAULT nextval('report_seq'),
    body jsonb NOT NULL,
    terminal boolean NOT NULL DEFAULT false,
    sent_seq bigint NOT NULL DEFAULT 0,
    attempts integer NOT NULL DEFAULT 0,
    not_before timestamptz,
    CHECK(sent_seq <= seq)
);

-- The verifier's decision on a presentation request, whole: its result and the Grant's bytes the
-- Admit needs. Written in the Unit of Work that records the decision, and kept until the request
-- ends. The report to the gateway carries only a summary of it.
CREATE TABLE decisions (
    operation_id uuid PRIMARY KEY,
    account_id uuid NOT NULL,
    body jsonb NOT NULL
);

-- The role's own map of its accounts to their agents' AIDs. The gateway's record of them
-- is written from the facts this role reports, never the other way. `authorized_at` is when the
-- gateway took the report of an edge that named the agent its mailbox; the agent role opens the
-- agents without it at start, unless the enrollment was abandoned (`abandoned_at`).
CREATE TABLE agents (
    account_id uuid PRIMARY KEY,
    tenant text NOT NULL,
    agent_aid text NOT NULL UNIQUE CHECK(agent_aid ~ '^[A-Za-z0-9_-]{44}$'),
    authorized_at timestamptz,
    abandoned_at timestamptz
);

-- The edge AIDs the role's enroll and rotate requests named for each account: the only edges the
-- role reports as having named the agent their mailbox. Anyone can post a mailbox reply to an
-- agent, so what the keystore holds is not evidence of an edge.
CREATE TABLE edges (
    account_id uuid NOT NULL,
    edge_aid text NOT NULL CHECK(edge_aid ~ '^[A-Za-z0-9_-]{44}$'),
    PRIMARY KEY (account_id, edge_aid)
);

-- The peers the role pins by AID: the gateway's. The first AID pinned stays.
CREATE TABLE peers (
    slot text PRIMARY KEY CHECK(slot IN ('gateway')),
    aid text NOT NULL,
    pinned_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
