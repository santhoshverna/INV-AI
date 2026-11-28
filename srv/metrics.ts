/**
 * Dashboard KPIs per role (Extractor / Validator / Verifier).
 *
 * computeMetrics() is a pure function over plain rows so the definitions are
 * unit-testable; loadMetricsData() in invoice-service.ts feeds it. Volumes
 * are per-tenant invoice counts, so aggregating in JS is fine; move to SQL
 * aggregates if a tenant ever holds hundreds of thousands of invoices.
 *
 * Range semantics: "pending ..." KPIs are the current queue (not
 * range-limited); everything else counts what happened inside [from, to).
 */

export type Role = "Extractor" | "Validator" | "Verifier";

export interface MetricsData {
  invoices: Array<{
    ID: string; createdBy: string | null; createdAt: string | null; status: string | null; workflowStatus: string | null;
    submittedAt: string | null; validatedAt: string | null; validatedBy: string | null; modified: boolean | null;
    overallConfidence: number | string | null; autoPosted: boolean | null; postedAt: string | null;
    verificationStatus: string | null; headerCheck: string | null; itemCheck: string | null; taxCheck: string | null;
  }>;
  parseRuns: Array<{ invoice_ID: string; startedAt: string | null; durationMs: number | null; error: string | null }>;
  events: Array<{ invoice_ID: string; action: string; createdBy: string | null; createdAt: string | null }>;
  usage: Array<{ invoice_ID: string | null; module: string | null; credits: number | string | null; costUsd: number | string | null; createdAt: string | null; user: string | null }>;
}

export interface Kpi {
  key: string;
  value: number | null;
  unit: "count" | "percent" | "hours" | "minutes" | "seconds" | "credits";
}

export interface ProductivityRow {
  user: string;
  approved: number;
  rejected: number;
  corrections: number;
  overrides: number;
  avgMinutes: number | null;
}

export interface MetricsResult {
  role: Role;
  from: string;
  to: string;
  scope: "own" | "all";
  kpis: Kpi[];
  productivity?: ProductivityRow[];
  credits: { total: number; costUsd: number };
}

const n = (v: unknown): number => {
  const x = Number(v);
  return Number.isFinite(x) ? x : 0;
};
const inRange = (ts: string | null | undefined, from: string, to: string) => Boolean(ts) && ts! >= from && ts! < to;
const avg = (xs: number[]): number | null => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const round = (v: number | null, d = 1): number | null => (v === null ? null : Number(v.toFixed(d)));
const diffMs = (a: string | null, b: string | null): number | null =>
  a && b ? new Date(b).getTime() - new Date(a).getTime() : null;
const pct = (num: number, den: number): number | null => (den ? round((num / den) * 100) : null);
const isMismatch = (s: string | null) => s === "error" || s === "warn";

export function computeMetrics(
  data: MetricsData,
  role: Role,
  opts: { user: string; scope: "own" | "all"; from: string; to: string },
): MetricsResult {
  const { from, to, user, scope } = opts;
  // Extractors see their own uploads only (unless admin scope).
  const invoices = role === "Extractor" && scope === "own" ? data.invoices.filter((i) => i.createdBy === user) : data.invoices;
  const ids = new Set(invoices.map((i) => i.ID));
  const events = data.events.filter((e) => ids.has(e.invoice_ID) && inRange(e.createdAt, from, to));
  const moduleName = role.toLowerCase();
  const usage = data.usage.filter((u) => u.module === moduleName && inRange(u.createdAt, from, to) && (!u.invoice_ID || ids.has(u.invoice_ID)));
  const credits = { total: round(usage.reduce((s, u) => s + n(u.credits), 0), 2) ?? 0, costUsd: round(usage.reduce((s, u) => s + n(u.costUsd), 0), 4) ?? 0 };
  const count = (action: string) => events.filter((e) => e.action === action).length;

  if (role === "Extractor") {
    const received = invoices.filter((i) => inRange(i.createdAt, from, to));
    const extracted = received.filter((i) => i.status === "parsed");
    const failed = received.filter((i) => i.status === "failed");
    const runs = data.parseRuns.filter((r) => ids.has(r.invoice_ID) && inRange(r.startedAt, from, to) && !r.error && r.durationMs !== null);
    const conf = extracted.map((i) => i.overallConfidence).filter((c) => c !== null && c !== "").map(n);
    const turnaround = received.map((i) => diffMs(i.createdAt, i.submittedAt)).filter((x): x is number => x !== null);
    return {
      role, from, to, scope, credits,
      kpis: [
        { key: "received", value: received.length, unit: "count" },
        { key: "extracted", value: extracted.length, unit: "count" },
        { key: "successRate", value: pct(extracted.length, extracted.length + failed.length), unit: "percent" },
        { key: "pendingValidation", value: invoices.filter((i) => i.workflowStatus === "pendingValidation").length, unit: "count" },
        { key: "failed", value: failed.length, unit: "count" },
        { key: "aiCredits", value: credits.total, unit: "credits" },
        { key: "avgConfidence", value: conf.length ? round(avg(conf)! * 100) : null, unit: "percent" },
        { key: "avgTurnaround", value: round(avg(turnaround) === null ? null : avg(turnaround)! / 3_600_000), unit: "hours" },
        { key: "avgParseTime", value: round(avg(runs.map((r) => n(r.durationMs))) === null ? null : avg(runs.map((r) => n(r.durationMs)))! / 1000), unit: "seconds" },
      ],
    };
  }

  if (role === "Validator") {
    const approvedEvents = events.filter((e) => e.action === "approve");
    const approvedIds = new Set(approvedEvents.map((e) => e.invoice_ID));
    const byId = new Map(invoices.map((i) => [i.ID, i]));
    const valTimes = invoices
      .filter((i) => inRange(i.validatedAt, from, to))
      .map((i) => diffMs(i.submittedAt, i.validatedAt))
      .filter((x): x is number => x !== null && x >= 0);
    const users = [...new Set(events.filter((e) => ["approve", "reject", "correct", "override"].includes(e.action)).map((e) => e.createdBy ?? ""))]
      .filter(Boolean)
      .filter((u) => scope === "all" || u === user)
      .sort();
    const productivity: ProductivityRow[] = users.map((u) => {
      const mine = events.filter((e) => e.createdBy === u);
      const times = invoices
        .filter((i) => i.validatedBy === u && inRange(i.validatedAt, from, to))
        .map((i) => diffMs(i.submittedAt, i.validatedAt))
        .filter((x): x is number => x !== null && x >= 0);
      return {
        user: u,
        approved: mine.filter((e) => e.action === "approve").length,
        rejected: mine.filter((e) => e.action === "reject").length,
        corrections: mine.filter((e) => e.action === "correct").length,
        overrides: mine.filter((e) => e.action === "override").length,
        avgMinutes: round(avg(times) === null ? null : avg(times)! / 60_000),
      };
    });
    return {
      role, from, to, scope, credits, productivity,
      kpis: [
        { key: "pendingValidation", value: invoices.filter((i) => i.workflowStatus === "pendingValidation").length, unit: "count" },
        { key: "validated", value: approvedIds.size, unit: "count" },
        { key: "modified", value: [...approvedIds].filter((id) => byId.get(id)?.modified).length, unit: "count" },
        { key: "rejected", value: count("reject"), unit: "count" },
        { key: "avgValidationTime", value: round(avg(valTimes) === null ? null : avg(valTimes)! / 60_000), unit: "minutes" },
        { key: "overrides", value: count("override"), unit: "count" },
        { key: "aiCredits", value: credits.total, unit: "credits" },
      ],
    };
  }

  // Verifier
  const reached = invoices.filter((i) => i.validatedAt); // everything a Validator approved at some point
  const succeeded = count("post") + count("autoPost");
  const attempts = succeeded + count("postFailed");
  const open = reached.filter((i) => i.workflowStatus === "pendingVerification");
  return {
    role, from, to, scope, credits,
    kpis: [
      { key: "pendingVerification", value: open.length, unit: "count" },
      { key: "posted", value: succeeded, unit: "count" },
      { key: "postingSuccessRate", value: pct(succeeded, attempts), unit: "percent" },
      { key: "verificationFailures", value: open.filter((i) => i.verificationStatus === "error").length, unit: "count" },
      { key: "headerMismatches", value: open.filter((i) => isMismatch(i.headerCheck)).length, unit: "count" },
      { key: "itemMismatches", value: open.filter((i) => isMismatch(i.itemCheck)).length, unit: "count" },
      { key: "taxMismatches", value: open.filter((i) => isMismatch(i.taxCheck)).length, unit: "count" },
      { key: "autoPosted", value: reached.filter((i) => i.autoPosted && inRange(i.postedAt, from, to)).length, unit: "count" },
      { key: "aiCredits", value: credits.total, unit: "credits" },
    ],
  };
}
