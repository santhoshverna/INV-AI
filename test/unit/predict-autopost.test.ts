import { test } from "node:test";
import assert from "node:assert/strict";
import { predict, type AiTask, type PredictDeps } from "../../srv/predict.js";
import { autoPostDecision } from "../../srv/autopost.js";
import { buildChecks } from "../../srv/checks.js";
import { context, invoice, items, master, supplier, NO_DOCS, OPTS } from "./fixtures.js";

function deps(over: Partial<PredictDeps> = {}): PredictDeps & { aiCalls: AiTask[][] } {
  const aiCalls: AiTask[][] = [];
  return {
    aiCalls,
    searchSuppliers: async () => ({ ok: true, value: [] }),
    openPurchaseOrders: async () => ({ ok: true, value: [] }),
    listPostingObjects: async () => ({ ok: true, value: { glAccounts: [], costCenters: [] } }),
    history: async () => [],
    aiChoose: async (_ctx, tasks) => {
      aiCalls.push(tasks);
      return tasks.map((t) => ({ taskId: t.id, choiceId: t.options[0]?.id ?? null, confidence: 0.9, reason: "best fit" }));
    },
    ...over,
  };
}

const verifiedCtx = () => {
  const ctx = context({ supplier: supplier(), accountAssignments: [{ PurchaseOrderItem: "10", GLAccount: "0061000000", CostCenter: "1010101" }] });
  buildChecks(ctx, invoice(), items(), master(), NO_DOCS, OPTS);
  return ctx;
};

test("PO known: vendor and PO from the PO, cost objects from account assignment, no AI", async () => {
  const d = deps();
  const r = await predict(invoice(), items(), verifiedCtx(), d);
  assert.equal(r.vendor.value, "100001");
  assert.equal(r.vendor.source, "po");
  assert.equal(r.poNumber.source, "invoice");
  assert.equal(r.lines[0].glAccount.value, "61000000");
  assert.equal(r.lines[0].glAccount.source, "po");
  assert.equal(r.lines[0].itemText.value, "Consulting hours");
  assert.equal(r.aiUsed, false);
  assert.equal(d.aiCalls.length, 0);
});

test("line without account assignment: AI may only pick an offered id; invented ids are dropped", async () => {
  const d = deps({
    listPostingObjects: async () => ({ ok: true, value: { glAccounts: [{ id: "61200000", text: "Travel" }], costCenters: [{ id: "1010101", text: "Sales" }] } }),
    aiChoose: async (_c, tasks) => tasks.map((t) => ({ taskId: t.id, choiceId: t.id.startsWith("gl") ? "61200000" : "INVENTED", confidence: 0.95, reason: "travel" })),
  });
  const r = await predict(invoice(), items(), verifiedCtx(), d);
  const travel = r.lines[1];
  assert.equal(travel.glAccount.value, "61200000");
  assert.equal(travel.glAccount.source, "ai");
  assert.ok(travel.glAccount.confidence <= 0.8, "AI confidence is capped");
  assert.equal(travel.costCenter.value, null, "an id that was not offered must be rejected");
  assert.equal(r.aiUsed, true);
});

test("history beats AI for G/L when this vendor posted a similar line before", async () => {
  const d = deps({
    history: async () => [{ supplierNumber: "100001", supplierName: "Globex", description: "Travel Expenses May", itemText: null, glAccount: "61250000", costCenter: "2020" }],
  });
  const r = await predict(invoice(), items(), verifiedCtx(), d);
  assert.equal(r.lines[1].glAccount.value, "61250000");
  assert.equal(r.lines[1].glAccount.source, "history");
});

test("no PO: vendor by tax number, PO by amount match", async () => {
  const d = deps({
    searchSuppliers: async () => ({ ok: true, value: [{ Supplier: "100001", SupplierName: "Globex Services GmbH", matchedBy: "taxNumber" }] }),
    openPurchaseOrders: async () => ({ ok: true, value: [
      { PurchaseOrder: "4500000009", PurchaseOrderDate: "2024-01-01", netValue: 9000, itemTexts: ["Laptops"] },
      { PurchaseOrder: "4500000001", PurchaseOrderDate: "2024-04-01", netValue: 1250, itemTexts: ["Consulting hours", "Travel expenses"] },
    ] }),
  });
  const r = await predict(invoice({ poNumber: null }), items(), null, d);
  assert.equal(r.vendor.value, "100001");
  assert.equal(r.vendor.source, "master");
  assert.equal(r.poNumber.value, "4500000001");
  assert.equal(r.poNumber.source, "master");
  assert.equal(d.aiCalls.length, 0);
});

test("ambiguous supplier names go to AI with the candidate list", async () => {
  const d = deps({
    searchSuppliers: async () => ({ ok: true, value: [
      { Supplier: "1", SupplierName: "Globex Services GmbH Berlin", matchedBy: "name" },
      { Supplier: "2", SupplierName: "Globex Services GmbH Munich", matchedBy: "name" },
    ] }),
  });
  const r = await predict(invoice({ poNumber: null, supplierVatId: null }), items(), null, d);
  assert.equal(r.vendor.source, "ai");
  assert.equal(d.aiCalls[0][0].options.length, 2);
});

test("SAP unavailable: falls back to posting history, never throws", async () => {
  const d = deps({
    searchSuppliers: async () => ({ ok: false, error: "destination missing" }),
    history: async () => [{ supplierNumber: "100001", supplierName: "Globex Services GmbH", description: null, itemText: null, glAccount: null, costCenter: null }],
  });
  const r = await predict(invoice({ poNumber: null }), items(), null, d);
  assert.equal(r.vendor.value, "100001");
  assert.equal(r.vendor.source, "history");
  assert.ok(r.notes.some((n) => /destination missing/.test(n)));
});

test("manual values are kept on re-run", async () => {
  const r = await predict(invoice(), items(), verifiedCtx(), deps(), {
    supplierNumber: "777", supplierNumberSource: "manual",
    items: [{ ID: "i1", glAccount: "99999", predictionSource: "manual" }],
  });
  assert.equal(r.vendor.value, "777");
  assert.equal(r.lines[0].glAccount.value, "99999");
  assert.equal(r.lines[0].glAccount.source, "manual");
});

test("auto-post: green invoice under the limit is eligible", () => {
  const ctx = verifiedCtx();
  const d = autoPostDecision({ autoPostEnabled: true, autoPostMaxAmount: 5000 }, { grossAmount: 1487.5, workflowStatus: "pendingVerification" }, ctx);
  assert.deepEqual(d.reasons, []);
  assert.equal(d.eligible, true);
});

test("auto-post: disabled, over limit, failing check, SAP down each block it with a reason", () => {
  const ctx = verifiedCtx();
  const inv = { grossAmount: 1487.5, workflowStatus: "pendingVerification" };
  assert.match(autoPostDecision({ autoPostEnabled: false, autoPostMaxAmount: 5000 }, inv, ctx).reasons.join(), /switched off/);
  assert.match(autoPostDecision({ autoPostEnabled: true, autoPostMaxAmount: 1000 }, inv, ctx).reasons.join(), /exceeds the auto-post limit/);
  const bad = context();
  buildChecks(bad, invoice({ taxAmount: 10 }), items(), master(), NO_DOCS, OPTS);
  assert.match(autoPostDecision({ autoPostEnabled: true, autoPostMaxAmount: 5000 }, inv, bad).reasons.join(), /Tax amount \(error\)/);
  const down = context({ available: false, error: "timeout", purchaseOrder: null, poItems: [] });
  buildChecks(down, invoice(), items(), master(), NO_DOCS, OPTS);
  const r = autoPostDecision({ autoPostEnabled: true, autoPostMaxAmount: 5000 }, inv, down);
  assert.equal(r.eligible, false);
  assert.match(r.reasons.join(), /SAP unavailable: timeout/);
});
