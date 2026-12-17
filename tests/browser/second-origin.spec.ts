import { expect, test } from "@playwright/test";
import { createServer, type Server } from "node:http";
import { signUp } from "./account-flow.ts";
import { buildFixture, closeFixtureServer } from "./fixture-server.ts";

test.use({ actionTimeout: 15000, navigationTimeout: 30000 });

// ops/test-browser.sh lists this origin in DIDDAEMON_ALLOWED_ORIGINS. The page is served from a
// real loopback listener (a page Playwright fulfills counts as public to Chromium's local network
// access check, which then blocks its calls to a loopback diddaemon).
const RP_ORIGIN = process.env.DIDDAEMON_RP_ORIGIN ?? "http://127.0.0.1:8001";

let server: Server | undefined;
test.beforeAll(async () => {
  const { code } = await buildFixture(
    "tests/browser/fixtures/second-origin.ts",
    "RelyingParty",
    "es",
  );
  server = createServer((_request, response) => {
    response.setHeader("Content-Type", "text/html");
    response.end(
      `<!doctype html><title>Relying party</title><script type="module">${code}</script>`,
    );
  });
  const { hostname, port } = new URL(RP_ORIGIN);
  await new Promise<void>((resolve, reject) => {
    server!.once("error", reject).listen(Number(port), hostname, resolve);
  });
});
test.afterAll(() => closeFixtureServer(server));

interface SignedIn {
  status: number;
  summary?: {
    group: string;
    lead: string;
    capabilities: string[];
    status: string;
    members: { role: string; you: boolean }[];
  };
  health?: string;
  edge?: string;
  storedEdgeKey?: boolean;
}

test("a holder who signed up on diddaemon's page signs in from a relying party's origin", async ({ browser }) => {
  test.setTimeout(420000);
  const apiBase = test.info().project.use.baseURL!;
  expect(new URL(RP_ORIGIN).origin).not.toBe(new URL(apiBase).origin);
  const email = `rp-${crypto.randomUUID()}@example.test`;
  const password = `Demo-password-${crypto.randomUUID()}`;

  // Wallet A: signup and confirmation on diddaemon's own origin; it stays open throughout.
  const home = await (await browser.newContext({ baseURL: apiBase })).newPage();
  await signUp(home, email, password);
  const root = (await home.getByTestId("root-aid").innerText()).trim();

  // Wallet B: a page on the relying party's origin, using the client library against apiBase.
  const context = await browser.newContext();
  const page = await context.newPage();
  page.on("console", (message) => {
    if (message.type() === "error") console.log(`relying party: ${message.text()}`);
  });
  const crossOrigin: string[] = [];
  page.on("request", (outgoing) => {
    if (new URL(outgoing.url()).origin === new URL(apiBase).origin) {
      crossOrigin.push(outgoing.url());
    }
  });
  await page.goto(`${RP_ORIGIN}/`);
  await page.waitForFunction(() => "relyingParty" in globalThis);
  type RelyingParty = {
    signInHere(a: string, e: string, p: string): Promise<SignedIn>;
    resumeHere(a: string): Promise<SignedIn>;
    kept(): Promise<Record<string, string>>;
    signOutHere(): Promise<Record<string, string>>;
  };
  const signInHere = (secret: string) =>
    page.evaluate(
      ([base, address, typed]) =>
        (globalThis as unknown as { relyingParty: RelyingParty }).relyingParty.signInHere(
          base,
          address,
          typed,
        ),
      [apiBase, email, secret],
    );
  const resumeHere = () =>
    page.evaluate(
      (base) =>
        (globalThis as unknown as { relyingParty: RelyingParty }).relyingParty.resumeHere(base),
      apiBase,
    );
  const kept = () =>
    page.evaluate(() =>
      (globalThis as unknown as { relyingParty: RelyingParty }).relyingParty.kept()
    );
  const seedRequests: number[] = [];
  page.on("requestfinished", (finished) => {
    if (/\/keri\/custody\/[^/]+\/[^/]+\/seed$/.test(new URL(finished.url()).pathname)) {
      seedRequests.push(finished.timing().responseEnd);
    }
  });

  expect((await signInHere(`${password}-wrong`)).status).toBe(401);
  expect(await kept()).toEqual({});
  const started = Date.now();
  const signedIn = await signInHere(password);
  console.log(`second-origin: fresh-device sign in to ready ${Date.now() - started} ms`);
  expect(signedIn.status).toBe(200);
  expect(signedIn.summary!.group).toBe(root);
  expect(signedIn.summary!.lead).toBe("edge");
  expect(signedIn.summary!.capabilities).toEqual(["hold"]);
  expect(signedIn.summary!.status).toBe("ready");
  expect(signedIn.summary!.members.filter((m) => m.you).map((m) => m.role)).toEqual(["edge"]);
  expect(signedIn.health).toBe("ok");
  expect(signedIn.storedEdgeKey).toBe(false);
  expect(crossOrigin.some((url) => url.includes("/pairing"))).toBeTruthy();
  // A device without the seed asked custody for it, once, and got the account's seed: the one
  // diddaemon's own page holds.
  expect(seedRequests).toHaveLength(1);
  console.log(`second-origin: seed request ${seedRequests[0].toFixed(0)} ms`);
  const origin = new URL(apiBase).origin;
  const stored = await kept();
  expect(Object.keys(stored).sort()).toEqual([
    `diddaemon/edge-secret/${origin}/default`,
    `diddaemon/seed/${origin}/default/${signedIn.edge}`,
  ]);
  const homeSeed = await home.evaluate(
    (key) => localStorage.getItem(key),
    `diddaemon/seed/${origin}/default/${signedIn.edge}`,
  );
  expect(stored[`diddaemon/seed/${origin}/default/${signedIn.edge}`]).toBe(homeSeed);
  // The edge secret is the stretched salt, not the password.
  expect(JSON.stringify(stored)).not.toContain(password);

  // A reload drops the session; the library signs in again from what it keeps: no password, and no
  // request for the seed.
  await page.reload();
  await page.waitForFunction(() => "relyingParty" in globalThis);
  const resumedAt = Date.now();
  const resumed = await resumeHere();
  console.log(`second-origin: reload sign in to ready ${Date.now() - resumedAt} ms`);
  expect(resumed.status).toBe(200);
  expect(resumed.edge).toBe(signedIn.edge);
  expect(resumed.summary!.group).toBe(root);
  expect(resumed.health).toBe("ok");
  expect(resumed.storedEdgeKey).toBe(false);
  expect(seedRequests).toHaveLength(1);

  // Wallet A, open all along, stays usable while wallet B is open; storage is per origin.
  // diddaemon's own page signs in again on a reload from what the library keeps there.
  await expect(home.getByTestId("wallet-health")).toHaveText("ok");
  await home.reload();
  await expect(home.getByRole("heading", { name: "Your account is ready" })).toBeVisible();
  await expect(home.getByTestId("root-aid")).toHaveText(root);
  await expect(home.getByTestId("wallet-health")).toHaveText("ok");

  // Sign-out clears both values; then the library asks for the password.
  expect(
    Object.keys(
      await page.evaluate(() =>
        (globalThis as unknown as { relyingParty: RelyingParty }).relyingParty.signOutHere()
      ),
    ),
  ).toEqual([]);
  expect((await resumeHere()).status).toBe(0);

  await page.evaluate(() =>
    (globalThis as unknown as { relyingParty: { close(): Promise<void> } }).relyingParty.close()
  );
  await context.close();
  await home.context().close();
});
