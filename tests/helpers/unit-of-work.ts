import { call, type Operation, run, scoped } from "effection";
import type { Sql } from "postgres";
import { PostgresDatabase } from "../../src/adapters/postgres/gateway/database.ts";
import { type OperationKind } from "../../src/kernel/operations.ts";
import type { TenantStore } from "../../src/core/ports/tenants.ts";
import { commit, readView, unitOfWork } from "../../src/core/ports/unit-of-work.ts";
import { openOperation } from "../../src/core/app/open-operation.ts";
import { openRotation } from "../../src/core/app/open-rotation.ts";
import type { Reads, Stores } from "../../src/core/ports/gateway-stores.ts";

/** Do `work` in one read-write Unit of Work on `sql` and commit it, from an effection operation. */
export function writing<T>(sql: Sql, work: (stores: Stores) => Promise<T>): Operation<T> {
  return scoped(function* () {
    const stores = yield* unitOfWork(new PostgresDatabase(sql));
    const value = yield* call(() => work(stores));
    yield* commit(stores);
    return value;
  });
}

/** Do `work` in one read-only Unit of Work on `sql`, from an effection operation. */
export function reading<T>(sql: Sql, work: (reads: Reads) => Promise<T>): Operation<T> {
  return scoped(function* () {
    const reads = yield* readView(new PostgresDatabase(sql));
    return yield* call(() => work(reads));
  });
}

/** {@link writing}, from async test code. */
export function write<T>(sql: Sql, work: (stores: Stores) => Promise<T>): Promise<T> {
  return run(() => writing(sql, work));
}

/** {@link reading}, from async test code. */
export function read<T>(sql: Sql, work: (reads: Reads) => Promise<T>): Promise<T> {
  return run(() => reading(sql, work));
}

/**
 * The tenant store over `sql` as a test calls it: each method in a read-write Unit of Work of its
 * own, as the old per-table classes ran each statement on its own.
 */
export function tenantStore(sql: Sql): TenantStore {
  return new Proxy({} as TenantStore, {
    get: (_, method: keyof TenantStore) => (...args: unknown[]) =>
      write(sql, (s) => (s.tenants[method] as (...a: unknown[]) => Promise<unknown>)(...args)),
  });
}

/** {@link openRotation} in a Unit of Work of its own on `sql`, committed; the operation's id. */
export function openRotationOn(
  sql: Sql,
  account: string,
  edge: string,
  deadline: Date,
): Promise<string> {
  return write(sql, (s) => openRotation(s, account, edge, { deadline }));
}

/** {@link openOperation} in a Unit of Work of its own on `sql`, committed. */
export function openOperationOn<K extends OperationKind>(
  sql: Sql,
  operation: Parameters<typeof openOperation<K>>[1],
): Promise<{ id: string } | undefined> {
  return write(sql, (s) => openOperation(s, operation));
}
