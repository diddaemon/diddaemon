import type { SerderKERI } from "cesr";
import type { ProtocolHandler } from "@keri-ts/hosting";
import type { Hab } from "keri-ts/runtime";
import type { AgentCore } from "./keystore.ts";

/** An open agent with what its role keeps beside the keystore. */
export interface Agent<S> extends AgentCore {
  state: S;
  /** Which opening of the account's Agent in this Agency this is, from 1. */
  opening: number;
  /** keri-ts's protocol handler for the agent; it hosts only the endpoint identifier. */
  protocol: ProtocolHandler;
}

/** What a ServiceAgent keeps beside its agent identifier: the account's service signer. */
export interface ServiceAgentState {
  /**
   * Transferable, no location of its own; its `agent` end role names the agent identifier. The
   * lead of the account's root, and the member that runs its credential exchanges.
   */
  service: Hab;
}

export type ServiceAgent = Agent<ServiceAgentState>;

/** Whether `agent` is a ServiceAgent: only its state holds the account's service signer. */
export function isServiceAgent<S>(agent: Agent<S>): agent is Agent<S> & ServiceAgent {
  return typeof agent.state === "object" && agent.state !== null && "service" in agent.state;
}

/** What a CustodyAgent keeps beside its agent identifier: the account's custodian member. */
export interface Custody {
  /** Transferable, no location of its own; its `agent` end role names the agent identifier. */
  custodian: Hab;
  /**
   * Requests on custody's edge routes this opening's Exchanger accepted, by SAID, until the route
   * that ingested each one takes it.
   */
  edgeRequests: Map<string, SerderKERI>;
}

export type CustodyAgent = Agent<Custody>;

/** Whether `agent` is a CustodyAgent: only its state holds the account's custodian. */
export function isCustodyAgent<S>(agent: Agent<S>): agent is Agent<S> & CustodyAgent {
  return typeof agent.state === "object" && agent.state !== null && "custodian" in agent.state;
}
