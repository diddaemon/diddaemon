// A relying party's page in tenant `acme`, using the client library as a consumer would: a
// holder and an issuer sign up, the issuer issues the holder a credential, and,
// once the tenant's manager has started a rotation to a new edge, the page finishes it as that
// edge and presents the credential again.
import {
  acceptCredential,
  discoverRecipient,
  issueCredential,
  listCredentials,
  listOffers,
  listRequests,
  presentCredential,
  readDirectory,
  requestPresentation,
  waitForOperation,
  waitForPresentation,
} from "../../../src/client/credentials.ts";
import {
  completeEnrollment,
  finishRotation,
  openSession,
  type Session,
  signUp,
  verifyEmail,
} from "../../../src/client/session.ts";

const TENANT = "acme";
const ATTRIBUTES = {
  name: "Alex Holder",
  mailingAddress: {
    streetAddress: "123 Main St",
    addressLocality: "Springfield",
    addressRegion: "EX",
    postalCode: "00101",
  },
};

/** The open sessions, by a name the spec gives each. */
const sessions = new Map<string, Session>();

async function poll<T>(read: () => Promise<T | undefined>, what: string): Promise<T> {
  for (const deadline = Date.now() + 120_000; Date.now() < deadline;) {
    const value = await read();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

async function address(apiBase: string): Promise<string> {
  return (await readDirectory(apiBase, TENANT)).schemas.find((s) => s.name === "address")!.said;
}

/** Open a session with the email and password; returns its edge and the edge's signed inception. */
async function open(name: string, apiBase: string, email: string, password: string) {
  const session = await openSession({ apiBase, tenant: TENANT, email, password });
  sessions.set(name, session);
  return { aid: session.edge.aid, inception: session.edge.inceptionBase64 };
}

/** Ask for the account; returns the operation id the emailed link carries. */
function startSignUp(name: string) {
  return signUp(sessions.get(name)!);
}

async function confirm(name: string, link: string) {
  const query = new URL(link).searchParams;
  const session = sessions.get(name)!;
  await verifyEmail(session, {
    token: query.get("token")!,
    operationId: query.get("operation_id")!,
  });
  return await completeEnrollment(session);
}

async function issue(name: string, recipient: string) {
  const session = sessions.get(name)!;
  const { oobi } = await discoverRecipient(session, { email: recipient });
  const started = await issueCredential(session, {
    schema: await address(session.apiBase),
    recipient: { oobi },
    attributes: ATTRIBUTES,
  });
  return started.operation_id;
}

/** The issue operation's end, once the holder has admitted the credential. */
async function issued(name: string, operationId: string) {
  return (await waitForOperation(sessions.get(name)!, operationId)).state;
}

async function accept(name: string) {
  const session = sessions.get(name)!;
  const offer = await poll(async () => (await listOffers(session))[0], "the offer");
  return (await acceptCredential(session, offer)).credential;
}

function held(name: string) {
  return listCredentials(sessions.get(name)!).map(({ credential, status }) => ({
    credential,
    status,
  }));
}

async function close(name: string) {
  await sessions.get(name)!.close();
  sessions.delete(name);
}

/** As the new edge, complete the rotation the tenant's manager started. */
async function finish(name: string) {
  const summary = await finishRotation(sessions.get(name)!);
  return { group: summary.group, members: summary.members, credentials: held(name) };
}

/** The issuer asks the holder for an address credential; returns the request id. */
async function request(name: string, holder: string) {
  const session = sessions.get(name)!;
  const requestId = crypto.randomUUID();
  const schema = await address(session.apiBase);
  await requestPresentation(session, { schema, holder, requestId });
  return requestId;
}

async function present(name: string, requestId: string) {
  const session = sessions.get(name)!;
  const asked = await poll(
    async () => (await listRequests(session)).find((r) => r.requestId === requestId && !r.answered),
    "the request",
  );
  await presentCredential(session, asked, listCredentials(session)[0]);
}

async function verdict(name: string, requestId: string) {
  const done = await waitForPresentation(sessions.get(name)!, requestId);
  return { state: done.state, credential: done.result?.credential };
}

Object.assign(globalThis, {
  rotationPage: {
    open,
    startSignUp,
    confirm,
    issue,
    issued,
    accept,
    held,
    close,
    finish,
    request,
    present,
    verdict,
  },
});
