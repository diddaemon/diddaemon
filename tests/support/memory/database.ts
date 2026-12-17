import { call, type Operation, resource } from "effection";
import type { Database, Transaction } from "../../../src/core/ports/unit-of-work.ts";
import type { RoleDatabase, RoleReads, RoleStores } from "../../../src/core/ports/role-stores.ts";
import type { BillingStore } from "../../../src/core/ports/billing.ts";
import { MemoryAccountStore } from "./accounts.ts";
import { MemoryAgentRegistry } from "./agents.ts";
import { MemoryDeliveryStore } from "./deliveries.ts";
import { MemoryInboxStore } from "./inbox.ts";
import {
  MemoryOperationQuery,
  MemoryOperationStore,
  MemoryVerifierResultStore,
} from "./operations.ts";
import { MemoryPinStore } from "./pins.ts";
import { MemoryProofStore } from "./proofs.ts";
import { MemoryRateLimitStore } from "./rate-limits.ts";
import { MemoryReportStore } from "./reports.ts";
import { MemoryDecisionStore } from "./decisions.ts";
import { MemoryRoleAgentStore } from "./role-agents.ts";
import { emptyRoleState, emptyState, type MemoryState, type RoleMemoryState } from "./state.ts";
import { MemoryTenantStore } from "./tenants.ts";
import type { Reads, Stores } from "../../../src/core/ports/gateway-stores.ts";

/** What a second writer does while one write is open: wait its turn, or fail the test. */
export type Contention = "wait" | "throw";

/** A writer arrived while another write was open and the engine was told to throw. */
export class SecondWriter extends Error {
  override name = "SecondWriter";
}

/**
 * A single-writer engine, the model of the planned embedded store, for the port contracts and
 * for tests that have no database. Writes are serialized and work on a copy of the committed
 * state that replaces it only at commit, so a throw, a halt or a missing commit rolls back. A
 * view sees the last committed state and never waits for the writer.
 *
 * With `onContention: "throw"` a second writer fails instead of waiting, which turns a hidden
 * second Unit of Work inside a turn into a failing test.
 *
 * The engine is the same for the gateway and for a role; what differs is the state and the stores
 * over it.
 */
class MemoryEngine<State extends object, S extends object, R extends object>
  implements Database<S, R> {
  #committed: State;
  #writer: Promise<void> = Promise.resolve();
  #writing = false;

  constructor(
    initial: State,
    private readonly storesOver: (state: State) => S,
    private readonly readsOver: (state: State) => R,
    private readonly options: { onContention?: Contention } = {},
  ) {
    this.#committed = structuredClone(initial);
  }

  write(): Operation<Transaction<S>> {
    // deno-lint-ignore no-this-alias
    const engine = this;
    return resource(function* (provide) {
      if (engine.#writing && engine.options.onContention === "throw") {
        throw new SecondWriter("A second writer asked for the store while one write was open");
      }
      const release = yield* call(() => engine.#acquire());
      try {
        const draft = structuredClone(engine.#committed);
        yield* provide({
          stores: engine.storesOver(draft),
          commit() {
            engine.#committed = draft;
            return Promise.resolve();
          },
        });
      } finally {
        release();
      }
    });
  }

  // deno-lint-ignore require-yield
  *view(): Operation<R> {
    return this.readsOver(this.#committed);
  }

  /** Wait for the writer before this one to finish; the function that lets the next one in. */
  #acquire(): Promise<() => void> {
    const previous = this.#writer;
    let release!: () => void;
    this.#writer = new Promise((resolve) => release = resolve);
    return previous.then(() => {
      this.#writing = true;
      return () => {
        this.#writing = false;
        release();
      };
    });
  }
}

/** The gateway's engine, over {@link MemoryState}. */
export class MemoryDatabase extends MemoryEngine<MemoryState, Stores, Reads> {
  constructor(
    initial: MemoryState = emptyState(),
    options: { onContention?: Contention } = {},
  ) {
    super(
      initial,
      storesOver,
      (state) => ({
        ...storesOver(state),
        ...UNSUPPORTED_QUERIES,
        operations: new MemoryOperationQuery(state),
      }),
      options,
    );
  }
}

/** A role process's own engine, over {@link RoleMemoryState}. */
export class MemoryRoleDatabase extends MemoryEngine<RoleMemoryState, RoleStores, RoleReads>
  implements RoleDatabase {
  constructor(
    initial: RoleMemoryState = emptyRoleState(),
    options: { onContention?: Contention } = {},
  ) {
    super(initial, roleStoresOver, roleStoresOver, options);
  }
}

/**
 * The query ports, billing and the outbox run their contracts on PostgreSQL only; a test that
 * needs one on the memory engine supplies its own Database.
 */
const unsupported = (port: string) =>
  new Proxy({}, {
    get: (_, method) => () =>
      Promise.reject(new Error(`The memory engine has no ${port}.${String(method)}`)),
  });
const UNSUPPORTED_QUERIES = {
  directory: unsupported("directory"),
  pairing: unsupported("pairing"),
  usage: unsupported("usage"),
  credentials: unsupported("credentials"),
} as unknown as Pick<Reads, "directory" | "pairing" | "usage" | "credentials">;

function storesOver(state: MemoryState): Stores {
  return {
    tenants: new MemoryTenantStore(state),
    accounts: new MemoryAccountStore(state),
    operations: new MemoryOperationStore(state),
    deliveries: new MemoryDeliveryStore(state),
    roleIdentities: new MemoryPinStore(state.roleIdentities),
    verifierResults: new MemoryVerifierResultStore(state),
    agents: new MemoryAgentRegistry(state),
    rateLimits: new MemoryRateLimitStore(state),
    billing: unsupported("billing") as BillingStore,
    proofs: new MemoryProofStore(state),
    outbox: unsupported("outbox") as Stores["outbox"],
  };
}

function roleStoresOver(state: RoleMemoryState): RoleStores {
  return {
    inbox: new MemoryInboxStore(state),
    reports: new MemoryReportStore(state),
    decisions: new MemoryDecisionStore(state),
    peers: new MemoryPinStore(state.peers),
    agents: new MemoryRoleAgentStore(state),
  };
}
