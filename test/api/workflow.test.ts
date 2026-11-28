/**
 * End-to-end API test of Extractor -> Validator -> Verifier against a running
 * server with mocked auth (no SAP system, no Anthropic calls needed):
 *
 *   npx cds-tsx serve --port 4105        (fresh in-memory DB)
 *   API_BASE=http://localhost:4105 npm run test:api
 *
 * SAP is unreachable in dev, so the Verifier part asserts the degraded paths:
 * checks report "SAP unavailable", posting fails cleanly and is recorded,
 * auto-post is skipped with reasons.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const BASE = `${process.env.API_BASE ?? "http://localhost:4105"}/odata/v4/invoice`;

async function call<T = any>(user: string, method: string, path: string, body?: unknown): Promise<{ status: number; data: T }> {
  const res = await fetch(`${BASE}/${path}`, {
    method,
    headers: {
      Authorization: `Basic ${Buffer.from(`${user}:`).toString("base64")}`,
      Accept: "application/json",
      ...(body !== undefined && { "Content-Type": "application/json" }),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data: any = text;
  try { data = text ? JSON.parse(text) : {}; } catch { /* keep text */ }
  return { status: res.status, data };
}
const ok = async <T = any>(p: Promise<{ status: number; data: T }>, expected = 200): Promise<T> => {
  const r = await p;
  assert.equal(r.status, expected, `HTTP ${r.status}: ${JSON.stringify(r.data).slice(0, 400)}`);
  return r.data;
};
const action = (user: string, id: string, name: string, body: unknown = {}) => call(user, "POST", `Invoices(${id})/InvoiceService.${name}`, body);
const b64 = (s: string | Buffer) => Buffer.from(s).toString("base64");
const until = async (fn: () => Promise<boolean>, ms = 15000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 300));
  }
  assert.fail("condition not reached in time");
};
const events = async (id: string) =>
  (await ok(call("admin", "GET", `WorkflowEvents?$filter=invoice_ID eq ${id}&$orderby=createdAt`))).value as Array<{ action: string; comment: string }>;

async function uploadAndParse(user: string, file = "samples/acme-invoice-00931.pdf"): Promise<string> {
  const inv = await ok(call(user, "POST", "uploadInvoice", { fileName: file.split("/").pop(), mimeType: "application/pdf", fileContentBase64: b64(readFileSync(file)) }));
  const parsed = await ok(action(user, inv.ID, "parse", { mode: "local" }));
  assert.equal(parsed.status, "parsed");
  return inv.ID;
}

test("Invoice AI workflow", async (t) => {
  let id = "";
  let docId = "";

  await t.test("Extractor: upload + parse fills new fields", async () => {
    id = await uploadAndParse("extractor");
    const inv = await ok(call("extractor", "GET", `Invoices(${id})`));
    assert.ok(Number(inv.overallConfidence) > 0, "overallConfidence set");
    assert.ok(inv.parsedAt, "parsedAt set");
    assert.ok(Number(inv.extractionDurationMs) >= 0);
    assert.equal(inv.sapPostingStatus, "notPosted");
  });

  await t.test("Extractor: supporting documents - rules classification, retype, remove", async () => {
    const ts = await ok(action("extractor", id, "addDocument", { fileName: "hours-october.txt", mimeType: "text/plain", fileContentBase64: b64("Timesheet\nTotal hours: 16\n") }));
    assert.equal(ts.docType, "timesheet");
    assert.equal(ts.classifiedBy, "rules");
    const eml = "From: cfo@example.com\nSubject: Re: Acme invoice\n\nApproved - please proceed with payment.\n";
    const mail = await ok(action("extractor", id, "addDocument", { fileName: "approval.eml", mimeType: "message/rfc822", fileContentBase64: b64(eml) }));
    assert.equal(mail.docType, "approvalEmail");
    const po = await ok(action("extractor", id, "addDocument", { docType: "po", fileName: "x.pdf", mimeType: "application/pdf", fileContentBase64: b64(readFileSync("samples/acme-invoice-00931.pdf")) }));
    assert.equal(po.classifiedBy, "user");
    docId = po.ID;
    const retyped = await ok(action("extractor", id, "setDocumentType", { documentId: docId, docType: "contract" }));
    assert.equal(retyped.docType, "contract");
    await ok(action("extractor", id, "removeDocument", { documentId: docId }));
    const list = await ok(call("extractor", "GET", `Documents?$filter=invoice_ID eq ${id}`));
    assert.equal(list.value.length, 2);
    // Document bytes are served as a media stream.
    const stream = await fetch(`${BASE}/Documents(${ts.ID})/content`, { headers: { Authorization: `Basic ${b64("extractor:")}` } });
    assert.equal(stream.status, 200);
    assert.match(await stream.text(), /Total hours: 16/);
    // Bad input / other users.
    assert.equal((await action("extractor", id, "addDocument", { docType: "invoice", fileName: "a.txt", fileContentBase64: b64("x") })).status, 400);
    const other = await action("extractor2", id, "addDocument", { fileName: "a.txt", fileContentBase64: b64("x") });
    assert.ok([403, 404].includes(other.status), `extractor2 must not add to extractor's invoice (got ${other.status})`);
    assert.equal((await ok(call("extractor2", "GET", `Documents?$filter=invoice_ID eq ${id}`))).value.length, 0);
    // Reviewers can't see drafts' documents yet.
    assert.equal((await ok(call("validator", "GET", `Documents?$filter=invoice_ID eq ${id}`))).value.length, 0);
  });

  await t.test("Extractor: submit; documents are frozen afterwards", async () => {
    await ok(action("extractor", id, "submitForValidation", { comment: "please check" }));
    assert.equal((await action("extractor", id, "addDocument", { fileName: "late.txt", fileContentBase64: b64("x") })).status, 409);
    assert.equal((await ok(call("validator", "GET", `Documents?$filter=invoice_ID eq ${id}`))).value.length, 2);
  });

  await t.test("Validator: high-confidence fields are locked unless overridden with a reason", async () => {
    const inv = await ok(call("validator", "GET", `Invoices(${id})`));
    const conf = JSON.parse(inv.fieldConfidence) as Record<string, number>;
    const ranked = Object.entries(conf).sort((a, b) => b[1] - a[1]);
    const [highField, highConf] = ranked[0];
    const [lowField] = ranked.find(([, c]) => c < highConf && c > 0) ?? ranked[ranked.length - 1];
    // Make the most confident field "high" for this test regardless of the parser's exact numbers.
    await ok(call("admin", "PATCH", "Settings('default')", { confidenceThreshold: highConf }));
    try {
      const textValue = (f: string) => (["netAmount", "taxAmount", "grossAmount"].includes(f) ? 1 : f === "invoiceDate" || f === "dueDate" ? "2024-01-01" : "CHANGED");

      const blocked = await action("validator", id, "saveCorrections", { header: { [highField]: textValue(highField) } });
      assert.equal(blocked.status, 403, JSON.stringify(blocked.data));
      assert.match(blocked.data.error.message, new RegExp(highField));

      const noReason = await action("validator", id, "saveCorrections", { header: { [highField]: textValue(highField) }, overrides: [{ field: highField, reason: " " }] });
      assert.equal(noReason.status, 400);

      await ok(action("validator", id, "saveCorrections", { header: { [highField]: textValue(highField) }, overrides: [{ field: highField, reason: "Value on the scan is cut off" }] }));
      // Low-confidence field: editable without override.
      if (lowField !== highField) await ok(action("validator", id, "saveCorrections", { header: { [lowField]: textValue(lowField) } }));
      // Corrected field is no longer locked.
      await ok(action("validator", id, "saveCorrections", { header: { [highField]: highField === "invoiceDate" || highField === "dueDate" ? "2024-01-02" : textValue(highField) === 1 ? 2 : "AGAIN" } }));

      const after = await ok(call("validator", "GET", `Invoices(${id})`));
      assert.equal(after.modified, true);
      assert.equal(after.overrideCount, 1);
      assert.ok(after.modifiedFieldCount >= 2);
      const ov = await ok(call("validator", "GET", `FieldOverrides?$filter=invoice_ID eq ${id}`));
      assert.equal(ov.value.length, 1);
      assert.equal(ov.value[0].reason, "Value on the scan is cut off");
      assert.ok((await events(id)).some((e) => e.action === "override"));
    } finally {
      await ok(call("admin", "PATCH", "Settings('default')", { confidenceThreshold: 0.9 }));
    }
  });

  await t.test("Validator: line items keep IDs; locked line needs an override", async () => {
    await ok(call("admin", "PATCH", "Settings('default')", { confidenceThreshold: 0.8 })); // local parser lines are 0.85
    try {
      const items = (await ok(call("validator", "GET", `InvoiceItems?$filter=invoice_ID eq ${id}&$orderby=lineNo`))).value;
      const edited = items.map((i: any) => ({ ID: i.ID, description: i.description, quantity: i.quantity, unitPrice: i.unitPrice, amount: i.amount, taxRate: i.taxRate, unit: i.unit }));
      edited[0].quantity = Number(edited[0].quantity) + 1;
      assert.equal((await action("validator", id, "saveCorrections", { items: edited })).status, 403);
      await ok(action("validator", id, "saveCorrections", { items: edited, overrides: [{ field: `item:${items[0].ID}`, reason: "Delivery note shows one more" }] }));
      const after = (await ok(call("validator", "GET", `InvoiceItems?$filter=invoice_ID eq ${id}&$orderby=lineNo`))).value;
      assert.equal(after[0].ID, items[0].ID, "line identity is kept");
      assert.equal(after[0].correctedBy, "validator");
      assert.equal(after[1].correctedBy, null, "untouched lines stay AI-sourced");
      // Unchanged resubmission of a locked line is fine.
      await ok(action("validator", id, "saveCorrections", { items: edited }));
    } finally {
      await ok(call("admin", "PATCH", "Settings('default')", { confidenceThreshold: 0.9 }));
    }
  });

  await t.test("Validator: approve -> background verification runs (SAP down)", async () => {
    await ok(action("validator", id, "approve", { comment: "ok" }));
    await until(async () => Boolean((await ok(call("verifier", "GET", `Invoices(${id})`))).lastVerifiedAt));
    const inv = await ok(call("verifier", "GET", `Invoices(${id})`));
    assert.equal(inv.verificationStatus, "error");
    assert.ok(inv.predictedAt, "predictions ran on approval");
    // auto-post is off by default -> no autoPost* event
    assert.ok(!(await events(id)).some((e) => e.action.startsWith("autoPost")));
  });

  await t.test("Verifier: sapData via GET", async () => {
    const res = await ok(call("verifier", "GET", `Invoices(${id})/InvoiceService.sapData()`));
    const ctx = JSON.parse(res.value);
    assert.equal(ctx.checks.find((c: any) => c.key === "sap")?.category, "system");
    assert.ok(ctx.checks.find((c: any) => c.key === "invoiceDate" && c.category === "header"));
    assert.ok(ctx.checks.find((c: any) => c.key === "documents" && /timesheet/.test(c.invoiceValue)));
    const stored = await ok(call("verifier", "GET", `VerificationResults?$filter=invoice_ID eq ${id}`));
    assert.ok(stored.value.length >= ctx.checks.length);
  });

  await t.test("Verifier: predict, manual vendor/PO, posting failure is recorded", async () => {
    await ok(action("verifier", id, "predict"));
    assert.ok((await events(id)).some((e) => e.action === "predict"));
    const set = await ok(action("verifier", id, "setPostingData", { supplierNumber: "100001", poNumber: "4500000001" }));
    assert.equal(set.supplierNumberSource, "manual");
    assert.equal(set.poNumber, "4500000001");
    await ok(action("verifier", id, "predict"));
    assert.equal((await ok(call("verifier", "GET", `Invoices(${id})`))).supplierNumber, "100001", "manual vendor survives re-prediction");

    const items = (await ok(call("verifier", "GET", `InvoiceItems?$filter=invoice_ID eq ${id}`))).value;
    const posted = await ok(action("verifier", id, "postToSap", { items: items.map((i: any) => ({ itemId: i.ID, poItem: "10", glAccount: "61000000", costCenter: "1010", itemText: "Widgets" })) }));
    assert.equal(posted.workflowStatus, "pendingVerification");
    assert.equal(posted.sapPostingStatus, "failed");
    assert.equal(posted.postingAttempts, 1);
    assert.ok(posted.sapPostingError);
    const saved = (await ok(call("verifier", "GET", `InvoiceItems?$filter=invoice_ID eq ${id}`))).value;
    assert.ok(saved.every((i: any) => i.glAccount === "61000000" && i.predictionSource === "manual"));
  });

  await t.test("Role guards on new actions", async () => {
    assert.equal((await action("extractor", id, "predict")).status, 403);
    assert.equal((await action("validator", id, "postToSap", { items: [] })).status, 403);
    assert.equal((await action("validator", id, "setPostingData", { supplierNumber: "1" })).status, 403);
    assert.equal((await call("extractor", "GET", "metrics(role='Verifier',days=30)")).status, 403);
  });

  await t.test("Auto-post on approval: skipped with reasons when SAP is unavailable", async () => {
    await ok(call("admin", "PATCH", "Settings('default')", { autoPostEnabled: true, autoPostMaxAmount: 100000 }));
    try {
      const id2 = await uploadAndParse("extractor2", "samples/acme-invoice-00931.pdf");
      await ok(action("extractor2", id2, "submitForValidation", {}));
      await ok(action("validator2", id2, "approve", {}));
      await until(async () => (await events(id2)).some((e) => e.action === "autoPostSkipped"));
      const skipped = (await events(id2)).find((e) => e.action === "autoPostSkipped")!;
      assert.match(skipped.comment, /SAP unavailable/);
      assert.equal((await ok(call("verifier", "GET", `Invoices(${id2})`))).workflowStatus, "pendingVerification");
    } finally {
      await ok(call("admin", "PATCH", "Settings('default')", { autoPostEnabled: false }));
    }
  });

  await t.test("Dashboards: tiles and metrics per role", async () => {
    const tiles = (await ok(call("verifier", "GET", "dashboard(role='Verifier')"))).value;
    for (const k of ["headerMismatch", "itemMismatch", "taxMismatch", "autoPosted", "postingFailed"]) assert.ok(tiles.some((t: any) => t.tile === k), k);
    // Filter strings must be valid OData for the table binding.
    for (const tile of tiles.filter((t: any) => t.filter)) {
      await ok(call("verifier", "GET", `Invoices?$filter=${encodeURIComponent(tile.filter)}&$top=1`));
    }
    const ex = JSON.parse((await ok(call("extractor", "GET", "metrics(role='Extractor',days=30)"))).value);
    const k = (m: any, key: string) => m.kpis.find((x: any) => x.key === key)?.value;
    assert.equal(k(ex, "received"), 1);
    assert.equal(k(ex, "successRate"), 100);
    const va = JSON.parse((await ok(call("validator", "GET", "metrics(role='Validator',days=30)"))).value);
    assert.equal(k(va, "validated"), 2, "team-wide KPI: validator + validator2 approvals");
    assert.equal(k(va, "overrides"), 2);
    assert.deepEqual(va.productivity.map((p: any) => p.user), ["validator"]);
    const vaAll = JSON.parse((await ok(call("admin", "GET", "metrics(role='Validator',days=30)"))).value);
    assert.equal(vaAll.scope, "all");
    assert.ok(vaAll.productivity.length >= 2);
    const ve = JSON.parse((await ok(call("verifier", "GET", "metrics(role='Verifier',days=30)"))).value);
    assert.equal(k(ve, "pendingVerification"), 2);
    assert.equal(k(ve, "postingSuccessRate"), 0);
    assert.equal(k(ve, "verificationFailures"), 2);
  });

  await t.test("Delete of a draft cascades to its documents", async () => {
    const id3 = await uploadAndParse("extractor");
    await ok(action("extractor", id3, "addDocument", { fileName: "t.txt", mimeType: "text/plain", fileContentBase64: b64("Timesheet total hours: 1") }));
    await ok(call("extractor", "DELETE", `Invoices(${id3})`), 204);
    assert.equal((await ok(call("admin", "GET", `Documents?$filter=invoice_ID eq ${id3}`))).value.length, 0);
  });
});
