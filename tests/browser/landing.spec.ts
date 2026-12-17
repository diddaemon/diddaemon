import { expect, test } from "@playwright/test";

/** The public landing page (diddaemon.com), served by the app at /landing under its fixed CSP. */
const APP = "https://app.diddaemon.com";

test.beforeEach(async ({ page }) => {
  // Record CSP violations the page itself would see; init scripts are exempt from the CSP.
  await page.addInitScript(() => {
    const seen: string[] = [];
    Object.assign(window, { cspViolations: seen });
    document.addEventListener("securitypolicyviolation", (event) => {
      seen.push(`${event.violatedDirective} ${event.blockedURI}`);
    });
  });
});

test("the landing page renders under the CSP and links into the app", async ({ page }) => {
  const errors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  page.on("pageerror", (error) => errors.push(error.message));
  const response = await page.goto("/landing");
  expect(response?.status()).toBe(200);
  expect(response?.headers()["content-security-policy"]).toContain("default-src 'self'");

  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Your identity, made simple.");
  const create = page.getByRole("link", { name: "Create your identity" });
  await expect(create).toHaveCount(3);
  for (const link of await create.all()) {
    await expect(link).toHaveAttribute("href", `${APP}/signup`);
  }
  const signIn = page.getByRole("link", { name: "Sign in", exact: true });
  await expect(signIn).toHaveCount(3);
  for (const link of await signIn.all()) {
    await expect(link).toHaveAttribute("href", `${APP}/login`);
  }
  // Fonts and the stylesheet arrived: the display face is in use.
  await page.evaluate(() => document.fonts.ready);
  expect(await page.evaluate(() => document.fonts.check('16px "Uncial Antiqua"'))).toBe(true);

  expect(await page.evaluate(() => (window as unknown as { cspViolations: string[] }).cspViolations))
    .toEqual([]);
  expect(errors).toEqual([]);
});

test("the landing page fits a phone screen", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto("/landing");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  const overflow = await page.evaluate(() => ({
    scroll: document.documentElement.scrollWidth,
    client: document.documentElement.clientWidth,
  }));
  expect(overflow.scroll).toBeLessThanOrEqual(overflow.client);
});

test("with reduced motion nothing on the landing page animates", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/landing");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  expect(await page.evaluate(() => document.getAnimations().length)).toBe(0);
});
