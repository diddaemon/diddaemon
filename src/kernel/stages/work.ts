import type { SerderACDC } from "cesr";
import type { proposeRegistryEvent } from "keri-ts/runtime";
import type { Clock } from "../../core/ports/clock.ts";
import type { GatewayReads, RotationView } from "../../core/ports/gateway-reads.ts";
import type { InboxItem } from "../../core/ports/inbox.ts";
import type { RoleDatabase } from "../../core/ports/role-stores.ts";
import type { IssuerEvidence, RegistryUrls } from "../credentials.ts";
import type { Decision } from "../operations.ts";
import type { ExpiredWait } from "../../keri/issuance-expiry.ts";
import type { RootTurn } from "./root-turn.ts";
import type { RoundRefusal } from "../../keri/round-approval.ts";
import type { Lane } from "../lane.ts";
import type { ServiceAgent } from "../../agency/agent.ts";

/** keri-ts's handle on a proposed group event. */
export type GroupEventRef = Parameters<ServiceAgent["runtime"]["counselor"]["status"]>[0];

/** What a registry event's anchor may carry: the opening a revocation derives. */
export type RegistryOpening = Parameters<typeof proposeRegistryEvent>[3];

/**
 * One inbox item in flight in its account's Agent: the item, its deadline as the Agent
 * currently holds it, and what its stages have to tell the gateway. Nothing here is durable. A
 * restart rebuilds it from the inbox and the keystore, and every stage finds its own step done
 * when its evidence is already there.
 */
export interface Work {
  item: InboxItem;
  /** The item's deadline, or the exchange's KRAM deadline once keri-ts has opened it. */
  deadline: Date;
  /** The exchange's KRAM deadline, once keri-ts reported it: the offer or request expires then. */
  exchangeDeadline?: Date;
  /** The latest step a stage was in, shown by the status reads; no code branches on it. */
  step: string | null;
  /** Why the latest step is waiting, until it is not. */
  lastError: string | null;
  /** The event this item proposed to the root in this run, so a poll reads its status only. */
  anchoring?: {
    /** The SAID of the registry event. */
    said: string;
    /** What keri-ts answered the proposal with, which its status is read by. */
    ref: GroupEventRef;
  };
  /** The revocation update this run staged, kept so every poll anchors the same one. */
  staged?: { event: SerderACDC; opening?: RegistryOpening };
  /**
   * Set while the item is past its deadline with an anchor that may still take effect: it stays
   * open and reports itself settled, so neither this role nor the gateway fails it.
   */
  heldPending?: boolean;
  /** The pending root event this item last said it waits behind, so it says so once. */
  waitingBehind?: string;
  /** A rotation: what the gateway last said of it, and not before when it is asked again. */
  rotation?: RotationView;
  rotationAfter?: number;
  /** A rotation: whether this run delivered the signed rotation to custody. */
  delivered?: boolean;
  /** The credential this issuance makes, once its registry exists. */
  credential?: SerderACDC;
  /** The issuance Grant this run proposed. */
  grant?: string;
  /** What the issuance waited for when this run last read it live: its expiry names it. */
  awaited?: ExpiredWait;
  /** What the issuance waited for when its Grant's exchange deadline ended it. */
  expiredPhase?: ExpiredWait;
  /** The last proposal of the issuance's round that keri-ts refused to sign. */
  refusal?: RoundRefusal;
  /** The holder OOBIs this run asked keri-ts to resolve in its current round of learning. */
  begun?: string[];
  /** How many times this run learned the holder again, and not before when it tries next. */
  learnTries?: number;
  learnAfter?: Date;
  /** Whether this run learned the holder, delivered the introduction and pinned the schema. */
  met?: boolean;
  /** The request's Apply this run proposed, so a poll before keri-ts shows it never makes two. */
  apply?: string;
  /** The request's Agree this run proposed. */
  agree?: string;
  /** How many times this run read the observer for the issuer's registry. */
  observations?: number;
  /** The issuer's registry evidence this run took in, which its decision is made from. */
  evidence?: IssuerEvidence;
  /**
   * The verifier's decision on the presentation, once made. It is reported before anything is
   * Admitted, and a restart restores it from the role's `decisions`, so a decision is made once.
   */
  decision?: Decision;
  /** Whether the decision is in the role's `decisions` table. */
  decisionKept?: boolean;
  /** Why keri-ts refused the Admit, kept for the outcome. */
  admitError?: string;
}

/** The deadline a new item starts with: the gateway's. */
export const workOf = (item: InboxItem): Work => ({
  item,
  deadline: item.deadline,
  step: null,
  lastError: null,
});

/** What the stages of one Agent work with. */
export interface Net {
  agent: ServiceAgent;
  /** What the agent reads of the gateway (an enrollment's root, a rotation). */
  gateway: GatewayReads;
  lane: Lane;
  /** The role's own store: its inbox and its reports. */
  db: RoleDatabase;
  /** The clock deadlines are read on. */
  clock: Clock;
  registry: RegistryUrls;
  /** The turn to sign for the account's root, which `rootWrites` and `exchanges` share. */
  rootTurn: RootTurn;
  /** The operations of this Agent that are in flight, so none is taken in twice. */
  inFlight: Set<string>;
}

export type { Step } from "./item.ts";

/** The registry events a stage publishes, which decide how a refusal or a wait is taken. */
export type PublicationKind = "issuance" | "issued" | "revocation";

/** An item on its way to the tenant's registrar. */
export interface Publication {
  work: Work;
  regid: string;
  publication: PublicationKind;
}
