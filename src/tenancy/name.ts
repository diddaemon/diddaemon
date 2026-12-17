/** A tenant's name is its id: the URL segment, the header value and the keystore directory. */
export const TENANT_NAME = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;

/**
 * The operator's tenant: the environment binds its AID at start, its manager is the operator,
 * and its public pages are served without a `/t/{tenant}` prefix.
 */
export const OPERATOR_TENANT = "default";
