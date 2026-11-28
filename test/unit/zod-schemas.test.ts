import { test } from "node:test";
import assert from "node:assert/strict";
import { parseStored, StoredConfidence, StoredFieldList, StoredSnippets } from "../../srv/stored-json.js";
import {
  parseSapRow, parseSapRows, SapDataError, SapMaterialDocumentItem, SapPurchaseOrder, SapPurchaseOrderItem,
  SapSupplierInvoice, sapTaxCodeSchema,
} from "../../srv/sap-schemas.js";

// ---------------------------------------------------------------------------
// Stored JSON columns
// ---------------------------------------------------------------------------

test("stored confidence: valid map passes through", () => {
  assert.deepEqual(parseStored("c", StoredConfidence, '{"invoiceNumber":0.95,"currency":1}', {}), { invoiceNumber: 0.95, currency: 1 });
});

test("stored confidence: drops only the invalid entries, keeps the locks of the rest", () => {
  const out = parseStored("c", StoredConfidence, '{"invoiceNumber":0.97,"currency":"high","netAmount":7,"poNumber":null}', {});
  assert.deepEqual(out, { invoiceNumber: 0.97 });
});

test("stored confidence: empty, invalid JSON or wrong shape -> fallback", () => {
  assert.deepEqual(parseStored("c", StoredConfidence, null, {}), {});
  assert.deepEqual(parseStored("c", StoredConfidence, "", {}), {});
  assert.deepEqual(parseStored("c", StoredConfidence, "{not json", {}), {});
  assert.deepEqual(parseStored("c", StoredConfidence, "[0.9, 0.8]", {}), {});
});

test("stored snippets and corrected fields", () => {
  assert.deepEqual(parseStored("s", StoredSnippets, '{"a":"Invoice No 1","b":5}', {}), { a: "Invoice No 1" });
  assert.deepEqual(parseStored("f", StoredFieldList, '["invoiceNumber", 3, "", "currency"]', []), ["invoiceNumber", "currency"]);
  assert.deepEqual(parseStored("f", StoredFieldList, '{"a":1}', []), []);
});

// ---------------------------------------------------------------------------
// SAP rows
// ---------------------------------------------------------------------------

test("PO item: V2 string decimals become numbers, missing text becomes empty", () => {
  const [item] = parseSapRows("A_PurchaseOrderItem", SapPurchaseOrderItem, [{
    PurchaseOrderItem: "00010", OrderQuantity: "5.000", NetPriceAmount: "12.50", NetPriceQuantity: "1",
    InvoiceIsGoodsReceiptBased: true, Plant: null,
  }]);
  assert.equal(item.PurchaseOrderItem, "00010");
  assert.equal(item.OrderQuantity, 5);
  assert.equal(item.NetPriceAmount, 12.5);
  assert.equal(item.InvoiceIsGoodsReceiptBased, true);
  assert.equal(item.Plant, "");
  assert.equal(item.Material, "");
  assert.equal(item.TaxCode, "");
});

test("PO item: empty numbers stay null (not 0)", () => {
  const [item] = parseSapRows("A_PurchaseOrderItem", SapPurchaseOrderItem, [{ PurchaseOrderItem: "10", OrderQuantity: "", NetPriceAmount: null }]);
  assert.equal(item.OrderQuantity, null);
  assert.equal(item.NetPriceAmount, null);
});

test("PO item without its item number is rejected with entity, row and field", () => {
  assert.throws(
    () => parseSapRows("A_PurchaseOrderItem", SapPurchaseOrderItem, [{ PurchaseOrderItem: "10" }, { OrderQuantity: "1" }]),
    (e: unknown) => e instanceof SapDataError && /A_PurchaseOrderItem row 2: PurchaseOrderItem is missing/.test(e.message),
  );
});

test("non-numeric quantity is rejected instead of silently becoming 0", () => {
  assert.throws(
    () => parseSapRows("A_MaterialDocumentItem", SapMaterialDocumentItem, [{
      MaterialDocument: "5000000001", MaterialDocumentYear: "2026", MaterialDocumentItem: "1", PurchaseOrderItem: "10",
      QuantityInEntryUnit: "five",
    }]),
    /QuantityInEntryUnit is not a number/,
  );
});

test("numeric keys are accepted as strings; ABAP flags map to booleans", () => {
  const [inv] = parseSapRows("A_SupplierInvoice", SapSupplierInvoice, [{
    SupplierInvoice: 5105600123, FiscalYear: 2026, IsReversed: "X", IsReversal: "", SupplierInvoiceIsCreditMemo: "X",
  }]);
  assert.equal(inv.SupplierInvoice, "5105600123");
  assert.equal(inv.FiscalYear, "2026");
  assert.equal(inv.IsReversed, true);
  assert.equal(inv.IsReversal, false);
  assert.equal(inv.SupplierInvoiceIsCreditMemo, true);
});

test("single row: null stays null, a row without key is rejected", () => {
  assert.equal(parseSapRow("A_PurchaseOrder", SapPurchaseOrder, null), null);
  assert.equal(parseSapRow("A_PurchaseOrder", SapPurchaseOrder, { PurchaseOrder: "4500000001" })?.Supplier, "");
  assert.throws(() => parseSapRow("A_PurchaseOrder", SapPurchaseOrder, { Supplier: "1000" }), /A_PurchaseOrder: PurchaseOrder is missing/);
});

test("a response that is not a list is rejected", () => {
  assert.throws(() => parseSapRows("A_PurchaseOrderItem", SapPurchaseOrderItem, { error: "x" }), /expected a list of rows, got object/);
});

test("tax codes use the configured field names", () => {
  const schema = sapTaxCodeSchema({ country: "Land", taxCode: "Mwskz", rate: "Satz", taxType: "Art", description: "Text" });
  const [code] = parseSapRows("TaxCodeSet", schema, [{ Mwskz: "V1", Land: "DE", Satz: "19.000", Art: "VAT", Text: null }]);
  assert.deepEqual(code, { taxCode: "V1", country: "DE", rate: 19, taxType: "VAT", description: "" });
  assert.throws(() => parseSapRows("TaxCodeSet", schema, [{ Land: "DE", Satz: "19" }]), /Mwskz is missing/);
});
