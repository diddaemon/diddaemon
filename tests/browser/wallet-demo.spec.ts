import { type Browser, type BrowserContext, expect, type Page, test } from "@playwright/test";
import { freshRateMinute, signUp } from "./account-flow.ts";
import { identity, operator, pinSchema } from "./tenant-manager.ts";

test.use({ actionTimeout: 15000, navigationTimeout: 30000 });

// DIDDAEMON_SIGNUP_GRANTS (ops/test-browser.sh) makes these emails service-led accounts with these
// names.
const ISSUER = { email: "issuer@example.test", name: "Example Issuer" };
const VERIFIER = { email: "verifier@example.test", name: "Example Verifier" };
const IDENTITY = "Identity Credential (test)";
const PERSON = {
  "Given name": "Alex",
  "Family name": "Holder",
  "Date of birth": "1990-04-12",
  "Street address": "1 Example Way",
  "Address locality": "Springfield",
  "Address region": "EX",
  "Postal code": "00101",
};

async function step<T>(name: string, work: () => Promise<T>): Promise<T> {
  const started = Date.now();
  const result = await work();
  console.log(`wallet-demo: ${name} ${Date.now() - started} ms`);
  return result;
}

/** Every context this spec opens; closed at its end so no console keeps polling the API. */
const contexts: BrowserContext[] = [];

interface Pairing {
  members: { role: string; url: string | null }[];
  agent: { aid: string; oobi: string } | null;
}

/** What one account's page sent over KERI, and the pairing that names its agent. */
interface KeriLog {
  /** Every request with a CESR body, as method and URL. */
  sent: { method: string; url: string }[];
  pairing?: Pairing;
}
const logs = new Map<Page, KeriLog>();
test.afterAll(async () => {
  for (const context of contexts.splice(0)) await context.close();
});

async function account(browser: Browser, email: string): Promise<Page> {
  const context = await browser.newContext({ baseURL: test.info().project.use.baseURL });
  contexts.push(context);
  const page = await context.newPage();
  const log: KeriLog = { sent: [] };
  logs.set(page, log);
  page.on("request", (outgoing) => {
    if (outgoing.headers()["content-type"]?.startsWith("application/cesr")) {
      log.sent.push({ method: outgoing.method(), url: outgoing.url() });
    }
  });
  page.on("response", async (response) => {
    const path = new URL(response.url()).pathname;
    if (/^\/v1\/edges\/[^/]+\/pairing$/.test(path) && response.ok()) {
      log.pairing = await response.json().catch(() => log.pairing);
    }
  });
  page.on("console", (message) => {
    if (message.type() === "error") console.log(`${email}: ${message.text()}`);
  });
  await step(`${email.split("@")[0]} signup to ready`, () =>
    signUp(page, email, `Demo-password-${crypto.randomUUID()}`));
  return page;
}

test("an issuer issues, a holder accepts and shares, a verifier verifies and re-checks", async ({ browser }) => {
  test.setTimeout(600000);
  const holderEmail = `alex-${crypto.randomUUID()}@example.test`;
  // The operator pins the schema in `default` (again, on a rerun: the same answer).
  await pinSchema(operator(test.info().project.use.baseURL!), {
    name: "identity",
    schema: identity.sed,
  });
  await freshRateMinute();
  const issuer = await account(browser, ISSUER.email);
  const verifier = await account(browser, VERIFIER.email);
  const holder = await account(browser, holderEmail);
  const root = (await holder.getByTestId("root-aid").innerText()).trim();

  // Role pages follow the role configuration.
  await expect(issuer.getByRole("heading", { name: `Issue credentials · ${ISSUER.name}` }))
    .toBeVisible();
  await expect(issuer.getByRole("heading", { name: /Verify credentials/ })).toHaveCount(0);
  await expect(verifier.getByRole("heading", { name: `Verify credentials · ${VERIFIER.name}` }))
    .toBeVisible();
  await expect(verifier.getByRole("heading", { name: /Issue credentials/ })).toHaveCount(0);
  await expect(holder.getByRole("heading", { name: "Your credentials" })).toBeVisible();
  await expect(holder.getByRole("heading", { name: /Issue credentials|Verify/ })).toHaveCount(0);

  await issuer.getByLabel("Credential", { exact: true }).selectOption({ label: IDENTITY });
  await issuer.getByLabel("Recipient email or account identifier").fill(holderEmail);
  for (const [label, value] of Object.entries(PERSON)) {
    await issuer.getByLabel(label, { exact: true }).fill(value);
  }
  const issued = issuer.getByTestId("issued-row").first();
  await step("issue to offer at holder", async () => {
    await issuer.getByRole("button", { name: "Issue credential" }).click();
    await expect(issued.getByTestId("issued-status")).toHaveText("Waiting for the holder");
    await expect(holder.getByText(`${ISSUER.name} offered you a credential`)).toBeVisible({
      timeout: 120000,
    });
  });
  const offer = holder.getByTestId("credential-offer");
  await expect(offer).toContainText(IDENTITY);
  for (const value of Object.values(PERSON)) await expect(offer).toContainText(value);
  // The server's exchange lifetime (fifteen minutes by default), read by the wallet from
  // /v1/config: just issued, the offer has most of it left.
  await expect(offer.getByTestId("offer-deadline")).toHaveText(
    /^Answer by .+ \(expires in 1[0-4] min\)$/,
  );

  const card = holder.getByTestId("credential-card");
  await step("accept to issued", async () => {
    await offer.getByRole("button", { name: "Accept into wallet" }).click();
    await expect(card.getByText("In your wallet", { exact: true })).toBeVisible({
      timeout: 120000,
    });
    await expect(issued.getByTestId("issued-status")).toHaveText("Issued", { timeout: 120000 });
  });
  await expect(offer).toHaveCount(0);
  await expect(card).toContainText(`Issued by ${ISSUER.name}`);
  for (const value of Object.values(PERSON)) await expect(card).toContainText(value);

  await verifier.getByLabel("Credential", { exact: true }).selectOption({ label: IDENTITY });
  await verifier.getByLabel("Holder account identifier").fill(root);
  const request = holder.getByTestId("presentation-request");
  await step("request to request at holder", async () => {
    await verifier.getByRole("button", { name: "Request presentation" }).click();
    await expect(request.getByText(`${VERIFIER.name} asks for your ${IDENTITY}`)).toBeVisible({
      timeout: 120000,
    });
  });
  for (const value of Object.values(PERSON)) await expect(request).toContainText(value);
  await expect(request.getByTestId("request-deadline")).toHaveText(
    /^Answer by .+ \(expires in 1[0-4] min\)$/,
  );

  const row = verifier.getByTestId("request-row");
  const panel = row.getByTestId("verified-panel");
  await step("share to verified", async () => {
    await request.getByRole("button", { name: "Share credential" }).click();
    await expect(request.getByText(`Shared with ${VERIFIER.name}.`)).toBeVisible({
      timeout: 120000,
    });
    await expect(row.getByTestId("request-state")).toHaveText("Verified", { timeout: 120000 });
  });
  await expect(panel).toContainText(`Issued by ${ISSUER.name}`);
  for (const value of Object.values(PERSON)) await expect(panel).toContainText(value);

  // The verifier is not the issuer: it reads the issuer's registry from the tenant's observer and
  // holds the holder's disclosure, so while the registry's head stays put the re-check holds.
  const recheck = panel.getByTestId("recheck-status");
  await step("re-check valid", async () => {
    await panel.getByRole("button", { name: "Re-check" }).click();
    await expect(recheck).toHaveText("Valid");
  });

  await step("revoke", async () => {
    await issued.getByRole("button", { name: "Revoke" }).click();
    await expect(issued.getByTestId("issued-status")).toHaveText("Revoked", { timeout: 120000 });
  });
  // The revocation moved the head past what the holder disclosed: unknown until a new
  // presentation discloses it (after the observer's next pull, so the step retries).
  await step("re-check unknown after revocation", async () => {
    await expect(async () => {
      await panel.getByRole("button", { name: "Re-check" }).click();
      await expect(recheck).toHaveText("Unknown", { timeout: 2000 });
    }).toPass({ timeout: 30000 });
  });

  // A presentation requested after the revocation fails as revoked: the verifier's Unblind asks
  // the holder to open the revocation the observer answered with.
  const again = request.filter({
    has: holder.getByRole("button", { name: "Share credential" }),
  });
  await verifier.getByLabel("Credential", { exact: true }).selectOption({ label: IDENTITY });
  await verifier.getByLabel("Holder account identifier").fill(root);
  await step("request after revoke to request at holder", async () => {
    await verifier.getByRole("button", { name: "Request presentation" }).click();
    await expect(again.getByText(`${VERIFIER.name} asks for your ${IDENTITY}`)).toBeVisible({
      timeout: 120000,
    });
  });
  await expect(row).toHaveCount(2);
  const after = row.first();
  await step("share after revoke to failed", async () => {
    await again.getByRole("button", { name: "Share credential" }).click();
    await expect(after.getByTestId("request-state")).toHaveText(/^(Verified|Failed)$/, {
      timeout: 120000,
    });
  });
  await expect(after.getByTestId("request-state")).toHaveText("Failed", { timeout: 1000 });
  await expect(after.getByTestId("verified-panel")).toContainText("Not verified: revoked");

  // Every CESR request each page made went to its account's agent, `{role URL}/{agent AID}`: a
  // holder's CustodyAgent, an issuer's ServiceAgent. The one request elsewhere is an
  // issuer's seed request to its custodian (`{custodian URL}/seed`). OOBI reads are not
  // checked: keri-ts's relay boundary is an origin, and every agent here shares this one, so the
  // wallet reads an issuer's OOBI at the issuer's agent directly. Schemas are not
  // CESR: the wallet reads them from the tenant's data OOBIs.
  for (const page of [issuer, verifier, holder]) {
    const { sent, pairing } = logs.get(page)!;
    const agent = pairing!.agent!;
    const agentPath = agent.oobi.slice(0, agent.oobi.indexOf("/oobi/"));
    const seed = `${pairing!.members.find((m) => m.role === "custodian")!.url}/seed`;
    const elsewhere = sent.filter(({ url }) =>
      url !== agentPath && !url.startsWith(`${agentPath}/`) && url !== seed
    );
    expect(sent.length, page.url()).toBeGreaterThan(0);
    expect(elsewhere, `KERI requests not to ${agentPath}`).toEqual([]);
  }
});
