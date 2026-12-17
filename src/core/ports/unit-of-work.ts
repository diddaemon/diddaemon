import { call, createContext, type Operation, resource } from "effection";
import { NestedUnitOfWork, UnitOfWorkClosed } from "../errors.ts";
/** One open read-write transaction, as an adapter gives it to the core. */
export interface Transaction<S extends object> {
  readonly stores: S;
  /** Make everything written through `stores` durable. Called at most once. */
  commit(): Promise<void>;
}

/**
 * The storage engine, which an adapter implements and a composition root constructs. Each method
 * is a resource of the caller's scope: `write` rolls back when the scope ends without its
 * transaction's `commit`, and `view` sees one consistent committed state and never takes the
 * writer. Application code does not call these; it calls {@link unitOfWork} and {@link readView}.
 *
 * The gateway's engine reaches the stores of gateway-stores.ts (`GatewayDatabase`). A role process
 * has an engine of its own over its own store set (`RoleDatabase`, role-stores.ts), with the same
 * guarantees. This module names neither: it is the generic mechanism both share.
 */
export interface Database<S extends object, R extends object> {
  write(): Operation<Transaction<S>>;
  view(): Operation<R>;
}

const open = createContext<boolean>("diddaemon.unit-of-work", false);
const transactions = new WeakMap<
  object,
  { transaction: Transaction<object>; state: Lifetime }
>();

interface Lifetime {
  closed: boolean;
}

/**
 * Open the scope's one read-write Unit of Work. Everything written through the stores commits
 * together at {@link commit}, the turn's last step; a scope that ends without it rolls back,
 * whether by error, halt or a forgotten commit. A guard a store takes holds until then. After
 * the commit or the scope's end every store call rejects with {@link UnitOfWorkClosed}.
 *
 * One Unit of Work per scope and its children: opening another rejects with
 * {@link NestedUnitOfWork}. Two in sequence each get their own `scoped` block.
 */
export function* unitOfWork<S extends object, R extends object>(
  db: Database<S, R>,
): Operation<S> {
  yield* refuseNested();
  const transaction = yield* db.write();
  const stores = yield* closing(transaction.stores, transaction);
  yield* open.set(true);
  return stores;
}

/**
 * Open the scope's one read-only Unit of Work: one consistent committed view, closed when the
 * scope ends. It needs no commit.
 */
export function* readView<S extends object, R extends object>(
  db: Database<S, R>,
): Operation<R> {
  yield* refuseNested();
  const reads = yield* closing(yield* db.view());
  yield* open.set(true);
  return reads;
}

/** Commit the Unit of Work that gave `stores`, and close it. */
export function* commit(stores: object): Operation<void> {
  const entry = transactions.get(stores);
  if (!entry || entry.state.closed) throw new UnitOfWorkClosed();
  entry.state.closed = true;
  yield* call(() => entry.transaction.commit());
}

function* refuseNested(): Operation<void> {
  if (yield* open.get()) throw new NestedUnitOfWork();
}

/**
 * `repositories` guarded by a lifetime that closes when the caller's scope ends, as a resource of
 * that scope; with a `transaction`, registered so {@link commit} can end it.
 */
function closing<T extends object>(
  repositories: T,
  transaction?: Transaction<T>,
): Operation<T> {
  return resource(function* (provide) {
    const state: Lifetime = { closed: false };
    const guardedRepositories = guarded(repositories, state);
    if (transaction) {
      transactions.set(guardedRepositories, { transaction, state });
    }
    try {
      yield* provide(guardedRepositories);
    } finally {
      state.closed = true;
    }
  });
}

/** `repositories` with every method rejecting {@link UnitOfWorkClosed} once `state` closes. */
function guarded<T extends object>(repositories: T, state: Lifetime): T {
  const guard = (repository: object) =>
    new Proxy(repository, {
      get(target, property) {
        const value = Reflect.get(target, property, target);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) =>
          state.closed ? Promise.reject(new UnitOfWorkClosed()) : value.apply(target, args);
      },
    });
  const entries = Object.entries(repositories).map(([name, repository]) => [
    name,
    guard(repository as object),
  ]);
  return Object.freeze(Object.fromEntries(entries)) as T;
}
