import { expect, type Page, test } from "@playwright/test";
import { createServer, type Server } from "node:http";
import { emailLink } from "./account-flow.ts";
import { buildFixture, closeFixtureServer } from "./fixture-server.ts";
import {
  newManager,
  operator,
  pinSchema,
  putSignupGrant,
  readRotation,
  registerTenant,
  address,
  startRotation,
} from "./tenant-manager.ts";

test.use({ actionTimeout: 15000, navigationTimeout: 30000 });

// ops/test-browser.sh lists this origin in DIDDAEMON_ALLOWED_ORIGINS; a real loopback listener
// serves the page (see second-origin.spec.ts).
const RP_ORIGIN = process.env.DIDDAEMON_RP_ORIGIN ?? "http://127.0.0.1:8001";

let server: Server | undefined;
test.beforeAll(async () => {
  const { code } = await buildFixture(
    "tests/browser/fixtures/manager-rotation.ts",
    "ManagerRotation",
    "es",
  );
  server = createServer((_request, response) => {
    response.setHeader("Content-Type", "text/html");
    response.end(`<!doctype html><title>Acme</title><script type="module">${code}</script>`);
  });
  const { hostname, port } = new URL(RP_ORIGIN);
  await new Promise<void>((resolve, reject) => {
    server!.once("error", reject).listen(Number(port), hostname, resolve);
  });
});
test.afterAll(() => closeFixtureServer(server));

/** Call one of the fixture page's functions (`fixtures/manager-rotation.ts`). */
// deno-lint-ignore no-explicit-any
function call<T = any>(page: Page, name: string, ...args: unknown[]): Promise<T> {
  return page.evaluate(
    ([fn, rest]) =>
      // deno-lint-ignore no-explicit-any
      (globalThis as any).rotationPage[fn as string](...(rest as unknown[])),
    [name, args] as const,
  );
}

test("a tenant's manager rotates a holder to a new password and the page finishes it", async ({ browser, request }) => {
  test.setTimeout(600000);
  const apiBase = test.info().project.use.baseURL!;
  const origin = new URL(apiBase).origin;
  const manager = newManager(origin, "acme");
  const issuer = `acme-issuer-${crypto.randomUUID()}@example.test`;
  const holder = `acme-holder-${crypto.randomUUID()}@example.test`;
  const old = `Old-password-${crypto.randomUUID()}`;
  const next = `New-password-${crypto.randomUUID()}`;
  await registerTenant(operator(origin), {
    name: "acme",
    title: "Acme",
    inception: manager.inception,
  });
  // The tenant's manager grants its issuer's email a service-led profile before it signs up.
  await putSignupGrant(manager.client, issuer, {
    lead: "service",
    capabilities: ["issue", "verify"],
    display_name: "Acme Records",
  });
  // The tenant's manager pins the schema its issuer issues.
  await pinSchema(manager.client, { name: "address", schema: address.sed });

  const opened = async () => {
    const page = await (await browser.newContext()).newPage();
    page.on("console", (message) => {
      if (message.type() === "error") console.log(`page: ${message.text()}`);
    });
    await page.goto(`${RP_ORIGIN}/`);
    await page.waitForFunction(() => "rotationPage" in globalThis);
    return page;
  };
  const enroll = async (page: Page, name: string, email: string, password: string) => {
    await call(page, "open", name, apiBase, email, password);
    await call(page, "startSignUp", name);
    return await call(page, "confirm", name, await emailLink(request, email, "verification"));
  };
  const issuerPage = await opened(), holderPage = await opened();
  await enroll(issuerPage, "issuer", issuer, `Issuer-password-${crypto.randomUUID()}`);
  const root = (await enroll(holderPage, "old", holder, old)).group;

  // The issuer issues the holder a credential, which the holder's wallet accepts.
  const issue = await call(issuerPage, "issue", "issuer", holder);
  const said = await call(holderPage, "accept", "old");
  expect(await call(issuerPage, "issued", "issuer", issue)).toBe("issued");
  expect(await call(holderPage, "held", "old")).toEqual([{ credential: said, status: "issued" }]);
  // Accepting gave custody the credential, so the wallet can close at once.
  await call(holderPage, "close", "old");

  // The page derives the new edge; acme's server starts the rotation to it; the page, as that
  // edge, finishes it with no confirm request of its own.
  const edge = await call<{ aid: string; inception: string }>(
    holderPage,
    "open",
    "new",
    apiBase,
    holder,
    next,
  );
  const operationId = crypto.randomUUID();
  const started = await startRotation(manager.client, {
    email: holder,
    edge: edge.inception,
    operationId,
  });
  expect(started.state).toBe("rotating");
  const finished = await call(holderPage, "finish", "new");
  expect(finished.group).toBe(root);
  expect(
    finished.members.filter((m: { you: boolean }) => m.you).map((m: { aid: string }) => m.aid),
  ).toEqual([edge.aid]);
  // The wallet's store was deleted; the credential came back from custody.
  expect(finished.credentials).toEqual([{ credential: said, status: "issued" }]);
  const rotation = await readRotation(manager.client, operationId);
  expect(rotation.state).toBe("done");
  expect(rotation.edge.aid).toBe(edge.aid);
  expect(rotation.account.aid).toBe(root);

  // The credential is still presentable from the rotated wallet.
  const requestId = await call(issuerPage, "request", "issuer", root);
  await call(holderPage, "present", "new", requestId);
  expect(await call(issuerPage, "verdict", "issuer", requestId)).toEqual({
    state: "verified",
    credential: said,
  });
  await call(holderPage, "close", "new");
  await call(issuerPage, "close", "issuer");
  await holderPage.context().close();
  await issuerPage.context().close();
});
