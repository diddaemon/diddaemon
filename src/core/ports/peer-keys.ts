import type { Operation } from "effection";

/**
 * The key state a process holds of the other processes it talks to: what a
 * verifier checks an internal request's signature against. The KERI adapter resolves a peer's
 * controller OOBI into its keystore, and reads the current key from the accepted key state.
 */
export interface PeerKeys {
  /**
   * The single signing key `aid`'s accepted key state holds now, or undefined while it holds no
   * state for it. Reads only; no I/O.
   */
  current(aid: string): string | undefined;

  /**
   * Resolve the controller OOBI at `url`, which must name `aid`, and return the key state's
   * current signing key afterwards: the key a rotation since the last resolution moved to. Undefined
   * when the OOBI did not resolve to a key state for `aid`.
   */
  resolve(aid: string, url: string): Operation<string | undefined>;
}

/**
 * What a process publishes of its own identity: the controller OOBI of its service AID, served
 * without a signature, as every OOBI is. The answer is public, self-certifying key state.
 */
export interface IdentityPublication {
  /** The service AID. */
  readonly aid: string;
  /** Serve `/oobi/{aid}/controller` and `/identity`; undefined for any other request. */
  serve(request: Request): Operation<Response | undefined>;
}

/**
 * How a process learns the AID a peer's OOBI will serve, when none is configured: the peer
 * announces it, unsigned, as public data. The announcement is only a name to resolve: nothing is
 * trusted until the OOBI at that name resolves and the first pin is made.
 */
export interface PeerAnnouncements {
  /** The AID the peer at `url` announces, or undefined while it does not answer. */
  announced(url: string): Operation<string | undefined>;
}
