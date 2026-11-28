#!/usr/bin/env node
/**
 * Uploads the sample invoice PDFs (samples/*.pdf) to a running local CAP
 * server through the real uploadInvoice + parse actions - i.e. this
 * exercises the actual pipeline (srv/parsing/local.ts, and srv/parsing/
 * vision.ts if --mode=llm/compare and ANTHROPIC_API_KEY is set), unlike the
 * CSV rows under samples/demo-data/ which are pre-computed demo data.
 *
 * Usage (with `cds watch` already running in another terminal):
 *   node scripts/upload-samples.mjs [--mode=local|llm|compare] [--base-url=http://localhost:4004]
 *
 * Default mode is "local" - no API key required.
 */

import { readdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const SAMPLES_DIR = join(HERE, "..", "samples");

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, "").split("=");
    return [k, v ?? true];
  }),
);
const mode = args.mode ?? "local";
const baseUrl = args["base-url"] ?? "http://localhost:4004";
const auth = "Basic " + Buffer.from("alice:").toString("base64"); // cds watch's dev mock user

function mimeTypeFor(fileName) {
  if (fileName.endsWith(".pdf")) return "application/pdf";
  if (fileName.endsWith(".png")) return "image/png";
  if (fileName.endsWith(".jpg") || fileName.endsWith(".jpeg")) return "image/jpeg";
  throw new Error(`Unrecognized sample file type: ${fileName}`);
}

async function uploadAndParse(filePath) {
  const fileName = basename(filePath);
  const bytes = await readFile(filePath);
  const fileContentBase64 = bytes.toString("base64");

  const uploadRes = await fetch(`${baseUrl}/odata/v4/invoice/uploadInvoice`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: auth },
    body: JSON.stringify({ fileName, mimeType: mimeTypeFor(fileName), fileContentBase64 }),
  });
  if (!uploadRes.ok) {
    throw new Error(`upload failed (${uploadRes.status}): ${await uploadRes.text()}`);
  }
  const invoice = await uploadRes.json();
  console.log(`↑ uploaded ${fileName} -> ${invoice.ID}`);

  const parseRes = await fetch(
    `${baseUrl}/odata/v4/invoice/Invoices(ID=${invoice.ID},IsActiveEntity=true)/InvoiceService.parse`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: auth },
      body: JSON.stringify({ mode }),
    },
  );
  if (!parseRes.ok) {
    throw new Error(`parse failed (${parseRes.status}): ${await parseRes.text()}`);
  }
  const parsed = await parseRes.json();
  console.log(
    `  parsed (${mode}): invoiceNumber=${parsed.invoiceNumber} gross=${parsed.grossAmount} ${parsed.currency} reconciliationOk=${parsed.reconciliationOk}`,
  );
  if (mode === "local" && parsed.grossAmount === null) {
    console.log(
      "  ↳ note: globex-services-inv-2088.pdf is deliberately German-labeled " +
        '("Rechnungsdatum", "Gesamtbetrag", ...) - the local parser\'s label ' +
        "heuristics are English-only, so this is expected, not a bug. Re-run " +
        "with --mode=llm or --mode=compare (needs ANTHROPIC_API_KEY) to see " +
        "vision parsing handle it correctly.",
    );
  }
  return parsed;
}

async function main() {
  const entries = (await readdir(SAMPLES_DIR)).filter((f) => /\.(pdf|png|jpe?g)$/i.test(f));
  if (entries.length === 0) {
    console.error(`No sample files found in ${SAMPLES_DIR}. Run scripts/generate-samples.py first.`);
    process.exit(1);
  }
  console.log(`Uploading ${entries.length} sample(s) to ${baseUrl} in mode="${mode}"...\n`);
  for (const entry of entries) {
    try {
      await uploadAndParse(join(SAMPLES_DIR, entry));
    } catch (err) {
      console.error(`✗ ${entry}: ${err.message}`);
    }
  }
}

main();
