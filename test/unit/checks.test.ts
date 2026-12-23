import { test } from "node:test";
import assert from "node:assert/strict";
import { buildChecks, categoryStatuses, emptyMaster } from "../../srv/checks.js";
import { context, invoice, items, master, supplier, NO_DOCS, OPTS } from "./fixtures.js";

const run = (opts: {
  ctx?: Parameters<typeof context>[0];
  inv?: Parameters<typeof invoice>[0];
  m?: Parameters<typeof master>[0] | "empty";
  docs?: { types: string[]; timesheetHours: number | null };
  lines?: ReturnType<typeof items>;
} = {}) => {
  const ctx = context(opts.ctx);
  buildChecks(ctx, invoice(opts.inv), opts.lines ?? items(), opts.m === "empty" ? emptyMaster() : master(opts.m), opts.docs ?? NO_DOCS, OPTS);
  const byKey = (k: string) => ctx.checks.find((c) => c.key === k);
  return { ctx, byKey, cats: categoryStatuses(ctx) };
};

test("clean invoice: every header, item and tax check is ok", () => {
  const { ctx, cats } = run();
  const bad = ctx.checks.filter((c) => c.status === "error" || c.status === "warn");
  assert.deepEqual(bad, [], JSON.stringify(bad, null, 1));
  assert.equal(cats.header, "ok");
  assert.equal(cats.item, "ok");
  assert.equal(cats.tax, "ok");
  assert.deepEqual(ctx.lines.map((l) => l.poItem), ["10", "20"]);
  for (const c of ctx.checks) assert.ok(["header", "item", "tax", "system"].includes(c.category));
});

test("SAP down: system error, header still checks the date, master-based checks absent", () => {
  const { byKey, cats } = run({ ctx: { available: false, error: "destination SAPDCD not found", purchaseOrder: null, poItems: [] }, m: "empty" });
  assert.equal(byKey("sap")?.status, "error");
  assert.equal(byKey("sap")?.category, "system");
  assert.equal(byKey("invoiceDate")?.status, "ok");
  assert.equal(byKey("vendor"), undefined);
  assert.equal(cats.system, "error");
  // Offline checks passing must not read as "header verified".
  assert.equal(cats.header, "info");
  assert.equal(cats.tax, "info");
});

test("header: vendor blocked, supplier missing in company code, wrong assigned vendor", () => {
  assert.equal(run({ m: { supplier: { ok: true, value: supplier({ postingBlocked: true }) } } }).byKey("vendor")?.status, "error");
  assert.equal(run({ m: { supplier: { ok: true, value: supplier({ company: null }) } } }).byKey("companyCode")?.status, "error");
  assert.equal(run({ inv: { supplierNumber: "999999" } }).byKey("vendor")?.status, "error");
  // TC12: a supplier mismatch is an error (stops the invoice at validation)...
  assert.equal(run({ inv: { supplierName: "Totally Different Corp" } }).byKey("vendor")?.status, "error");
  // ...but legal-form spelling differences are not a mismatch.
  assert.equal(run({ inv: { supplierName: "GLOBEX SERVICES LIMITED" } }).byKey("vendor")?.status, "ok");
  // Supplier master unreachable -> info, not a failure.
  assert.equal(run({ m: { supplier: { ok: false, error: "404" } } }).byKey("vendor")?.status, "info");
});

test("header: currency, future date, date before PO, payment terms disagreement, duplicate", () => {
  assert.equal(run({ inv: { currency: "USD" } }).byKey("currency")?.status, "error");
  assert.equal(run({ inv: { invoiceDate: "2030-01-01" } }).byKey("invoiceDate")?.status, "error");
  assert.equal(run({ inv: { invoiceDate: "2024-03-01" } }).byKey("invoiceDate")?.status, "warn");
  assert.equal(run({ inv: { invoiceDate: null } }).byKey("invoiceDate")?.status, "error");
  const terms = run({ m: { supplier: { ok: true, value: supplier({ company: { CompanyCode: "1010", PaymentTerms: "0001", paymentBlocked: false, deleted: false } }) } } });
  assert.equal(terms.byKey("paymentTerms")?.status, "warn");
  const dup = run({ ctx: { duplicates: [{ SupplierInvoice: "5100000001", FiscalYear: "2024", DocumentDate: "", InvoiceGrossAmount: 1, DocumentCurrency: "EUR", SupplierInvoiceStatus: "5", InvoicingParty: "100001" }] } });
  assert.equal(dup.byKey("duplicate")?.status, "error");
  assert.match(dup.byKey("duplicate")!.message, /vendor 100001/);
  // Same reference only from another vendor: not a duplicate.
  const other = run({ ctx: { sameReferenceOtherVendors: [{ SupplierInvoice: "5100000002", FiscalYear: "2024", InvoicingParty: "200002" }] } });
  assert.equal(other.byKey("duplicate")?.status, "ok");
  assert.match(other.byKey("duplicate")!.message, /other vendor\(s\) 200002 - not a duplicate/);
});

test("items: price above PO errors, below warns, over-invoicing errors, arithmetic mismatch warns", () => {
  // TC10: invoice price above the PO price -> error.
  const lines = items();
  lines[0].unitPrice = 50;
  lines[0].amount = 1250;
  const r1 = run({ lines, inv: { netAmount: 1375, taxAmount: 261.25, grossAmount: 1636.25 } });
  assert.equal(r1.ctx.lines[0].status, "error");
  assert.match(r1.ctx.lines[0].message, /Unit price 50.00 exceeds the PO price 45.00 by 5.00/);
  const cheaper = items();
  cheaper[0].unitPrice = 40;
  cheaper[0].amount = 1000;
  assert.equal(run({ lines: cheaper }).ctx.lines[0].status, "warn");

  // Point 4 / TC09: qty above the open (GR) quantity -> error naming the excess.
  const over = items();
  over[0].quantity = 30;
  over[0].amount = 1350;
  const r2 = run({ lines: over });
  assert.equal(r2.ctx.lines[0].status, "error");
  assert.match(r2.ctx.lines[0].message, /exceeds the open-to-invoice qty 25.000 H by 5.000/);

  const arith = items();
  arith[1].amount = 999;
  const r3 = run({ lines: arith });
  assert.match(r3.ctx.lines[1].message, /≠ line amount/);
  assert.equal(r3.cats.item, "warn");
});

test("items: invalid cost objects error; unavailable master is info", () => {
  const bad = run({ m: { glValidity: { ok: true, value: { "61000000": "blocked", "61200000": "ok" } } } });
  assert.equal(bad.byKey("costObjects")?.status, "error");
  assert.match(bad.byKey("costObjects")!.message, /61000000 is blocked/);
  const off = run({ m: { glValidity: { ok: false, error: "no GL service" }, ccValidity: { ok: false, error: "x" } } });
  assert.equal(off.byKey("costObjects")?.status, "info");
});

test("items: timesheet hours compared with hour-based lines", () => {
  assert.equal(run({ docs: { types: ["timesheet"], timesheetHours: 25 } }).byKey("timesheet")?.status, "ok");
  assert.equal(run({ docs: { types: ["timesheet"], timesheetHours: 20 } }).byKey("timesheet")?.status, "warn");
});

test("tax: amount mismatch errors, unknown code warns, S/4 unavailable is info", () => {
  assert.equal(run({ inv: { taxAmount: 200 } }).byKey("taxAmount")?.status, "error");
  const unknown = run({ m: { taxCodes: { ok: true, value: { codes: {}, items: [] } } } });
  assert.equal(unknown.byKey("taxCode")?.status, "warn");
  assert.match(unknown.byKey("taxCode")!.message, /not returned by S\/4/);
  assert.equal(unknown.byKey("taxAmount"), undefined); // can't compute without rates
  const down = run({ m: { taxCodes: { ok: false, error: "tunnel down" } } });
  assert.equal(down.byKey("taxCode")?.status, "info");
  assert.match(down.byKey("taxCode")!.message, /tunnel down/);
  assert.equal(down.byKey("taxAmount"), undefined);
});

test("tax: a code whose S/4 description states no rate skips the amount check", () => {
  const r = run({ m: { taxCodes: { ok: true, value: {
    codes: { V1: { country: "ZA", taxCode: "V1", taxProcedure: "TAXZA", rate: null, taxType: "", description: "Input VAT standard" } },
    items: [],
  } } } });
  assert.equal(r.byKey("taxCode")?.status, "ok");
  assert.equal(r.byKey("taxAmount")?.status, "info");
  assert.match(r.byKey("taxAmount")!.message, /Input VAT standard/);
});

test("tax: GST split rules and intra/inter-state mismatch", () => {
  const both = run({ inv: { taxLines: [
    { taxType: "CGST", rate: 9, baseAmount: 1250, taxAmount: 112.5 },
    { taxType: "IGST", rate: 18, baseAmount: 1250, taxAmount: 225 },
  ] } });
  assert.equal(both.byKey("gstSplit")?.status, "error");
  const uneven = run({ inv: { taxLines: [
    { taxType: "CGST", rate: 9, baseAmount: 1250, taxAmount: 112.5 },
    { taxType: "SGST", rate: 9, baseAmount: 1250, taxAmount: 100 },
  ] } });
  assert.equal(uneven.byKey("gstSplit")?.status, "warn");
  const interstate = run({
    inv: { taxAmount: 225, taxLines: [{ taxType: "CGST", rate: 9, baseAmount: 1250, taxAmount: 112.5 }, { taxType: "SGST", rate: 9, baseAmount: 1250, taxAmount: 112.5 }] },
    m: { taxCodes: { ok: true, value: { codes: { V1: { country: "IN", taxCode: "V1", taxProcedure: "TAXINN", rate: 18, taxType: "IGST", description: "IGST 18%" } }, items: [] } } },
  });
  assert.equal(interstate.byKey("taxType")?.status, "error");
  assert.equal(interstate.byKey("taxAmount")?.status, "ok");
});

test("tax: supplier tax ID and withholding tax", () => {
  assert.equal(run().byKey("vatId")?.status, "ok"); // "DE 987654321" normalizes to the master value
  assert.equal(run({ inv: { supplierVatId: "DE000000000" } }).byKey("vatId")?.status, "error");
  // TC18: missing on the invoice -> error, with or without the supplier master.
  assert.equal(run({ inv: { supplierVatId: null } }).byKey("vatId")?.status, "error");
  assert.equal(run({ inv: { supplierVatId: "" }, m: { supplier: { ok: false, error: "404" } } }).byKey("vatId")?.status, "error");
  const whtNotSubject = run({ inv: { taxLines: [{ taxType: "WHT", rate: 2, baseAmount: 1250, taxAmount: 25 }] } });
  assert.equal(whtNotSubject.byKey("wht")?.status, "warn");
  const subject = run({ m: { supplier: { ok: true, value: supplier({ withholdingTax: [{ type: "J1", code: "10", subject: true }] }) } } });
  assert.equal(subject.byKey("wht")?.status, "ok");
  assert.match(subject.byKey("wht")!.message, /J1\/10/);
});
