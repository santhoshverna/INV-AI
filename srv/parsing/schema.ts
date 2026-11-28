import { z } from "zod";

/**
 * The one shape both the local parser (srv/parsing/local.ts) and the vision
 * parser (srv/parsing/vision.ts) return. Keeping a single shared shape is
 * what lets compare mode, the confidence UI, and the chat context work
 * without per-mode branching anywhere else in the app.
 *
 * Structured outputs (used by the vision parser) cannot be combined with
 * citations, so provenance is carried as plain fields here instead
 * (`fieldConfidence`, `sourceSnippets`) rather than derived from citations.
 */

export const HEADER_FIELDS = [
  "invoiceNumber",
  "invoiceDate",
  "dueDate",
  "currency",
  "supplierName",
  "supplierVatId",
  "poNumber",
  "netAmount",
  "taxAmount",
  "grossAmount",
  "paymentTerms",
] as const;

export type HeaderField = (typeof HEADER_FIELDS)[number];

// Fixed-shape objects (one required key per header field), not z.record() -
// a dynamic-key record compiles to an "additionalProperties" JSON schema
// with no enumerated `required` list, which Anthropic's structured outputs
// silently never populate (confirmed empirically: the model filled every
// other field correctly but always returned `{}` here). A fixed shape makes
// every key mandatory, so the model must give each one a value.
const fieldConfidenceShape = Object.fromEntries(
  HEADER_FIELDS.map((f) => [f, z.number().min(0).max(1)]),
) as Record<HeaderField, z.ZodNumber>;
export const FieldConfidenceMap = z.object(fieldConfidenceShape);

// Anthropic's structured outputs caps a schema at 16 nullable/union-typed
// parameters total; a nullable string per header field here (10) plus the
// other nullable fields below blew well past that (26, confirmed by a live
// 400). Plain (non-nullable) strings with "" as "no snippet" avoid the
// union entirely - this map alone was the difference between 16 and 26.
const sourceSnippetShape = Object.fromEntries(
  HEADER_FIELDS.map((f) => [f, z.string()]),
) as Record<HeaderField, z.ZodString>;
export const SourceSnippetMap = z.object(sourceSnippetShape);

export const InvoiceLineItem = z.object({
  description: z.string().nullable(),
  quantity: z.number().nullable(),
  unitPrice: z.number().nullable(),
  amount: z.number().nullable(),
  taxRate: z.number().nullable(),
  // Non-nullable on purpose ("" = not printed): see the 16-nullable cap above.
  unit: z.string().describe('Unit of measure as printed (e.g. "EA", "HRS", "KG"), "" if none'),
  materialNumber: z.string().describe('Material / article / SKU number as printed, "" if none'),
  confidence: z.number().min(0).max(1),
});
export type InvoiceLineItemT = z.infer<typeof InvoiceLineItem>;

export const TAX_TYPES = ["VAT", "GST", "CGST", "SGST", "IGST", "WHT", "other"] as const;

/** One row of the invoice's printed tax summary. All non-nullable (0 = not printed). */
export const InvoiceTaxLine = z.object({
  taxType: z.enum(TAX_TYPES),
  rate: z.number().describe("Percent, e.g. 18 for 18%; 0 if not printed"),
  baseAmount: z.number().describe("Taxable amount this tax applies to; 0 if not printed"),
  taxAmount: z.number(),
});
export type InvoiceTaxLineT = z.infer<typeof InvoiceTaxLine>;

export const InvoiceExtraction = z.object({
  invoiceNumber: z.string().nullable(),
  invoiceDate: z.string().nullable().describe("ISO 8601 date, yyyy-mm-dd"),
  dueDate: z.string().nullable().describe("ISO 8601 date, yyyy-mm-dd"),
  currency: z.string().nullable().describe("ISO 4217 currency code, e.g. USD, EUR"),
  supplierName: z.string().nullable(),
  supplierVatId: z.string().nullable(),
  poNumber: z.string().nullable(),
  netAmount: z.number().nullable(),
  taxAmount: z.number().nullable(),
  grossAmount: z.number().nullable(),
  // Non-nullable ("" = not printed) - the nullable budget is used up.
  paymentTerms: z.string().describe('Payment terms exactly as printed, e.g. "Net 30", "2/10 net 30", "Due on receipt"; "" if none'),
  items: z.array(InvoiceLineItem),
  // Tax summary rows (VAT/GST/CGST/SGST/IGST, withholding tax as WHT); [] if none printed.
  taxLines: z.array(InvoiceTaxLine),
  // one entry per header field, 0..1 (0 for fields left null above)
  fieldConfidence: FieldConfidenceMap,
  // short quoted snippet per header field, null where there's nothing to quote
  sourceSnippets: SourceSnippetMap,
  // set by the local parser when the PDF has no extractable text layer (a scan)
  noTextLayer: z.boolean().optional(),
  // net + tax ≈ gross; null when not all three are present to check
  reconciliationOk: z.boolean().nullable(),
});
export type InvoiceExtractionT = z.infer<typeof InvoiceExtraction>;

/** An InvoiceExtraction with every field null/empty - the safe starting point for early-exit paths (e.g. no text layer). */
export function emptyExtraction(overrides: Partial<InvoiceExtractionT> = {}): InvoiceExtractionT {
  return {
    invoiceNumber: null,
    invoiceDate: null,
    dueDate: null,
    currency: null,
    supplierName: null,
    supplierVatId: null,
    poNumber: null,
    netAmount: null,
    taxAmount: null,
    grossAmount: null,
    paymentTerms: "",
    items: [],
    taxLines: [],
    fieldConfidence: Object.fromEntries(HEADER_FIELDS.map((f) => [f, 0])) as Record<HeaderField, number>,
    sourceSnippets: Object.fromEntries(HEADER_FIELDS.map((f) => [f, ""])) as Record<HeaderField, string>,
    reconciliationOk: null,
    ...overrides,
  };
}

/** "Net 30" / "30 days" / "2/10 net 45" / "due on receipt" -> net days, or null when not derivable. */
export function paymentTermsToDays(terms: string | null | undefined): number | null {
  const t = (terms ?? "").toLowerCase().trim();
  if (!t) return null;
  if (/due\s+(on|upon)\s+receipt|immediate|sofort/.test(t)) return 0;
  const net = /net\s*(\d{1,3})/.exec(t) ?? /(\d{1,3})\s*(days|day|tage)/.exec(t);
  return net ? Number(net[1]) : null;
}
