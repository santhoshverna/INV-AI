/**
 * Starts the CAP backend for the Playwright e2e suite (see playwright.config.ts):
 *  - in-memory SQLite, freshly seeded from db/data on every start. (A file DB was
 *    tried first: on Windows, real-time AV scanning of the SQLite/WAL files made
 *    the synchronous driver block the event loop for seconds per request.)
 *  - test/e2e/hooks.mjs loaded into the server: seeding route for AI usage
 *  - mocked auth (development profile), port 4106 (4004 stays free for `npm start`)
 *  - ANTHROPIC_API_KEY blanked: the suite never makes paid Claude calls
 *  - server output in test/e2e/.tmp/backend.log for post-mortems of failed runs
 *
 * Runs from the real-cased project path: on Windows a lower-case drive letter in
 * the cwd (c:\ vs C:\) makes CDS load db/data twice -> duplicate-key seed errors.
 */
import { spawn } from "node:child_process";
import { createWriteStream, mkdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = realpathSync.native(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../.."));
const tmp = path.join(root, "test", "e2e", ".tmp");
const hooks = pathToFileURL(path.join(root, "test", "e2e", "hooks.mjs")).href;
const port = process.env.E2E_API_PORT ?? "4106";
// Live-SAP suite (playwright.sap.config.ts): E2E_CDS_PROFILE=hybrid binds the
// real SAP destination; E2E_KEEP_AI_KEY=1 keeps ANTHROPIC_API_KEY for opt-in
// AI tests. Both unset (default suite): no SAP, never any Claude call.
const profile = process.env.E2E_CDS_PROFILE;
const keepAiKey = process.env.E2E_KEEP_AI_KEY === "1";

mkdirSync(tmp, { recursive: true });
const log = createWriteStream(path.join(tmp, process.env.E2E_LOG_NAME ?? "backend.log"));
const stamp = (chunk) =>
  chunk
    .toString()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => `${new Date().toISOString().slice(11, 23)} ${line}\n`)
    .join("");

// `development` keeps the mocked users (package.json#cds.requires.auth) in a hybrid run.
const args = ["cds-tsx", "serve", "--port", port, ...(profile ? ["--profile", `${profile},development`] : [])];
const server = spawn("npx", args, {
  cwd: root,
  stdio: ["ignore", "pipe", "pipe"],
  shell: process.platform === "win32",
  env: {
    ...process.env,
    // Opt-in: leave it untouched so CAP can still pick the key up from .env.
    ...(keepAiKey ? {} : { ANTHROPIC_API_KEY: "" }),
    NODE_ENV: "development",
    NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import=${hooks}`.trim(),
  },
});
server.stdout.on("data", (c) => log.write(stamp(c)));
server.stderr.on("data", (c) => {
  log.write(stamp(c));
  process.stderr.write(c);
});
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => server.kill(sig));
server.on("exit", (code) => process.exit(code ?? 0));
