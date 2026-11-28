#!/usr/bin/env node
/**
 * Builds the UI5 app (app/invoice-ai) and copies it into the approuter's
 * static folder (app/router/resources). The UI5 framework itself is not part
 * of the build (locally `ui5 serve` provides it), so the deployed
 * index.html bootstraps UI5 from the SAPUI5 CDN instead.
 */
import { execSync } from "node:child_process";
import { cpSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const UI = join(ROOT, "app", "invoice-ai");
const OUT = join(ROOT, "app", "router", "resources");

execSync("npm ci", { cwd: UI, stdio: "inherit" });
execSync("npm run build", { cwd: UI, stdio: "inherit" });

const version = /version:\s*"?([\d.]+)"?/.exec(readFileSync(join(UI, "ui5.yaml"), "utf8"))?.[1];
if (!version) throw new Error("No framework version in app/invoice-ai/ui5.yaml");

rmSync(OUT, { recursive: true, force: true });
cpSync(join(UI, "dist"), OUT, { recursive: true });
const index = join(OUT, "index.html");
writeFileSync(index, readFileSync(index, "utf8").replace(
  'src="resources/sap-ui-core.js"',
  `src="https://ui5.sap.com/${version}/resources/sap-ui-core.js"`,
));
console.log(`UI copied to ${OUT} (SAPUI5 ${version} from CDN)`);
