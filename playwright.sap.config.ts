import { defineConfig } from "@playwright/test";

/**
 * Live-SAP browser e2e suite (test/e2e-sap): the real UI5 app against a CAP
 * backend bound to the real S/4 system through the hybrid profile.
 *
 * Prerequisites (see test/e2e-sap/README.md):
 *   1. npm run tunnel                      (keep it running)
 *   2. a real supplier invoice PDF + its SAP values in env vars:
 *        SAP_E2E_PDF, SAP_E2E_PO, SAP_E2E_SUPPLIER, SAP_E2E_COMPANY_CODE
 *
 *   npm run test:e2e:sap                    headless, installed Chrome
 *   npm run test:e2e:sap -- --headed        watch it run
 *   SAP_E2E_AI=1 npm run test:e2e:sap       also run the Ask AI test (real Claude call, uses credits)
 *
 * Safety: the suite never posts to SAP and switches auto-posting off before
 * the Validator approves. It only reads S/4.
 *
 * Separate ports from the default suite (4106 / 8086) and from `npm run hybrid`
 * (4004), so both can exist side by side. Fresh in-memory app DB per run.
 */
const API_PORT = "4107";
const UI_PORT = 8087;

// Read by test/e2e/helpers.ts (api()) and test/e2e/start-backend.mjs; workers inherit it.
process.env.E2E_API_PORT = API_PORT;

export default defineConfig({
  testDir: "test/e2e-sap",
  fullyParallel: false,
  workers: 1,
  // Live SAP round trips (PO, GR, invoices, master data) take a while over the tunnel.
  timeout: 300_000,
  expect: { timeout: 60_000 },
  reporter: [["list"], ["html", { outputFolder: "test/e2e/.tmp/report-sap", open: "never" }]],
  outputDir: "test/e2e/.tmp/results-sap",
  use: {
    baseURL: `http://localhost:${UI_PORT}`,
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
      stderr: "ignore", // in test/e2e/.tmp/backend-sap.log
      env: {
        E2E_API_PORT: API_PORT,
        E2E_CDS_PROFILE: "hybrid",
        E2E_LOG_NAME: "backend-sap.log",
        E2E_KEEP_AI_KEY: process.env.SAP_E2E_AI === "1" ? "1" : "",
      },
    },
    {
      command: `npx ui5 serve --config ui5-e2e-sap.yaml --port ${UI_PORT}`,
      cwd: "app/invoice-ai",
      url: `http://localhost:${UI_PORT}/index.html`,
      timeout: 180_000,
      reuseExistingServer: false,
      stdout: "ignore",
      stderr: "pipe",
    },
  ],
});
