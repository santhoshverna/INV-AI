import type { CheckStatus, InvoiceForSap, ItemForSap, SapCheck, SapContext, SapLineCheck, SapPoItem } from "./sap-lookup.js";
import type { AccountAssignment, Lookup, PoTaxCodes, SupplierMaster } from "./sap-master.js";
import { normTaxId } from "./sap-master.js";

/**
 * Verifier checks: header, item and tax validation of the extracted invoice
 * against S/4 master and transaction data. Pure functions over an already
 * loaded SapContext (srv/sap-lookup.ts does the fetching), so the rules are
 * unit-testable without an SAP system.
 *
 * Status semantics: error = must be fixed before the invoice may leave the
 * Validator (approve) or be posted - see blockingIssues(); warn = a human
 * should look at it; ok = verified; info = could not be checked / FYI.
 * "Mismatch" on the dashboards = error or warn.
 */

export type CheckCategory = "header" | "item" | "tax" | "system";

export interface CheckOptions {
  priceTolerance: number;
  taxTolerance: number;
  today: string; // yyyy-mm-dd
}

export interface MasterData {
  supplier: Lookup<SupplierMaster | null> | null;
  taxCodes: Lookup<PoTaxCodes> | null;
  accountAssignments: Lookup<AccountAssignment[]> | null;
  glValidity: Lookup<Record<string, "ok" | "blocked" | "missing">> | null;
  ccValidity: Lookup<Record<string, "ok" | "blocked" | "missing">> | null;
}

export interface DocumentFacts {
  types: string[];
  timesheetHours: number | null;
}

export const emptyMaster = (): MasterData => ({
  supplier: null, taxCodes: null, accountAssignments: null, glValidity: null, ccValidity: null,
});

const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const str = (v: unknown): string => (v === null || v === undefined ? "" : String(v));
const fmt = (n: number | null, digits = 2): string => (n === null ? "—" : n.toFixed(digits));
export const stripZeros = (s: string): string => s.replace(/^0+(?=\d)/, "");

const RANK: Record<CheckStatus, number> = { info: 0, ok: 1, warn: 2, error: 3 };

/** Worst status of a set (error > warn > ok > info); null when there is nothing. */
export function worstStatus(statuses: CheckStatus[]): CheckStatus | null {
  if (!statuses.length) return null;
  return statuses.reduce((a, b) => (RANK[b] > RANK[a] ? b : a));
}

/**
 * The error-status results that stop an invoice: at approval (Validator ->
 * Verifier) and again right before posting. "SAP unavailable" is left out by
 * default - approval must not depend on the SAP connection (the posting gate
 * still needs SAP) - everything else that is an error blocks.
 */
export function blockingIssues(ctx: Pick<SapContext, "checks" | "lines">, opts: { includeSystem?: boolean } = {}): string[] {
  return [
    ...ctx.checks
      .filter((c) => c.status === "error" && (opts.includeSystem || c.category !== "system"))
      .map((c) => `${c.label}: ${c.message}`),
    ...ctx.lines.filter((l) => l.status === "error").map((l) => `Line ${l.lineNo}: ${l.message}`),
  ];
}

/** Legal-form and filler words that say nothing about who the supplier is. */
const NAME_NOISE = new Set([
  "ltd", "limited", "pvt", "private", "plc", "llc", "llp", "inc", "incorporated", "co", "company", "corp", "corporation",
  "gmbh", "ag", "kg", "sa", "sas", "srl", "bv", "nv", "pty", "the", "and", "of", "nig", "nigeria",
]);

/** Order-insensitive word overlap, for matching names / descriptions. */
export function similarity(a: string, b: string): number {
  const words = (s: string) => new Set(s.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1));
  const wa = words(a);
  const wb = words(b);
  if (!wa.size || !wb.size) return 0;
  let hit = 0;
  for (const w of wa) if (wb.has(w)) hit++;
  return hit / Math.max(wa.size, wb.size);
}

/** Supplier-name similarity, ignoring legal forms ("Ltd", "Pvt", "GmbH", ...). */
export function nameSimilarity(a: string, b: string): number {
  const clean = (s: string) => s.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1 && !NAME_NOISE.has(w)).join(" ");
  const ca = clean(a);
  const cb = clean(b);
  // Names made only of noise words: fall back to the raw comparison.
  return ca && cb ? similarity(ca, cb) : similarity(a, b);
}

/** Invoice lines that bill freight / delivery costs rather than PO goods or services. */
const DELIVERY_COST = /\b(freight|carriage|shipping|haulage|transport(ation)?|logistics? charges?|delivery (charges?|costs?|fees?))\b/i;
export const isDeliveryCostLine = (item: Pick<ItemForSap, "description" | "poItem">): boolean =>
  !item.poItem && DELIVERY_COST.test(str(item.description));

export function suggestPoItem(item: ItemForSap, index: number, poItems: SapPoItem[], taken: Set<string>): string | null {
  if (item.poItem) {
    // A person assigned it: keep it, or report it - never silently re-map to another item.
    return poItems.some((p) => p.PurchaseOrderItem === stripZeros(item.poItem!)) ? stripZeros(item.poItem) : null;
  }
  let best: SapPoItem | undefined;
  let bestScore = 0;
  for (const p of poItems) {
    const score = similarity(str(item.description), `${p.text} ${p.Material}`);
    if (score > bestScore && !taken.has(p.PurchaseOrderItem)) {
      best = p;
      bestScore = score;
    }
  }
  if (best && bestScore >= 0.3) return best.PurchaseOrderItem;
  // Fall back to position: line N -> Nth PO item.
  const byIndex = poItems[index];
  return byIndex && !taken.has(byIndex.PurchaseOrderItem) ? byIndex.PurchaseOrderItem : null;
}

type Check = Omit<SapCheck, "category">;
const add = (out: SapCheck[], category: CheckCategory, c: Check) => out.push({ ...c, category });

/** Builds ctx.checks and ctx.lines in place. */
export function buildChecks(
  ctx: SapContext,
  invoice: InvoiceForSap,
  items: ItemForSap[],
  master: MasterData,
  docs: DocumentFacts,
  opts: CheckOptions,
): void {
  ctx.checks = [];
  ctx.lines = [];
  ctx.zeroRatedTaxCodes = null;
  ctx.deliveryCosts = null;
  headerChecks(ctx, invoice, master, docs, opts);
  itemChecks(ctx, invoice, items, master, docs, opts);
  taxChecks(ctx, invoice, master, opts);
}

// ---------------------------------------------------------------------------
// Header
// ---------------------------------------------------------------------------

function headerChecks(ctx: SapContext, invoice: InvoiceForSap, master: MasterData, docs: DocumentFacts, opts: CheckOptions) {
  const out = ctx.checks;
  const po = ctx.purchaseOrder;

  if (!ctx.available) {
    add(out, "system", {
      key: "sap", label: "SAP connection", status: "error", invoiceValue: "", sapValue: "",
      message: `Live SAP data is unavailable: ${ctx.error ?? "unknown error"}`,
    });
  } else if (!ctx.poCandidates.length) {
    add(out, "header", {
      key: "po", label: "Purchase order", status: "error", invoiceValue: "—", sapValue: "",
      message: "The invoice has no PO number - it cannot be posted as a PO-based invoice.",
    });
  } else if (!po) {
    add(out, "header", {
      key: "po", label: "Purchase order", status: "error", invoiceValue: str(invoice.poNumber), sapValue: "not found",
      message: `No purchase order ${ctx.poCandidates.join(" / ")} exists in S/4.`,
    });
  } else {
    add(out, "header", {
      key: "po", label: "Purchase order", status: "ok", invoiceValue: str(invoice.poNumber), sapValue: po.PurchaseOrder,
      message: `Found PO ${po.PurchaseOrder} (company code ${po.CompanyCode}, supplier ${po.Supplier}).`,
    });
    const curOk = !invoice.currency || invoice.currency.toUpperCase() === po.DocumentCurrency.toUpperCase();
    add(out, "header", {
      key: "currency", label: "Currency", status: curOk ? "ok" : "error",
      invoiceValue: str(invoice.currency) || "—", sapValue: po.DocumentCurrency,
      message: curOk ? "Invoice currency matches the PO." : "Invoice currency differs from the PO currency.",
    });
    vendorCheck(out, invoice, po, master);
    companyCodeCheck(out, po, master);
    paymentTermsCheck(out, invoice, po, master);
  }

  invoiceDateCheck(out, invoice, po?.PurchaseOrderDate ?? null, opts.today);
  amountsCheck(out, invoice);

  if (ctx.available && invoice.invoiceNumber) {
    const vendor = ctx.duplicateVendor ? `vendor ${ctx.duplicateVendor}` : "any vendor (vendor unknown)";
    const others = ctx.sameReferenceOtherVendors;
    add(out, "header", ctx.duplicates.length
      ? {
        key: "duplicate", label: "Duplicate check", status: "error", invoiceValue: invoice.invoiceNumber,
        sapValue: ctx.duplicates.map((d) => `${d.SupplierInvoice}/${d.FiscalYear}`).join(", "),
        message: `An invoice with this supplier reference is already posted in S/4 for ${vendor}.`,
      }
      : {
        key: "duplicate", label: "Duplicate check", status: "ok", invoiceValue: invoice.invoiceNumber, sapValue: "none",
        message: `No posted S/4 invoice carries this invoice number for ${vendor}.`
          + (others.length
            ? ` The same reference exists for other vendor(s) ${[...new Set(others.map((d) => d.InvoicingParty))].join(", ")} - not a duplicate.`
            : ""),
      });
  }

  add(out, "header", {
    key: "documents", label: "Supporting documents", status: "info",
    invoiceValue: docs.types.length ? docs.types.join(", ") : "none", sapValue: "",
    message: docs.types.length ? `${docs.types.length} supporting document(s) attached.` : "No supporting documents attached.",
  });
}

function vendorCheck(out: SapCheck[], invoice: InvoiceForSap, po: NonNullable<SapContext["purchaseOrder"]>, master: MasterData) {
  const poVendor = po.InvoicingParty || po.Supplier;
  const assigned = str(invoice.supplierNumber);
  if (assigned && stripZeros(assigned) !== stripZeros(poVendor) && stripZeros(assigned) !== stripZeros(po.Supplier)) {
    add(out, "header", {
      key: "vendor", label: "Vendor", status: "error", invoiceValue: assigned, sapValue: poVendor,
      message: `Vendor ${assigned} is neither the PO supplier nor its invoicing party.`,
    });
    return;
  }
  const sup = master.supplier;
  if (!sup || !sup.ok || !sup.value) {
    add(out, "header", {
      key: "vendor", label: "Vendor", status: "info", invoiceValue: str(invoice.supplierName) || "—", sapValue: poVendor,
      message: sup && !sup.ok
        ? `Supplier master not available (${sup.error}) - confirm the supplier manually.`
        : "Confirm the supplier on the invoice is the PO's supplier / invoicing party.",
    });
    return;
  }
  const m = sup.value;
  if (m.postingBlocked) {
    add(out, "header", {
      key: "vendor", label: "Vendor", status: "error", invoiceValue: str(invoice.supplierName), sapValue: `${m.Supplier} ${m.SupplierName}`,
      message: `Supplier ${m.Supplier} is blocked for posting in S/4.`,
    });
    return;
  }
  const name = str(invoice.supplierName).trim();
  const score = nameSimilarity(name, m.SupplierName);
  add(out, "header", {
    key: "vendor", label: "Vendor", status: score >= 0.5 ? "ok" : "error",
    invoiceValue: name || "—", sapValue: `${m.Supplier} ${m.SupplierName}`,
    message: !name
      ? `The invoice shows no supplier name - cannot confirm it is PO supplier ${m.Supplier} "${m.SupplierName}".`
      : score >= 0.5
        ? `Invoice supplier matches S/4 supplier ${m.Supplier}.`
        : `Supplier mismatch: the invoice is from "${name}", but PO ${po.PurchaseOrder} is with S/4 supplier ${m.Supplier} "${m.SupplierName}".`,
  });
}

function companyCodeCheck(out: SapCheck[], po: NonNullable<SapContext["purchaseOrder"]>, master: MasterData) {
  const sup = master.supplier;
  if (!sup || !sup.ok || !sup.value) {
    add(out, "header", {
      key: "companyCode", label: "Company code", status: "info", invoiceValue: "", sapValue: po.CompanyCode,
      message: `Company code ${po.CompanyCode} taken from the PO; supplier company data not checked.`,
    });
    return;
  }
  const c = sup.value.company;
  const status: CheckStatus = !c || c.deleted ? "error" : c.paymentBlocked ? "warn" : "ok";
  add(out, "header", {
    key: "companyCode", label: "Company code", status, invoiceValue: "", sapValue: po.CompanyCode,
    message: !c
      ? `Supplier ${sup.value.Supplier} is not created in company code ${po.CompanyCode}.`
      : c.deleted
        ? `Supplier ${sup.value.Supplier} is flagged for deletion in company code ${po.CompanyCode}.`
        : c.paymentBlocked
          ? `Supplier has a payment block in company code ${po.CompanyCode}.`
          : `Supplier is set up in company code ${po.CompanyCode}.`,
  });
}

function paymentTermsCheck(out: SapCheck[], invoice: InvoiceForSap, po: NonNullable<SapContext["purchaseOrder"]>, master: MasterData) {
  const invTerms = str(invoice.paymentTerms);
  const supTerms = master.supplier?.ok ? master.supplier.value?.company?.PaymentTerms ?? "" : "";
  const poTerms = po.PaymentTerms;
  let status: CheckStatus = "info";
  let message = "Payment terms could not be compared.";
  if (poTerms && supTerms && poTerms !== supTerms) {
    status = "warn";
    message = `PO payment terms ${poTerms} differ from the supplier master (${supTerms}).`;
  } else if (poTerms) {
    status = "ok";
    message = `SAP will use payment terms ${poTerms}${invTerms ? `; the invoice states "${invTerms}" - confirm they match` : ""}.`;
  }
  add(out, "header", {
    key: "paymentTerms", label: "Payment terms", status,
    invoiceValue: invTerms || "—", sapValue: [poTerms && `PO ${poTerms}`, supTerms && `master ${supTerms}`].filter(Boolean).join(" / "),
    message,
  });
}

/** Net + tax = gross on the document itself; otherwise the difference would be posted (or dropped) silently. */
function amountsCheck(out: SapCheck[], invoice: InvoiceForSap) {
  const net = num(invoice.netAmount);
  const gross = num(invoice.grossAmount);
  const tax = invoiceTax(invoice) ?? 0;
  if (net === null || gross === null) {
    add(out, "header", {
      key: "amounts", label: "Net + tax = gross", status: "warn",
      invoiceValue: `net ${fmt(net)} / gross ${fmt(gross)}`, sapValue: "",
      message: `${net === null ? "Net" : "Gross"} amount is missing - the invoice totals cannot be reconciled.`,
    });
    return;
  }
  const diff = round2(gross - net - tax);
  const ok = Math.abs(diff) <= 0.01;
  add(out, "header", {
    key: "amounts", label: "Net + tax = gross", status: ok ? "ok" : "error",
    invoiceValue: `${fmt(net)} + ${fmt(tax)} = ${fmt(round2(net + tax))}`, sapValue: `gross ${fmt(gross)}`,
    message: ok
      ? "Net plus tax equals the gross amount."
      : `Net ${fmt(net)} + tax ${fmt(tax)} = ${fmt(round2(net + tax))}, but the invoice gross is ${fmt(gross)} (difference ${fmt(diff)}). Correct the amounts or reject the invoice.`,
  });
}

/** Tax the document charges: the header tax amount, else the non-WHT tax lines; null when it states none. */
function invoiceTax(invoice: InvoiceForSap): number | null {
  const nonWht = (invoice.taxLines ?? []).filter((t) => t.taxType !== "WHT");
  return num(invoice.taxAmount) ?? (nonWht.length ? round2(nonWht.reduce((s, t) => s + (num(t.taxAmount) ?? 0), 0)) : null);
}

function invoiceDateCheck(out: SapCheck[], invoice: InvoiceForSap, poDate: string | null, today: string) {
  const d = str(invoice.invoiceDate).slice(0, 10);
  let status: CheckStatus = "ok";
  let message = "Invoice date is plausible.";
  if (!d) {
    status = "error";
    message = "Invoice date is missing.";
  } else if (d > today) {
    status = "error";
    message = "Invoice date lies in the future.";
  } else if (poDate && d < poDate.slice(0, 10)) {
    status = "warn";
    message = `Invoice is dated before the PO (${poDate.slice(0, 10)}).`;
  }
  add(out, "header", { key: "invoiceDate", label: "Invoice date", status, invoiceValue: d || "—", sapValue: poDate?.slice(0, 10) ?? "", message });
}

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

const HOUR_UNITS = /^(h|hr|hrs|hour|hours|std|std\.)$/i;

function itemChecks(ctx: SapContext, invoice: InvoiceForSap, items: ItemForSap[], master: MasterData, docs: DocumentFacts, opts: CheckOptions) {
  const out = ctx.checks;
  const taken = new Set<string>();
  const sorted = [...items].sort((a, b) => (a.lineNo ?? 0) - (b.lineNo ?? 0));
  const freightLines = sorted.filter(isDeliveryCostLine);
  const goods = sorted.filter((i) => !isDeliveryCostLine(i));
  let expectedNet = 0;
  let expectedComplete = goods.length > 0;
  let unmapped = 0;
  let plannedFreight = 0; // PO delivery costs for the invoiced quantities
  let freightTaxCode = "";
  let goodsIndex = 0;

  for (const [index, item] of sorted.entries()) {
    const qty = num(item.quantity);
    const price = num(item.unitPrice);
    const amount = num(item.amount);
    const base = { itemId: item.ID, lineNo: item.lineNo ?? index + 1, description: str(item.description), quantity: qty, unitPrice: price, amount };

    if (isDeliveryCostLine(item)) {
      ctx.lines.push({
        ...base, poItem: null, deliveryCost: true, status: "ok",
        message: "Delivery costs (freight) - checked against the PO's planned delivery costs, taxed with the PO item's tax code.",
      });
      continue;
    }

    const poItem = ctx.poItems.length ? suggestPoItem(item, goodsIndex, ctx.poItems, taken) : null;
    goodsIndex++;
    if (poItem) taken.add(poItem);
    const p = ctx.poItems.find((x) => x.PurchaseOrderItem === poItem);
    let status: CheckStatus = "ok";
    const raise = (s: CheckStatus) => { if (RANK[s] > RANK[status]) status = s; };
    const notes: string[] = [];

    if (qty !== null && price !== null && amount !== null && Math.abs(qty * price - amount) > Math.max(0.05, Math.abs(amount) * opts.priceTolerance)) {
      raise("warn");
      notes.push(`Qty × price ${fmt(qty * price)} ≠ line amount ${fmt(amount)}.`);
    }
    if (!p) {
      raise(ctx.poItems.length ? "error" : "info");
      notes.push(!ctx.poItems.length
        ? "No PO items to match against."
        : item.poItem
          ? `PO item ${stripZeros(item.poItem)} does not exist or is deleted in PO ${ctx.purchaseOrder?.PurchaseOrder ?? ""} - remove this line or assign an open PO item.`
          : "No matching PO item - the PO has no open item for this line (deleted / cancelled?). Remove the line or assign an open PO item.");
      expectedComplete = false;
      unmapped++;
    } else {
      const receiptBased = p.grBased || !!p.grExpected;
      if (p.deleted) {
        raise("error");
        notes.push(`PO item ${p.PurchaseOrderItem} is deleted / blocked in S/4 and cannot be invoiced - remove this line.`);
      } else if (receiptBased && p.receivedQty <= 1e-6) {
        raise("error");
        notes.push(`PO item ${p.PurchaseOrderItem} has no goods receipt (none posted, or it was cancelled) - nothing can be invoiced yet.`);
      } else if (qty !== null && qty > p.openQty + 1e-6) {
        raise("error");
        const basis = receiptBased ? `goods-received ${fmt(p.receivedQty, 3)}` : `ordered ${fmt(p.OrderQuantity, 3)}`;
        notes.push(
          `Qty ${fmt(qty, 3)} exceeds the open-to-invoice qty ${fmt(Math.max(p.openQty, 0), 3)} ${p.unit} by ${fmt(qty - Math.max(p.openQty, 0), 3)}`
          + ` (${basis}${p.invoicedQty ? `, ${fmt(p.invoicedQty, 3)} already invoiced` : ""}).`,
        );
      }
      if (price !== null && p.unitPrice > 0) {
        const deviation = (price - p.unitPrice) / p.unitPrice;
        if (deviation > opts.priceTolerance) {
          raise("error");
          notes.push(`Unit price ${fmt(price)} exceeds the PO price ${fmt(p.unitPrice)} by ${fmt(price - p.unitPrice)}.`);
        } else if (deviation < -opts.priceTolerance) {
          raise("warn");
          notes.push(`Unit price ${fmt(price)} is below the PO price ${fmt(p.unitPrice)}.`);
        }
      }
      if (qty !== null) {
        expectedNet += qty * p.unitPrice;
        if (p.deliveryCosts && p.OrderQuantity > 0) {
          plannedFreight += (p.deliveryCosts * Math.min(qty, p.OrderQuantity)) / p.OrderQuantity;
          freightTaxCode ||= p.TaxCode;
        }
      } else expectedComplete = false;
      if (!notes.length) notes.push(`Matches PO item ${p.PurchaseOrderItem}.`);
    }
    ctx.lines.push({ ...base, poItem, status, message: notes.join(" ") });
  }
  plannedFreight = round2(plannedFreight);

  // Several lines on the same PO item: each may fit, their sum may not
  // (e.g. both lines of a 2-item invoice put on the one item that was received).
  const byPoItem = new Map<string, SapLineCheck[]>();
  for (const l of ctx.lines) if (l.poItem && !l.deliveryCost) byPoItem.set(l.poItem, [...(byPoItem.get(l.poItem) ?? []), l]);
  for (const [poItemNo, group] of byPoItem) {
    const p = ctx.poItems.find((x) => x.PurchaseOrderItem === poItemNo)!;
    if (group.length < 2 || p.deleted) continue;
    const total = group.reduce((s, l) => s + (l.quantity ?? 0), 0);
    if (total <= p.openQty + 1e-6) continue;
    const lineNos = group.map((l) => l.lineNo).join(", ");
    for (const l of group) {
      l.status = "error";
      l.message = `${l.message === `Matches PO item ${poItemNo}.` ? "" : `${l.message} `}`
        + `Lines ${lineNos} together invoice ${fmt(total, 3)} on PO item ${poItemNo}, more than its open-to-invoice qty ${fmt(Math.max(p.openQty, 0), 3)} ${p.unit}.`;
    }
  }

  if (ctx.purchaseOrder && goods.length) {
    add(out, "item", {
      key: "poItems", label: "PO item assignment", status: unmapped ? "error" : "ok",
      invoiceValue: `${goods.length} line(s)`, sapValue: `${ctx.poItems.length} PO item(s)`,
      message: unmapped ? `${unmapped} line(s) have no PO item.` : "Every invoice line is assigned to a PO item.",
    });
  }

  // Delivery costs: billed on their own line(s), or folded into the net.
  const net = num(invoice.netAmount);
  const goodsTotal = sumOrNull(goods.map((i) => num(i.amount) ?? (num(i.quantity) !== null && num(i.unitPrice) !== null ? num(i.quantity)! * num(i.unitPrice)! : null)));
  let invoicedFreight = round2(freightLines.reduce((s, i) => s + (num(i.amount) ?? 0), 0));
  let freightFolded = false;
  if (!freightLines.length && plannedFreight > 0 && net !== null && goodsTotal !== null) {
    const residual = round2(net - goodsTotal);
    if (Math.abs(residual - plannedFreight) <= Math.max(0.05, plannedFreight * opts.priceTolerance)) {
      invoicedFreight = residual;
      freightFolded = true;
    }
  }
  freightTaxCode ||= ctx.poItems.find((p) => p.PurchaseOrderItem === ctx.lines.find((l) => l.poItem)?.poItem)?.TaxCode ?? "";
  ctx.deliveryCosts = { planned: plannedFreight, invoiced: invoicedFreight, taxCode: freightTaxCode };
  if (ctx.purchaseOrder && (invoicedFreight > 0 || plannedFreight > 0)) {
    const tol = Math.max(0.05, plannedFreight * opts.priceTolerance);
    let status: CheckStatus = "ok";
    let message: string;
    if (invoicedFreight <= 0) {
      status = "info";
      message = `PO ${ctx.purchaseOrder.PurchaseOrder} plans delivery costs of ${fmt(plannedFreight)}; this invoice charges none (they may be billed separately).`;
    } else if (plannedFreight <= 0) {
      status = "error";
      message = `The invoice charges delivery costs of ${fmt(invoicedFreight)}, but PO ${ctx.purchaseOrder.PurchaseOrder} has no planned delivery costs.`;
    } else if (Math.abs(invoicedFreight - plannedFreight) > tol) {
      status = "error";
      message = `Delivery costs ${fmt(invoicedFreight)} differ from the PO's planned ${fmt(plannedFreight)} by ${fmt(invoicedFreight - plannedFreight)}.`;
    } else {
      message = `Delivery costs ${fmt(invoicedFreight)}${freightFolded ? " (included in the net amount)" : ""} match the PO; taxed with tax code ${freightTaxCode || "of the PO item"}.`;
    }
    add(out, "item", {
      key: "deliveryCosts", label: "Delivery costs (freight)", status,
      invoiceValue: fmt(invoicedFreight), sapValue: fmt(plannedFreight), message,
    });
  }

  if (ctx.purchaseOrder && expectedComplete && net !== null) {
    const expected = round2(expectedNet + (invoicedFreight > 0 ? plannedFreight : 0));
    const diff = net - expected;
    const ok = Math.abs(diff) <= Math.max(0.01, expected * opts.priceTolerance);
    add(out, "item", {
      key: "netAmount", label: "Net amount vs PO price", status: ok ? "ok" : "error",
      invoiceValue: fmt(net), sapValue: fmt(expected),
      message: ok
        ? `Invoice net matches PO price × invoiced quantity${invoicedFreight > 0 ? " plus planned delivery costs" : ""}.`
        : `Invoice net ${fmt(net)} differs from the PO value ${fmt(expected)} by ${fmt(diff)}.`,
    });
  }

  costObjectCheck(ctx, sorted, master);

  if (docs.timesheetHours !== null) {
    const hourLines = sorted.filter((i) => HOUR_UNITS.test(str(i.unit).trim()));
    if (hourLines.length) {
      const invoiced = hourLines.reduce((s, i) => s + (num(i.quantity) ?? 0), 0);
      const ok = Math.abs(invoiced - docs.timesheetHours) <= Math.max(0.01, docs.timesheetHours * 0.01);
      add(out, "item", {
        key: "timesheet", label: "Timesheet hours", status: ok ? "ok" : "warn",
        invoiceValue: fmt(invoiced), sapValue: `timesheet ${fmt(docs.timesheetHours)}`,
        message: ok ? "Invoiced hours match the attached timesheet." : "Invoiced hours differ from the attached timesheet.",
      });
    }
  }
}

function costObjectCheck(ctx: SapContext, items: ItemForSap[], master: MasterData) {
  if (!ctx.purchaseOrder) return;
  const aa = master.accountAssignments;
  const byItem = new Map<string, AccountAssignment>(aa?.ok ? aa.value.map((a) => [a.PurchaseOrderItem, a]) : []);
  const used: Array<{ line: number; gl: string; cc: string }> = ctx.lines.map((l, i) => {
    const item = items[i];
    const a = l.poItem ? byItem.get(l.poItem) : undefined;
    return { line: l.lineNo, gl: str(item?.glAccount) || a?.GLAccount || "", cc: str(item?.costCenter) || a?.CostCenter || "" };
  });
  const any = used.some((u) => u.gl || u.cc);
  if (!any) {
    add(ctx.checks, "item", {
      key: "costObjects", label: "Cost objects", status: "info", invoiceValue: "", sapValue: "",
      message: aa && !aa.ok
        ? `PO account assignment not available (${aa.error}).`
        : "No G/L account / cost center on the PO items (stock or non-account-assigned PO).",
    });
    return;
  }
  const problems: string[] = [];
  let unchecked = false;
  for (const u of used) {
    for (const [kind, id, validity] of [["G/L", u.gl, master.glValidity], ["Cost center", u.cc, master.ccValidity]] as const) {
      if (!id) continue;
      if (!validity || !validity.ok) { unchecked = true; continue; }
      const state = validity.value[id];
      if (state && state !== "ok") problems.push(`line ${u.line}: ${kind} ${id} ${state === "blocked" ? "is blocked" : "does not exist"}`);
    }
  }
  const values = [...new Set(used.flatMap((u) => [u.gl && `G/L ${u.gl}`, u.cc && `CC ${u.cc}`]).filter(Boolean))].join(", ");
  add(ctx.checks, "item", {
    key: "costObjects", label: "Cost objects",
    status: problems.length ? "error" : unchecked ? "info" : "ok",
    invoiceValue: "", sapValue: values,
    message: problems.length
      ? `Invalid cost objects: ${problems.join("; ")}.`
      : unchecked
        ? "G/L / cost center master not available - cost objects not validated."
        : "All G/L accounts and cost centers are valid.",
  });
}

// ---------------------------------------------------------------------------
// Tax
// ---------------------------------------------------------------------------

function taxChecks(ctx: SapContext, invoice: InvoiceForSap, master: MasterData, opts: CheckOptions) {
  const out = ctx.checks;
  const taxLines = invoice.taxLines ?? [];
  const hasCgstSgst = taxLines.some((t) => t.taxType === "CGST" || t.taxType === "SGST");
  const hasIgst = taxLines.some((t) => t.taxType === "IGST");

  // GST split consistency is visible on the invoice alone.
  if (hasCgstSgst || hasIgst) {
    const cgst = taxLines.filter((t) => t.taxType === "CGST").reduce((s, t) => s + (num(t.taxAmount) ?? 0), 0);
    const sgst = taxLines.filter((t) => t.taxType === "SGST").reduce((s, t) => s + (num(t.taxAmount) ?? 0), 0);
    let status: CheckStatus = "ok";
    let message = hasIgst ? "IGST (inter-state) only." : "CGST and SGST are equal (intra-state).";
    if (hasCgstSgst && hasIgst) {
      status = "error";
      message = "Invoice charges both IGST and CGST/SGST - a supply is either inter- or intra-state.";
    } else if (hasCgstSgst && Math.abs(cgst - sgst) > 0.05) {
      status = "warn";
      message = `CGST ${fmt(cgst)} and SGST ${fmt(sgst)} should be equal.`;
    }
    add(out, "tax", { key: "gstSplit", label: "GST split", status, invoiceValue: taxLines.map((t) => `${t.taxType} ${fmt(num(t.taxAmount))}`).join(", "), sapValue: "", message });
  }

  supplierTaxIdCheck(out, invoice, master);
  withholdingCheck(out, taxLines, master);

  if (!ctx.purchaseOrder) return;
  const codes = [...new Set(ctx.lines.map((l) => ctx.poItems.find((p) => p.PurchaseOrderItem === l.poItem)?.TaxCode ?? "").filter(Boolean))];
  if (!codes.length) {
    add(out, "tax", { key: "taxCode", label: "Tax codes", status: "info", invoiceValue: "", sapValue: "", message: "No tax code on the matched PO items." });
    return;
  }
  const tax = master.taxCodes;
  if (!tax || !tax.ok) {
    add(out, "tax", {
      key: "taxCode", label: "Tax codes", status: "info", invoiceValue: "", sapValue: codes.join(", "),
      message: `S/4 tax-code details not available${tax && !tax.ok ? `: ${tax.error}` : ""}.`,
    });
    return;
  }
  const known = tax.value.codes;
  const unknown = codes.filter((c) => !known[c]);
  const show = (c: string) => {
    const k = known[c];
    if (!k) return c;
    return k.rate !== null ? `${c} (${k.rate}%)` : `${c} (${k.description || k.taxProcedure})`;
  };
  add(out, "tax", {
    key: "taxCode", label: "Tax codes", status: unknown.length ? "warn" : "ok",
    invoiceValue: "", sapValue: codes.map(show).join(", "),
    message: unknown.length
      ? `Tax code(s) ${unknown.join(", ")} not returned by S/4 for PO ${ctx.purchaseOrder.PurchaseOrder}.`
      : "Tax codes confirmed by S/4.",
  });

  // Intra- vs inter-state: tax code type vs what the invoice charges.
  const types = new Set(codes.map((c) => known[c]?.taxType).filter(Boolean));
  if ((types.has("IGST") && hasCgstSgst && !hasIgst) || (types.has("CGST+SGST") && hasIgst && !hasCgstSgst)) {
    add(out, "tax", {
      key: "taxType", label: "Tax type", status: "error",
      invoiceValue: hasIgst ? "IGST" : "CGST+SGST", sapValue: [...types].join(", "),
      message: "Invoice tax type does not match the PO tax code (inter- vs intra-state).",
    });
  }

  if (unknown.length) return;

  // Zero-rated PO (every tax code 0%, e.g. ZA V2 "Input VAT Zero Rate"): no
  // tax is posted, whatever the document prints - S/4 gets gross = net.
  if (codes.every((c) => known[c].rate === 0)) {
    ctx.zeroRatedTaxCodes = codes;
    const net = linesNet(ctx);
    const printedTax = num(invoice.taxAmount)
      ?? (taxLines.some((t) => t.taxType !== "WHT") ? taxLines.filter((t) => t.taxType !== "WHT").reduce((s, t) => s + (num(t.taxAmount) ?? 0), 0) : null);
    const gross = num(invoice.grossAmount);
    const fromTax = printedTax !== null && Math.abs(printedTax) > 0.05;
    const charged = fromTax ? printedTax : gross !== null && net !== null ? Math.round((gross - net) * 100) / 100 : 0;
    const zeroOk = Math.abs(charged) <= 0.05;
    add(out, "tax", {
      key: "taxAmount", label: "Tax amount", status: zeroOk ? "ok" : "error",
      invoiceValue: fromTax ? fmt(printedTax) : zeroOk ? fmt(0) : `${fmt(charged)} (gross - net)`,
      sapValue: fmt(0),
      message: zeroOk
        ? `No tax: PO tax code ${codes.join(", ")} is 0%.`
        : `PO tax code ${codes.join(", ")} is 0% - no tax may be charged, and none is calculated. The invoice's ${fromTax ? "tax" : "gross/net difference"} of ${fmt(charged)} is not tax: correct the invoice so gross = net${net !== null ? ` ${fmt(net)}` : ""}, or reject it.`,
    });
    return;
  }

  const noRate = codes.filter((c) => known[c].rate === null);
  if (noRate.length) {
    add(out, "tax", {
      key: "taxAmount", label: "Tax amount", status: "info", invoiceValue: "", sapValue: "",
      message: `Tax amount not checked: no rate in the S/4 description of ${noRate.map((c) => `${c} ("${known[c].description}")`).join(", ")}.`,
    });
    return;
  }
  let expected = 0;
  for (const l of ctx.lines) {
    if (l.deliveryCost) continue; // taxed below with the delivery-cost tax code
    const p = ctx.poItems.find((x) => x.PurchaseOrderItem === l.poItem);
    if (!p) return; // unmapped line - can't compute
    const base = l.amount ?? (l.quantity !== null && l.unitPrice !== null ? l.quantity * l.unitPrice : null);
    if (base === null) return;
    expected += (base * (known[p.TaxCode]?.rate ?? 0)) / 100;
  }
  // Freight is taxed like the goods it ships (the PO item's tax code), as in MIRO.
  const freight = ctx.deliveryCosts;
  const freightTax = freight && freight.invoiced > 0 ? round2((freight.invoiced * (known[freight.taxCode]?.rate ?? 0)) / 100) : 0;
  expected = round2(expected + freightTax);
  const invoiced = invoiceTax(invoice);
  if (invoiced === null) {
    add(out, "tax", {
      key: "taxAmount", label: "Tax amount", status: "error", invoiceValue: "—", sapValue: fmt(expected),
      message: `Invoice states no tax amount, but the PO tax code(s) ${codes.map(show).join(", ")} give ${fmt(expected)}.`,
    });
    return;
  }
  const tol = Math.max(0.05, expected * opts.taxTolerance);
  const ok = Math.abs(invoiced - expected) <= tol;
  add(out, "tax", {
    key: "taxAmount", label: "Tax amount", status: ok ? "ok" : "error",
    invoiceValue: fmt(invoiced), sapValue: fmt(expected),
    message: (ok ? "Invoice tax matches the PO tax codes" : `Tax differs by ${fmt(invoiced - expected)} from what the PO tax codes give`)
      + (freightTax ? ` (incl. ${fmt(freightTax)} tax on delivery costs ${fmt(freight!.invoiced)}).` : "."),
  });
}

const round2 = (n: number): number => Math.round(n * 100) / 100;
const sumOrNull = (values: Array<number | null>): number | null =>
  values.some((v) => v === null) ? null : round2(values.reduce<number>((s, v) => s + v!, 0));

/** Net total of the invoice lines (as posted), or null if a line has no amount. */
function linesNet(ctx: SapContext): number | null {
  let net = 0;
  for (const l of ctx.lines) {
    const base = l.amount ?? (l.quantity !== null && l.unitPrice !== null ? l.quantity * l.unitPrice : null);
    if (base === null) return null;
    net += base;
  }
  return Math.round(net * 100) / 100;
}

function supplierTaxIdCheck(out: SapCheck[], invoice: InvoiceForSap, master: MasterData) {
  const vat = normTaxId(invoice.supplierVatId);
  const sup = master.supplier;
  const known = sup?.ok && sup.value ? sup.value.taxNumbers : null;
  if (!vat) {
    // Missing on the document: visible without SAP, and always blocking.
    add(out, "tax", {
      key: "vatId", label: "Supplier tax ID", status: "error", invoiceValue: "—", sapValue: known?.join(", ") || "",
      message: "The supplier's tax ID (VAT / TIN / GSTIN) is missing on the invoice - a tax invoice must state it.",
    });
    return;
  }
  if (known === null) {
    add(out, "tax", { key: "vatId", label: "Supplier tax ID", status: "info", invoiceValue: str(invoice.supplierVatId), sapValue: "", message: "Supplier tax numbers not available for comparison." });
    return;
  }
  const ok = known.includes(vat);
  add(out, "tax", {
    key: "vatId", label: "Supplier tax ID", status: !known.length ? "info" : ok ? "ok" : "error",
    invoiceValue: str(invoice.supplierVatId), sapValue: known.join(", ") || "none on file",
    message: !known.length ? "No tax number maintained for the supplier." : ok ? "Tax ID matches the supplier master." : "Tax ID on the invoice is not one of the supplier's tax numbers.",
  });
}

function withholdingCheck(out: SapCheck[], taxLines: NonNullable<InvoiceForSap["taxLines"]>, master: MasterData) {
  const invoiceWht = taxLines.filter((t) => t.taxType === "WHT");
  const sup = master.supplier;
  const subject = sup?.ok && sup.value ? sup.value.withholdingTax.filter((w) => w.subject) : null;
  if (subject === null) {
    if (invoiceWht.length) {
      add(out, "tax", { key: "wht", label: "Withholding tax", status: "info", invoiceValue: invoiceWht.map((t) => `${t.rate}%`).join(", "), sapValue: "", message: "Invoice shows withholding tax; supplier WHT data not available." });
    }
    return;
  }
  const sapValue = subject.map((w) => `${w.type}/${w.code}`).join(", ");
  if (invoiceWht.length && !subject.length) {
    add(out, "tax", { key: "wht", label: "Withholding tax", status: "warn", invoiceValue: invoiceWht.map((t) => `${t.rate}%`).join(", "), sapValue: "none", message: "Invoice deducts withholding tax, but the supplier is not subject to WHT in S/4." });
  } else if (subject.length) {
    add(out, "tax", { key: "wht", label: "Withholding tax", status: "ok", invoiceValue: invoiceWht.map((t) => `${t.rate}%`).join(", ") || "—", sapValue, message: `S/4 will apply withholding tax type(s) ${sapValue}.` });
  }
}

/**
 * Status per category for the stored summary + dashboard tiles. Without SAP a
 * category can't be "ok" - the few offline checks that passed (e.g. the date)
 * don't verify it - so an all-green category becomes "info" (not checked).
 */
export function categoryStatuses(ctx: SapContext): Record<CheckCategory, CheckStatus | null> {
  const by = (cat: CheckCategory) => ctx.checks.filter((c) => c.category === cat).map((c) => c.status);
  const offline = (s: CheckStatus | null): CheckStatus | null => (!ctx.available && (s === "ok" || s === null) ? "info" : s);
  return {
    header: offline(worstStatus(by("header"))),
    item: offline(worstStatus([...by("item"), ...ctx.lines.map((l) => l.status)])),
    tax: offline(worstStatus(by("tax"))),
    system: worstStatus(by("system")),
  };
}
