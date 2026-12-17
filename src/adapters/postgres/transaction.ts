import { call, type Operation, resource } from "effection";
import type { ReservedSql, Sql } from "postgres";
import { joined } from "../../core/effects.ts";

/** One reserved connection inside one open transaction, and the commit that ends it. */
export interface Open {
  connection: ReservedSql;
  commit(): Promise<void>;
}

export function transaction(sql: Sql, begin: string): Operation<Open> {
  return resource(function* (provide) {
    // A halt while the pool is reserving must still release what it hands back later.
    const reserving = sql.reserve();
    let connection: ReservedSql | undefined;
    try {
      connection = yield* joined(() => reserving);
    } finally {
      if (!connection) reserving.then((late) => late.release(), () => {});
    }
    let committed = false;
    try {
      yield* joined(() => connection.unsafe(begin));
      yield* provide({
        connection,
        async commit() {
          await connection.unsafe("COMMIT");
          committed = true;
        },
      });
    } finally {
      // Cleanup is not refused while effect ownership closes: the owner drains it before release.
      try {
        // A connection broken mid-transaction rolls back on the server; the error that ended the
        // scope is the one to report, not the failed ROLLBACK's.
        if (!committed) yield* call(() => connection.unsafe("ROLLBACK").then(() => {}, () => {}));
      } finally {
        connection.release();
      }
    }
  });
}
