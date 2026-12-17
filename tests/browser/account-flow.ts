import { type APIRequestContext, expect, type Page } from "@playwright/test";

/** Latest captured link of one kind for an address (guarded `/__test/emails`). */
export async function emailLink(
  request: APIRequestContext,
  email: string,
  kind: "verification" | "recovery" | "password-change",
  after = "",
) {
  let url = "";
  await expect.poll(async () => {
    const response = await request.get(`/__test/emails?email=${encodeURIComponent(email)}`);
    expect(response.ok()).toBeTruthy();
    const payload = await response.json();
    url = payload.messages.filter((message: { kind: string }) => message.kind === kind)
      .at(-1)?.url ?? "";
    return url && url !== after ? url : "";
  }, { message: `A real ${kind} email should reach local capture`, timeout: 60000 }).not.toBe("");
  return url;
}

/**
 * Wait for the next minute of the backend's rate limit (src/accounts.ts counts each peer's signed
 * requests per wall-clock minute, 120 at most). Every browser here is one peer, so a spec that makes
 * many requests starts on a minute the specs before it did not use.
 */
export async function freshRateMinute() {
  await new Promise((resolve) => setTimeout(resolve, 60_000 - (Date.now() % 60_000) + 250));
}

/** Sign up through the real UI, confirm via the captured link and wait until the account is ready. */
export async function signUp(page: Page, email: string, password: string) {
  await page.goto("/signup");
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Create account", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Check your email" })).toBeVisible();
  await page.goto(await emailLink(page.request, email, "verification"));
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Confirm email", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Your account is ready" })).toBeVisible({
    timeout: 180000,
  });
}

/** Sign in; answers false when the address has no account with this password. */
export async function signIn(page: Page, email: string, password: string) {
  await page.goto("/login");
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  const ready = page.getByRole("heading", { name: "Your account is ready" });
  await expect(ready.or(page.getByRole("alert"))).toBeVisible({ timeout: 180000 });
  return await ready.isVisible();
}
