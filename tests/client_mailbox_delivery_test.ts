/**
 * An edge-led holder's wallet names its agent the account root's mailbox by delivering the root's
 * `mailbox` reply to that agent. keri-ts accepts the reply in the wallet before it is delivered,
 * and keeps no outbox of it, so a page that navigates away mid-delivery leaves a wallet that reads
 * ready while its agent cannot route to the root. Opening that wallet again must find, at the
 * agent, that the reply is missing and deliver it; opening a wallet whose agent holds it sends
 * nothing again.
 */
import "fake-indexeddb/auto";
import { strict as assert } from "node:assert";
import { call, run, sleep } from "effection";
import { parseBytes, type SerderKERI } from "cesr";
import { acceptCredential, listOffers } from "../src/client/credentials.ts";
import {
  apiCall,
  completeEnrollment,
  openSession,
  type Session,
  signIn,
  signOut,
  signUp,
  verifyEmail,
} from "../src/client/session.ts";
import type { EmailMessage } from "../src/core/ports/mailer.ts";
import { discovered, enroll, openWorld, SERVICE_ACCOUNT, type World } from "./helpers/kernel.ts";
import { ATTRIBUTES } from "./helpers/relay.ts";
import { mapStorage } from "./helpers/storage.ts";
import { ADDRESS } from "./helpers/schemas.ts";
import type { DeviceStorage } from "../src/client/device-store.ts";

const options = { sanitizeOps: false, sanitizeResources: false };
const PASSWORD = "correct horse battery staple";
const EMAIL = "holder@example.test";

/** The account root this session's wallet holds. */
function rootOf(session: Session): string {
  const { hby } = session.wallet;
  return [...hby.habs.values()].find((hab) => hby.db.getHab(hab.pre)?.mid)!.pre;
}

/**
 * Whether a request body carries the root `cid`'s mailbox reply: the reply itself, posted to the
 * agent's mailbox admin route, or the `/multisig` proposal of it, forwarded nested in a `/fwd`.
 */
function carriesEndRole(body: string, cid: string): boolean {
  const posted = body.includes("/end/role/add") && body.includes(`"cid":"${cid}"`);
  return posted || (body.includes(`"r":"/fwd"`) && body.includes(`"topic":"multisig"`));
}

/**
 * Run `body` with each request through `fetch` that carries the root's mailbox reply (the POST to
 * the agent's mailbox admin route, the PUT delivering the reply's proposal) seen by `onReply`,
 * which may abort it as a page navigating away does.
 */
async function watchingReplies<T>(
  root: () => string | undefined,
  onReply: () => "send" | "drop",
  body: () => Promise<T>,
): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const cid = root();
    if (cid && request.method !== "GET") {
      const text = await request.clone().text();
      if (carriesEndRole(text, cid) && onReply() === "drop") {
        throw new TypeError("The page navigated away; the request was aborted");
      }
    }
    return await original(request);
  };
  try {
    return await body();
  } finally {
    globalThis.fetch = original;
  }
}

/** A holder of `default` signed up through the client, up to its enrollment. */
function* signedUp(world: World, storage: DeviceStorage) {
  const session = yield* call(() =>
    openSession({
      apiBase: world.origin,
      tenant: "default",
      email: EMAIL,
      password: PASSWORD,
      storage,
    })
  );
  const operationId = yield* call(() => signUp(session));
  let delivered: EmailMessage | undefined;
  yield* world.emails.processOne({
    *send(message) {
      delivered = message;
      yield* sleep(0);
    },
  });
  const token = new URL(delivered!.url).searchParams.get("token")!;
  yield* call(() => verifyEmail(session, { token, operationId }));
  return session;
}

/** Whether the root's mailbox OOBI, as the account's agent serves it, names the agent. */
function* agentServesRoute(session: Session, root: string) {
  const pairing = yield* call(() =>
    apiCall<{ agent: { aid: string; oobi: string } }>(
      session,
      `/v1/edges/${session.edge.aid}/pairing`,
    )
  );
  const { aid, oobi } = pairing.agent;
  const url = `${oobi.slice(0, oobi.indexOf("/oobi/"))}/oobi/${root}/mailbox/${aid}`;
  const served = yield* call(() =>
    fetch(url).then(async (r) => new Uint8Array(await r.arrayBuffer()))
  );
  return parseBytes(served).some(({ body }) => {
    const serder = body as SerderKERI;
    const a = serder.sad?.a as Record<string, string> | undefined;
    return serder.ilk === "rpy" && serder.route === "/end/role/add" && a?.cid === root &&
      a?.role === "mailbox" && a?.eid === aid;
  });
}

/** The service account issues to the holder and the wallet accepts it; waits until issued. */
function* issuedTo(world: World, session: Session) {
  const issuer = yield* enroll(world, "service", SERVICE_ACCOUNT);
  try {
    const issued = yield* issuer.device.request("/v1/issuer/credentials", {
      schema: ADDRESS,
      recipient: yield* discovered(issuer.device, EMAIL),
      attributes: ATTRIBUTES,
    });
    assert.equal(issued.status, 202, JSON.stringify(issued.body));
    let accepted = false;
    for (const start = Date.now(); Date.now() - start < 120_000; yield* sleep(250)) {
      if (!accepted) {
        const [offer] = yield* call(() => listOffers(session));
        if (offer) {
          yield* call(() => acceptCredential(session, offer));
          accepted = true;
        }
      }
      const read = yield* issuer.device.request(issued.body.status_url);
      assert.notEqual(read.body.state, "failed", JSON.stringify(read.body));
      if (read.body.state === "issued") return;
    }
    throw new Error("the issuance did not finish");
  } finally {
    yield* issuer.device.close();
  }
}

Deno.test({
  ...options,
  name: "a wallet whose root's mailbox reply never reached its agent delivers it when it reopens",
  fn: () =>
    run(function* () {
      const world = yield* openWorld();
      const storage = mapStorage();
      const first = yield* signedUp(world, storage);
      let root: string | undefined;
      let dropped = 0;
      // The page navigates as the wallet delivers the root's mailbox reply: each such request is
      // aborted, and the enrollment never finishes on this page.
      yield* call(() =>
        watchingReplies(() => root, () => (dropped++, "drop"), () =>
          completeEnrollment(first, {
            onProgress: (step) => {
              if (step === "agent") root = rootOf(first);
            },
          }).then(
            () => assert.fail("the enrollment finished on a page that navigated away"),
            () => {},
          ))
      );
      assert.ok(dropped > 0, "the root's mailbox reply was on its way to the agent");
      yield* call(() => first.close());

      // The reloaded page opens the wallet from what this browser kept and signs in.
      const reopened = yield* call(() =>
        openSession({ apiBase: world.origin, tenant: "default", storage })
      );
      try {
        yield* call(() => signIn(reopened));
        assert.equal(rootOf(reopened), root);
        assert.ok(
          yield* agentServesRoute(reopened, root!),
          "the agent serves the root's mailbox role",
        );
        yield* issuedTo(world, reopened);
      } finally {
        yield* call(() => signOut(reopened));
      }
    }),
});

Deno.test({
  ...options,
  name: "a wallet whose agent holds the root's mailbox reply sends it no more when it reopens",
  fn: () =>
    run(function* () {
      const world = yield* openWorld();
      const storage = mapStorage();
      const first = yield* signedUp(world, storage);
      yield* call(() => completeEnrollment(first));
      const root = rootOf(first);
      yield* call(() => first.close());

      const reopened = yield* call(() =>
        openSession({ apiBase: world.origin, tenant: "default", storage })
      );
      try {
        let sent = 0;
        yield* call(() =>
          watchingReplies(() => root, () => (sent++, "send"), () => signIn(reopened))
        );
        assert.equal(sent, 0, "the reopened wallet sent the root's mailbox reply again");
      } finally {
        yield* call(() => signOut(reopened));
      }
    }),
});
