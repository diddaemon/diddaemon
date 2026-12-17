import type { Operation } from "effection";
import type { Sql } from "postgres";
import type { RoleDatabase, RoleReads, RoleStores } from "../../../core/ports/role-stores.ts";
import type { Transaction } from "../../../core/ports/unit-of-work.ts";
import { PostgresPinStore } from "../pins.ts";
import { PostgresRoleAgentStore } from "./agents.ts";
import { PostgresDecisionStore } from "./decisions.ts";
import { PostgresInboxStore } from "./inbox.ts";
import { PostgresReportStore } from "./reports.ts";
import type { Queryable } from "../queryable.ts";
import { transaction } from "../transaction.ts";

/**
 * A role process's storage engine on PostgreSQL: the gateway engine's transactions over the
 * role's own connection, whose login and `search_path` reach only the role's private schema
 * (provision.ts). Each Unit of Work reserves one connection, as the gateway's does.
 */
export class PostgresRoleDatabase implements RoleDatabase {
  constructor(private readonly sql: Sql) {}

  *write(): Operation<Transaction<RoleStores>> {
    const { connection, commit } = yield* transaction(this.sql, "BEGIN READ WRITE");
    return { stores: storesOn(connection), commit };
  }

  *view(): Operation<RoleReads> {
    const { connection } = yield* transaction(
      this.sql,
      "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY",
    );
    return storesOn(connection);
  }
}

function storesOn(sql: Queryable): RoleStores {
  return {
    inbox: new PostgresInboxStore(sql),
    reports: new PostgresReportStore(sql),
    decisions: new PostgresDecisionStore(sql),
    peers: new PostgresPinStore(sql, "peers"),
    agents: new PostgresRoleAgentStore(sql),
  };
}
