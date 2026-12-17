import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
export interface BillingLinkEnvelope {
  version: 1;
  nonce: string;
  ciphertext: string;
}
export type BillingLinkContext = readonly (string | number | null)[];
const utf8 = new TextEncoder();
const encode = (b: Uint8Array) => btoa(String.fromCharCode(...b));
const decode = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
/** Scoped, purpose-separated encryption for short-lived billing bearer links. */
export class SealedBillingLinks {
  private readonly key: Uint8Array;
  private closed = false;
  constructor(key: Uint8Array, private purpose: "portal" | "checkout") {
    if (key.length !== 32) throw new Error("billing encryption key required");
    this.key = hkdf(
      sha256,
      key,
      new Uint8Array(),
      utf8.encode(`diddaemon/billing-${purpose}-key/v1`),
      32,
    );
  }
  close() {
    this.closed = true;
    this.key.fill(0);
  }
  private aad(context: BillingLinkContext) {
    return utf8.encode(JSON.stringify([`diddaemon/billing-${this.purpose}/v1`, ...context]));
  }
  private async cryptoKey() {
    if (this.closed) throw new Error("billing encryption scope closed");
    const raw = new Uint8Array(this.key);
    try {
      return await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
    } finally {
      raw.fill(0);
    }
  }
  async seal(url: string, context: BillingLinkContext): Promise<BillingLinkEnvelope> {
    const nonce = crypto.getRandomValues(new Uint8Array(12)), plaintext = utf8.encode(url);
    try {
      const bytes = await crypto.subtle.encrypt(
        { name: "AES-GCM", iv: nonce, additionalData: this.aad(context) },
        await this.cryptoKey(),
        plaintext,
      );
      return { version: 1, nonce: encode(nonce), ciphertext: encode(new Uint8Array(bytes)) };
    } finally {
      plaintext.fill(0);
    }
  }
  async open(envelope: BillingLinkEnvelope, context: BillingLinkContext): Promise<string> {
    if (!envelope || envelope.version !== 1) throw new Error("invalid sealed billing link");
    const plaintext = new Uint8Array(
      await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: decode(envelope.nonce), additionalData: this.aad(context) },
        await this.cryptoKey(),
        decode(envelope.ciphertext),
      ),
    );
    try {
      return new TextDecoder().decode(plaintext);
    } finally {
      plaintext.fill(0);
    }
  }
}
