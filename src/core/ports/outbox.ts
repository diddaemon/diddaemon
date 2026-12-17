/** What an email notice is about; the outbox chooses its copy and its link by it. */
export type NoticeKind = "registration" | "recovery" | "password-change" | "manager-rotation";

/** What a notice's sealed envelope is bound to (its additional data), stored beside it. */
export interface NoticeContext {
  id: string;
  account_id: string | null;
  registration_id?: string | null;
  kind: NoticeKind;
  /** The proof the notice carries, or the key that sends a proof-less notice once. */
  proof_digest: string;
  expires_at: number | string;
}

/**
 * A notice's message, encrypted: AES-GCM with its context as additional data. A type, not an
 * interface, so it is plain JSON to an adapter that stores it as such.
 */
export type Envelope = {
  version: 1;
  nonce: string;
  ciphertext: string;
};

/** A sealed notice as it is recorded, queued at `available_at` (epoch milliseconds). */
export interface SealedNotice extends NoticeContext {
  envelope: Envelope;
  available_at: number;
  created_at: number;
}

/** A notice one delivery holds under `lease_id`, and how many deliveries it has had. */
export interface LeasedNotice extends NoticeContext {
  envelope: Envelope;
  lease_id: string;
  attempts: number;
}

/** What a delivery may lease: the delivery's lease, and the bounds the outbox's policy sets. */
export interface LeaseTerms {
  lease: string;
  now: number;
  /** When the lease lapses and another delivery may take the notice. */
  until: number;
  /** A notice expiring by then is not leased. */
  liveUntil: number;
  /** A notice delivered this many times is not leased again. */
  maxAttempts: number;
}

/**
 * The email outbox. Recording a notice is part of the Unit of Work of the use case that issues
 * it. Delivery holds no Unit of Work while the provider is called: each step is its own, and a
 * notice is worked only under its lease.
 */
export interface OutboxStore {
  /** Record a sealed notice, queued. */
  record(notice: SealedNotice): Promise<void>;
  /** Record a sealed notice, queued, unless one of its `proof_digest` was recorded already. */
  recordOnce(notice: SealedNotice): Promise<void>;

  /** Expire, dropping their envelopes, the queued or leased notices that expired by `now`. */
  expireLapsed(now: number): Promise<void>;
  /** Fail the notices whose last allowed delivery's lease lapsed by `now`. */
  failExhausted(now: number, maxAttempts: number): Promise<void>;
  /** Lease the next deliverable notice, counting the delivery; undefined when there is none. */
  lease(terms: LeaseTerms): Promise<LeasedNotice | undefined>;
  /**
   * Whether the notice `id`, still held under `lease`, is still owed: unexpired by `liveUntil` and
   * its proof still open (a sign-up proof unused and its email free, a recovery proof unused),
   * for an account that is ready.
   */
  owed(id: string, lease: string, liveUntil: number): Promise<boolean>;
  /** Expire a leased notice that is no longer owed, dropping its envelope. */
  expire(id: string, lease: string): Promise<void>;
  /** Fail a leased notice whose envelope does not open, dropping it. */
  failInvalid(id: string, lease: string): Promise<void>;
  /** Queue a leased notice the provider did not take again at `availableAt`. */
  retry(id: string, lease: string, availableAt: number): Promise<void>;
  /** Fail a leased notice the provider did not take on its last allowed delivery. */
  giveUp(id: string, lease: string, availableAt: number): Promise<void>;
  /** Mark a leased notice accepted by the provider, dropping its envelope. */
  accept(id: string, lease: string): Promise<void>;
}
