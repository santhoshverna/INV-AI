import { test } from "node:test";
import assert from "node:assert/strict";
import cds from "@sap/cds";
import { blockingIssues, buildChecks, emptyMaster } from "../../srv/checks.js";
import { postInvoiceViaZfi } from "../../srv/sap-invoice-post.js";
import { context, invoice, items, master, poItem, NO_DOCS, OPTS } from "./fixtures.js";

/**
 * Test cases from the UAT list: every mismatch that used to be a warning (or
 * was not checked) is now an error, and errors stop the invoice at
 * validation (blockingIssues -> approve guard) and again before posting.
 */

const run = (opts: {
  ctx?: Parameters<typeof context>[0];
  inv?: Parameters<typeof invoice>[0];
  lines?: ReturnType<typeof items>;
  m?: Parameters<typeof master>[0] | "empty";
} = {}) => {
  const ctx = context(opts.ctx);
  buildChecks(ctx, invoice(opts.inv), opts.lines ?? items(), opts.m === "empty" ? emptyMaster() : master(opts.m), NO_DOCS, OPTS);
  return { ctx, byKey: (k: string) => ctx.checks.find((c) => c.key === k), blocking: blockingIssues(ctx) };
};

test("clean invoice: nothing blocks", () => {
  assert.deepEqual(run().blocking, []);
});

test("TC08: net + tax != gross is an error and blocks", () => {
  const r = run({ inv: { grossAmount: 1600 } });
  assert.equal(r.byKey("amounts")?.status, "error");
  assert.match(r.byKey("amounts")!.message, /difference 112.50/);
  assert.ok(r.blocking.some((b) => b.startsWith("Net + tax = gross")));
  // Checked on the document alone, so also without SAP.
  const offline = run({ ctx: { available: false, error: "down", purchaseOrder: null, poItems: [] }, inv: { grossAmount: 1600 }, m: "empty" });
  assert.equal(offline.byKey("amounts")?.status, "error");
  // ...while "SAP unavailable" by itself does not block approval.
  const down = run({ ctx: { available: false, error: "down", purchaseOrder: null, poItems: [] }, m: "empty" });
  assert.deepEqual(down.blocking, []);
  assert.equal(blockingIssues(down.ctx, { includeSystem: true }).length, 1);
});

test("point 4 / TC09: qty above GR qty blocks", () => {
  const gr = [{ MaterialDocument: "5000000001", MaterialDocumentYear: "2026", MaterialDocumentItem: "1", qty: 10 }];
  const ctx = { poItems: [poItem({ grBased: true, receivedQty: 10, openQty: 10, goodsReceipts: gr }), context().poItems[1]] };
  const lines = items();
  lines[0].quantity = 15;
  lines[0].amount = 675;
  const r = run({ ctx, lines, inv: { netAmount: 800, taxAmount: 152, grossAmount: 952 } });
  assert.equal(r.ctx.lines[0].status, "error");
  assert.match(r.ctx.lines[0].message, /exceeds the open-to-invoice qty 10.000 H by 5.000 \(goods-received 10.000\)/);
  assert.ok(r.blocking.some((b) => b.startsWith("Line 1:")));
});

test("point 5: invoice net above the PO value is an error with the difference", () => {
  // Like the UAT case (PO 2,250 vs invoice 2,500): PO value 1,250, invoice net 250 more.
  const lines = items();
  lines[0].amount = 1375; // PO: 25 x 45 = 1,125
  const r = run({ lines, inv: { netAmount: 1500, taxAmount: 285, grossAmount: 1785 } });
  assert.equal(r.byKey("netAmount")?.status, "error");
  assert.match(r.byKey("netAmount")!.message, /differs from the PO value 1250.00 by 250.00/);
});

test("TC10: unit price above the PO price blocks", () => {
  const lines = items();
  lines[0].unitPrice = 55;
  lines[0].amount = 1375;
  const r = run({ lines, inv: { netAmount: 1500, taxAmount: 285, grossAmount: 1785 } });
  assert.equal(r.ctx.lines[0].status, "error");
  assert.ok(r.blocking.some((b) => /exceeds the PO price 45.00 by 10.00/.test(b)));
});

test("TC12: supplier mismatch blocks", () => {
  const r = run({ inv: { supplierName: "Initech Trading Ltd" } });
  assert.equal(r.byKey("vendor")?.status, "error");
  assert.match(r.byKey("vendor")!.message, /Supplier mismatch/);
});

test("TC18: missing supplier tax ID blocks", () => {
  const r = run({ inv: { supplierVatId: null } });
  assert.equal(r.byKey("vatId")?.status, "error");
  assert.ok(r.blocking.some((b) => b.startsWith("Supplier tax ID")));
});

test("TC15: line on a deleted PO item, or one whose GR was cancelled, blocks", () => {
  const deleted = run({ ctx: { poItems: [context().poItems[0], { ...context().poItems[1], deleted: true }] } });
  assert.equal(deleted.ctx.lines[1].status, "error");
  assert.match(deleted.ctx.lines[1].message, /deleted/);

  // GR expected (WEPOS) but the only receipt was cancelled: received 0.
  const noGr = run({ ctx: { poItems: [context().poItems[0], { ...context().poItems[1], grExpected: true, receivedQty: 0, openQty: 0 }] } });
  assert.equal(noGr.ctx.lines[1].status, "error");
  assert.match(noGr.ctx.lines[1].message, /no goods receipt/);
  assert.ok(noGr.blocking.some((b) => b.startsWith("Line 2:")));
});

test("TC15: two lines on the one received PO item - their sum is checked", () => {
  // PO 8300049552-style: item 10 deleted (S/4 no longer returns it), only item 20 received (1 unit).
  const ctx = { poItems: [{ ...context().poItems[1], grExpected: true, receivedQty: 1, openQty: 1 }] };
  const lines = items().map((i) => ({ ...i, poItem: "20", quantity: 1, unitPrice: 125, amount: 125 }));
  const r = run({ ctx, lines, inv: { netAmount: 250, taxAmount: 47.5, grossAmount: 297.5 } });
  assert.deepEqual(r.ctx.lines.map((l) => l.status), ["error", "error"]);
  assert.match(r.ctx.lines[0].message, /Lines 1, 2 together invoice 2.000 on PO item 20, more than its open-to-invoice qty 1.000/);

  // Line pointing at the deleted item: not found -> error naming it.
  const gone = items();
  gone[0].poItem = "10";
  const r2 = run({ ctx: { poItems: [context().poItems[1]] }, lines: gone });
  assert.equal(r2.ctx.lines[0].status, "error");
  assert.match(r2.ctx.lines[0].message, /PO item 10 does not exist or is deleted/);
});

test("unmatched invoice line is an error", () => {
  const ctx = { poItems: [context().poItems[0]] };
  const r = run({ ctx, inv: { netAmount: 1250 } });
  assert.equal(r.ctx.lines[1].status, "error");
  assert.equal(r.byKey("poItems")?.status, "error");
});

// --- TC14: freight ---------------------------------------------------------

const freightCtx = () => ({ poItems: [poItem({ deliveryCosts: 100 }), context().poItems[1]] });

test("TC14: freight line is taxed with the PO item's tax code", () => {
  const lines = [...items(), { ID: "i3", lineNo: 3, description: "Freight charges", quantity: 1, unitPrice: 100, amount: 100, poItem: null, unit: "" }];
  // net 1250 + freight 100 = 1350; tax 19% on all of it = 256.50
  const r = run({ ctx: freightCtx(), lines, inv: { netAmount: 1350, taxAmount: 256.5, grossAmount: 1606.5, taxLines: [] } });
  assert.equal(r.ctx.lines[2].deliveryCost, true);
  assert.equal(r.ctx.lines[2].poItem, null);
  assert.equal(r.byKey("deliveryCosts")?.status, "ok");
  assert.equal(r.byKey("netAmount")?.status, "ok");
  assert.equal(r.byKey("taxAmount")?.status, "ok");
  assert.match(r.byKey("taxAmount")!.message, /incl. 19.00 tax on delivery costs 100.00/);
  assert.deepEqual(r.blocking, []);

  // Tax only on the goods (freight tax missing) -> tax mismatch error.
  const noFreightTax = run({ ctx: freightCtx(), lines, inv: { netAmount: 1350, taxAmount: 237.5, grossAmount: 1587.5, taxLines: [] } });
  assert.equal(noFreightTax.byKey("taxAmount")?.status, "error");
});

test("TC14: freight folded into the net (no own line) is recognised", () => {
  const r = run({ ctx: freightCtx(), inv: { netAmount: 1350, taxAmount: 256.5, grossAmount: 1606.5, taxLines: [] } });
  assert.equal(r.ctx.deliveryCosts?.invoiced, 100);
  assert.equal(r.byKey("taxAmount")?.status, "ok");
  assert.match(r.byKey("deliveryCosts")!.message, /included in the net amount/);
});

test("TC14: freight on the invoice without planned delivery costs on the PO blocks", () => {
  const lines = [...items(), { ID: "i3", lineNo: 3, description: "Transport", quantity: 1, unitPrice: 100, amount: 100, poItem: null, unit: "" }];
  const r = run({ lines, inv: { netAmount: 1350, taxAmount: 256.5, grossAmount: 1606.5, taxLines: [] } });
  assert.equal(r.byKey("deliveryCosts")?.status, "error");
});

// --- Posting payload -------------------------------------------------------

test("posting: GR reference is always sent; freight is refused, not dropped", async (t) => {
  let sent: any;
  t.mock.method(cds.connect, "to", async () => ({
    send: async (req: { data: unknown }) => {
      sent = req.data;
      return { d: { MSGS: { results: [{ Type: "S", Message: "Document no. 5105600123 created" }] } } };
    },
  }));
  const gr = [{ MaterialDocument: "5000000001", MaterialDocumentYear: "2026", MaterialDocumentItem: "1", qty: 25 }];
  const ctx = context({ poItems: [poItem({ grExpected: true, receivedQty: 25, goodsReceipts: gr }), context().poItems[1]] });
  const lines = items().map((i) => ({ ...i, poItem: i.lineNo === 1 ? "10" : "20" }));
  ctx.lines = [];
  await postInvoiceViaZfi(invoice(), lines, ctx, { name: "", content: null });
  // Not GR-based IV, but a valid receipt exists: referenced explicitly so the
  // backend cannot fall back to a cancelled 101 movement.
  assert.equal(sent.ITEM[0].RefDoc, "5000000001");

  ctx.deliveryCosts = { planned: 100, invoiced: 100, taxCode: "V1" };
  await assert.rejects(postInvoiceViaZfi(invoice(), lines, ctx, { name: "", content: null }), /delivery costs \(freight\) of 100.00/);

  ctx.deliveryCosts = null;
  const del = context({ poItems: [context().poItems[0], { ...context().poItems[1], deleted: true }] });
  await assert.rejects(postInvoiceViaZfi(invoice(), lines, del, { name: "", content: null }), /PO item 20 is deleted/);
});
