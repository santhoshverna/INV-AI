import type { SapContext } from "./sap-lookup.js";

/**
 * Whether an approved invoice may be posted to S/4 without a Verifier.
 * Deliberately strict: anything other than a fully green verification keeps
 * the invoice in the Verifier's queue, with the reasons recorded.
 */
export interface AutoPostDecision {
  eligible: boolean;
  reasons: string[];
}

export function autoPostDecision(
  settings: { autoPostEnabled: boolean; autoPostMaxAmount: number },
  invoice: { grossAmount: number | string | null; workflowStatus: string },
  ctx: SapContext,
): AutoPostDecision {
  const reasons: string[] = [];
  if (!settings.autoPostEnabled) reasons.push("Auto-posting is switched off.");
  if (invoice.workflowStatus !== "pendingVerification") reasons.push(`Invoice is '${invoice.workflowStatus}', not pending verification.`);
  const gross = invoice.grossAmount === null || invoice.grossAmount === "" ? null : Number(invoice.grossAmount);
  if (gross === null || !Number.isFinite(gross)) reasons.push("Gross amount is missing.");
  else if (gross > settings.autoPostMaxAmount) reasons.push(`Gross amount ${gross.toFixed(2)} exceeds the auto-post limit ${settings.autoPostMaxAmount.toFixed(2)}.`);
  if (!ctx.available) reasons.push(`SAP unavailable: ${ctx.error ?? "unknown error"}.`);
  if (!ctx.purchaseOrder) reasons.push("No purchase order found in S/4.");
  if (ctx.duplicates.length) reasons.push("A posted invoice with the same reference exists.");
  const failing = ctx.checks.filter((c) => c.status === "error" || c.status === "warn");
  if (failing.length) reasons.push(`Checks not green: ${failing.map((c) => `${c.label} (${c.status})`).join(", ")}.`);
  if (!ctx.lines.length) reasons.push("Invoice has no line items.");
  const badLines = ctx.lines.filter((l) => l.status !== "ok" || !l.poItem);
  if (badLines.length) reasons.push(`Line(s) ${badLines.map((l) => l.lineNo).join(", ")} not matched cleanly to a PO item.`);
  return { eligible: reasons.length === 0, reasons };
}
