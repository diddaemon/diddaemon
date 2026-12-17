import type { Sql } from "postgres";

/** A role's private schema and its database login: what an administrator creates for it. */
export interface RoleProvision {
  /** `role_agent`, `role_custody` or `role_registry`. */
  schema: string;
  /** The login the role process connects as; it owns `schema` and nothing else. */
  login: string;
  password: string;
}

const IDENTIFIER = /^[a-z][a-z0-9_]{0,62}$/;
/** Every role login and schema starts with this, so no other login can be taken over by name. */
const ROLE_PREFIX = "role_";

function identifier(value: string, what: string): string {
  if (!IDENTIFIER.test(value)) throw new Error(`Invalid ${what}`);
  return `"${value}"`;
}

/**
 * Create, as an administrator, the login and the schema of one role, idempotently.
 * The login owns the schema, so it can apply the role baseline there (`migrateRole`); nothing
 * grants it a privilege on any other schema, and nothing grants anyone but the schema's owner a
 * privilege on this one, so the gateway's login and the other roles' logins stay out of it. A
 * password given again replaces the old one. The `public` schema loses CREATE for everyone, so
 * the isolation does not rest on the server version's defaults.
 *
 * Both names must be `role_` plus lower-case identifier characters. A login that already exists
 * is refused when it is a superuser or owns anything outside the schema (a table, a function, a
 * schema or a database): it is somebody else's, and altering its password would take it over.
 *
 * DDL cannot take bind parameters, so the password is quoted as a literal.
 */
export async function provisionRole(admin: Sql, role: RoleProvision): Promise<void> {
  for (const [name, what] of [[role.schema, "role schema"], [role.login, "role login"]]) {
    if (!name.startsWith(ROLE_PREFIX)) throw new Error(`Invalid ${what}: it must start with role_`);
  }
  const schema = identifier(role.schema, "role schema");
  const login = identifier(role.login, "role login");
  const password = `'${role.password.replaceAll("'", "''")}'`;
  const [existing] = await admin<{ rolsuper: boolean }[]>`SELECT rolsuper FROM pg_roles
    WHERE rolname = ${role.login}`;
  if (existing) await refuseForeignLogin(admin, role, existing.rolsuper);
  await admin.unsafe(`${existing ? "ALTER" : "CREATE"} ROLE ${login} LOGIN PASSWORD ${password}`);
  await admin.unsafe(`REVOKE CREATE ON SCHEMA public FROM PUBLIC`);
  await admin.unsafe(`CREATE SCHEMA IF NOT EXISTS ${schema} AUTHORIZATION ${login}`);
  await admin.unsafe(`ALTER ROLE ${login} SET search_path = ${schema}`);
}

/** Refuse an existing login that is not a role login of this schema. */
async function refuseForeignLogin(admin: Sql, role: RoleProvision, superuser: boolean) {
  const refuse = (why: string) => {
    throw new Error(`Login ${role.login} already exists and ${why}: refusing to alter it`);
  };
  if (superuser) refuse("is a superuser");
  const owned = await admin`
    SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relowner = (SELECT oid FROM pg_roles WHERE rolname = ${role.login})
        AND n.nspname <> ${role.schema} AND n.nspname <> 'pg_toast'
    UNION ALL
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE p.proowner = (SELECT oid FROM pg_roles WHERE rolname = ${role.login})
        AND n.nspname <> ${role.schema}
    UNION ALL
    SELECT 1 FROM pg_namespace n
      WHERE n.nspowner = (SELECT oid FROM pg_roles WHERE rolname = ${role.login})
        AND n.nspname <> ${role.schema}
    UNION ALL
    SELECT 1 FROM pg_database d
      WHERE d.datdba = (SELECT oid FROM pg_roles WHERE rolname = ${role.login})
    LIMIT 1`;
  if (owned.length > 0) refuse("owns objects outside its schema");
}

/**
 * Provision the login and schema of each of `roles` (`agent`, `custody`, `registry`) for a
 * single-host start, each with a fresh random password, and the passwords by schema. The schema is
 * `${prefix}${role}` (`role_agent`, `role_custody`, `role_registry` by default) and the login is
 * named for it. A test passes a prefix of its own, which must still start with `role_`: logins are
 * shared by every database on the server.
 */
export async function provisionRoleStores(
  admin: Sql,
  roles: readonly string[],
  prefix = "role_",
): Promise<Map<string, string>> {
  const passwords = new Map<string, string>();
  for (const role of roles) {
    const schema = `${prefix}${role}`;
    const password = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(24))))
      .replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
    await provisionRole(admin, { schema, login: schema, password });
    passwords.set(schema, password);
  }
  return passwords;
}

/** `database` with its credentials replaced by `login` and `password`: the role's own URL. */
export function roleLoginUrl(database: string, login: string, password: string): string {
  const url = new URL(database);
  url.username = login;
  url.password = password;
  return url.href;
}
