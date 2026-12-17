// A relying party's page on another origin, using the client library as a consumer would. It
// stores nothing itself: what is kept on the device, the library keeps.
import {
  ApiError,
  openSession,
  PasswordRequiredError,
  type Session,
  signIn,
  signOut,
} from "../../../src/client/session.ts";

let session: Session | undefined;

/** What a signed-in session reports, and whether its wallet stored the edge key. */
async function report(open: Session) {
  const summary = await signIn(open);
  return {
    status: 200,
    summary,
    health: open.wallet.health().status,
    edge: open.edge.aid,
    storedEdgeKey: open.wallet.hby.ks.pris.get(open.edge.key) != null,
  };
}

async function opened(open: () => Promise<Session>) {
  try {
    session = await open();
    return await report(session);
  } catch (error) {
    if (error instanceof ApiError) return { status: error.status };
    if (error instanceof PasswordRequiredError) return { status: 0 };
    throw error;
  }
}

/** Sign in to an existing account from this origin; the result, or the refusal's status. */
function signInHere(apiBase: string, email: string, password: string) {
  return opened(() => openSession({ apiBase, tenant: "default", email, password, existing: true }));
}

/** Sign in with no password, from what the library keeps; status 0 when it keeps nothing. */
function resumeHere(apiBase: string) {
  return opened(() => openSession({ apiBase, tenant: "default" }));
}

/** What the library keeps in this origin's storage. */
function kept() {
  return Object.fromEntries(
    Object.keys(localStorage).filter((key) => key.startsWith("diddaemon/")).map((key) => [
      key,
      localStorage.getItem(key),
    ]),
  );
}

async function signOutHere() {
  if (session) await signOut(session);
  session = undefined;
  return kept();
}

Object.assign(globalThis, {
  relyingParty: {
    signInHere,
    resumeHere,
    kept,
    signOutHere,
    close: () => session?.close(),
  },
});
