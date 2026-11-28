import { PDFParse } from "pdf-parse";
import { preloadPdfWorker } from "./pdfjs-worker.js";
import {
  emptyExtraction,
  type HeaderField,
  type InvoiceExtractionT,
  type InvoiceLineItemT,
} from "./schema.js";

/** Below this many non-whitespace characters, treat the PDF as having no usable text layer (a scan). */
const MIN_TEXT_LAYER_CHARS = 40;

export interface LocalParseResult {
  extraction: InvoiceExtractionT;
  rawText: string;
}

/**
 * Deterministic, zero-cost extraction from a digital (text-layer) PDF via
 * label-proximity heuristics, reinforced by an arithmetic reconciliation
 * check. Scanned PDFs are detected and flagged rather than silently
 * returning empty/wrong fields - the caller should re-run in LLM mode.
 */
export async function parseLocal(pdfBuffer: Buffer): Promise<LocalParseResult> {
  await preloadPdfWorker();
  const parser = new PDFParse({ data: pdfBuffer });
  try {
    const textResult = await parser.getText();
    const fullText = textResult.text ?? "";

    if (fullText.replace(/\s/g, "").length < MIN_TEXT_LAYER_CHARS) {
      return { extraction: emptyExtraction({ noTextLayer: true }), rawText: fullText };
    }

    const lines = fullText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);

    const extraction = emptyExtraction();
    extraction.noTextLayer = false;

    extractHeaderFields(lines, extraction);
    extractPaymentTerms(lines, extraction);
    extractTaxLines(lines, extraction);
    reconcileAmounts(extraction);

    const tableResult = await parser.getTable();
    // mergedTables is only populated for tables that continue across a page
    // break; a single-page table (the common case) only shows up per-page.
    const tables = tableResult.mergedTables?.length
      ? tableResult.mergedTables
      : tableResult.pages.flatMap((p) => p.tables);
    extraction.items = extractLineItems(tables);

    return { extraction, rawText: fullText };
  } finally {
    await parser.destroy();
  }
}

// ---------------------------------------------------------------------------
// Header field extraction
// ---------------------------------------------------------------------------

interface FieldSpec {
  field: HeaderField;
  labels: RegExp[];
  /** Extract + normalize the raw matched value string; return null to reject the match. */
  parse: (raw: string) => string | number | null;
}

// Order matters within amount-like fields: more specific labels are tried by
// the caller before generic ones (e.g. "grand total" before bare "total").
const FIELD_SPECS: FieldSpec[] = [
  {
    field: "invoiceNumber",
    labels: [/invoice\s*(no\.?|number|#)\s*[:\-]?/i, /rechnungsnummer\s*[:\-]?/i, /inv\.?\s*(no\.?|#)\s*[:\-]?/i],
    parse: (raw) => (raw.match(/[A-Za-z0-9][A-Za-z0-9\-\/]{2,30}/)?.[0] ?? null),
  },
  {
    field: "poNumber",
    labels: [/purchase\s*order\s*(no\.?|number)?\s*[:\-]?/i, /p\.?o\.?\s*(no\.?|number)\s*[:\-]?/i, /order\s*no\.?\s*[:\-]?/i],
    parse: (raw) => (raw.match(/[A-Za-z0-9][A-Za-z0-9\-\/]{2,30}/)?.[0] ?? null),
  },
  {
    field: "supplierVatId",
    labels: [/vat\s*(id|no\.?|number)\s*[:\-]?/i, /ust[\-\.]?idnr\.?\s*[:\-]?/i, /gstin\s*[:\-]?/i, /tax\s*id\s*[:\-]?/i],
    parse: (raw) => (raw.match(/[A-Za-z0-9][A-Za-z0-9\s\-]{4,20}/)?.[0]?.trim() ?? null),
  },
];

function extractHeaderFields(lines: string[], out: InvoiceExtractionT): void {
  for (const spec of FIELD_SPECS) {
    const hit = findByLabel(lines, spec.labels);
    if (!hit) continue;
    const parsed = spec.parse(hit.value);
    if (parsed === null) continue;
    out[spec.field] = parsed as never;
    out.fieldConfidence[spec.field] = hit.confidence;
    out.sourceSnippets![spec.field] = hit.snippet;
  }

  extractDate(lines, "invoiceDate", [/invoice\s*date\s*[:\-]?/i, /date\s*of\s*issue\s*[:\-]?/i], out);
  extractDate(lines, "dueDate", [/due\s*date\s*[:\-]?/i, /payment\s*due\s*[:\-]?/i], out);

  // Each inner array is one specificity tier, tried across the *whole* document
  // before falling back to the next tier - otherwise a generic pattern (e.g.
  // bare "vat") can steal a match from an earlier, unrelated line (e.g. "VAT
  // ID: ...") before the scan ever reaches the correct "VAT Amount: ..." line.
  extractAmount(lines, "netAmount", [
    [/sub\s*[\-]?total\s*[:\-]?/i],
    [/net\s*amount\s*[:\-]?/i],
    [/amount\s*excl\.?\s*(vat|tax)\s*[:\-]?/i],
  ], out);
  extractAmount(lines, "taxAmount", [
    [/vat\s*amount\s*[:\-]?/i],
    [/sales\s*tax\s*[:\-]?/i],
    [/tax\s*amount\s*[:\-]?/i],
    [/\bvat\b\s*[:\-]?/i],
  ], out);
  extractAmount(lines, "grossAmount", [
    [/grand\s*total\s*[:\-]?/i],
    [/amount\s*due\s*[:\-]?/i],
    [/balance\s*due\s*[:\-]?/i],
    [/invoice\s*total\s*[:\-]?/i],
    [/\btotal\b\s*[:\-]?/i],
  ], out);

  extractCurrency(lines, out);
  extractSupplierName(lines, out);
}

/** Find the first line matching one of `labels`; return the text after the label on that line, or the next non-empty line if the label is alone. */
function findByLabel(
  lines: string[],
  labels: RegExp[],
): { value: string; confidence: number; snippet: string } | null {
  for (let i = 0; i < lines.length; i++) {
    for (const label of labels) {
      const m = lines[i].match(label);
      if (!m) continue;
      const after = lines[i].slice((m.index ?? 0) + m[0].length).trim();
      if (after.length > 0) {
        return { value: after, confidence: 0.9, snippet: lines[i] };
      }
      const next = lines[i + 1];
      if (next && next.length > 0 && !labels.some((l) => l.test(next))) {
        return { value: next, confidence: 0.75, snippet: `${lines[i]} ${next}` };
      }
    }
  }
  return null;
}

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

function toIsoDate(y: number, m: number, d: number): string | null {
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  const yyyy = y < 100 ? 2000 + y : y;
  return `${yyyy.toString().padStart(4, "0")}-${m.toString().padStart(2, "0")}-${d.toString().padStart(2, "0")}`;
}

/** Parse a date string in several common invoice formats. Returns [iso, confidence] or null. */
function parseDateFlexible(raw: string): [string, number] | null {
  const s = raw.trim();

  let m = s.match(/(\d{4})-(\d{2})-(\d{2})/);
  if (m) {
    const iso = toIsoDate(+m[1], +m[2], +m[3]);
    return iso ? [iso, 0.95] : null;
  }

  m = s.match(/([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})/); // "March 5, 2024"
  if (m) {
    const mon = MONTHS[m[1].slice(0, 3).toLowerCase()];
    if (mon) {
      const iso = toIsoDate(+m[3], mon, +m[2]);
      return iso ? [iso, 0.85] : null;
    }
  }

  m = s.match(/(\d{1,2})\s+([A-Za-z]{3,9})\.?,?\s+(\d{4})/); // "5 March 2024"
  if (m) {
    const mon = MONTHS[m[2].slice(0, 3).toLowerCase()];
    if (mon) {
      const iso = toIsoDate(+m[3], mon, +m[1]);
      return iso ? [iso, 0.85] : null;
    }
  }

  m = s.match(/(\d{1,2})[\/.](\d{1,2})[\/.](\d{2,4})/); // numeric, ambiguous day/month order
  if (m) {
    const a = +m[1], b = +m[2], year = +m[3];
    if (a > 12 && b <= 12) {
      const iso = toIsoDate(year, b, a);
      return iso ? [iso, 0.85] : null;
    }
    if (b > 12 && a <= 12) {
      const iso = toIsoDate(year, a, b);
      return iso ? [iso, 0.85] : null;
    }
    // both <= 12: genuinely ambiguous (DD/MM vs MM/DD) - default to day/month (international), lower confidence
    const iso = toIsoDate(year, b, a);
    return iso ? [iso, 0.55] : null;
  }

  return null;
}

function extractDate(lines: string[], field: "invoiceDate" | "dueDate", labels: RegExp[], out: InvoiceExtractionT): void {
  const hit = findByLabel(lines, labels);
  if (!hit) return;
  const parsed = parseDateFlexible(hit.value);
  if (!parsed) return;
  const [iso, dateConfidence] = parsed;
  out[field] = iso;
  out.fieldConfidence[field] = Math.min(hit.confidence, dateConfidence);
  out.sourceSnippets![field] = hit.snippet;
}

/** Strip currency symbols/letters and normalize thousands/decimal separators (handles "1,234.56", "1.234,56", "(123.45)"). */
function normalizeAmount(raw: string): number | null {
  let s = raw.trim();
  let negative = false;
  if (/^\(.*\)$/.test(s)) {
    negative = true;
    s = s.slice(1, -1);
  }
  s = s.replace(/[^0-9.,-]/g, "");
  if (s.startsWith("-")) {
    negative = true;
    s = s.slice(1);
  }
  if (!s) return null;

  const lastComma = s.lastIndexOf(",");
  const lastDot = s.lastIndexOf(".");
  let decimalSep: "," | "." | null = null;
  if (lastComma !== -1 && lastDot !== -1) {
    decimalSep = lastComma > lastDot ? "," : ".";
  } else if (lastComma !== -1) {
    const after = s.length - lastComma - 1;
    const count = (s.match(/,/g) ?? []).length;
    decimalSep = count === 1 && after <= 2 ? "," : null;
  } else if (lastDot !== -1) {
    const after = s.length - lastDot - 1;
    const count = (s.match(/\./g) ?? []).length;
    decimalSep = count === 1 && after <= 2 ? "." : null;
  }

  let intPart: string;
  let fracPart: string;
  if (decimalSep) {
    const idx = s.lastIndexOf(decimalSep);
    intPart = s.slice(0, idx).replace(/[.,]/g, "");
    fracPart = s.slice(idx + 1);
  } else {
    intPart = s.replace(/[.,]/g, "");
    fracPart = "";
  }
  if (!intPart && !fracPart) return null;
  const num = Number.parseFloat(`${intPart || "0"}.${fracPart || "0"}`);
  if (Number.isNaN(num)) return null;
  return negative ? -num : num;
}

function extractAmount(
  lines: string[],
  field: "netAmount" | "taxAmount" | "grossAmount",
  labelTiers: RegExp[][],
  out: InvoiceExtractionT,
): void {
  if (out.fieldConfidence[field] > 0) return; // already found by a more specific label
  for (const tier of labelTiers) {
    const hit = findByLabel(lines, tier);
    if (!hit) continue;
    const amountMatch = hit.value.match(/[-(]?[\d.,]+\)?/);
    if (!amountMatch) continue;
    const value = normalizeAmount(amountMatch[0]);
    if (value === null) continue;
    out[field] = value;
    out.fieldConfidence[field] = hit.confidence;
    out.sourceSnippets![field] = hit.snippet;
    return; // stop at the first tier that produced a usable value
  }
}

const CURRENCY_SYMBOLS: Record<string, string> = { "$": "USD", "€": "EUR", "£": "GBP", "₹": "INR", "¥": "JPY" };
const CURRENCY_CODES = ["USD", "EUR", "GBP", "INR", "JPY", "CHF", "AUD", "CAD", "SGD", "CNY"];

function extractCurrency(lines: string[], out: InvoiceExtractionT): void {
  const text = lines.join(" ");
  for (const code of CURRENCY_CODES) {
    if (new RegExp(`\\b${code}\\b`).test(text)) {
      out.currency = code;
      out.fieldConfidence.currency = 0.85;
      return;
    }
  }
  for (const [symbol, code] of Object.entries(CURRENCY_SYMBOLS)) {
    if (text.includes(symbol)) {
      out.currency = code;
      out.fieldConfidence.currency = 0.6; // symbol is a weaker signal than an explicit ISO code
      return;
    }
  }
}

const GENERIC_TITLES = /^(tax\s*invoice|invoice|bill|receipt|statement|credit\s*note)\b/i;

function extractSupplierName(lines: string[], out: InvoiceExtractionT): void {
  const labels = [/\bfrom\b\s*[:\-]?/i, /\bvendor\b\s*[:\-]?/i, /\bsupplier\b\s*[:\-]?/i, /\bbill\s*from\b\s*[:\-]?/i, /\bseller\b\s*[:\-]?/i];
  const hit = findByLabel(lines, labels);
  if (hit && hit.value.length >= 2) {
    out.supplierName = hit.value;
    out.fieldConfidence.supplierName = hit.confidence;
    out.sourceSnippets!.supplierName = hit.snippet;
    return;
  }
  // Fallback: first plausible non-title line near the top of the document.
  for (const line of lines.slice(0, 10)) {
    if (line.length < 3 || line.length > 60) continue;
    if (GENERIC_TITLES.test(line)) continue;
    if (/^\d+$/.test(line)) continue;
    out.supplierName = line;
    out.fieldConfidence.supplierName = 0.4;
    out.sourceSnippets!.supplierName = line;
    return;
  }
}

// ---------------------------------------------------------------------------
// Payment terms + tax summary
// ---------------------------------------------------------------------------

const PAYMENT_TERMS_PATTERNS: RegExp[] = [
  /payment\s*terms?\s*[:\-]?\s*(.{2,60})$/i,
  /\bterms\s*[:\-]\s*(.{2,60})$/i,
  /\b((?:\d{1,2}\s*\/\s*\d{1,2}\s*,?\s*)?net\s*\d{1,3}(?:\s*days)?)\b/i,
  /\b(due\s+(?:on|upon)\s+receipt)\b/i,
];

function extractPaymentTerms(lines: string[], out: InvoiceExtractionT): void {
  for (const [i, pattern] of PAYMENT_TERMS_PATTERNS.entries()) {
    for (const line of lines) {
      const m = pattern.exec(line);
      if (!m) continue;
      const value = m[1].trim().replace(/[.;,]+$/, "");
      if (!value) continue;
      out.paymentTerms = value;
      // A labelled value is stronger evidence than a bare "Net 30" somewhere in the text.
      out.fieldConfidence.paymentTerms = i < 2 ? 0.8 : 0.65;
      out.sourceSnippets.paymentTerms = line.slice(0, 80);
      return;
    }
  }
}

// "CGST @ 9% on 1,000.00  90.00" / "VAT 19%: 190.00" / "TDS 2% -20.00"
const TAX_LINE = /\b(cgst|sgst|igst|utgst|gst|vat|mwst|tds|withholding\s*tax|wht)\b[^0-9%]{0,15}(\d{1,2}(?:[.,]\d{1,2})?)\s*%(.*)$/i;

function extractTaxLines(lines: string[], out: InvoiceExtractionT): void {
  for (const line of lines) {
    const m = TAX_LINE.exec(line);
    if (!m) continue;
    const label = m[1].toLowerCase();
    const taxType = label === "cgst" ? "CGST"
      : label === "sgst" || label === "utgst" ? "SGST"
      : label === "igst" ? "IGST"
      : label === "gst" ? "GST"
      : label === "vat" || label === "mwst" ? "VAT"
      : "WHT";
    const rate = normalizeAmount(m[2]) ?? 0;
    const amounts = (m[3].match(/-?[\d.,]+\d/g) ?? []).map((a) => normalizeAmount(a)).filter((n): n is number => n !== null);
    if (!amounts.length) continue;
    const taxAmount = Math.abs(amounts[amounts.length - 1]);
    const baseAmount = amounts.length > 1 ? Math.abs(amounts[0]) : 0;
    out.taxLines.push({ taxType, rate, baseAmount, taxAmount });
  }
}

// ---------------------------------------------------------------------------
// Reconciliation
// ---------------------------------------------------------------------------

function reconcileAmounts(out: InvoiceExtractionT): void {
  const { netAmount, taxAmount, grossAmount } = out;
  if (netAmount === null || taxAmount === null || grossAmount === null) return;
  const tolerance = Math.max(0.05, Math.abs(grossAmount) * 0.01);
  const ok = Math.abs(netAmount + taxAmount - grossAmount) <= tolerance;
  out.reconciliationOk = ok;
  if (!ok) {
    for (const f of ["netAmount", "taxAmount", "grossAmount"] as const) {
      out.fieldConfidence[f] *= 0.5;
    }
  }
}

// ---------------------------------------------------------------------------
// Line items from detected tables
// ---------------------------------------------------------------------------

const COLUMN_KEYWORDS: Record<"description" | "quantity" | "unitPrice" | "amount" | "taxRate" | "unit" | "materialNumber", RegExp> = {
  unit: /^\s*(uom|unit|units)\s*$/i,
  materialNumber: /\b(sku|material|article|part\s*(no|number|#))\b/i,
  description: /\b(description|item|product|particulars)\b/i,
  quantity: /\b(qty|quantity)\b/i,
  unitPrice: /\b(unit\s*price|rate|price)\b/i,
  amount: /\b(amount|total|line\s*total|sub\s*total)\b/i,
  taxRate: /\b(tax\s*rate|vat\s*%|tax\s*%|vat\s*rate)\b/i,
};

function extractLineItems(tables: string[][][]): InvoiceLineItemT[] {
  for (const table of tables) {
    if (table.length < 2) continue;
    const header = table[0];
    const columns: Partial<Record<keyof typeof COLUMN_KEYWORDS, number>> = {};
    header.forEach((cell, idx) => {
      for (const [key, pattern] of Object.entries(COLUMN_KEYWORDS) as [keyof typeof COLUMN_KEYWORDS, RegExp][]) {
        if (pattern.test(cell)) columns[key] = idx;
      }
    });
    // Need at minimum a description column and one numeric column to call this a line-items table.
    if (columns.description === undefined || (columns.amount === undefined && columns.unitPrice === undefined)) {
      continue;
    }

    const items: InvoiceLineItemT[] = [];
    for (const row of table.slice(1)) {
      const description = columns.description !== undefined ? row[columns.description]?.trim() : undefined;
      if (!description || /^(sub)?total\b/i.test(description)) continue; // footer/summary row

      const quantity = columns.quantity !== undefined ? normalizeAmount(row[columns.quantity] ?? "") : null;
      const unitPrice = columns.unitPrice !== undefined ? normalizeAmount(row[columns.unitPrice] ?? "") : null;
      const amount = columns.amount !== undefined ? normalizeAmount(row[columns.amount] ?? "") : null;
      const taxRate = columns.taxRate !== undefined ? normalizeAmount(row[columns.taxRate] ?? "") : null;

      let confidence = 0.5;
      if (quantity !== null && unitPrice !== null && amount !== null) {
        const expected = quantity * unitPrice;
        confidence = Math.abs(expected - amount) <= Math.max(0.05, Math.abs(amount) * 0.02) ? 0.85 : 0.45;
      }

      const unit = columns.unit !== undefined ? (row[columns.unit] ?? "").trim() : "";
      const materialNumber = columns.materialNumber !== undefined ? (row[columns.materialNumber] ?? "").trim() : "";
      items.push({ description, quantity, unitPrice, amount, taxRate, unit, materialNumber, confidence });
    }
    if (items.length > 0) return items;
  }
  return [];
}
