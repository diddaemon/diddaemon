/**
 * Whether the KERI role processes a host runs (agent, custody and registry) serve their health
 * checks. A composition root implements it over the roles it started; the core's `health` query
 * reads it.
 */
export interface RoleHealth {
  /** True when every role answers healthy. */
  serving(): Promise<boolean>;
}
