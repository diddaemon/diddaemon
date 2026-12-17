/**
 * ESSR as diddaemon speaks it: one sealer and one opener, for every exchange that must cross a
 * gateway or a relay unreadable (the seed reply, the refill routes). A sealed message is the
 * sender's KEL, an `/essr/req` exchange signed by the sender, and the sealed box the exchange
 * commits to:
 *
 * - the exchange: `{ src: sender, dest: recipient }` and, as its `a`, the Blake3 digest of the
 *   sealed box, so the sender's signature binds the ciphertext. The KEL comes first because a
 *   sender that is transferable can rotate at any moment: a recipient whose copy of its KEL is a
 *   rotation behind could not verify an exchange signed by the key that came after.
 * - the sealed box: X25519 sealed to the recipient's current signing key, holding `XSCS`, the
 *   sender's AID and padding (the header keri-ts's `EssrRecipient` opens), then the inner message,
 *   an `exn` on the caller's route signed by the sender, then the payload.
 * - the payload: CESR frames, whatever the caller sends after the inner message, so the opener
 *   finds where the inner message ends by reading its first frame. A payload that is not CESR
 *   belongs in the inner message's attributes.
 *
 * keri-ts opens ESSR (`EssrRecipient`) but exports no sender for `/essr/req`, so the sealer
 * composes it as keri-ts's own interop test does
 * (`packages/keri/test/integration/app/interop-essr-exchange.test.ts`). Both exchanges are KERI 1.0
 * messages, as keri-ts authors ESSR.
 */
import {
  concatBytes,
  Diger,
  Encrypter,
  essrChunks,
  MtrDex,
  parseBytes,
  type SerderKERI,
  Texter,
  Vrsn_1_0,
} from "cesr";
import { type Operation } from "effection";
import {
  type AgentRuntime,
  EssrRecipient,
  exchange,
  type Hab,
  settleRuntimeIngress,
} from "keri-ts/runtime";

/** The outer exchange's route. */
export const ESSR_ROUTE = "/essr/req";
/** The sealed payload's sender header: `XSCS`, the sender's AID, then 4 bytes of padding. */
const SENDER_HEADER = "XSCS";
const PAD = "4AAA";
/** The most one `Bytes_L0` fragment holds; a larger sealed box takes `Bytes_Big_L0`. */
const SMALL_FRAGMENT_BYTES = 12_285;

/** What {@link sealEssr} seals, from whom and to whom. */
export interface SealOptions {
  /** The sender's Hab: signs both exchanges, and its KEL goes first in the wire. */
  sender: Hab;
  /** The recipient's AID: the outer exchange's `dest`, and what its `EssrRecipient` is bound to. */
  recipient: string;
  /** The recipient's current signing key, qb64: the sealed box's recipient key. */
  recipientKey: string;
  /** The inner message's route. */
  route: string;
  /** The inner message's attributes. */
  attributes: Record<string, unknown>;
  /** CESR frames sent after the inner message, inside the box. Empty when omitted. */
  payload?: Uint8Array;
}

/** A sealed message: its wire bytes and the SAID of the inner message, which a reply cites. */
export interface Sealed {
  wire: Uint8Array;
  /** The SAID of the inner message. */
  said: string;
}

const text = (value: string) => new TextEncoder().encode(value);

/** The sealed box's fragment code for `size` bytes of ciphertext. */
function fragmentCode(size: number): string {
  return size > SMALL_FRAGMENT_BYTES ? MtrDex.Bytes_Big_L0 : MtrDex.Bytes_L0;
}

/**
 * Seal the message `options` describe: the sender's KEL as its store holds it, then the outer
 * exchange, then the sealed box. The result is the whole body of an HTTP exchange.
 */
export function sealEssr(options: SealOptions): Sealed {
  const { sender, recipient, recipientKey, route, attributes } = options;
  const payload = options.payload ?? new Uint8Array();
  const [inner] = exchange(route, attributes, { sender: sender.pre, pvrsn: Vrsn_1_0 });
  const plain = concatBytes(
    text(`${SENDER_HEADER}${sender.pre}${PAD}`),
    sender.endorse(inner, { pipelined: false, gvrsn: Vrsn_1_0 }),
    payload,
  );
  try {
    const sealed = new Encrypter({ verkey: recipientKey }).encrypt({
      ser: plain,
      code: MtrDex.X25519_Cipher_L0,
    }).raw;
    const [outer] = exchange(ESSR_ROUTE, {}, {
      sender: sender.pre,
      pvrsn: Vrsn_1_0,
      diger: new Diger({ raw: Diger.digest(sealed, MtrDex.Blake3_256), code: MtrDex.Blake3_256 }),
      modifiers: { src: sender.pre, dest: recipient },
    });
    const box = new Texter({ raw: sealed, code: fragmentCode(sealed.length) });
    const wire = concatBytes(
      ...sender.db.clonePreIter(sender.pre, 0),
      sender.endorse(outer, { pipelined: false, gvrsn: Vrsn_1_0 }),
      ...essrChunks([box], { gvrsn: Vrsn_1_0 }),
    );
    return { wire, said: inner.said! };
  } finally {
    plain.fill(0);
  }
}

/** A sealed message that did not open: not accepted, not for this recipient, or malformed. */
export class EssrRefused extends Error {
  override name = "EssrRefused";
  constructor(readonly reason: string) {
    super(reason);
  }
}

/** A sealed message opened, and authenticated as sent by `sender`. */
export interface Opened {
  /** The AID that signed the outer exchange, which the box's header repeats. */
  sender: string;
  /** The inner message, which the sender signed with its own key. */
  inner: SerderKERI;
  /** The inner message's bytes with its signatures, as an Exchanger takes them. */
  message: Uint8Array;
  /** The CESR frames that followed the inner message. */
  payload: Uint8Array;
}

/** The first frame of `bytes` when it is an exchange (`exn`), and its size on the wire. */
export function leadingExchange(
  bytes: Uint8Array,
): { exchange: SerderKERI; size: number } | undefined {
  let first;
  try {
    [first] = parseBytes(bytes);
  } catch {
    return undefined;
  }
  const exchange = first?.body as SerderKERI | undefined;
  if (exchange?.ilk !== "exn" || !exchange.said) return undefined;
  // A message is its body and its attachment groups, as its sender signed it.
  const size = first.attachments.reduce((n, group) => n + group.raw.length, first.body.size);
  return { exchange, size };
}

/** The first exchange (`exn`) anywhere in `bytes`: the outer exchange of a sealed message. */
export function outerExchange(bytes: Uint8Array): SerderKERI | undefined {
  try {
    const messages = parseBytes(bytes).map((frame) => frame.body as SerderKERI | undefined);
    return messages.find((message) => message?.ilk === "exn");
  } catch {
    return undefined;
  }
}

/**
 * Open `wire` in the store of `runtime` as `recipient`. The store ingests it, so keri-ts accepts
 * the sender's events only as its own KEL and the outer exchange only with the sender's signature
 * on it; `EssrRecipient` checks the digest, that `dest` is `recipient`, opens the box with the
 * recipient's key and checks the header names the sender. Then the inner message must be the
 * sender's. Whether the sender is who the caller expects is the caller's to check: this proves
 * only that `sender` signed what opened. Throws {@link EssrRefused} when anything fails.
 */
export function* openEssr(
  runtime: AgentRuntime,
  recipient: Hab,
  wire: Uint8Array,
): Operation<Opened> {
  const said = outerExchange(wire)?.said;
  if (!said) throw new EssrRefused("no exchange");
  yield* settleRuntimeIngress(runtime, [wire]);
  const decision = new EssrRecipient(recipient).decrypt(said);
  if (decision.kind !== "accept") throw new EssrRefused(decision.reason);
  const { sender, body } = decision.message;
  const first = leadingExchange(body);
  if (!first) throw new EssrRefused("no inner exchange");
  const { exchange: inner, size } = first;
  if (inner.pre !== sender) throw new EssrRefused("the inner exchange is not the sender's");
  return {
    sender,
    inner,
    message: body.subarray(0, size),
    payload: body.subarray(size),
  };
}
