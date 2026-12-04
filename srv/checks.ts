import type { CheckStatus, InvoiceForSap, ItemForSap, SapCheck, SapContext, SapLineCheck, SapPoItem } from "./sap-lookup.js";
import type { AccountAssignment, Lookup, PoTaxCodes, SupplierMaster } from "./sap-master.js";
import { normTaxId } from "./sap-master.js";

/**
 * Verifier checks: header, item and tax validation of the extracted invoice
 * against S/4 master and transaction data. Pure functions over an already
 * loaded SapContext (srv/sap-lookup.ts does the fetching), so the rules are
 * unit-testable without an SAP system.
 *
 * Status semantics: error = must be fixed before posting, warn = mismatch a
 * human should look at, ok = verified, info = could not be checked / FYI.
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

export function suggestPoItem(item: ItemForSap, index: number, poItems: SapPoItem[], taken: Set<string>): string | null {
  if (item.poItem && poItems.some((p) => p.PurchaseOrderItem === stripZeros(item.poItem!))) return stripZeros(item.poItem);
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
  const score = similarity(str(invoice.supplierName), m.SupplierName);
  add(out, "header", {
    key: "vendor", label: "Vendor", status: score >= 0.5 ? "ok" : "warn",
    invoiceValue: str(invoice.supplierName) || "—", sapValue: `${m.Supplier} ${m.SupplierName}`,
    message: score >= 0.5
      ? `Invoice supplier matches S/4 supplier ${m.Supplier}.`
      : `Invoice supplier name differs from S/4 supplier ${m.Supplier} "${m.SupplierName}".`,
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
  let expectedNet = 0;
  let expectedComplete = sorted.length > 0;
  let unmapped = 0;

  sorted.forEach((item, index) => {
    const poItem = ctx.poItems.length ? suggestPoItem(item, index, ctx.poItems, taken) : null;
    if (poItem) taken.add(poItem);
    const p = ctx.poItems.find((x) => x.PurchaseOrderItem === poItem);
    const qty = num(item.quantity);
    const price = num(item.unitPrice);
    const amount = num(item.amount);
    let status: CheckStatus = "ok";
    const notes: string[] = [];

    if (qty !== null && price !== null && amount !== null && Math.abs(qty * price - amount) > Math.max(0.05, Math.abs(amount) * opts.priceTolerance)) {
      status = "warn";
      notes.push(`Qty × price ${fmt(qty * price)} ≠ line amount ${fmt(amount)}.`);
    }
    if (!p) {
      if (status === "ok") status = ctx.poItems.length ? "warn" : "info";
      notes.push(ctx.poItems.length ? "No matching PO item - pick one before posting." : "No PO items to match against.");
      expectedComplete = false;
      unmapped++;
    } else {
      if (qty !== null && qty > p.openQty + 1e-6) {
        status = "error";
        notes.push(`Qty ${fmt(qty, 3)} exceeds open-to-invoice qty ${fmt(p.openQty, 3)} ${p.unit}.`);
      }
      if (price !== null && p.unitPrice > 0 && Math.abs(price - p.unitPrice) / p.unitPrice > opts.priceTolerance) {
        if (status === "ok") status = "warn";
        notes.push(`Unit price ${fmt(price)} vs PO ${fmt(p.unitPrice)}.`);
      }
      if (qty !== null) expectedNet += qty * p.unitPrice;
      else expectedComplete = false;
      if (!notes.length) notes.push(`Matches PO item ${p.PurchaseOrderItem}.`);
    }
    const line: SapLineCheck = {
      itemId: item.ID,
      lineNo: item.lineNo ?? index + 1,
      description: str(item.description),
      quantity: qty,
      unitPrice: price,
      amount,
      poItem,
      status,
      message: notes.join(" "),
    };
    ctx.lines.push(line);
  });

  if (ctx.purchaseOrder && sorted.length) {
    add(out, "item", {
      key: "poItems", label: "PO item assignment", status: unmapped ? "warn" : "ok",
      invoiceValue: `${sorted.length} line(s)`, sapValue: `${ctx.poItems.length} PO item(s)`,
      message: unmapped ? `${unmapped} line(s) have no PO item.` : "Every invoice line is assigned to a PO item.",
    });
  }

  const net = num(invoice.netAmount);
  if (ctx.purchaseOrder && expectedComplete && net !== null) {
    const diff = net - expectedNet;
    const ok = Math.abs(diff) <= Math.max(0.01, expectedNet * opts.priceTolerance);
    add(out, "item", {
      key: "netAmount", label: "Net amount vs PO price", status: ok ? "ok" : "warn",
      invoiceValue: fmt(net), sapValue: fmt(expectedNet),
      message: ok ? "Invoice net matches PO price × invoiced quantity." : `Difference of ${fmt(diff)}.`,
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
      key: "taxAmount", label: "Tax amount", status: zeroOk ? "ok" : "warn",
      invoiceValue: fromTax ? fmt(printedTax) : zeroOk ? fmt(0) : `${fmt(charged)} (gross - net)`,
      sapValue: fmt(0),
      message: zeroOk
        ? `No tax: PO tax code ${codes.join(", ")} is 0%.`
        : `PO tax code ${codes.join(", ")} is 0% - no tax is posted. The invoice's ${fromTax ? "tax" : "gross/net difference"} of ${fmt(charged)} is ignored; S/4 gets gross = net${net !== null ? ` ${fmt(net)}` : ""}.`,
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
    const p = ctx.poItems.find((x) => x.PurchaseOrderItem === l.poItem);
    if (!p) return; // unmapped line - can't compute
    const base = l.amount ?? (l.quantity !== null && l.unitPrice !== null ? l.quantity * l.unitPrice : null);
    if (base === null) return;
    expected += (base * (known[p.TaxCode]?.rate ?? 0)) / 100;
  }
  const nonWht = taxLines.filter((t) => t.taxType !== "WHT");
  const invoiced = num(invoice.taxAmount) ?? (nonWht.length ? nonWht.reduce((s, t) => s + (num(t.taxAmount) ?? 0), 0) : null);
  if (invoiced === null) {
    add(out, "tax", { key: "taxAmount", label: "Tax amount", status: "warn", invoiceValue: "—", sapValue: fmt(expected), message: "Invoice states no tax amount." });
    return;
  }
  const tol = Math.max(0.05, expected * opts.taxTolerance);
  const ok = Math.abs(invoiced - expected) <= tol;
  add(out, "tax", {
    key: "taxAmount", label: "Tax amount", status: ok ? "ok" : "error",
    invoiceValue: fmt(invoiced), sapValue: fmt(expected),
    message: ok ? "Invoice tax matches the PO tax codes." : `Tax differs by ${fmt(invoiced - expected)} from what the PO tax codes give.`,
  });
}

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
  if (!vat) return;
  if (!sup || !sup.ok || !sup.value) {
    add(out, "tax", { key: "vatId", label: "Supplier tax ID", status: "info", invoiceValue: str(invoice.supplierVatId), sapValue: "", message: "Supplier tax numbers not available for comparison." });
    return;
  }
  const known = sup.value.taxNumbers;
  const ok = known.includes(vat);
  add(out, "tax", {
    key: "vatId", label: "Supplier tax ID", status: !known.length ? "info" : ok ? "ok" : "warn",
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
