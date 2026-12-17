import postgres from "postgres";

/** PostgreSQL's SQLSTATE for a unique constraint's violation. */
const UNIQUE_VIOLATION = "23505";

/**
 * The unique constraint `error` violated, or undefined when it is another error. A violation
 * means a concurrent Unit of Work committed the row this one checked as free; the store that
 * wrote it raises the core's typed error for it.
 */
export function violatedUnique(error: unknown): string | undefined {
  const unique = error instanceof postgres.PostgresError && error.code === UNIQUE_VIOLATION;
  return unique ? error.constraint_name : undefined;
}
