import { call } from "effection";
import { PostgresDatabase } from "../../src/adapters/postgres/gateway/database.ts";
import { PostgresStore } from "../../src/adapters/postgres/migrations.ts";
import { PostgresRoleDatabase } from "../../src/adapters/postgres/role/database.ts";
import type { RoleDatabase } from "../../src/core/ports/role-stores.ts";
import { useTestSchema } from "../fixtures/database.ts";
import { initializeTestSchema } from "../fixtures/schema.ts";
import { accountStoreContract } from "./accounts.contract.ts";
import { agentRegistryContract } from "./agents.contract.ts";
import { deliveryStoreContract } from "./deliveries.contract.ts";
import { inboxStoreContract } from "./inbox.contract.ts";
import { roleAgentStoreContract } from "./role-agents.contract.ts";
import { operationStoreContract } from "./operations.contract.ts";
import type { MakeDatabase } from "./harness.ts";
import { outboxStoreContract } from "./outbox.contract.ts";
import { pinStoreContract } from "./pins.contract.ts";
import { proofStoreContract } from "./proofs.contract.ts";
import { reportStoreContract } from "./reports.contract.ts";
import { rateLimitStoreContract } from "./rate-limits.contract.ts";
import { tenantStoreContract } from "./tenants.contract.ts";
import { unitOfWorkContract } from "./unit-of-work.contract.ts";

/** A fresh migrated schema per case. */
const postgres: MakeDatabase = function* () {
  const { sql } = yield* useTestSchema("ports", 4);
  yield* call(() => initializeTestSchema(sql));
  return { db: new PostgresDatabase(sql) };
};

/** A fresh role schema per case: the role baseline in a schema of its own. */
const postgresRole: MakeDatabase<RoleDatabase> = function* () {
  const { sql } = yield* useTestSchema("role", 4);
  yield* call(() => new PostgresStore(sql).migrateRole());
  return { db: new PostgresRoleDatabase(sql) };
};

unitOfWorkContract("postgres", postgres);
tenantStoreContract("postgres", postgres);
rateLimitStoreContract("postgres", postgres);
agentRegistryContract("postgres", postgres);
accountStoreContract("postgres", postgres);
operationStoreContract("postgres", postgres);
proofStoreContract("postgres", postgres);
outboxStoreContract("postgres", postgres);
deliveryStoreContract("postgres", postgres);
inboxStoreContract("postgres", postgresRole);
roleAgentStoreContract("postgres", postgresRole);
reportStoreContract("postgres", postgresRole);
pinStoreContract("postgres", postgres, {
  slots: ["agent", "custody"],
  write: (s) => s.roleIdentities,
  read: (q) => q.roleIdentities,
});
pinStoreContract("postgres", postgresRole, {
  slots: ["gateway", "gateway"],
  write: (s) => s.peers,
  read: (q) => q.peers,
});
