import { expect, test } from "@playwright/test";
import { createServer, type Server } from "node:http";
import { buildFixture, closeFixtureServer, listenFixture } from "./fixture-server.ts";

let server: Server, origin: string, posts = 0, closed = 0;
test.beforeAll(async () => {
  const bundle = await buildFixture("tests/browser/fixtures/api-wait.tsx", "ApiFixture");
  server = createServer((request, response) => {
    if (["/stall", "/body"].includes(request.url!)) {
      posts++;
      response.on("close", () => closed++);
      if (request.url === "/body") {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.write('{"pending":');
      }
      return;
    }
    if (["/delay", "/held"].includes(request.url!)) {
      posts++;
      response.setHeader("Content-Type", "application/json");
      response.end("{}");
      return;
    }
    response.setHeader("Content-Type", "text/html");
    response.end(`<div id="root"></div><script>${bundle.code}</script>`);
  });
  origin = await listenFixture(server);
});
test.afterAll(() => closeFixtureServer(server));
test.beforeEach(() => {
  posts = 0;
  closed = 0;
});

for (const path of ["stall", "body"]) {
  test(`owned request deadline aborts and joins ${path}`, async ({ page }) => {
    await page.clock.install();
    await page.goto(origin);
    await page.getByRole("button", { name: path, exact: true }).click();
    await expect.poll(() => posts).toBe(1);
    await page.clock.fastForward(45001);
    await expect(page.getByRole("alert")).toContainText("Request timed out");
    await expect(page.getByLabel("Busy")).toHaveText("false");
    await expect.poll(() => closed).toBe(1);
    expect(posts).toBe(1);
  });
}

test("24-second response completes without duplicate mutation", async ({ page }) => {
  await page.clock.install();
  await page.goto(origin);
  await page.getByRole("button", { name: "delay", exact: true }).click();
  await expect.poll(() => posts).toBe(1);
  await expect.poll(() => page.locator("html").getAttribute("data-delay")).toBe("true");
  await page.clock.fastForward(24001);
  await expect(page.getByText("Complete", { exact: true })).toBeVisible();
  await expect(page.getByLabel("Busy")).toHaveText("false");
  expect(posts).toBe(1);
});
