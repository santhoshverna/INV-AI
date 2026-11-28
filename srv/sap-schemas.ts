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

export const SapGlAccount = z.object({
  GLAccount: key,
  AccountIsBlockedForPosting: flag,
});

export const SapCostCenter = z.object({
  CostCenter: key,
  CostCenterName: text,
  ValidityStartDate: text,
  ValidityEndDate: text,
  IsBlkdForPrimaryCostsPosting: flag,
});

// --- Tax codes (custom ZFI_TAXCODE_SRV, configurable field names) ---------

/** Tax-code row schema for the configured field names (package.json#cds.requires.ZFI_TAXCODE_SRV.fields). */
export function sapTaxCodeSchema(f: { country: string; taxCode: string; rate: string; taxType: string; description: string }) {
  return z
    .object({ [f.taxCode]: key, [f.country]: text, [f.rate]: amount, [f.taxType]: text, [f.description]: text })
    .transform((r) => ({
      taxCode: r[f.taxCode] as string,
      country: r[f.country] as string,
      rate: (r[f.rate] as number | null) ?? 0,
      taxType: r[f.taxType] as string,
      description: r[f.description] as string,
    }));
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
