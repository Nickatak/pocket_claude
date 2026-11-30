import { defineConfig, devices } from "@playwright/test";

// End-to-end tests: the real page in Chromium against the real app and a real Postgres, with a
// fake SDK. tests/e2e/fixtures.ts starts the app for each test. Run with `make test-e2e`.
export default defineConfig({
  testDir: "tests/e2e",
  testMatch: "*.test.ts",
  forbidOnly: !!process.env.CI,
  reporter: "list",

  // A failed test keeps its trace in test-results/; `npx playwright show-trace <file>` opens it.
  use: { trace: "retain-on-failure" },

  // The phone's viewport and user agent. Which phone is assumed: an Android one on Chrome.
  projects: [{ name: "phone", use: { ...devices["Pixel 7"] } }],
});
