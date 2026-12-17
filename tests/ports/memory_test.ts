import { MemoryDatabase, MemoryRoleDatabase } from "../support/memory/database.ts";
import { accountStoreContract } from "./accounts.contract.ts";
import { agentRegistryContract } from "./agents.contract.ts";
import { deliveryStoreContract } from "./deliveries.contract.ts";
import { inboxStoreContract } from "./inbox.contract.ts";
import { operationStoreContract } from "./operations.contract.ts";
import type { RoleDatabase } from "../../src/core/ports/role-stores.ts";
import type { MakeDatabase } from "./harness.ts";
import { pinStoreContract } from "./pins.contract.ts";
import { proofStoreContract } from "./proofs.contract.ts";
import { reportStoreContract } from "./reports.contract.ts";
import { roleAgentStoreContract } from "./role-agents.contract.ts";
import { rateLimitStoreContract } from "./rate-limits.contract.ts";
import { tenantStoreContract } from "./tenants.contract.ts";
import { unitOfWorkContract } from "./unit-of-work.contract.ts";

// A second writer fails instead of waiting: no contract case may hold two at once.
// deno-lint-ignore require-yield
const memory: MakeDatabase = function* () {
  return { db: new MemoryDatabase(undefined, { onContention: "throw" }) };
};

// deno-lint-ignore require-yield
const memoryRole: MakeDatabase<RoleDatabase> = function* () {
  return { db: new MemoryRoleDatabase(undefined, { onContention: "throw" }) };
};

unitOfWorkContract("memory", memory);
tenantStoreContract("memory", memory);
rateLimitStoreContract("memory", memory);
agentRegistryContract("memory", memory);
accountStoreContract("memory", memory);
operationStoreContract("memory", memory);
proofStoreContract("memory", memory);
deliveryStoreContract("memory", memory);
inboxStoreContract("memory", memoryRole);
reportStoreContract("memory", memoryRole);
roleAgentStoreContract("memory", memoryRole);
pinStoreContract("memory", memory, {
  slots: ["agent", "custody"],
  write: (s) => s.roleIdentities,
  read: (q) => q.roleIdentities,
});
pinStoreContract("memory", memoryRole, {
  slots: ["gateway", "gateway"],
  write: (s) => s.peers,
  read: (q) => q.peers,
});
