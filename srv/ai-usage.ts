import cds from "@sap/cds";
import { getSettings } from "./settings.js";

/**
 * AI credit accounting: one AiUsage row per Claude call (parse, classify,
 * chat turn, predict), so every dashboard can report consumption per module.
 *
 * Cost is an estimate from Anthropic's published first-party list prices
 * (USD per million tokens). Cache writes are billed at 1.25x input and cache
 * reads at 0.1x input - close enough for reporting; the real invoice is the
 * Anthropic console. Credits = costUsd x Settings.creditsPerUsd.
 */

const PRICES: Record<string, { in: number; out: number }> = {
  "claude-fable-5-2": { in: 8, out: 40 },
  "claude-fable-5-1": { in: 10, out: 50 },
  "claude-fable-5": { in: 10, out: 50 },
  "claude-opus-5-5": { in: 4, out: 20 },
  "claude-opus-5": { in: 5, out: 25 },
  "claude-opus-4-8": { in: 5, out: 25 },
  "claude-sonnet-5-5": { in: 2, out: 10 },
  "claude-sonnet-5": { in: 2, out: 10 },
  "claude-sonnet-4-6": { in: 3, out: 15 },
  "claude-haiku-5-5": { in: 0.1, out: 0.5 },
  "claude-haiku-4-5": { in: 1, out: 5 },
  "claude-haiku-4-5-20251001": { in: 1, out: 5 },
};
const UNKNOWN_MODEL_PRICE = { in: 2, out: 10 };

export type AiModule = "extractor" | "validator" | "verifier";
export type AiOperation = "parse" | "classify" | "chat" | "predict";

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

export function estimateCostUsd(model: string, u: TokenUsage): number {
  const p = PRICES[model] ?? UNKNOWN_MODEL_PRICE;
  const perTok = (usd: number) => usd / 1_000_000;
  return (
    u.inputTokens * perTok(p.in) +
    (u.cacheReadTokens ?? 0) * perTok(p.in) * 0.1 +
    (u.cacheWriteTokens ?? 0) * perTok(p.in) * 1.25 +
    u.outputTokens * perTok(p.out)
  );
}

/** Which module's budget a call on this invoice belongs to, from its workflow status. */
export function moduleForStatus(workflowStatus: string | null | undefined): AiModule {
  if (workflowStatus === "pendingValidation") return "validator";
  if (workflowStatus === "pendingVerification" || workflowStatus === "posted") return "verifier";
  return "extractor";
}

// ---------------------------------------------------------------------------
// Per-invoice credit budget
// ---------------------------------------------------------------------------

export interface CreditBudget {
  used: number;
  /** Effective limit; Infinity = unlimited. */
  limit: number;
  remaining: number;
  creditsPerUsd: number;
}

/** Effective limit: the invoice's own override, else the Settings default; 0 or less = unlimited. */
export function effectiveCreditLimit(invoiceLimit: unknown, settingsLimit: number): number {
  const own = invoiceLimit === null || invoiceLimit === undefined || invoiceLimit === "" ? NaN : Number(invoiceLimit);
  const limit = Number.isFinite(own) ? own : settingsLimit;
  return limit > 0 ? limit : Infinity;
}

/** Credits already consumed by an invoice, its effective limit, and what's left. */
export async function getInvoiceCredits(invoiceId: string): Promise<CreditBudget> {
  const [settings, inv, sum] = await Promise.all([
    getSettings(),
    cds.db.run(SELECT.one.from("invoiceai.Invoices").columns("creditLimit").where({ ID: invoiceId })),
    cds.db.run(SELECT.one.from("invoiceai.AiUsage").columns("sum(credits) as used").where({ invoice_ID: invoiceId })),
  ]);
  const used = Number(sum?.used ?? 0) || 0;
  const limit = effectiveCreditLimit(inv?.creditLimit, settings.invoiceCreditLimit);
  return { used, limit, remaining: limit - used, creditsPerUsd: settings.creditsPerUsd };
}

export const fmtCredits = (n: number) => (Number.isFinite(n) ? n.toFixed(2) : "unlimited");

export function creditLimitMessage(b: Pick<CreditBudget, "used" | "limit">): string {
  return `AI credit limit reached for this invoice (used ${fmtCredits(b.used)} of ${fmtCredits(b.limit)} credits). An administrator can extend the limit.`;
}

export class CreditLimitError extends Error {
  readonly code = 429;
  constructor(readonly budget: CreditBudget) {
    super(creditLimitMessage(budget));
  }
}

/** Throws CreditLimitError when the invoice has no credits left. */
export async function assertCreditBudget(invoiceId: string): Promise<CreditBudget> {
  const budget = await getInvoiceCredits(invoiceId);
  if (budget.remaining <= 0) throw new CreditLimitError(budget);
  return budget;
}

/** Records one Claude call. Never throws - usage accounting must not break the business action. */
export async function recordUsage(entry: {
  invoiceId: string | null;
  module: AiModule;
  operation: AiOperation;
  model: string;
  usage: TokenUsage;
  user?: string;
  costUsd?: number;
}): Promise<void> {
  try {
    const costUsd = entry.costUsd ?? estimateCostUsd(entry.model, entry.usage);
    const { creditsPerUsd } = await getSettings();
    await cds.db.run(
      INSERT.into("invoiceai.AiUsage").entries({
        invoice_ID: entry.invoiceId,
        module: entry.module,
        operation: entry.operation,
        model: entry.model,
        tokensIn: entry.usage.inputTokens,
        tokensOut: entry.usage.outputTokens,
        cacheReadTokens: entry.usage.cacheReadTokens ?? 0,
        cacheWriteTokens: entry.usage.cacheWriteTokens ?? 0,
        costUsd: Number(costUsd.toFixed(6)),
        credits: Number((costUsd * creditsPerUsd).toFixed(4)),
        user: entry.user ?? cds.context?.user?.id ?? null,
      }),
    );
  } catch (err) {
    console.error("[ai-usage] could not record usage:", err);
  }
}
