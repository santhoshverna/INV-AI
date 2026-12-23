import { test } from "node:test";
import assert from "node:assert/strict";
import cds from "@sap/cds";
import { buildChecks } from "../../srv/checks.js";
import { splitDuplicates } from "../../srv/sap-lookup.js";
import { postInvoiceViaZfi } from "../../srv/sap-invoice-post.js";
import { context, invoice, items, master, NO_DOCS, OPTS } from "./fixtures.js";

// PO 8300049533-style: ZA tax code V2 "Input VAT Zero Rate" on every item.
const zeroRated = () => master({
  taxCodes: { ok: true, value: {
    codes: { V2: { country: "ZA", taxCode: "V2", taxProcedure: "TAXZA", rate: 0, taxType: "", description: "Input VAT Zero Rate" } },
    items: [{ poItem: "10", taxCode: "V2" }, { poItem: "20", taxCode: "V2" }],
  } },
});
const zeroCtx = () => context({
  poItems: context().poItems.map((p) => ({ ...p, TaxCode: "V2" })),
});

function run(inv: Parameters<typeof invoice>[0]) {
  const ctx = zeroCtx();
  buildChecks(ctx, invoice(inv), items(), zeroRated(), NO_DOCS, OPTS);
  return { ctx, tax: ctx.checks.find((c) => c.key === "taxAmount") };
}

test("zero-rated PO: gross/net difference is not treated as tax", () => {
  // Lines total 1250 (net); document says gross 1500 and prints no tax.
  const { ctx, tax } = run({ netAmount: 1250, taxAmount: null, grossAmount: 1500, taxLines: [] });
  assert.deepEqual(ctx.zeroRatedTaxCodes, ["V2"]);
  // Point 1 + TC08: no tax is calculated (S/4 value 0, not 250), and the
  // difference is an error that stops the invoice at validation.
  assert.equal(tax?.status, "error");
  assert.equal(tax?.sapValue, "0.00");
  assert.match(tax!.message, /V2 is 0% - no tax may be charged, and none is calculated.*gross\/net difference of 250.00 is not tax.*gross = net 1250.00/);
});

test("zero-rated PO: printed tax is ignored, no tax is ok", () => {
  assert.match(run({ netAmount: 1250, taxAmount: 250, grossAmount: 1500, taxLines: [] }).tax!.message, /invoice's tax of 250.00 is not tax/);
  const clean = run({ netAmount: 1250, taxAmount: 0, grossAmount: 1250, taxLines: [] });
  assert.equal(clean.tax?.status, "ok");
  assert.match(clean.tax!.message, /No tax: PO tax code V2 is 0%/);
});

test("taxed PO is unchanged: not zero-rated", () => {
  const ctx = context();
  buildChecks(ctx, invoice(), items(), master(), NO_DOCS, OPTS);
  assert.equal(ctx.zeroRatedTaxCodes, null);
  assert.equal(ctx.checks.find((c) => c.key === "taxAmount")?.status, "ok");
});

test("duplicates: same reference counts only for the same vendor", () => {
  const row = (SupplierInvoice: string, InvoicingParty: string, IsReversed = false) => ({
    SupplierInvoice, FiscalYear: "2026", DocumentDate: "2026-11-01", InvoiceGrossAmount: 10, DocumentCurrency: "ZAR",
    SupplierInvoiceStatus: "5", IsReversed, IsReversal: false, InvoicingParty,
  });
  const rows = [row("5100848703", "100544"), row("5100848734", "101185"), row("5100848999", "0000100544", true)];
  const a = splitDuplicates(rows, "100544");
  assert.deepEqual(a.duplicates.map((d) => d.SupplierInvoice), ["5100848703"]);
  assert.deepEqual(a.sameReferenceOtherVendors.map((d) => d.InvoicingParty), ["101185"]);
  const b = splitDuplicates(rows, "0000102514"); // new vendor: nothing blocks
  assert.equal(b.duplicates.length, 0);
  assert.equal(b.sameReferenceOtherVendors.length, 2);
  assert.equal(splitDuplicates(rows, "").duplicates.length, 2); // vendor unknown: reference only
});

test("ZFI posting: zero-rated PO posts gross = net", async (t) => {
  let sent: any;
  t.mock.method(cds.connect, "to", async () => ({
    send: async (req: { data: unknown }) => {
      sent = req.data;
      return { d: { MSGS: { results: [{ Type: "S", Message: "Document no. 5105600123 created" }] } } };
    },
  }));
  const lines = items().map((i) => ({ ...i, poItem: i.lineNo === 1 ? "10" : "20" }));
  const ctx = zeroCtx();
  ctx.zeroRatedTaxCodes = ["V2"];
  const res = await postInvoiceViaZfi(invoice({ grossAmount: 1500 }), lines, ctx, { name: "", content: null });
  assert.equal(res.ok, true);
  assert.equal(sent.GrossAmount, "1250.00");
  assert.deepEqual(sent.ITEM.map((i: any) => i.TaxCode), ["V2", "V2"]);

  ctx.zeroRatedTaxCodes = null; // taxed PO: document gross as before
  await postInvoiceViaZfi(invoice({ grossAmount: 1487.5 }), lines, { ...ctx, poItems: context().poItems }, { name: "", content: null });
  assert.equal(sent.GrossAmount, "1487.50");
});
