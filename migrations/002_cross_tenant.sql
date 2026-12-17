-- Cross-tenant issuance and verification.

-- A tenant lets an issuer, named by its root AID wherever it is hosted, find the tenant's holders
-- by email (the issue route's `{tenant, email}` recipient). Without a row the lookup answers as an
-- unknown email does.
CREATE TABLE recipient_grants (
    tenant text NOT NULL REFERENCES tenants(name),
    issuer_aid text NOT NULL,
    granted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant, issuer_aid)
);

-- The issuers a tenant's relying parties trust, each by its root AID, the name its directory
-- shows and the OOBI it is resolved from. The tenant's observer resolves each OOBI and pulls the
-- registrar that the issuer's signed `registrar` end role names.
CREATE TABLE pinned_issuers (
    tenant text NOT NULL REFERENCES tenants(name),
    aid text NOT NULL,
    name text NOT NULL,
    oobi text NOT NULL,
    pinned_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant, aid)
);
