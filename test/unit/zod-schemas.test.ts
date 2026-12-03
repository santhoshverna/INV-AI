import { test } from "node:test";
import assert from "node:assert/strict";
import { parseStored, StoredConfidence, StoredFieldList, StoredSnippets } from "../../srv/stored-json.js";
import {
  parseSapRow, parseSapRows, SapDataError, SapMaterialDocumentItem, SapPurchaseOrder, SapPurchaseOrderItem,
  SapSupplierInvoice, SapTaxCodeHelp, sapDate, taxRateFromDescription, taxTypeFromDescription,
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

test("TAX_CODE_HELPSet rows: PO item unpadded, rate read from the description", () => {
  const [row] = parseSapRows("TAX_CODE_HELPSet", SapTaxCodeHelp, [{
    PoNumber: "8300025011", PoItem: "00001", TaxCode: "V2", Country: "ZA", TaxProcedure: "TAXZA", Descripition: "Input VAT Zero Rate",
  }]);
  assert.deepEqual(row, {
    poNumber: "8300025011", poItem: "1", taxCode: "V2", country: "ZA", taxProcedure: "TAXZA",
    description: "Input VAT Zero Rate", rate: 0, taxType: "",
  });
  const [fixed] = parseSapRows("TAX_CODE_HELPSet", SapTaxCodeHelp, [{ PoNumber: "1", PoItem: "10", TaxCode: "V1", Description: "Input tax 19%" }]);
  assert.equal(fixed.rate, 19);
  assert.throws(() => parseSapRows("TAX_CODE_HELPSet", SapTaxCodeHelp, [{ PoItem: "00001" }]), /PoNumber is missing/);
});

test("tax rate and type from a tax-code description", () => {
  assert.equal(taxRateFromDescription("Input VAT Zero Rate"), 0);
  assert.equal(taxRateFromDescription("Input tax exempt"), 0);
  assert.equal(taxRateFromDescription("Input VAT 15%"), 15);
  assert.equal(taxRateFromDescription("Input VAT 7,5 %"), 7.5);
  assert.equal(taxRateFromDescription("CGST 2.5% + SGST 2.5% (intra-state)"), 5);
  assert.equal(taxRateFromDescription("Input VAT standard"), null);
  assert.equal(taxTypeFromDescription("IGST 18% (inter-state)"), "IGST");
  assert.equal(taxTypeFromDescription("CGST 9% + SGST 9%"), "CGST+SGST");
  assert.equal(taxTypeFromDescription("Input VAT Zero Rate"), "");
});

test("OData V2 dates (cost center validity) become yyyy-mm-dd", () => {
  assert.equal(sapDate("/Date(253402214400000)/"), "9999-12-31");
  assert.equal(sapDate("/Date(1293840000000)/"), "2011-01-01");
  assert.equal(sapDate("2026-12-03T00:00:00"), "2026-12-03");
  assert.equal(sapDate(""), "");
});
