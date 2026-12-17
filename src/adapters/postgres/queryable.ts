import type { ReservedSql, TransactionSql } from "postgres";

/** A connection inside one open transaction, whichever way it was opened. */
export type Queryable = TransactionSql | ReservedSql;
