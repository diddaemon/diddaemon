import { execFileSync } from "node:child_process";
import { type APIRequestContext, expect, test } from "@playwright/test";

test.use({ actionTimeout: 15000, navigationTimeout: 30000 });

async function emailLink(request: APIRequestContext, email: string) {
  let url = "";
  await expect.poll(async () => {
    const response = await request.get(`/__test/emails?email=${encodeURIComponent(email)}`);
    expect(response.ok()).toBeTruthy();
    const payload = await response.json();
    url = payload.messages.filter((message: { kind: string }) => message.kind === "verification")
      .at(-1)?.url ?? "";
    return url;
  }, { message: "A real verification email should reach local capture", timeout: 60000 }).not
    .toBe("");
  return url;
}

test("customer signup sends a verification email and the link confirms it", async ({ page, request }) => {
  test.setTimeout(120000);
  const email = `signup-demo-${crypto.randomUUID()}@example.test`;
  const password = `Demo-password-${crypto.randomUUID()}`;
  const apiRequests: { method: string; path: string; body: string | null; cookie?: string }[] = [];
  page.on("request", (outgoing) => {
    const target = new URL(outgoing.url());
    if (target.pathname.startsWith("/v1/")) {
      apiRequests.push({
        method: outgoing.method(),
        path: target.pathname,
        body: outgoing.postData(),
        cookie: outgoing.headers().cookie,
      });
    }
  });

  await page.goto("/signup");
  await expect(page.getByRole("heading", { name: "Create your account" })).toBeVisible();
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Create account", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Check your email" })).toBeVisible();
  await expect(page.getByText(email, { exact: true })).toBeVisible();

  const verification = await emailLink(request, email);
  await page.goto(verification);
  await expect(page.getByRole("heading", { name: "Confirm your email" })).toBeVisible();
  await expect(page.getByLabel("Email", { exact: true })).toHaveValue(email);
  // Opening the link never redeems it; only an explicit submission does.
  expect(apiRequests.filter((outgoing) => outgoing.path === "/v1/auth/verify-email")).toHaveLength(
    0,
  );
  await page.reload();
  await expect(page.getByLabel("Password", { exact: true })).toHaveValue("");
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Confirm email", exact: true }).click();
  // Confirmation starts enrollment (iam-demo.spec.ts follows it to the account).
  await expect(page.getByRole("heading", { name: "Setting up your account" })).toBeVisible();

  expect(apiRequests.every((outgoing) => !outgoing.body?.includes(password))).toBeTruthy();
  expect(apiRequests.every((outgoing) => outgoing.cookie === undefined)).toBeTruthy();
});

test("a non-default tenant's account survives a reload of its path", async ({ page, request }) => {
  test.setTimeout(400000);
  const tenant = `acme-${crypto.randomUUID().slice(0, 8)}`;
  execFileSync("psql", [
    process.env.DATABASE_URL!,
    "-c",
    `INSERT INTO tenants(name,title) VALUES('${tenant}','Acme')`,
  ]);
  const email = `tenant-path-${crypto.randomUUID()}@example.test`;
  const password = `Demo-password-${crypto.randomUUID()}`;

  await page.goto(`/t/${tenant}/signup`);
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Create account", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Check your email" })).toBeVisible();

  const link = new URL(await emailLink(request, email));
  expect(link.pathname).toBe(`/t/${tenant}/verify-email`);
  expect(link.searchParams.has("tenant")).toBe(false);
  await page.goto(link.href);
  await expect(page.getByRole("heading", { name: "Confirm your email" })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("heading", { name: "Confirm your email" })).toBeVisible();
  await expect(page.getByLabel("Email", { exact: true })).toHaveValue(email);
  expect(new URL(page.url()).pathname).toBe(`/t/${tenant}/verify-email`);

  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Confirm email", exact: true }).click();
  const ready = page.getByRole("heading", { name: "Your account is ready" });
  await expect(ready).toBeVisible({ timeout: 180000 });
  expect(new URL(page.url()).pathname).toBe(`/t/${tenant}/account`);

  // A reload signs in again from what this device keeps, still in the tenant.
  await page.reload();
  await expect(ready).toBeVisible({ timeout: 180000 });
  expect(new URL(page.url()).pathname).toBe(`/t/${tenant}/account`);
});
