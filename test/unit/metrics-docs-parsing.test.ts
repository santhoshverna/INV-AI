import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { computeMetrics, type MetricsData } from "../../srv/metrics.js";
import { classifyByRules, timesheetTotalHours } from "../../srv/documents.js";
import { paymentTermsToDays } from "../../srv/parsing/schema.js";
import { parseLocal } from "../../srv/parsing/local.js";
import { estimateCostUsd, moduleForStatus } from "../../srv/ai-usage.js";

const FROM = "2026-11-01T00:00:00Z";
const TO = "2026-12-01T00:00:00Z";
const inv = (over: Partial<MetricsData["invoices"][number]>): MetricsData["invoices"][number] => ({
  ID: "x", createdBy: "extractor", createdAt: "2026-11-10T08:00:00Z", status: "parsed", workflowStatus: "draft",
  submittedAt: null, validatedAt: null, validatedBy: null, modified: false, overallConfidence: 0.8, autoPosted: false,
  postedAt: null, verificationStatus: null, headerCheck: null, itemCheck: null, taxCheck: null, ...over,
});

const DATA: MetricsData = {
  invoices: [
    inv({ ID: "a", workflowStatus: "pendingValidation", submittedAt: "2026-11-10T10:00:00Z", overallConfidence: 0.9 }),
    inv({ ID: "b", status: "failed", overallConfidence: null }),
    inv({ ID: "c", createdBy: "extractor2" }),
    inv({ ID: "d", workflowStatus: "pendingVerification", submittedAt: "2026-11-10T09:00:00Z", validatedAt: "2026-11-10T09:30:00Z", validatedBy: "validator", modified: true, headerCheck: "ok", itemCheck: "warn", taxCheck: "error", verificationStatus: "error" }),
    inv({ ID: "e", workflowStatus: "posted", submittedAt: "2026-11-11T09:00:00Z", validatedAt: "2026-11-11T09:10:00Z", validatedBy: "validator2", autoPosted: true, postedAt: "2026-11-11T09:11:00Z" }),
  ],
  parseRuns: [
    { invoice_ID: "a", startedAt: "2026-11-10T08:01:00Z", durationMs: 1000, error: null },
    { invoice_ID: "b", startedAt: "2026-11-10T08:01:00Z", durationMs: null, error: "boom" },
    { invoice_ID: "d", startedAt: "2026-11-10T08:01:00Z", durationMs: 3000, error: null },
  ],
  events: [
    { invoice_ID: "d", action: "approve", createdBy: "validator", createdAt: "2026-11-10T09:30:00Z" },
    { invoice_ID: "d", action: "override", createdBy: "validator", createdAt: "2026-11-10T09:20:00Z" },
    { invoice_ID: "d", action: "correct", createdBy: "validator", createdAt: "2026-11-10T09:20:00Z" },
    { invoice_ID: "e", action: "approve", createdBy: "validator2", createdAt: "2026-11-11T09:10:00Z" },
    { invoice_ID: "c", action: "reject", createdBy: "validator2", createdAt: "2026-11-11T09:10:00Z" },
    { invoice_ID: "e", action: "postFailed", createdBy: "auto-post", createdAt: "2026-11-11T09:10:30Z" },
    { invoice_ID: "e", action: "autoPost", createdBy: "auto-post", createdAt: "2026-11-11T09:11:00Z" },
    { invoice_ID: "d", action: "approve", createdBy: "validator", createdAt: "2026-10-01T00:00:00Z" }, // out of range
  ],
  usage: [
    { invoice_ID: "a", module: "extractor", credits: 1.5, costUsd: 0.015, createdAt: "2026-11-10T08:01:00Z", user: "extractor" },
    { invoice_ID: "c", module: "extractor", credits: 9, costUsd: 0.09, createdAt: "2026-11-10T08:01:00Z", user: "extractor2" },
    { invoice_ID: "d", module: "validator", credits: 2, costUsd: 0.02, createdAt: "2026-11-10T09:00:00Z", user: "validator" },
    { invoice_ID: "d", module: "verifier", credits: 0.25, costUsd: 0.0025, createdAt: "2026-11-10T10:00:00Z", user: "verifier" },
  ],
};
const kpi = (r: ReturnType<typeof computeMetrics>, key: string) => r.kpis.find((k) => k.key === key)?.value;

test("extractor KPIs are scoped to own uploads", () => {
  const r = computeMetrics(DATA, "Extractor", { user: "extractor", scope: "own", from: FROM, to: TO });
  assert.equal(kpi(r, "received"), 4); // a, b, d, e (c belongs to extractor2)
  assert.equal(kpi(r, "extracted"), 3);
  assert.equal(kpi(r, "failed"), 1);
  assert.equal(kpi(r, "successRate"), 75);
  assert.equal(kpi(r, "pendingValidation"), 1);
  assert.equal(kpi(r, "aiCredits"), 1.5);
  assert.equal(kpi(r, "avgParseTime"), 2);
  assert.equal(kpi(r, "avgConfidence"), 83.3);
  assert.equal(kpi(r, "avgTurnaround"), 9.3); // (2h + 1h + 25h) / 3
  const all = computeMetrics(DATA, "Extractor", { user: "admin", scope: "all", from: FROM, to: TO });
  assert.equal(kpi(all, "received"), 5);
});

test("validator KPIs and productivity", () => {
  const r = computeMetrics(DATA, "Validator", { user: "admin", scope: "all", from: FROM, to: TO });
  assert.equal(kpi(r, "validated"), 2);
  assert.equal(kpi(r, "modified"), 1);
  assert.equal(kpi(r, "rejected"), 1);
  assert.equal(kpi(r, "overrides"), 1);
  assert.equal(kpi(r, "avgValidationTime"), 20); // (30 + 10) / 2 minutes
  assert.equal(kpi(r, "aiCredits"), 2);
  assert.deepEqual(r.productivity?.find((p) => p.user === "validator"), { user: "validator", approved: 1, rejected: 0, corrections: 1, overrides: 1, avgMinutes: 30 });
  const own = computeMetrics(DATA, "Validator", { user: "validator2", scope: "own", from: FROM, to: TO });
  assert.deepEqual(own.productivity?.map((p) => p.user), ["validator2"]);
});

test("verifier KPIs: mismatches per category, posting success rate, auto-posted", () => {
  const r = computeMetrics(DATA, "Verifier", { user: "verifier", scope: "own", from: FROM, to: TO });
  assert.equal(kpi(r, "pendingVerification"), 1);
  assert.equal(kpi(r, "headerMismatches"), 0);
  assert.equal(kpi(r, "itemMismatches"), 1);
  assert.equal(kpi(r, "taxMismatches"), 1);
  assert.equal(kpi(r, "verificationFailures"), 1);
  assert.equal(kpi(r, "posted"), 1);
  assert.equal(kpi(r, "postingSuccessRate"), 50);
  assert.equal(kpi(r, "autoPosted"), 1);
  assert.equal(kpi(r, "aiCredits"), 0.25);
});

test("document classification rules", () => {
  assert.equal(classifyByRules("PO_4500001.pdf", "Purchase Order No: 4500001").docType, "po");
  assert.equal(classifyByRules("hours-oct.xlsx.pdf", "Timesheet\nTotal hours: 40").docType, "timesheet");
  assert.equal(classifyByRules("msa.pdf", "This Agreement is made between").docType, "contract");
  const mail = classifyByRules("approval.eml", "From: boss@corp.com\nSubject: Re: invoice\n\nApproved, please proceed.", "message/rfc822");
  assert.equal(mail.docType, "approvalEmail");
  assert.ok(mail.confidence >= 0.9);
  const unknown = classifyByRules("scan001.png", "");
  assert.equal(unknown.docType, "other");
  assert.equal(unknown.confidence, 0);
  assert.equal(timesheetTotalHours("Week 42\nTotal hours: 37,5"), 37.5);
  assert.equal(timesheetTotalHours("nothing here"), null);
});

test("payment terms to days", () => {
  assert.equal(paymentTermsToDays("Net 30"), 30);
  assert.equal(paymentTermsToDays("2/10 net 45"), 45);
  assert.equal(paymentTermsToDays("payable within 14 days"), 14);
  assert.equal(paymentTermsToDays("Due on receipt"), 0);
  assert.equal(paymentTermsToDays(""), null);
});

test("local parser on the sample PDFs: tax line and existing fields", async () => {
  const globex = await parseLocal(readFileSync("samples/globex-services-inv-2088.pdf"));
  assert.deepEqual(globex.extraction.taxLines, [{ taxType: "VAT", rate: 19, baseAmount: 0, taxAmount: 237.5 }]);
  // German amount labels (Gesamtbetrag/Nettobetrag) were never covered by the local parser - LLM mode handles them.
  assert.equal(globex.extraction.paymentTerms, "");
  const acme = await parseLocal(readFileSync("samples/acme-invoice-00931.pdf"));
  assert.equal(acme.extraction.invoiceNumber, "INV-2024-00931");
  assert.equal(acme.extraction.items.length, 3);
  assert.ok(acme.extraction.items.every((i) => i.unit === "" && i.materialNumber === ""));
});

test("AI cost estimate and module attribution", () => {
  // Haiku 5.5: $0.10 in / $0.50 out per MTok
  assert.equal(Number(estimateCostUsd("claude-haiku-5-5", { inputTokens: 1_000_000, outputTokens: 1_000_000 }).toFixed(4)), 0.6);
  // Sonnet 5 with cache: 1M read at 0.1x of $2 = $0.20
  assert.equal(Number(estimateCostUsd("claude-sonnet-5", { inputTokens: 0, outputTokens: 0, cacheReadTokens: 1_000_000 }).toFixed(4)), 0.2);
  assert.equal(moduleForStatus("pendingValidation"), "validator");
  assert.equal(moduleForStatus("posted"), "verifier");
  assert.equal(moduleForStatus("draft"), "extractor");
});
