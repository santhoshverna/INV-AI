import { z } from "zod";

/**
 * Shapes of the S/4 OData V2 rows the app reads (PO, goods receipts, supplier
 * invoices, business partner, G/L, cost center, tax codes).
 *
 * The remote services are consumed untyped, so without this every field was
 * read as `any` and coerced on the spot: a missing PO item number quietly
 * became "" (and matched nothing), a non-numeric quantity quietly became 0.
 * Validating at the boundary turns that into one clear error naming the
 * entity, row and field. Callers already degrade on errors (SAP data
 * "unavailable" / master data "not available"), so a bad response now shows
 * up as a readable message instead of wrong check results.
 *
 * Only fields that identify a row are required; everything else stays
 * lenient (null / "" become "" or null) because S/4 legitimately leaves
 * many fields empty. Unknown extra fields are ignored.
 */

const blank = (v: unknown) => v === null || v === undefined || v === "";

/** Optional text: null / missing -> "". Numbers (e.g. NUMC keys) -> string. */
const text = z.preprocess((v) => (blank(v) ? "" : typeof v === "object" ? v : String(v)), z.string());

/** Identifying field: must be present and non-empty. */
const key = z.preprocess((v) => (blank(v) ? undefined : typeof v === "object" ? v : String(v)), z.string({ error: "is missing" }).min(1, "is empty"));

/** Optional number: null / missing / "" -> null; anything else must be numeric (V2 decimals arrive as strings). */
const amount = z.preprocess(
  (v) => (blank(v) ? null : typeof v === "string" ? Number(v.trim()) : v),
  z.number({ error: "is not a number" }).refine(Number.isFinite, "is not a number").nullable(),
);

/** ABAP-style flag: true / "X" / "true" -> true, anything else -> false. */
const flag = z.preprocess((v) => v === true || v === "X" || v === "true", z.boolean());

// --- Purchase order (ZAPI_PURCHASEORDER_PROCESS_SRV) ----------------------

export const SapPurchaseOrder = z.object({
  PurchaseOrder: key,
  Supplier: text,
  InvoicingParty: text,
  CompanyCode: text,
  DocumentCurrency: text,
  PaymentTerms: text,
  PurchaseOrderDate: text,
  PurchasingProcessingStatus: text,
});

export const SapPurchaseOrderItem = z.object({
  PurchaseOrder: text, // not selected by every query
  PurchaseOrderItem: key,
  PurchaseOrderItemText: text,
  Material: text,
  OrderQuantity: amount,
  PurchaseOrderQuantityUnit: text,
  NetPriceAmount: amount,
  NetPriceQuantity: amount,
  TaxCode: text,
  Plant: text,
  InvoiceIsGoodsReceiptBased: flag,
  /** "L" = item deleted, "S" = blocked; "" = active. */
  PurchasingDocumentDeletionCode: text,
  /** WEPOS: a goods receipt is expected, so only received quantity can be invoiced. */
  GoodsReceiptIsExpected: flag,
});

/** PO pricing condition; ConditionCategory "B" = (planned) delivery costs such as freight. */
export const SapPurOrdPricingElement = z.object({
  PurchaseOrderItem: key,
  ConditionType: text,
  ConditionCategory: text,
  ConditionAmount: amount,
  ConditionInactiveReason: text,
});

/** Item rows of openPurchaseOrders(), which are matched to their header. */
export const SapPurchaseOrderItemOfPo = SapPurchaseOrderItem.extend({ PurchaseOrder: key, PurchaseOrderItem: text });

export const SapPoAccountAssignment = z.object({
  PurchaseOrderItem: key,
  AccountAssignmentNumber: text,
  GLAccount: text,
  CostCenter: text,
});

// --- Goods receipts (ZAPI_MATERIAL_DOCUMENT_SRV) --------------------------

export const SapMaterialDocumentItem = z.object({
  MaterialDocument: key,
  MaterialDocumentYear: key,
  MaterialDocumentItem: key,
  PurchaseOrderItem: key,
  GoodsMovementType: text,
  QuantityInEntryUnit: amount,
  GoodsMovementIsCancelled: flag,
});

// --- Supplier invoices (ZAPI_SUPPLIERINVOICE_PROCESS_SRV) -----------------

export const SapInvoicePoRef = z.object({
  SupplierInvoice: key,
  FiscalYear: key,
  PurchaseOrderItem: key,
  QuantityInPurchaseOrderUnit: amount,
});

export const SapSupplierInvoice = z.object({
  SupplierInvoice: key,
  FiscalYear: key,
  DocumentDate: text,
  InvoiceGrossAmount: amount,
  DocumentCurrency: text,
  SupplierInvoiceStatus: text,
  IsReversed: flag,
  IsReversal: flag,
  SupplierInvoiceIsCreditMemo: flag,
  // Vendor the invoice was posted for ("" when not selected).
  InvoicingParty: text,
  CompanyCode: text,
});

// --- Business partner (API_BUSINESS_PARTNER) ------------------------------

export const SapSupplier = z.object({
  Supplier: key,
  SupplierName: text,
  PostingIsBlocked: flag,
  DeletionIndicator: flag,
  TaxNumber1: text,
  VATRegistration: text,
});

export const SapSupplierCompany = z.object({
  CompanyCode: key,
  PaymentTerms: text,
  PaymentBlockingReason: text,
  SupplierIsBlockedForPosting: flag,
});

export const SapSupplierWithholdingTax = z.object({
  WithholdingTaxType: key,
  WithholdingTaxCode: text,
  IsWithholdingTaxSubject: flag,
});

export const SapBpTaxNumber = z.object({
  BusinessPartner: text, // not selected by every query
  BPTaxType: text,
  BPTaxNumber: text,
});

/** Tax-number search hits, which are looked up by BusinessPartner. */
export const SapBpTaxNumberHit = SapBpTaxNumber.extend({ BusinessPartner: key });

// --- G/L accounts and cost centers ----------------------------------------

/** A_GLAccountInChartOfAccounts (the only G/L entity set this S/4 release offers - no company-code level). */
export const SapGlAccount = z.object({
  ChartOfAccounts: text,
  GLAccount: key,
  AccountIsBlockedForPosting: flag,
  AccountIsMarkedForDeletion: flag,
});

export const SapCostCenter = z.object({
  ControllingArea: text,
  CostCenter: key,
  ValidityStartDate: text,
  ValidityEndDate: text,
  IsBlkdForPrimaryCostsPosting: flag,
});

/** A_CostCenterText - names live here, not on A_CostCenter. */
export const SapCostCenterText = z.object({
  ControllingArea: text,
  CostCenter: key,
  CostCenterName: text,
});

/** OData V2 date ("/Date(1293840000000)/" or ISO) -> "yyyy-mm-dd"; "" when empty or unreadable. */
export function sapDate(v: string): string {
  const ms = /\/Date\((-?\d+)/.exec(v)?.[1];
  if (ms) return new Date(Number(ms)).toISOString().slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : "";
}

// --- Tax codes (ZFI_ODATA_INVOICE_POST_SRV/TAX_CODE_HELPSet) ---------------

/**
 * Tax code of one PO item, as the custom S/4 service returns it
 * (`TAX_CODE_HELPSet?$filter=PoNumber eq '...'`). The service has no rate
 * field, so the rate is read from the description where it is unambiguous
 * (see taxRateFromDescription). The ABAP field is spelled "Descripition";
 * "Description" is accepted too in case that gets fixed.
 */
export const SapTaxCodeHelp = z
  .object({
    PoNumber: key,
    PoItem: key,
    TaxCode: text,
    Country: text,
    TaxProcedure: text,
    Descripition: text,
    Description: text,
  })
  .transform((r) => {
    const description = r.Descripition || r.Description;
    return {
      poNumber: r.PoNumber,
      poItem: r.PoItem.replace(/^0+(?=\d)/, ""),
      taxCode: r.TaxCode,
      country: r.Country,
      taxProcedure: r.TaxProcedure,
      description,
      rate: taxRateFromDescription(description),
      taxType: taxTypeFromDescription(description),
    };
  });

/**
 * Rate (%) stated in a tax-code description, or null when it isn't clear:
 * "Input VAT Zero Rate" / "exempt" / "nil" -> 0, "Input tax 19%" -> 19,
 * "CGST 9% + SGST 9%" -> 18 (Indian split codes add up). Anything else -> null,
 * and the tax-amount check is skipped rather than guessed.
 */
export function taxRateFromDescription(description: string): number | null {
  const d = description.toUpperCase();
  const pcts = [...d.matchAll(/(\d+(?:[.,]\d+)?)\s*%/g)].map((m) => Number(m[1].replace(",", ".")));
  if (pcts.length) return /CGST|SGST|UTGST/.test(d) ? pcts.reduce((s, p) => s + p, 0) : pcts[0];
  if (/\bZERO\b|\bEXEMPT|\bNIL\b|\bNON[- ]?TAXABLE|\bOUT OF SCOPE/.test(d)) return 0;
  return null;
}

/** "IGST" | "CGST+SGST" (used by the inter- vs intra-state check) | "" when the description doesn't say. */
export function taxTypeFromDescription(description: string): string {
  const d = description.toUpperCase();
  if (/\bIGST/.test(d)) return "IGST";
  if (/\bCGST|\bSGST|\bUTGST/.test(d)) return "CGST+SGST";
  return "";
}

// --- Parsing ----------------------------------------------------------------

/** A response from S/4 that doesn't have the expected shape. */
export class SapDataError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SapDataError";
  }
}

const describe = (error: z.ZodError): string =>
  error.issues.map((i) => `${i.path.join(".") || "row"} ${i.message}`).join("; ");

/** Validates a list of rows; throws SapDataError naming the entity, row number and field. */
export function parseSapRows<S extends z.ZodType>(entity: string, schema: S, rows: unknown): Array<z.output<S>> {
  if (!Array.isArray(rows)) throw new SapDataError(`SAP ${entity}: expected a list of rows, got ${rows === null ? "null" : typeof rows}`);
  return rows.map((row, i) => {
    const res = schema.safeParse(row);
    if (!res.success) throw new SapDataError(`SAP ${entity} row ${i + 1}: ${describe(res.error)}`);
    return res.data;
  });
}

/** Validates a single optional row (SELECT.one); null / undefined stay null. */
export function parseSapRow<S extends z.ZodType>(entity: string, schema: S, row: unknown): z.output<S> | null {
  if (row === null || row === undefined) return null;
  const res = schema.safeParse(row);
  if (!res.success) throw new SapDataError(`SAP ${entity}: ${describe(res.error)}`);
  return res.data;
}
