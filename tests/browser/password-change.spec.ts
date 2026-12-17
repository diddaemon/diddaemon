import { expect, test } from "@playwright/test";
import { emailLink, signIn, signUp } from "./account-flow.ts";

test.use({ actionTimeout: 15000, navigationTimeout: 30000 });

/**
 * The keys the client library keeps for an edge in this page's localStorage: the edge secret and
 * the seed.
 */
const kept = (page: import("@playwright/test").Page) =>
  page.evaluate(() =>
    Object.keys(localStorage).filter((key) => key.startsWith("diddaemon/"))
  );

test("a holder changes the password; the old one stops working once the change commits", async ({ browser, page, request }) => {
  test.setTimeout(480000);
  const email = `change-${crypto.randomUUID()}@example.test`;
  const old = `Old-password-${crypto.randomUUID()}`;
  const next = `New-password-${crypto.randomUUID()}`;
  page.on("console", (message) => {
    if (message.type() === "error") console.log(`browser: ${message.text()}`);
  });
  await signUp(page, email, old);

  // Another browser signed in with the old password keeps its edge secret.
  const other = await browser.newContext();
  const elsewhere = await other.newPage();
  expect(await signIn(elsewhere, email, old)).toBe(true);
  expect((await kept(elsewhere)).length).toBe(2);

  await page.getByLabel("Current password", { exact: true }).fill(old);
  await page.getByLabel("New password", { exact: true }).fill(next);
  const started = Date.now();
  await page.getByRole("button", { name: "Change password", exact: true }).click();
  await expect(page.getByText("Your password is changed.")).toBeVisible({
    timeout: 180000,
  });
  console.log(`password change: ${Date.now() - started} ms from submit to committed`);
  // The account shows, and this device opened a new wallet as the new edge.
  await expect(page.getByRole("heading", { name: "Your account is ready" })).toBeVisible();
  await expect(page.getByTestId("wallet-health")).toHaveText("ok", { timeout: 60000 });
  await expect(page.getByTestId("member-role").filter({ hasText: "This device (you)" }))
    .toHaveCount(1);
  // The account's address was told, with no link to confirm.
  const notice = await emailLink(request, email, "password-change");
  expect(new URL(notice).searchParams.get("token")).toBeNull();

  // A reload signs in with the new edge secret the library now keeps.
  await page.reload();
  await expect(page.getByRole("heading", { name: "Your account is ready" })).toBeVisible({
    timeout: 60000,
  });
  await expect(page.getByTestId("wallet-health")).toHaveText("ok", { timeout: 60000 });

  // The other browser's kept old edge is refused: it falls back to the form and keeps nothing.
  await elsewhere.goto("/account");
  await expect(elsewhere.getByRole("heading", { name: "Welcome back" })).toBeVisible({
    timeout: 60000,
  });
  await expect.poll(() => kept(elsewhere), { timeout: 60000 }).toEqual([]);
  await other.close();

  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
  expect(await signIn(page, email, old)).toBe(false);
  await expect(page.getByRole("alert")).toHaveText("The email or password is incorrect.");
  expect(await signIn(page, email, next)).toBe(true);
  await expect(page.getByTestId("wallet-health")).toHaveText("ok", { timeout: 60000 });
});
