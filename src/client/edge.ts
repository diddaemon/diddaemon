import { argon2idAsync } from "@noble/hashes/argon2.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { MtrDex, Salter, type SerderKERI, type Siger, type Signer, Tiers } from "cesr";
import { messagize } from "keri-ts/runtime";
import { PROTOCOL } from "../keri/protocol.ts";
import { TENANT_NAME } from "../tenancy/name.ts";
import { edgeInception, type EdgePublicEvidence, validateEdgeEvidence } from "./edge-evidence.ts";
import { canonicalizeEdgeEmail } from "./email.ts";

export { canonicalizeEdgeEmail, validateAccountEmail } from "./email.ts";

const encoder = new TextEncoder();

/** The outer password KDF every client secret goes through, each under its own label. */
export const PASSWORD_KDF = Object.freeze({
  version: 0x13,
  memoryKiB: 65_536,
  passes: 3,
  lanes: 4,
});

export const EDGE_DERIVATION_PROFILE = Object.freeze({
  label: "diddaemon/edge-derivation/v2",
  stem: "diddaemon/edge/v1/",
  currentPath: "diddaemon/edge/v1/00",
  outer: Object.freeze({ ...PASSWORD_KDF, bytes: 16 }),
  inner: Object.freeze({ tier: Tiers.low, temp: false }),
});

export type DeriveEdgeInput = Readonly<{
  /** The tenant the account is in: the same email and password derive another edge in another. */
  tenant: string;
  email: string;
  password: string;
}>;

/**
 * One derived edge: its public evidence, the signed inception a wallet adopts with
 * `makeSignedHab`, the live signer, and the stretched salt it came from (a stored-key wallet
 * derives the same key from it). The caller owns the secrets and zeroes `signer.raw` and
 * `salter.raw` when it is done with them.
 */
export interface DerivedEdge {
  readonly evidence: EdgePublicEvidence;
  readonly inception: SerderKERI;
  readonly sigers: Siger[];
  /** The edge key. It lives only in memory: the caller holds it in the wallet and zeroes it. */
  readonly signer: Signer;
}

function hasMalformedUnicode(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index++;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/** Validate then NFC-normalize a password without trimming or case folding. */
export function validateEdgePassword(password: string): string {
  if (typeof password !== "string") throw new TypeError("password must be a string");
  if (hasMalformedUnicode(password)) throw new Error("password contains malformed Unicode");
  const normalized = password.normalize("NFC");
  const bytes = encoder.encode(normalized);
  if ([...normalized].length < 15) {
    throw new Error(
      "password must contain at least 15 Unicode code points after NFC normalization",
    );
  }
  if (bytes.length > 1_024) {
    bytes.fill(0);
    throw new Error("password must contain at most 1024 UTF-8 bytes after NFC normalization");
  }
  bytes.fill(0);
  return normalized;
}

function lengthPrefix(bytes: Uint8Array): Uint8Array {
  const framed = new Uint8Array(4 + bytes.length);
  new DataView(framed.buffer).setUint32(0, bytes.length, false);
  framed.set(bytes, 4);
  return framed;
}

/**
 * The public salt of the outer password KDF, separated by `label`, the tenant name and the
 * canonical email: `sha256(frame(label) ‖ frame(tenant) ‖ frame(email))[:16]`.
 */
export function publicSalt(label: string, tenant: string, email: string): Uint8Array {
  if (!TENANT_NAME.test(tenant)) throw new Error("tenant is not a valid tenant name");
  const frames = [label, tenant, canonicalizeEdgeEmail(email)].map((value) =>
    lengthPrefix(encoder.encode(value))
  );
  const framed = new Uint8Array(frames.reduce((size, frame) => size + frame.length, 0));
  let offset = 0;
  for (const frame of frames) {
    framed.set(frame, offset);
    offset += frame.length;
  }
  return sha256(framed).slice(0, 16);
}

/** The public, tenant- and email-separated salt of the edge derivation. */
export function edgePublicSalt(tenant: string, email: string): Uint8Array {
  return publicSalt(EDGE_DERIVATION_PROFILE.label, tenant, email);
}

/** Stretch a validated password under one label's salt with the {@link PASSWORD_KDF}. */
export async function stretchPassword(
  password: string,
  label: string,
  tenant: string,
  email: string,
  bytes: number,
): Promise<Uint8Array> {
  const passwordBytes = encoder.encode(validateEdgePassword(password));
  try {
    return await argon2idAsync(passwordBytes, publicSalt(label, tenant, email), {
      version: PASSWORD_KDF.version,
      m: PASSWORD_KDF.memoryKiB,
      t: PASSWORD_KDF.passes,
      p: PASSWORD_KDF.lanes,
      dkLen: bytes,
      maxmem: PASSWORD_KDF.memoryKiB * 1_024,
      asyncTick: 8,
    });
  } finally {
    passwordBytes.fill(0);
  }
}

/**
 * Stretch `password` for `email` in `tenant` into the edge derivation's salt (16 bytes; the caller
 * zeroes).
 */
export function stretchEdgeSalt(
  tenant: string,
  email: string,
  password: string,
): Promise<Uint8Array> {
  return stretchPassword(
    password,
    EDGE_DERIVATION_PROFILE.label,
    tenant,
    email,
    EDGE_DERIVATION_PROFILE.outer.bytes,
  );
}

/**
 * Derive one V1 client edge entirely in local memory: the `/00` key of the Argon2id-stretched
 * salt, non-transferable, and its signed {@link edgeInception}.
 */
export async function deriveEdge(input: DeriveEdgeInput): Promise<DerivedEdge> {
  const derivedSecret = await stretchEdgeSalt(input.tenant, input.email, input.password);
  try {
    return edgeFromSalt(derivedSecret);
  } finally {
    derivedSecret.fill(0);
  }
}

/**
 * The edge of an already stretched salt ({@link stretchEdgeSalt}), with no password involved. The
 * salt is copied, so the caller still owns and zeroes it.
 */
export function edgeFromSalt(salt: Uint8Array): DerivedEdge {
  if (salt.length !== EDGE_DERIVATION_PROFILE.outer.bytes) {
    throw new Error(`The edge salt must be ${EDGE_DERIVATION_PROFILE.outer.bytes} bytes`);
  }
  const salter = new Salter({ code: MtrDex.Salt_128, raw: salt, tier: Tiers.low });
  let signer: Signer | undefined;
  try {
    signer = salter.signer({
      code: MtrDex.Ed25519_Seed,
      path: EDGE_DERIVATION_PROFILE.currentPath,
      tier: Tiers.low,
      temp: false,
      transferable: false,
    });
    const inception = edgeInception(signer.verfer.qb64);
    const sigers = [signer.sign(inception.raw, { index: 0 }) as Siger];
    const evidence = validateEdgeEvidence(messagize(inception, { sigers, gvrsn: PROTOCOL }));
    return { evidence, inception, sigers, signer };
  } catch (error) {
    signer?.raw.fill(0);
    throw error;
  } finally {
    salter.raw.fill(0);
  }
}
