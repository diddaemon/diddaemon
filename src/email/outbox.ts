import { call, type Operation, race, scoped, sleep } from "effection";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import type { Account } from "../core/ports/accounts.ts";
import type { Clock } from "../core/ports/clock.ts";
import type { EmailMessage, Mailer } from "../core/ports/mailer.ts";
import type {
  LeasedNotice,
  NoticeContext,
  NoticeKind,
  SealedNotice,
} from "../core/ports/outbox.ts";
import { commit, unitOfWork } from "../core/ports/unit-of-work.ts";
import { PROOF_LIFETIME_MS, recoveryProofDigest } from "../recovery/proof.ts";
import { OPERATOR_TENANT } from "../tenancy/name.ts";
import type { GatewayDatabase, Stores } from "../core/ports/gateway-stores.ts";

const utf8 = new TextEncoder();
const encode = (b: Uint8Array) => btoa(String.fromCharCode(...b));
const decode = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

/** Deliveries a notice gets before it fails. */
const MAX_ATTEMPTS = 8;
/** How long one delivery holds its notice before another may take it. */
const LEASE_MS = 30_000;
/** A notice must stay valid this long past its delivery's start to be sent at all. */
const DELIVERY_MARGIN_MS = 10_000;
/** How long the provider has to take one message. */
const SEND_DEADLINE_MS = 10_000;
/** The longest wait before a notice the provider did not take is tried again. */
const MAX_BACKOFF_MS = 60_000;

interface Options {
  key: Uint8Array;
  origin: string;
  /**
   * The sender of every notice. Default: `diddaemon <no-reply@{host of origin}>`. The mail
   * provider must be allowed to send from its domain.
   */
  from?: string;
  /** The clock every notice expiry, lease and retry time is read from. */
  clock: Clock;
}

/** Who a notice goes to, and the account state its envelope is bound to. */
type Recipient =
  & Pick<Account, "tenant" | "email">
  & { account_id: string | null; registration_id?: string };

/** What a notice's link carries: the proof's token, and the operation that asked for it. */
interface ProofLink {
  token: string;
  operationId: string;
}

/** Where a notice's link goes: a page that takes its proof, or the plain recovery page. */
type Destination = { page: string; withProof: true } | { page: "recover"; withProof: false };

/** The words of one kind of notice. */
interface Copy {
  /** The kind the opened message names. */
  message: EmailMessage["kind"];
  subject: string;
  destination: Destination;
  text(url: string, by: string | undefined): string;
}

const LINK_MINUTES = PROOF_LIFETIME_MS / 60_000;

/** The body of an emailed proof: what opening `url` does, its lifetime, and what to ignore. */
const proofText = (action: string, url: string) =>
  `${action}. The link expires in ${LINK_MINUTES} minutes.\n\n${url}\n\nIf you did not request this, ignore this email. Opening the link alone does not change your account.`;

/** Each notice kind's subject, text and link. */
const COPY: Record<NoticeKind, Copy> = {
  registration: {
    message: "verification",
    subject: "Confirm your diddaemon email",
    destination: { page: "verify-email", withProof: true },
    text: (url) =>
      proofText("Confirm your email by opening this link and confirming the form", url),
  },
  recovery: {
    message: "recovery",
    subject: "Reset your diddaemon password",
    destination: { page: "recover", withProof: true },
    text: (url) =>
      proofText(
        "Finish resetting your password by opening this link and entering the new password you chose",
        url,
      ),
  },
  "password-change": {
    message: "password-change",
    subject: "Your diddaemon password is being changed",
    destination: { page: "recover", withProof: false },
    text: (url) =>
      `A device signed in to your diddaemon account asked to change its password. Your old password stops working once the change completes.\n\nIf this was not you, reset your password here:\n\n${url}`,
  },
  "manager-rotation": {
    message: "manager-rotation",
    subject: "Your diddaemon sign-in key is being replaced",
    destination: { page: "recover", withProof: false },
    text: (url, by) =>
      `${by} is replacing the sign-in key of your diddaemon account. Your current sign-in stops working once the replacement completes.\n\nIf you did not expect this, recover your account here:\n\n${url}`,
  },
};

function aad(c: NoticeContext) {
  if (c.kind === "registration") {
    return utf8.encode(JSON.stringify([
      "diddaemon/registration-email/v1",
      c.id,
      c.registration_id,
      c.proof_digest,
      String(c.expires_at),
    ]));
  }
  return utf8.encode(
    JSON.stringify([
      "diddaemon/email-outbox/v2",
      c.id,
      c.account_id,
      c.kind,
      c.proof_digest,
      String(c.expires_at),
    ]),
  );
}

/** Whether a notice's last allowed delivery has been made. */
const exhausted = (notice: LeasedNotice) => notice.attempts >= MAX_ATTEMPTS;

/**
 * Email notices, sealed with a key that shares the host's vault trust boundary. A use case records
 * its notice in its own Unit of Work, beside the proof or rotation it tells of; delivery opens it
 * later under a lease and hands it to the provider.
 */
export class EmailOutbox {
  private readonly key: Uint8Array;
  constructor(private readonly db: GatewayDatabase, private options: Options) {
    if (options.key.length !== 32) throw new Error("email encryption key required");
    const origin = new URL(options.origin);
    if (origin.origin !== options.origin || origin.username || origin.password) {
      throw new Error("canonical email origin required");
    }
    this.key = hkdf(
      sha256,
      options.key,
      new Uint8Array(),
      utf8.encode("diddaemon/email-outbox-key/v1"),
      32,
    );
  }
  /** The clock's time, in epoch milliseconds. */
  private now(): number {
    return this.options.clock.now().getTime();
  }
  close() {
    this.key.fill(0);
  }
  /**
   * Record, in the caller's Unit of Work, the email carrying a sign-up's proof (`proof`, the
   * digest of `link.token`) to `email` in `tenant`, expiring at `expires`.
   */
  async recordSignup(
    stores: Stores,
    signup: { registration: string; tenant: string; email: string },
    proof: string,
    expires: number,
    link: ProofLink,
  ): Promise<void> {
    const recipient: Recipient = {
      account_id: null,
      registration_id: signup.registration,
      tenant: signup.tenant,
      email: signup.email,
    };
    await stores.outbox.record(
      await this.seal(recipient, "registration", proof, expires, { link }),
    );
  }
  /**
   * Record, in the caller's Unit of Work, the email carrying a recovery proof (`proof`, the digest
   * of `link.token`) to `account`'s owner, expiring at `expires`.
   */
  async recordRecovery(
    stores: Stores,
    account: Account,
    proof: string,
    expires: number,
    link: ProofLink,
  ): Promise<void> {
    await stores.outbox.record(await this.seal(account, "recovery", proof, expires, { link }));
  }
  /**
   * Record, in the caller's Unit of Work, the notice that a signed-in device asked to change
   * `account`'s password: no link to confirm, only where to recover if it was not the owner.
   * `operationId` names the change, so the notice is recorded once.
   */
  async recordPasswordNotice(stores: Stores, account: Account, operationId: string) {
    const key = recoveryProofDigest(`password-change/${operationId}`);
    const expires = this.now() + PROOF_LIFETIME_MS;
    await stores.outbox.recordOnce(await this.seal(account, "password-change", key, expires, {}));
  }
  /**
   * Record, in the caller's Unit of Work, the notice that the tenant's manager (its title, `by`)
   * started a replacement of `account`'s sign-in key: no link to confirm, only where to recover if
   * the owner did not expect it. `operationId` names the rotation, so the notice is recorded once.
   */
  async recordManagerRotationNotice(
    stores: Stores,
    account: Account,
    operationId: string,
    by: string,
  ) {
    const key = recoveryProofDigest(`manager-rotation/${operationId}`);
    const expires = this.now() + PROOF_LIFETIME_MS;
    await stores.outbox.recordOnce(
      await this.seal(account, "manager-rotation", key, expires, { by }),
    );
  }
  private async seal(
    a: Recipient,
    kind: NoticeKind,
    proof: string,
    expires: number,
    { link, by }: { link?: ProofLink; by?: string },
  ): Promise<SealedNotice> {
    const context: NoticeContext = {
      id: crypto.randomUUID(),
      account_id: a.account_id,
      ...(a.registration_id ? { registration_id: a.registration_id } : {}),
      kind,
      proof_digest: proof,
      expires_at: expires,
    };
    const copy = COPY[kind];
    const message: EmailMessage = {
      email: a.email,
      kind: copy.message,
      url: this.url(a, copy.destination, link),
    };
    const requestBody = JSON.stringify({
      from: this.options.from ?? `diddaemon <no-reply@${new URL(this.options.origin).hostname}>`,
      to: [message.email],
      subject: copy.subject,
      text: copy.text(message.url, by),
    });
    const nonce = crypto.getRandomValues(new Uint8Array(12));
    const plaintext = utf8.encode(
      JSON.stringify({ ...message, requestBody, idempotencyKey: `diddaemon-email/${context.id}` }),
    );
    try {
      const key = await crypto.subtle.importKey("raw", new Uint8Array(this.key), "AES-GCM", false, [
        "encrypt",
      ]);
      const ciphertext = await crypto.subtle.encrypt(
        { name: "AES-GCM", iv: nonce, additionalData: aad(context) },
        key,
        plaintext,
      );
      return {
        ...context,
        envelope: {
          version: 1,
          nonce: encode(nonce),
          ciphertext: encode(new Uint8Array(ciphertext)),
        },
        available_at: this.now(),
        created_at: this.now(),
      };
    } finally {
      plaintext.fill(0);
    }
  }
  /** The link of a notice to `a`: its tenant's page, with the proof when the page takes one. */
  private url(a: Recipient, destination: Destination, link?: ProofLink): string {
    // The pages sign as the tenant the links name.
    const site = this.options.origin + (a.tenant === OPERATOR_TENANT ? "" : `/t/${a.tenant}`);
    if (!destination.withProof) return `${site}/${destination.page}`;
    return `${site}/${destination.page}?operation_id=${link?.operationId}&email=${
      encodeURIComponent(a.email)
    }&token=${link?.token}`;
  }
  /**
   * Work the next notice due, if any, under a lease: expire it when it is no longer owed, fail it
   * when its envelope does not open, and otherwise hand it to `mailer`, then mark it accepted or
   * queue it again with backoff. Each step is a Unit of Work of its own; none is open while the
   * provider is called. Whether there was a notice to work.
   */
  *processOne(mailer: Mailer): Operation<boolean> {
    const db = this.db;
    const now = this.now();
    const lease = crypto.randomUUID();
    const notice = yield* scoped(function* () {
      const s = yield* unitOfWork(db);
      yield* call(() => s.outbox.expireLapsed(now));
      yield* call(() => s.outbox.failExhausted(now, MAX_ATTEMPTS));
      const leased = yield* call(() =>
        s.outbox.lease({
          lease,
          now,
          until: now + LEASE_MS,
          liveUntil: now + DELIVERY_MARGIN_MS,
          maxAttempts: MAX_ATTEMPTS,
        })
      );
      yield* commit(s);
      return leased;
    });
    if (!notice) return false;
    const liveUntil = this.now() + DELIVERY_MARGIN_MS;
    const owed = yield* scoped(function* () {
      const s = yield* unitOfWork(db);
      const owed = yield* call(() => s.outbox.owed(notice.id, lease, liveUntil));
      if (!owed) yield* call(() => s.outbox.expire(notice.id, lease));
      yield* commit(s);
      return owed;
    });
    if (!owed) return true;
    let message: EmailMessage;
    try {
      message = yield* call(() => this.open(notice));
    } catch {
      yield* scoped(function* () {
        const s = yield* unitOfWork(db);
        yield* call(() => s.outbox.failInvalid(notice.id, lease));
        yield* commit(s);
      });
      return true;
    }
    try {
      yield* race([
        mailer.send(message),
        (function* () {
          yield* sleep(SEND_DEADLINE_MS);
          throw new Error("email provider deadline exceeded");
        })(),
      ]);
    } catch {
      const availableAt = this.now() + Math.min(MAX_BACKOFF_MS, 1000 * 2 ** notice.attempts);
      yield* scoped(function* () {
        const s = yield* unitOfWork(db);
        if (exhausted(notice)) yield* call(() => s.outbox.giveUp(notice.id, lease, availableAt));
        else yield* call(() => s.outbox.retry(notice.id, lease, availableAt));
        yield* commit(s);
      });
      return true;
    }
    yield* scoped(function* () {
      const s = yield* unitOfWork(db);
      yield* call(() => s.outbox.accept(notice.id, lease));
      yield* commit(s);
    });
    return true;
  }
  private async open(notice: LeasedNotice): Promise<EmailMessage> {
    if (
      notice.envelope.version !== 1 || decode(notice.envelope.nonce).length !== 12 ||
      notice.envelope.ciphertext.length > 16384
    ) throw new Error("invalid envelope");
    const key = await crypto.subtle.importKey("raw", new Uint8Array(this.key), "AES-GCM", false, [
      "decrypt",
    ]);
    const plaintext = new Uint8Array(
      await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: decode(notice.envelope.nonce), additionalData: aad(notice) },
        key,
        decode(notice.envelope.ciphertext),
      ),
    );
    try {
      return JSON.parse(new TextDecoder().decode(plaintext));
    } finally {
      plaintext.fill(0);
    }
  }
}
