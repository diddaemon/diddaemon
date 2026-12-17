import { type Browser, expect, type Page, test } from "@playwright/test";
import { emailLink, freshRateMinute, signIn, signUp } from "./account-flow.ts";
import { identity, operator, pinSchema } from "./tenant-manager.ts";

test.use({ actionTimeout: 15000, navigationTimeout: 30000 });
test.describe.configure({ mode: "serial" });

// DIDDAEMON_SIGNUP_GRANTS (ops/test-browser.sh) makes this email a service-led account that issues
// and verifies, with this name.
const ISSUER = {
  email: "reconstitution-issuer@example.test",
  name: "Reconstitution Issuer",
};
const IDENTITY = "Identity Credential (test)";
const PERSON = {
  "Given name": "Robin",
  "Family name": "Holder",
  "Date of birth": "1988-09-30",
  "Street address": "1 Example Way",
  "Address locality": "Springfield",
  "Address region": "EX",
  "Postal code": "00101",
};

async function page(browser: Browser, name: string): Promise<Page> {
  const context = await browser.newContext({ baseURL: test.info().project.use.baseURL });
  const opened = await context.newPage();
  opened.on("console", (message) => {
    if (message.type() === "error") console.log(`${name}: ${message.text()}`);
  });
  return opened;
}

/** The issuer's page, signed up once, with both its consoles. */
let issuer: Page;

test.beforeAll(async ({ browser }) => {
  test.setTimeout(300000);
  await pinSchema(operator(test.info().project.use.baseURL!), {
    name: "identity",
    schema: identity.sed,
  });
  await freshRateMinute();
  issuer = await page(browser, "issuer");
  await signUp(issuer, ISSUER.email, `Demo-password-${crypto.randomUUID()}`);
});
test.afterAll(async () => {
  await issuer?.context().close();
});

/** A new holder with a credential the issuer issued and the holder accepted. */
async function holderWithCredential(browser: Browser, email: string, password: string) {
  const holder = await page(browser, email);
  await signUp(holder, email, password);
  const root = (await holder.getByTestId("root-aid").innerText()).trim();
  // One page shows both consoles: the issuer's and the verifier's schema choices by their ids.
  await issuer.locator("#issue-schema").selectOption({ label: IDENTITY });
  await issuer.getByLabel("Recipient email or account identifier").fill(email);
  for (const [label, value] of Object.entries(PERSON)) {
    await issuer.getByLabel(label, { exact: true }).fill(value);
  }
  const issued = issuer.getByTestId("issued-row").first();
  await issuer.getByRole("button", { name: "Issue credential" }).click();
  const offer = holder.getByTestId("credential-offer");
  await expect(offer).toBeVisible({ timeout: 120000 });
  await offer.getByRole("button", { name: "Accept into wallet" }).click();
  const card = holder.getByTestId("credential-card");
  await expect(card.getByText("In your wallet", { exact: true })).toBeVisible({ timeout: 120000 });
  await expect(issued.getByTestId("issued-status")).toHaveText("Issued", { timeout: 120000 });
  return { holder, root };
}

/** `holder`'s wallet holds the credential; the issuer asks for it and verifies it. */
async function presents(holder: Page, root: string) {
  const card = holder.getByTestId("credential-card");
  await expect(card).toHaveCount(1, { timeout: 60000 });
  await expect(card).toContainText(`Issued by ${ISSUER.name}`);
  for (const value of Object.values(PERSON)) await expect(card).toContainText(value);
  await expect(holder.getByTestId("wallet-health")).toHaveText("ok", { timeout: 60000 });

  await issuer.locator("#request-schema").selectOption({ label: IDENTITY });
  await issuer.getByLabel("Holder account identifier").fill(root);
  await issuer.getByRole("button", { name: "Request presentation" }).click();
  const request = holder.getByTestId("presentation-request");
  await expect(request.getByText(`${ISSUER.name} asks for your ${IDENTITY}`)).toBeVisible({
    timeout: 120000,
  });
  await request.getByRole("button", { name: "Share credential" }).click();
  await expect(request.getByText(`Shared with ${ISSUER.name}.`)).toBeVisible({
    timeout: 120000,
  });
  const row = issuer.getByTestId("request-row").first();
  await expect(row.getByTestId("request-state")).toHaveText("Verified", { timeout: 120000 });
  for (const value of Object.values(PERSON)) {
    await expect(row.getByTestId("verified-panel")).toContainText(value);
  }
}

/** Sign out, then delete every database and key this origin keeps. */
async function wipeBrowser(holder: Page) {
  await holder.getByRole("button", { name: "Sign out", exact: true }).click();
  await expect(holder.getByRole("heading", { name: "Welcome back" })).toBeVisible();
  const deleted = await holder.evaluate(async () => {
    const names = (await indexedDB.databases()).map((db) => db.name!);
    for (const name of names) {
      await new Promise((resolve, reject) => {
        const request = indexedDB.deleteDatabase(name);
        request.onsuccess = resolve;
        request.onerror = reject;
        request.onblocked = () => reject(new Error(`${name} is open`));
      });
    }
    localStorage.clear();
    return names.length;
  });
  expect(deleted).toBeGreaterThan(0);
}

/** Every request path `page` makes from now on. */
function requestPaths(page: Page): string[] {
  const paths: string[] = [];
  page.on("request", (outgoing) => paths.push(new URL(outgoing.url()).pathname));
  return paths;
}

const pulled = (paths: string[]) => paths.filter((p) => /^\/keri\/custody\/[^/]+\/[^/]+\/pull$/.test(p));

test("a wiped browser signs in, refills its wallet from custody and presents a credential it held", async ({ browser }) => {
  test.setTimeout(600000);
  const email = `reconstitute-${crypto.randomUUID()}@example.test`;
  const password = `Demo-password-${crypto.randomUUID()}`;
  const { holder, root } = await holderWithCredential(browser, email, password);

  await wipeBrowser(holder);

  const paths = requestPaths(holder);
  const started = Date.now();
  expect(await signIn(holder, email, password)).toBe(true);
  await expect(holder.getByTestId("credential-card")).toHaveCount(1, { timeout: 60000 });
  console.log(`reconstitution: wiped browser sign in to refilled wallet ${Date.now() - started} ms`);
  await presents(holder, root);

  // The wallet came back from custody's pull.
  expect(pulled(paths)).not.toEqual([]);
  await holder.context().close();
});

test("a credential received before a password change is presented after it", async ({ browser }) => {
  test.setTimeout(600000);
  await freshRateMinute();
  const email = `reconstitute-change-${crypto.randomUUID()}@example.test`;
  const old = `Old-password-${crypto.randomUUID()}`, next = `New-password-${crypto.randomUUID()}`;
  const { holder, root } = await holderWithCredential(browser, email, old);

  const paths = requestPaths(holder);
  await holder.getByLabel("Current password", { exact: true }).fill(old);
  await holder.getByLabel("New password", { exact: true }).fill(next);
  const started = Date.now();
  await holder.getByRole("button", { name: "Change password", exact: true }).click();
  await expect(holder.getByText("Your password is changed.")).toBeVisible({ timeout: 180000 });
  console.log(`reconstitution: password change to refilled wallet ${Date.now() - started} ms`);
  await presents(holder, root);
  // The new edge's empty wallet was refilled from custody.
  expect(pulled(paths)).not.toEqual([]);
  await holder.context().close();
});

test("a credential received before a recovery is presented after it, on a fresh browser", async ({ browser, request }) => {
  test.setTimeout(600000);
  await freshRateMinute();
  const email = `reconstitute-forgot-${crypto.randomUUID()}@example.test`;
  const old = `Old-password-${crypto.randomUUID()}`, next = `New-password-${crypto.randomUUID()}`;
  const { holder, root } = await holderWithCredential(browser, email, old);
  await holder.context().close();

  const asking = await page(browser, `${email} (asking)`);
  await asking.goto("/recover");
  await asking.getByLabel("Email", { exact: true }).fill(email);
  await asking.getByLabel("New password", { exact: true }).fill(next);
  await asking.getByRole("button", { name: "Send reset link", exact: true }).click();
  await expect(asking.getByRole("heading", { name: "Check your email" })).toBeVisible({
    timeout: 60000,
  });
  await asking.context().close();
  const link = await emailLink(request, email, "recovery");
  const fresh = await page(browser, `${email} (recovered)`);
  const paths = requestPaths(fresh);
  await fresh.goto(link);
  await fresh.getByLabel("New password", { exact: true }).fill(next);
  const started = Date.now();
  await fresh.getByRole("button", { name: "Reset password", exact: true }).click();
  await expect(fresh.getByRole("heading", { name: "Your account is ready" })).toBeVisible({
    timeout: 180000,
  });
  console.log(`reconstitution: recovery to refilled wallet ${Date.now() - started} ms`);
  await presents(fresh, root);
  expect(pulled(paths)).not.toEqual([]);
  await fresh.context().close();
});

test("a wiped browser lists the request it answered as shared, not open", async ({ browser }) => {
  test.setTimeout(600000);
  const email = `reconstitute-shared-${crypto.randomUUID()}@example.test`;
  const password = `Demo-password-${crypto.randomUUID()}`;
  const { holder, root } = await holderWithCredential(browser, email, password);
  await presents(holder, root);

  // The request's deadline is still open, so only the restored answer keeps it from reading open.
  await wipeBrowser(holder);
  expect(await signIn(holder, email, password)).toBe(true);
  const request = holder.getByTestId("presentation-request");
  await expect(request.getByText(`Shared with ${ISSUER.name}.`)).toBeVisible({
    timeout: 120000,
  });
  await expect(request.getByRole("button", { name: "Share credential" })).toHaveCount(0);
  await expect(request).toHaveCount(1);
  await holder.context().close();
});
