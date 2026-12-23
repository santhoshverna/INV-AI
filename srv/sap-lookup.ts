import cds from "@sap/cds";
import { buildChecks, emptyMaster, type CheckCategory, type CheckOptions, type DocumentFacts, type MasterData } from "./checks.js";
import {
  loadSupplier, loadTaxCodes, poAccountAssignments, validateCostCenters, validateGlAccounts,
  type AccountAssignment, type SupplierMaster,
} from "./sap-master.js";
import {
  parseSapRow, parseSapRows, SapInvoicePoRef, SapMaterialDocumentItem, SapPurchaseOrder, SapPurchaseOrderItem, SapPurOrdPricingElement,
  SapSupplierInvoice,
} from "./sap-schemas.js";

/**
 * Live S/4 context for one uploaded invoice - what the Verifier sees next to
 * the extracted data, and what postSupplierInvoice() posts against. Reads go
 * straight to the remote OData V2 services (not through S4Service) since this
 * runs server-side on behalf of an already-authorized Validator/Verifier.
 */

const PO = "ZAPI_PURCHASEORDER_PROCESS_SRV";
const MD = "ZAPI_MATERIAL_DOCUMENT_SRV";
const SI = "ZAPI_SUPPLIERINVOICE_PROCESS_SRV";

// Default relative tolerances (overridable via Settings).
const PRICE_TOLERANCE = 0.01;
const TAX_TOLERANCE = 0.01;

export type CheckStatus = "ok" | "warn" | "error" | "info";

export interface SapCheck {
  key: string;
  label: string;
  status: CheckStatus;
  invoiceValue: string;
  sapValue: string;
  message: string;
  category: CheckCategory;
}

export interface SapPoItem {
  PurchaseOrderItem: string;
  text: string;
  Material: string;
  OrderQuantity: number;
  unit: string;
  NetPriceAmount: number;
  NetPriceQuantity: number;
  unitPrice: number; // NetPriceAmount / NetPriceQuantity
  TaxCode: string;
  Plant: string;
  grBased: boolean;
  /** A goods receipt is expected (WEPOS): only received quantity can be invoiced. */
  grExpected?: boolean;
  /** Item deleted ("L") or blocked ("S") in S/4: cannot be invoiced. */
  deleted?: boolean;
  receivedQty: number;
  invoicedQty: number;
  openQty: number; // to invoice: (GR-based or GR expected ? received : ordered) - invoiced
  /** Planned delivery costs (freight etc., condition category B) on the PO item, for the full order quantity. */
  deliveryCosts?: number;
  goodsReceipts: Array<{ MaterialDocument: string; MaterialDocumentYear: string; MaterialDocumentItem: string; qty: number }>;
}

export interface SapLineCheck {
  itemId: string;
  lineNo: number;
  description: string;
  quantity: number | null;
  unitPrice: number | null;
  amount: number | null;
  poItem: string | null; // suggested / chosen PO item
  /** Freight / delivery-cost line: not invoiced against a PO item, checked against the PO's planned delivery costs. */
  deliveryCost?: boolean;
  status: CheckStatus;
  message: string;
}

export interface SapContext {
  available: boolean;
  error?: string;
  fetchedAt: string;
  poCandidates: string[];
  purchaseOrder: {
    PurchaseOrder: string;
    Supplier: string;
    InvoicingParty: string;
    CompanyCode: string;
    DocumentCurrency: string;
    PaymentTerms: string;
    PurchaseOrderDate: string;
    PurchasingProcessingStatus: string;
  } | null;
  poItems: SapPoItem[];
  duplicates: Array<{
    SupplierInvoice: string;
    FiscalYear: string;
    DocumentDate: string;
    InvoiceGrossAmount: number;
    DocumentCurrency: string;
    SupplierInvoiceStatus: string;
    InvoicingParty: string;
  }>;
  /** Vendor the duplicate check ran for (no leading zeros; "" = unknown, reference only). */
  duplicateVendor: string;
  /** Same reference posted by other vendors - not duplicates, shown for information. */
  sameReferenceOtherVendors: Array<{ SupplierInvoice: string; FiscalYear: string; InvoicingParty: string }>;
  /**
   * Tax codes of the matched PO items when every one of them is 0% (e.g. ZA
   * V2 "Input VAT Zero Rate"), else null. The invoice is then posted without
   * tax: gross = net, whatever gross/tax the document prints.
   */
  zeroRatedTaxCodes: string[] | null;
  /**
   * Delivery costs (freight) of this invoice: planned on the PO for the
   * invoiced quantities, charged on the invoice, and the tax code they carry.
   */
  deliveryCosts?: { planned: number; invoiced: number; taxCode: string } | null;
  checks: SapCheck[];
  lines: SapLineCheck[];
  // Master data used by the checks (null / [] when unavailable).
  supplier: SupplierMaster | null;
  accountAssignments: AccountAssignment[];
  masterErrors: string[];
}

export interface InvoiceForSap {
  ID: string;
  fileName: string;
  invoiceNumber: string | null;
  invoiceDate: string | null;
  currency: string | null;
  supplierName: string | null;
  poNumber: string | null;
  netAmount: number | string | null;
  taxAmount: number | string | null;
  grossAmount: number | string | null;
  supplierNumber?: string | null;
  supplierVatId?: string | null;
  paymentTerms?: string | null;
  taxLines?: Array<{ taxType: string; rate: number | string | null; baseAmount: number | string | null; taxAmount: number | string | null }>;
}

export interface ItemForSap {
  ID: string;
  lineNo: number | null;
  description: string | null;
  quantity: number | string | null;
  unitPrice: number | string | null;
  amount: number | string | null;
  poItem: string | null;
  unit?: string | null;
  glAccount?: string | null;
  costCenter?: string | null;
  itemText?: string | null;
}

const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const str = (v: unknown): string => (v === null || v === undefined ? "" : String(v));
const fmt = (n: number | null, digits = 2): string => (n === null ? "—" : n.toFixed(digits));
const stripZeros = (s: string): string => s.replace(/^0+(?=\d)/, "");

/** "PO-55821" -> ["PO-55821", "55821"]: S/4 PO numbers are numeric, invoices often prefix them. */
export function poCandidates(poNumber: string | null): string[] {
  const raw = (poNumber ?? "").trim();
  if (!raw) return [];
  const digits = raw.replace(/\D/g, "");
  return [...new Set([raw, digits].filter((c) => c && c.length <= 10))];
}

/** Best-effort human-readable message out of a CAP remote-service / S/4 OData V2 error. */
export function sapErrorMessage(err: unknown): string {
  const e = err as any;
  const body = e?.reason?.response?.data ?? e?.response?.data ?? e?.innererror?.response?.data;
  const v2 = body?.error;
  if (v2) {
    const details: string[] = (v2.innererror?.errordetails ?? [])
      .map((d: any) => d?.message)
      .filter((m: unknown) => typeof m === "string" && m);
    const main = v2.message?.value ?? v2.message;
    return [main, ...details.filter((d) => d !== main)].filter(Boolean).join(" | ");
  }
  return e?.reason?.message ?? e?.message ?? String(err);
}

/**
 * Vendor the invoice will be posted for: the PO's invoicing party (else its
 * supplier), which is what S/4 books a PO-based invoice to; without a PO the
 * Verifier's vendor. No leading zeros.
 */
export function duplicateVendor(
  invoice: { supplierNumber?: string | null },
  po: { InvoicingParty: string; Supplier: string } | null,
): string {
  return stripZeros((po?.InvoicingParty || po?.Supplier || invoice.supplierNumber || "").trim());
}

/**
 * Splits the S/4 invoices carrying the same supplier reference into real
 * duplicates (same vendor; all of them when the vendor is unknown) and
 * same-reference invoices of other vendors. Reversed / reversal documents
 * are ignored.
 */
export function splitDuplicates(
  rows: Array<{
    SupplierInvoice: string; FiscalYear: string; DocumentDate: string; InvoiceGrossAmount: number | null;
    DocumentCurrency: string; SupplierInvoiceStatus: string; IsReversed: boolean; IsReversal: boolean; InvoicingParty: string;
  }>,
  vendor: string,
): Pick<SapContext, "duplicates" | "sameReferenceOtherVendors"> {
  const live = rows.filter((d) => !d.IsReversed && !d.IsReversal);
  const sameVendor = (d: { InvoicingParty: string }) => !vendor || stripZeros(d.InvoicingParty.trim()) === stripZeros(vendor);
  return {
    duplicates: live.filter(sameVendor).map((d) => ({
      SupplierInvoice: d.SupplierInvoice,
      FiscalYear: d.FiscalYear,
      DocumentDate: d.DocumentDate,
      InvoiceGrossAmount: d.InvoiceGrossAmount ?? 0,
      DocumentCurrency: d.DocumentCurrency,
      SupplierInvoiceStatus: d.SupplierInvoiceStatus,
      InvoicingParty: stripZeros(d.InvoicingParty),
    })),
    sameReferenceOtherVendors: live.filter((d) => !sameVendor(d)).map((d) => ({
      SupplierInvoice: d.SupplierInvoice,
      FiscalYear: d.FiscalYear,
      InvoicingParty: stripZeros(d.InvoicingParty),
    })),
  };
}

async function remote(name: string) {
  return cds.connect.to(name);
}

/**
 * Planned delivery costs (freight, customs, ...) per PO item: the active
 * pricing conditions of category B. They are statistical on the PO, but the
 * supplier invoices them and they carry the item's tax code. Best effort: a
 * failed read returns none rather than failing the whole SAP context.
 */
async function loadDeliveryCosts(po: cds.Service, poNo: string): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  try {
    const rows = parseSapRows("A_PurOrdPricingElement", SapPurOrdPricingElement, await po.run(
      SELECT.from(`${PO}.A_PurOrdPricingElement`)
        .columns("PurchaseOrderItem", "ConditionType", "ConditionCategory", "ConditionAmount", "ConditionInactiveReason")
        .where({ PurchaseOrder: poNo, ConditionCategory: "B" })
        .limit(500),
    ));
    for (const r of rows) {
      if (r.ConditionCategory !== "B" || r.ConditionInactiveReason || !r.ConditionAmount) continue;
      const item = stripZeros(r.PurchaseOrderItem);
      out.set(item, Math.round(((out.get(item) ?? 0) + r.ConditionAmount) * 100) / 100);
    }
  } catch (err) {
    console.warn(`[sap] delivery costs of PO ${poNo} not available:`, sapErrorMessage(err));
  }
  return out;
}

export interface LoadOptions {
  docs?: DocumentFacts;
  priceTolerance?: number;
  taxTolerance?: number;
  /** Skip the master-data lookups (supplier, G/L, cost center, tax codes). */
  skipMaster?: boolean;
}

export async function loadSapContext(invoice: InvoiceForSap, items: ItemForSap[], opts: LoadOptions = {}): Promise<SapContext> {
  const ctx: SapContext = {
    available: true,
    fetchedAt: new Date().toISOString(),
    poCandidates: poCandidates(invoice.poNumber),
    purchaseOrder: null,
    poItems: [],
    duplicates: [],
    duplicateVendor: "",
    sameReferenceOtherVendors: [],
    zeroRatedTaxCodes: null,
    deliveryCosts: null,
    checks: [],
    lines: [],
    supplier: null,
    accountAssignments: [],
    masterErrors: [],
  };

  try {
    const po = await remote(PO);
    const md = await remote(MD);
    const si = await remote(SI);

    // --- Purchase order -------------------------------------------------
    for (const candidate of ctx.poCandidates) {
      const header = parseSapRow("A_PurchaseOrder", SapPurchaseOrder, await po.run(
        SELECT.one
          .from(`${PO}.A_PurchaseOrder`)
          .columns(
            "PurchaseOrder", "Supplier", "InvoicingParty", "CompanyCode", "DocumentCurrency",
            "PaymentTerms", "PurchaseOrderDate", "PurchasingProcessingStatus",
          )
          .where({ PurchaseOrder: candidate }),
      ));
      if (header) {
        ctx.purchaseOrder = header;
        break;
      }
    }

    if (ctx.purchaseOrder) {
      const poNo = ctx.purchaseOrder.PurchaseOrder;
      const [poItemRows, grItemRows, invItemRows] = await Promise.all([
        po.run(
          SELECT.from(`${PO}.A_PurchaseOrderItem`)
            .columns(
              "PurchaseOrderItem", "PurchaseOrderItemText", "Material", "OrderQuantity",
              "PurchaseOrderQuantityUnit", "NetPriceAmount", "NetPriceQuantity", "TaxCode", "Plant",
              "InvoiceIsGoodsReceiptBased", "PurchasingDocumentDeletionCode", "GoodsReceiptIsExpected",
            )
            .where({ PurchaseOrder: poNo })
            .limit(200),
        ),
        md.run(
          SELECT.from(`${MD}.A_MaterialDocumentItem`)
            .columns(
              "MaterialDocument", "MaterialDocumentYear", "MaterialDocumentItem", "PurchaseOrderItem",
              "GoodsMovementType", "QuantityInEntryUnit", "GoodsMovementIsCancelled",
            )
            .where({ PurchaseOrder: poNo })
            .limit(200),
        ),
        si.run(
          SELECT.from(`${SI}.A_SuplrInvcItemPurOrdRef`)
            .columns("SupplierInvoice", "FiscalYear", "PurchaseOrderItem", "QuantityInPurchaseOrderUnit")
            .where({ PurchaseOrder: poNo })
            .limit(200),
        ),
      ]);
      const poItems = parseSapRows("A_PurchaseOrderItem", SapPurchaseOrderItem, poItemRows);
      const deliveryCosts = await loadDeliveryCosts(po, poNo);
      const grItems = parseSapRows("A_MaterialDocumentItem", SapMaterialDocumentItem, grItemRows);
      const invItems = parseSapRows("A_SuplrInvcItemPurOrdRef", SapInvoicePoRef, invItemRows);

      // Posted invoices that were reversed (or are reversals) don't consume
      // quantity; credit memos give it back.
      const invoiceIds = [...new Set(invItems.map((r) => r.SupplierInvoice))];
      const reversed = new Set<string>();
      const creditMemos = new Set<string>();
      if (invoiceIds.length) {
        const heads = parseSapRows("A_SupplierInvoice", SapSupplierInvoice.pick({
          SupplierInvoice: true, FiscalYear: true, IsReversed: true, IsReversal: true, SupplierInvoiceIsCreditMemo: true,
        }), await si.run(
          SELECT.from(`${SI}.A_SupplierInvoice`)
            .columns("SupplierInvoice", "FiscalYear", "IsReversed", "IsReversal", "SupplierInvoiceIsCreditMemo")
            .where({ SupplierInvoice: { in: invoiceIds } })
            .limit(200),
        ));
        for (const h of heads) {
          const key = `${h.SupplierInvoice}/${h.FiscalYear}`;
          if (h.IsReversed || h.IsReversal) reversed.add(key);
          if (h.SupplierInvoiceIsCreditMemo) creditMemos.add(key);
        }
      }

      ctx.poItems = poItems.map((p) => {
        const itemNo = stripZeros(p.PurchaseOrderItem);
        const grs = grItems.filter(
          (g) => stripZeros(g.PurchaseOrderItem) === itemNo && !g.GoodsMovementIsCancelled,
        );
        let receivedQty = 0;
        for (const g of grs) {
          const q = g.QuantityInEntryUnit ?? 0;
          if (g.GoodsMovementType === "101") receivedQty += q;
          else if (g.GoodsMovementType === "102" || g.GoodsMovementType === "122") receivedQty -= q;
        }
        const invoicedQty = invItems
          .filter(
            (r) => stripZeros(r.PurchaseOrderItem) === itemNo
              && !reversed.has(`${r.SupplierInvoice}/${r.FiscalYear}`),
          )
          .reduce((sum, r) => {
            const q = r.QuantityInPurchaseOrderUnit ?? 0;
            return creditMemos.has(`${r.SupplierInvoice}/${r.FiscalYear}`) ? sum - q : sum + q;
          }, 0);
        const ordered = p.OrderQuantity ?? 0;
        const grBased = p.InvoiceIsGoodsReceiptBased;
        const grExpected = p.GoodsReceiptIsExpected;
        const priceQty = p.NetPriceQuantity || 1;
        return {
          PurchaseOrderItem: itemNo,
          text: p.PurchaseOrderItemText,
          Material: p.Material,
          OrderQuantity: ordered,
          unit: p.PurchaseOrderQuantityUnit,
          NetPriceAmount: p.NetPriceAmount ?? 0,
          NetPriceQuantity: priceQty,
          unitPrice: (p.NetPriceAmount ?? 0) / priceQty,
          TaxCode: p.TaxCode,
          Plant: p.Plant,
          grBased,
          grExpected,
          deleted: !!p.PurchasingDocumentDeletionCode,
          receivedQty,
          invoicedQty,
          openQty: (grBased || grExpected ? receivedQty : ordered) - invoicedQty,
          deliveryCosts: deliveryCosts.get(itemNo) ?? 0,
          goodsReceipts: grs
            .filter((g) => g.GoodsMovementType === "101")
            .map((g) => ({
              MaterialDocument: g.MaterialDocument,
              MaterialDocumentYear: g.MaterialDocumentYear,
              MaterialDocumentItem: g.MaterialDocumentItem,
              qty: g.QuantityInEntryUnit ?? 0,
            })),
        };
      });
    }

    // --- Duplicate check -------------------------------------------------
    // A duplicate is the same supplier reference for the same vendor (as in
    // S/4's own MIRO duplicate check). The same reference from another vendor
    // is a different invoice and must not block posting.
    if (invoice.invoiceNumber) {
      const vendor = duplicateVendor(invoice, ctx.purchaseOrder);
      ctx.duplicateVendor = vendor;
      const reference = invoice.invoiceNumber.slice(0, 16);
      const sameRef = parseSapRows("A_SupplierInvoice", SapSupplierInvoice.omit({ SupplierInvoiceIsCreditMemo: true }), await si.run(
        SELECT.from(`${SI}.A_SupplierInvoice`)
          .columns(
            "SupplierInvoice", "FiscalYear", "DocumentDate", "InvoiceGrossAmount", "DocumentCurrency",
            "SupplierInvoiceStatus", "IsReversed", "IsReversal", "InvoicingParty", "CompanyCode",
          )
          .where({ SupplierInvoiceIDByInvcgParty: reference })
          .limit(200),
      ));
      Object.assign(ctx, splitDuplicates(sameRef, vendor));
    }
  } catch (err) {
    ctx.available = false;
    ctx.error = sapErrorMessage(err);
  }

  const master = ctx.available && ctx.purchaseOrder && !opts.skipMaster
    ? await loadMaster(ctx, invoice, items)
    : emptyMaster();
  const checkOpts: CheckOptions = {
    priceTolerance: opts.priceTolerance ?? PRICE_TOLERANCE,
    taxTolerance: opts.taxTolerance ?? TAX_TOLERANCE,
    today: new Date().toISOString().slice(0, 10),
  };
  buildChecks(ctx, invoice, items, master, opts.docs ?? { types: [], timesheetHours: null }, checkOpts);
  return ctx;
}

/** Supplier / account assignment / G/L / cost center / tax code master data for the checks. */
async function loadMaster(ctx: SapContext, invoice: InvoiceForSap, items: ItemForSap[]): Promise<MasterData> {
  const po = ctx.purchaseOrder!;
  const vendor = (invoice.supplierNumber || po.InvoicingParty || po.Supplier).trim();
  const [supplier, accountAssignments] = await Promise.all([
    loadSupplier(vendor, po.CompanyCode),
    poAccountAssignments(po.PurchaseOrder),
  ]);
  const assignments = accountAssignments.ok ? accountAssignments.value : [];
  const gls = [...items.map((i) => i.glAccount ?? ""), ...assignments.map((a) => a.GLAccount)].filter(Boolean);
  const ccs = [...items.map((i) => i.costCenter ?? ""), ...assignments.map((a) => a.CostCenter)].filter(Boolean);
  const taxCodes = ctx.poItems.map((p) => p.TaxCode).filter(Boolean);
  const [glValidity, ccValidity, tax] = await Promise.all([
    gls.length ? validateGlAccounts(po.CompanyCode, gls) : Promise.resolve(null),
    ccs.length ? validateCostCenters(po.CompanyCode, ccs) : Promise.resolve(null),
    taxCodes.length ? loadTaxCodes(po.PurchaseOrder) : Promise.resolve(null),
  ]);

  ctx.supplier = supplier.ok ? supplier.value : null;
  ctx.accountAssignments = assignments;
  for (const [name, l] of [["supplier master", supplier], ["PO account assignment", accountAssignments], ["G/L accounts", glValidity], ["cost centers", ccValidity], ["tax codes", tax]] as const) {
    if (l && !l.ok) ctx.masterErrors.push(`${name}: ${l.error}`);
  }
  return { supplier, accountAssignments, glValidity, ccValidity, taxCodes: tax };
}

/** "2024-03-15" -> "/Date(1710460800000)/" (OData V2 Edm.DateTime payload format). */
function v2Date(isoDate: string): string {
  return `/Date(${Date.parse(`${isoDate.slice(0, 10)}T00:00:00Z`)})/`;
}

export interface PostingResult {
  SupplierInvoice: string;
  FiscalYear: string;
  CompanyCode: string;
}

/**
 * Creates a PO-based supplier invoice in S/4 (API_SUPPLIERINVOICE_PROCESS_SRV,
 * deep insert of the header + PO reference items). Throws with the S/4 error
 * text on failure. `items` must carry the PO item each line is invoiced against.
 */
export async function postSupplierInvoice(
  invoice: InvoiceForSap,
  items: ItemForSap[],
  ctx: SapContext,
): Promise<PostingResult> {
  const po = ctx.purchaseOrder;
  if (!ctx.available) throw new Error(`SAP is unavailable: ${ctx.error}`);
  if (!po) throw new Error("No matching purchase order in S/4 - cannot post a PO-based invoice.");
  if (!invoice.invoiceNumber) throw new Error("Invoice number is missing.");
  if (!invoice.invoiceDate) throw new Error("Invoice date is missing.");
  if (num(invoice.grossAmount) === null) throw new Error("Gross amount is missing.");
  if (!items.length) throw new Error("The invoice has no line items to post.");

  const currency = (invoice.currency || po.DocumentCurrency).toUpperCase();
  // Freight / delivery-cost lines are not PO goods items (see checks.ts).
  const freightIds = new Set(ctx.lines.filter((l) => l.deliveryCost).map((l) => l.itemId));
  const freight = ctx.deliveryCosts?.invoiced ?? 0;
  if (freight > 0) {
    throw new Error(
      `The invoice includes delivery costs (freight) of ${freight.toFixed(2)}. The SAP posting service has no field for delivery-cost`
      + " amounts, so they would be dropped from the posting - post this invoice in MIRO, or extend the posting service first.",
    );
  }
  const lines = [...items].filter((item) => !freightIds.has(item.ID)).sort((a, b) => (a.lineNo ?? 0) - (b.lineNo ?? 0)).map((item, i) => {
    const poItemNo = item.poItem ? stripZeros(item.poItem) : "";
    const p = ctx.poItems.find((x) => x.PurchaseOrderItem === poItemNo);
    if (!p) throw new Error(`Line ${i + 1} ("${str(item.description)}") is not assigned to a PO item.`);
    const qty = num(item.quantity);
    const amount = num(item.amount) ?? (qty !== null && num(item.unitPrice) !== null ? qty * num(item.unitPrice)! : null);
    if (qty === null || amount === null) throw new Error(`Line ${i + 1} needs a quantity and an amount.`);
    if (p.deleted) throw new Error(`PO item ${p.PurchaseOrderItem} is deleted in S/4 - remove line ${i + 1} ("${str(item.description)}").`);
    // Always reference a valid (not cancelled) goods receipt when there is
    // one: left empty, the backend picks any 101 movement of the item,
    // including one that was cancelled.
    const gr = p.goodsReceipts[0];
    if ((p.grBased || p.grExpected) && !gr) throw new Error(`PO item ${p.PurchaseOrderItem} has no goods receipt (none posted, or it was cancelled).`);
    return {
      SupplierInvoiceItem: String(i + 1),
      PurchaseOrder: po.PurchaseOrder,
      PurchaseOrderItem: p.PurchaseOrderItem,
      Plant: p.Plant || undefined,
      TaxCode: p.TaxCode || undefined,
      DocumentCurrency: currency,
      SupplierInvoiceItemAmount: amount.toFixed(2),
      PurchaseOrderQuantityUnit: p.unit,
      QuantityInPurchaseOrderUnit: qty.toFixed(3),
      ...(gr && {
        ReferenceDocument: gr.MaterialDocument,
        ReferenceDocumentFiscalYear: gr.MaterialDocumentYear,
        ReferenceDocumentItem: gr.MaterialDocumentItem,
      }),
    };
  });

  const payload = {
    CompanyCode: po.CompanyCode,
    DocumentDate: v2Date(invoice.invoiceDate),
    PostingDate: v2Date(new Date().toISOString()),
    // S/4 limits: reference 16 chars, header text 25 chars.
    SupplierInvoiceIDByInvcgParty: invoice.invoiceNumber.slice(0, 16),
    InvoicingParty: po.InvoicingParty || po.Supplier,
    DocumentCurrency: currency,
    // Zero-rated PO: gross = net (see postInvoiceViaZfi).
    InvoiceGrossAmount: (ctx.zeroRatedTaxCodes
      ? lines.reduce((s, l) => s + Number(l.SupplierInvoiceItemAmount), 0)
      : num(invoice.grossAmount)!).toFixed(2),
    TaxIsCalculatedAutomatically: true,
    DocumentHeaderText: `Invoice AI ${invoice.invoiceNumber}`.slice(0, 25),
    to_SuplrInvcItemPurOrdRef: { results: lines },
  };

  const si = await remote(SI);
  try {
    // Raw send: the payload is already in V2 wire format (string decimals,
    // /Date()/ dates, `results` wrapper for the deep-insert collection).
    // CSRF token fetch is handled by `csrf: true` in package.json.
    const res = (await si.send({ method: "POST", path: "/A_SupplierInvoice", data: payload })) as any;
    const d = res?.d ?? res;
    if (!d?.SupplierInvoice) throw new Error("S/4 did not return a supplier invoice number.");
    return { SupplierInvoice: str(d.SupplierInvoice), FiscalYear: str(d.FiscalYear), CompanyCode: po.CompanyCode };
  } catch (err) {
    throw new Error(sapErrorMessage(err));
  }
}
