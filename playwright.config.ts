import { defineConfig, devices } from "@playwright/test";

/** The specs that run issuers' and verifiers' credential exchanges. */
const EXCHANGES = /(wallet-demo|reconstitution)\.spec\.ts/;

/** Browser acceptance uses a real running backend with test-only email capture. */
export default defineConfig({
  testDir: "./tests/browser",
  outputDir: "/tmp/diddaemon-playwright-results",
  fullyParallel: false,
  timeout: 180000,
  expect: { timeout: 60000 },
  retries: process.env.CI ? 1 : 0,
  forbidOnly: !!process.env.CI,
  reporter: [["list"]],
  use: {
    baseURL: process.env.DIDDAEMON_BASE_URL ?? "http://127.0.0.1:8000",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  // Every browser reaches the backend from one address, which may make 120 signed requests a
  // minute (src/core/app/admission.ts). The specs that run issuers' and verifiers' exchanges (consoles polling,
  // several sign-ups and sign-ins) therefore run one at a time, after the others, each from a
  // fresh minute (`freshRateMinute`).
  projects: [
    {
      name: "chromium",
      testIgnore: EXCHANGES,
      use: { ...devices["Desktop Chrome"] },
    },
    {
      name: "exchanges",
      testMatch: EXCHANGES,
      dependencies: ["chromium"],
      workers: 1,
      use: { ...devices["Desktop Chrome"] },
    },
  ],
});
