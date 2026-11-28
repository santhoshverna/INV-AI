import cds from "@sap/cds";

/** Fallback when the Settings row is missing (should only happen if the DB wasn't seeded). */
export const DEFAULT_MODEL = "claude-sonnet-5";

const SETTINGS_ID = "default";

export interface AppSettings {
  model: string;
  /** Validator: AI confidence at/above which a field is read-only without an override. */
  confidenceThreshold: number;
  autoPostEnabled: boolean;
  autoPostMaxAmount: number;
  priceTolerance: number;
  taxTolerance: number;
  creditsPerUsd: number;
  /** Default AI credit limit per invoice (0 = unlimited). Invoices.creditLimit overrides it. */
  invoiceCreditLimit: number;
}

export const DEFAULT_SETTINGS: AppSettings = {
  model: DEFAULT_MODEL,
  confidenceThreshold: 0.9,
  autoPostEnabled: false,
  autoPostMaxAmount: 10000,
  priceTolerance: 0.01,
  taxTolerance: 0.01,
  creditsPerUsd: 100,
  invoiceCreditLimit: 100,
};

const numOr = (v: unknown, fallback: number): number => {
  if (v === null || v === undefined || v === "") return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};

/** All app-wide settings, with defaults filled in for anything unset. */
export async function getSettings(): Promise<AppSettings> {
  const row = await cds.db.run(SELECT.one.from("invoiceai.Settings").where({ ID: SETTINGS_ID }));
  if (!row) return { ...DEFAULT_SETTINGS };
  return {
    model: row.model || DEFAULT_MODEL,
    confidenceThreshold: numOr(row.confidenceThreshold, DEFAULT_SETTINGS.confidenceThreshold),
    autoPostEnabled: row.autoPostEnabled === true || row.autoPostEnabled === 1,
    autoPostMaxAmount: numOr(row.autoPostMaxAmount, DEFAULT_SETTINGS.autoPostMaxAmount),
    priceTolerance: numOr(row.priceTolerance, DEFAULT_SETTINGS.priceTolerance),
    taxTolerance: numOr(row.taxTolerance, DEFAULT_SETTINGS.taxTolerance),
    creditsPerUsd: numOr(row.creditsPerUsd, DEFAULT_SETTINGS.creditsPerUsd),
    invoiceCreditLimit: numOr(row.invoiceCreditLimit, DEFAULT_SETTINGS.invoiceCreditLimit),
  };
}

/** The one configurable Anthropic model, shared by LLM/vision invoice parsing and the chat agent. */
export async function getModelSetting(): Promise<string> {
  return (await getSettings()).model;
}
