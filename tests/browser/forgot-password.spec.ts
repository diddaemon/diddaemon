import { expect, test } from "@playwright/test";
import { emailLink, signIn, signUp } from "./account-flow.ts";

test.use({ actionTimeout: 15000, navigationTimeout: 30000 });

test("a holder who forgot the password resets it by email on another device", async ({ browser, page, request }) => {
  test.setTimeout(480000);
  const email = `forgot-${crypto.randomUUID()}@example.test`;
  const old = `Old-password-${crypto.randomUUID()}`;
  const next = `New-password-${crypto.randomUUID()}`;
  await signUp(page, email, old);
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();

  await page.getByRole("link", { name: "Reset it" }).click();
  await expect(page.getByRole("heading", { name: "Reset your password" })).toBeVisible();
  // An email with no account gets the same answer.
  for (const address of [`nobody-${crypto.randomUUID()}@example.test`, email]) {
    await page.goto("/recover");
    await page.getByLabel("Email", { exact: true }).fill(address);
    await page.getByLabel("New password", { exact: true }).fill(next);
    await page.getByRole("button", { name: "Send reset link", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Check your email" })).toBeVisible({
      timeout: 60000,
    });
  }

  // The link opens on another device, where the new password is entered again.
  const link = await emailLink(request, email, "recovery");
  const device = await browser.newContext();
  const fresh = await device.newPage();
  fresh.on("console", (message) => {
    if (message.type() === "error") console.log(`browser: ${message.text()}`);
  });
  await fresh.goto(link);
  await expect(fresh.getByRole("heading", { name: "Choose your new password" })).toBeVisible();
  await expect(fresh.getByLabel("Email", { exact: true })).toHaveValue(email);
  await fresh.getByLabel("New password", { exact: true }).fill(next);
  const started = Date.now();
  await fresh.getByRole("button", { name: "Reset password", exact: true }).click();
  await expect(fresh.getByRole("heading", { name: "Your account is ready" })).toBeVisible({
    timeout: 180000,
  });
  console.log(`recovery: ${Date.now() - started} ms from confirming the link to the account page`);
  // A fresh device: the new edge adopted the root in a wallet of its own.
  await expect(fresh.getByTestId("wallet-health")).toHaveText("ok", { timeout: 60000 });
  await expect(fresh).toHaveURL(/\/account$/);
  await device.close();

  expect(await signIn(page, email, old)).toBe(false);
  await expect(page.getByRole("alert")).toHaveText("The email or password is incorrect.");
  expect(await signIn(page, email, next)).toBe(true);
});
