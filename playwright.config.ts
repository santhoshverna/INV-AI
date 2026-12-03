import { defineConfig } from "@playwright/test";

/**
 * Browser e2e suite: the real UI5 app (ui5 serve, app/invoice-ai/ui5-e2e.yaml)
 * against the real CAP backend (test/e2e/start-backend.mjs) with mocked users.
 *
 *   npm run test:e2e                  headless, installed Chrome
 *   npm run test:e2e -- --headed      watch it run
 *   E2E_TRACE=1 npm run test:e2e      keep a Playwright trace of failed tests
 *
 * Tests share one backend and follow one invoice through the workflow, so they
 * run serially in a single worker. Backend logs: test/e2e/.tmp/backend.log.
 *
 * Tracing is opt-in: recording screencast + DOM snapshots for every step slowed
 * the browser enough (on Windows with real-time AV scanning) that the UI5 app
 * and backend calls took 10-30s each, making the suite time out.
 */
const API_PORT = 4106;
const UI_PORT = 8086;

export default defineConfig({
  testDir: "test/e2e",
  // The theme audit (npm run test:theme) uploads the same sample as the
  // workflow suite, so it only runs when asked for by name.
  testIgnore: process.argv.some((a) => a.includes("theme-audit")) ? undefined : ["**/theme-audit.spec.ts"],
  fullyParallel: false,
  workers: 1,
  timeout: 180_000,
  expect: { timeout: 15_000 },
  reporter: [["list"], ["html", { outputFolder: "test/e2e/.tmp/report", open: "never" }]],
  outputDir: "test/e2e/.tmp/results",
  use: {
    baseURL: `http://localhost:${UI_PORT}`,
    // Installed Google Chrome, so no Playwright browser download is needed.
    channel: "chrome",
    viewport: { width: 1440, height: 900 },
    screenshot: "only-on-failure",
    trace: process.env.E2E_TRACE ? "retain-on-failure" : "off",
  },
  webServer: [
    {
      command: "node test/e2e/start-backend.mjs",
      url: `http://localhost:${API_PORT}/`,
      timeout: 180_000,
      reuseExistingServer: false,
      stdout: "ignore",
      stderr: "ignore", // in test/e2e/.tmp/backend.log
    },
    {
      command: `npx ui5 serve --config ui5-e2e.yaml --port ${UI_PORT}`,
      cwd: "app/invoice-ai",
      url: `http://localhost:${UI_PORT}/index.html`,
      timeout: 180_000,
      reuseExistingServer: false,
      stdout: "ignore",
      stderr: "pipe",
    },
  ],
});
