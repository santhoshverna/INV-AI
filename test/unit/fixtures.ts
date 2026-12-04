import type { InvoiceForSap, ItemForSap, SapContext, SapPoItem } from "../../srv/sap-lookup.js";
import type { MasterData } from "../../srv/checks.js";
import type { SupplierMaster } from "../../srv/sap-master.js";

/** A clean PO-based invoice: 2 lines, matching PO, VAT 19% via tax code V1. */
export function poItem(over: Partial<SapPoItem> = {}): SapPoItem {
  return {
    PurchaseOrderItem: "10", text: "Consulting hours", Material: "", OrderQuantity: 25, unit: "H",
    NetPriceAmount: 45, NetPriceQuantity: 1, unitPrice: 45, TaxCode: "V1", Plant: "1000", grBased: false,
    receivedQty: 0, invoicedQty: 0, openQty: 25, goodsReceipts: [], ...over,
  };
}

export function context(over: Partial<SapContext> = {}): SapContext {
  return {
    available: true,
    fetchedAt: "2026-11-17T00:00:00Z",
    poCandidates: ["4500000001"],
    purchaseOrder: {
      PurchaseOrder: "4500000001", Supplier: "100001", InvoicingParty: "", CompanyCode: "1010",
      DocumentCurrency: "EUR", PaymentTerms: "0002", PurchaseOrderDate: "2024-04-01", PurchasingProcessingStatus: "05",
    },
    poItems: [
      poItem(),
      poItem({ PurchaseOrderItem: "20", text: "Travel expenses", OrderQuantity: 1, unit: "EA", NetPriceAmount: 125, unitPrice: 125, openQty: 1 }),
    ],
    duplicates: [],
    duplicateVendor: "100001",
    sameReferenceOtherVendors: [],
    zeroRatedTaxCodes: null,
    checks: [],
    lines: [],
    supplier: null,
    accountAssignments: [],
    masterErrors: [],
    ...over,
  };
}

export function invoice(over: Partial<InvoiceForSap> = {}): InvoiceForSap {
  return {
    ID: "inv-1", fileName: "globex.pdf", invoiceNumber: "GS-2088", invoiceDate: "2024-05-02", currency: "EUR",
    supplierName: "Globex Services GmbH", poNumber: "4500000001", netAmount: 1250, taxAmount: 237.5, grossAmount: 1487.5,
    supplierVatId: "DE 987654321", paymentTerms: "Net 30", taxLines: [{ taxType: "VAT", rate: 19, baseAmount: 1250, taxAmount: 237.5 }],
    ...over,
  };
}

export function items(): ItemForSap[] {
  return [
    { ID: "i1", lineNo: 1, description: "Consulting Hours", quantity: 25, unitPrice: 45, amount: 1125, poItem: null, unit: "H" },
    { ID: "i2", lineNo: 2, description: "Travel Expenses", quantity: 1, unitPrice: 125, amount: 125, poItem: null, unit: "EA" },
  ];
}

export function supplier(over: Partial<SupplierMaster> = {}): SupplierMaster {
  return {
    Supplier: "100001", SupplierName: "Globex Services GmbH", postingBlocked: false, taxNumbers: ["DE987654321"],
    company: { CompanyCode: "1010", PaymentTerms: "0002", paymentBlocked: false, deleted: false },
    withholdingTax: [],
    ...over,
  };
}

export function master(over: Partial<MasterData> = {}): MasterData {
  return {
    supplier: { ok: true, value: supplier() },
    taxCodes: { ok: true, value: {
      codes: { V1: { country: "DE", taxCode: "V1", taxProcedure: "TAXD", rate: 19, taxType: "", description: "Input tax 19%" } },
      items: [{ poItem: "10", taxCode: "V1" }, { poItem: "20", taxCode: "V1" }],
    } },
    accountAssignments: { ok: true, value: [{ PurchaseOrderItem: "10", GLAccount: "61000000", CostCenter: "1010101" }, { PurchaseOrderItem: "20", GLAccount: "61200000", CostCenter: "1010101" }] },
    glValidity: { ok: true, value: { "61000000": "ok", "61200000": "ok" } },
    ccValidity: { ok: true, value: { "1010101": "ok" } },
    ...over,
  };
}

export const OPTS = { priceTolerance: 0.01, taxTolerance: 0.01, today: "2026-11-17" };
export const NO_DOCS = { types: [], timesheetHours: null };
