/**
 * A party that proposes a root to an account's ServiceAgent the way custody does, without being
 * custody: its own Habery and runtime, a custodian member and a delivery worker. A test stands it
 * where custody would be, to send the agent a proposal custody would not.
 */
import { type Operation, spawn } from "effection";
import { createHabery } from "keri-ts/db/lmdb";
import {
  createAgentRuntime,
  FetchHttpClient,
  type Hab,
  type Habery,
  runAgentRuntime,
  settleRuntimeIngress,
  systemClock,
} from "keri-ts/runtime";
import type { AgentRuntime } from "keri-ts/runtime";
import { ensure } from "effection";
import { base64ToBytes } from "../../src/keri/bytes.ts";

/** A proposer: its store, runtime and the member it proposes as. */
export interface Proposer {
  hby: Habery;
  runtime: AgentRuntime;
  member: Hab;
}

/** Open a proposer, closed with the caller's scope. */
export function* openProposer(): Operation<Proposer> {
  const hby = yield* createHabery({
    name: crypto.randomUUID(),
    temp: true,
    skipConfig: true,
    bran: "proposerBran0123456789".slice(0, 21),
  });
  yield* ensure(() => hby.close(true));
  const runtime = yield* createAgentRuntime(hby, new FetchHttpClient(), systemClock);
  yield* ensure(() => runtime.close());
  yield* spawn(() => runAgentRuntime(runtime, { pollMailbox: false }));
  return { hby, runtime, member: hby.makeHab("custodian") };
}

/** Teach the proposer what the account's agent and edge published as base64 CESR. */
export function* learn(proposer: Proposer, ...material: string[]): Operation<void> {
  yield* settleRuntimeIngress(proposer.runtime, material.map(base64ToBytes));
}
