import cds from "@sap/cds";
import type { z } from "zod";
import { sapErrorMessage } from "./sap-lookup.js";
import {
  parseSapRows, sapTaxCodeSchema, SapBpTaxNumber, SapBpTaxNumberHit, SapCostCenter, SapGlAccount, SapPoAccountAssignment,
  SapPurchaseOrder, SapPurchaseOrderItemOfPo, SapSupplier, SapSupplierCompany, SapSupplierWithholdingTax,
} from "./sap-schemas.js";

/**
 * Master-data lookups for the Verifier checks and predictions, against the
 * S/4 APIs declared in package.json#cds.requires (all via the SAPDCD
 * destination):
 *
 *   API_BUSINESS_PARTNER               supplier, company data, WHT, tax numbers
 *   API_GLACCOUNTINCHARTOFACCOUNTS_SRV G/L account per company code
 *   API_COSTCENTER_SRV                 cost centers
 *   ZFI_TAXCODE_SRV                    tax codes + rates (custom; see TAXCODE_* below)
 *
 * These services are consumed untyped (raw OData V2 GETs, no imported EDMX),
 * so a missing/unreachable service degrades to `{ ok: false }` and the
 * matching checks report "info - not available" instead of failing.
 */

export const BP = "API_BUSINESS_PARTNER";
export const GL = "API_GLACCOUNTINCHARTOFACCOUNTS_SRV";
export const CC = "API_COSTCENTER_SRV";
export const TAXCODE = "ZFI_TAXCODE_SRV";
const PO = "ZAPI_PURCHASEORDER_PROCESS_SRV";

// The tax-code service is custom: entity set and field names are configurable
// in package.json#cds.requires.ZFI_TAXCODE_SRV.{entitySet,fields} once the ABAP
// team confirms them. Defaults below are an assumption.
interface TaxCodeServiceConfig {
  entitySet: string;
  fields: { country: string; taxCode: string; rate: string; taxType: string; description: string };
}
const TAXCODE_DEFAULTS: TaxCodeServiceConfig = {
  entitySet: "TaxCodeSet",
  fields: { country: "Country", taxCode: "TaxCode", rate: "Rate", taxType: "TaxType", description: "Description" },
};

export type Lookup<T> = { ok: true; value: T } | { ok: false; error: string };

export interface SupplierMaster {
  Supplier: string;
  SupplierName: string;
  postingBlocked: boolean;
  taxNumbers: string[]; // VAT IDs / GSTIN / tax numbers, normalized (no spaces, upper case)
  company: { CompanyCode: string; PaymentTerms: string; paymentBlocked: boolean; deleted: boolean } | null;
  withholdingTax: Array<{ type: string; code: string; subject: boolean }>;
}

export interface TaxCodeInfo {
  country: string;
  taxCode: string;
  rate: number;
  taxType: string;
  description: string;
}

export interface AccountAssignment {
  PurchaseOrderItem: string;
  GLAccount: string;
  CostCenter: string;
}

const str = (v: unknown): string => (v === null || v === undefined ? "" : String(v));
export const normTaxId = (s: string | null | undefined): string => str(s).replace(/[\s.\-/]/g, "").toUpperCase();
const lit = (s: string): string => `'${s.replace(/'/g, "''")}'`;
const stripZeros = (s: string): string => s.replace(/^0+(?=\d)/, "");

/** V2 responses arrive as { d: { results: [...] } }, { results: [...] } or a plain array, depending on the CAP version. */
function rows(res: unknown): Array<Record<string, unknown>> {
  const r = res as any;
  const v = r?.d?.results ?? r?.results ?? r?.d ?? r?.value ?? r;
  return Array.isArray(v) ? v : v && typeof v === "object" ? [v] : [];
}

/** GET + validate: `path` is "/EntitySet?query"; rows are checked against `schema` (throws SapDataError). */
async function get<S extends z.ZodType>(service: string, path: string, schema: S): Promise<Array<z.output<S>>> {
  const srv = await cds.connect.to(service);
  const entity = path.slice(1).split("?")[0];
  return parseSapRows(entity, schema, rows(await srv.send({ method: "GET", path })));
}

async function attempt<T>(fn: () => Promise<T>): Promise<Lookup<T>> {
  try {
    return { ok: true, value: await fn() };
  } catch (err) {
    return { ok: false, error: sapErrorMessage(err) };
  }
}

const q = (params: Record<string, string>): string =>
  Object.entries(params)
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join("&");

/** Supplier master incl. company-code data, withholding tax types and tax numbers. */
export function loadSupplier(supplier: string, companyCode: string | null): Promise<Lookup<SupplierMaster | null>> {
  return attempt(async () => {
    const [head] = await get(BP, `/A_Supplier?${q({
      $filter: `Supplier eq ${lit(supplier)}`,
      // Only fields verified against the live system (A_Supplier has no
      // BusinessPartner / TaxNumber2 there; one unknown $select field makes
      // Gateway reject the whole request).
      $select: "Supplier,SupplierName,PostingIsBlocked,DeletionIndicator,TaxNumber1,VATRegistration",
      $top: "1",
    })}`, SapSupplier);
    if (!head) return null;
    // S/4 creates suppliers as business partners with the same number.
    const bp = supplier;
    const [companies, wht, taxNos] = await Promise.all([
      companyCode
        ? get(BP, `/A_SupplierCompany?${q({
          $filter: `Supplier eq ${lit(supplier)} and CompanyCode eq ${lit(companyCode)}`,
          $select: "CompanyCode,PaymentTerms,PaymentBlockingReason,SupplierIsBlockedForPosting",
        })}`, SapSupplierCompany)
        : Promise.resolve([]),
      companyCode
        ? get(BP, `/A_SupplierWithHoldingTax?${q({
          $filter: `Supplier eq ${lit(supplier)} and CompanyCode eq ${lit(companyCode)}`,
          $select: "WithholdingTaxType,WithholdingTaxCode,IsWithholdingTaxSubject",
        })}`, SapSupplierWithholdingTax)
        : Promise.resolve([]),
      get(BP, `/A_BusinessPartnerTaxNumber?${q({ $filter: `BusinessPartner eq ${lit(bp)}`, $select: "BPTaxType,BPTaxNumber" })}`, SapBpTaxNumber)
        .catch(() => []),
    ]);
    const c = companies[0];
    return {
      Supplier: head.Supplier,
      SupplierName: head.SupplierName,
      postingBlocked: head.PostingIsBlocked || Boolean(c?.SupplierIsBlockedForPosting),
      taxNumbers: [
        ...new Set(
          [head.TaxNumber1, head.VATRegistration, ...taxNos.map((t) => t.BPTaxNumber)]
            .map((t) => normTaxId(t))
            .filter(Boolean),
        ),
      ],
      company: c
        ? {
          CompanyCode: c.CompanyCode,
          PaymentTerms: c.PaymentTerms,
          paymentBlocked: Boolean(c.PaymentBlockingReason.trim()),
          deleted: head.DeletionIndicator,
        }
        : null,
      withholdingTax: wht.map((w) => ({
        type: w.WithholdingTaxType,
        code: w.WithholdingTaxCode,
        subject: w.IsWithholdingTaxSubject,
      })),
    };
  });
}

export interface SupplierCandidate {
  Supplier: string;
  SupplierName: string;
  matchedBy: "taxNumber" | "name";
}

/** Supplier search for the vendor-number prediction: by tax number first, then by name words. */
export function searchSuppliers(name: string | null, taxId: string | null): Promise<Lookup<SupplierCandidate[]>> {
  return attempt(async () => {
    const out: SupplierCandidate[] = [];
    const tax = normTaxId(taxId);
    if (tax) {
      const hits = await get(BP, `/A_BusinessPartnerTaxNumber?${q({ $filter: `BPTaxNumber eq ${lit(tax)}`, $select: "BusinessPartner", $top: "5" })}`, SapBpTaxNumberHit);
      for (const h of hits) {
        const [sup] = await get(BP, `/A_Supplier?${q({ $filter: `Supplier eq ${lit(h.BusinessPartner)}`, $select: "Supplier,SupplierName", $top: "1" })}`, SapSupplier);
        if (sup) out.push({ Supplier: sup.Supplier, SupplierName: sup.SupplierName, matchedBy: "taxNumber" });
      }
      if (!out.length) {
        // Many systems keep the VAT ID only on the supplier itself.
        const byVat = await get(BP, `/A_Supplier?${q({ $filter: `VATRegistration eq ${lit(tax)}`, $select: "Supplier,SupplierName", $top: "5" })}`, SapSupplier);
        out.push(...byVat.map((s) => ({ Supplier: s.Supplier, SupplierName: s.SupplierName, matchedBy: "taxNumber" as const })));
      }
      if (out.length) return out;
    }
    return searchSuppliersByName(str(name));
  });
}

// Words that appear in thousands of supplier names and select nothing
// (verified live: "Nigeria" alone returned 20 unrelated suppliers).
const GENERIC_NAME_WORDS = new Set([
  "gmbh", "inc", "ltd", "llc", "corp", "corporation", "pvt", "plc", "the", "and", "limited", "company", "co",
  "nigeria", "nig", "global", "services", "service", "international", "intl", "industries", "industry", "enterprise",
  "enterprises", "trading", "group", "holdings", "africa", "technologies", "technology", "solutions", "ventures", "sa", "ag",
]);

/**
 * Name search in steps, stopping at the first that yields a strong match:
 * exact name, whole name as substring, then each distinctive word (most
 * distinctive first). SAP Gateway compares case-sensitively, so each term is
 * also tried in upper and title case.
 */
async function searchSuppliersByName(name: string): Promise<SupplierCandidate[]> {
  const clean = name.trim().replace(/\s+/g, " ");
  if (!clean) return [];
  const found = new Map<string, SupplierCandidate>();
  const strong = () => [...found.values()].some((c) => similarityOf(clean, c.SupplierName) >= 0.8);
  const variants = (t: string) => [...new Set([t, t.toUpperCase(), t.replace(/\b\w/g, (c) => c.toUpperCase())])];
  const run = async (filter: string, top = 20) => {
    const hits = await get(BP, `/A_Supplier?${q({ $filter: filter, $select: "Supplier,SupplierName", $top: String(top) })}`, SapSupplier);
    for (const h of hits) found.set(h.Supplier, { Supplier: h.Supplier, SupplierName: h.SupplierName, matchedBy: "name" });
  };

  for (const v of variants(clean)) await run(`SupplierName eq ${lit(v)}`, 10);
  if (strong()) return [...found.values()];
  for (const v of variants(clean)) await run(`substringof(${lit(v)},SupplierName) eq true`, 10);
  if (strong()) return [...found.values()];

  const words = [...new Set(clean.split(/[^A-Za-z0-9]+/).filter((w) => w.length >= 3 && !GENERIC_NAME_WORDS.has(w.toLowerCase())))]
    .sort((a, b) => b.length - a.length)
    .slice(0, 3);
  for (const w of words) {
    for (const v of variants(w)) await run(`substringof(${lit(v)},SupplierName) eq true`);
    if (strong()) break;
  }
  return [...found.values()];
}

function similarityOf(a: string, b: string): number {
  const words = (s: string) => new Set(s.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1));
  const wa = words(a);
  const wb = words(b);
  if (!wa.size || !wb.size) return 0;
  let hit = 0;
  for (const w of wa) if (wb.has(w)) hit++;
  return hit / Math.max(wa.size, wb.size);
}

/** Open POs of a supplier (for the PO-number prediction), newest first, with their net value. */
export function openPurchaseOrders(supplier: string): Promise<Lookup<Array<{ PurchaseOrder: string; PurchaseOrderDate: string; CompanyCode: string; netValue: number; itemTexts: string[] }>>> {
  return attempt(async () => {
    const srv = await cds.connect.to(PO);
    const heads = parseSapRows("A_PurchaseOrder", SapPurchaseOrder, await srv.run(
      SELECT.from(`${PO}.A_PurchaseOrder`)
        .columns("PurchaseOrder", "PurchaseOrderDate", "CompanyCode", "PurchasingProcessingStatus")
        .where({ Supplier: supplier })
        .orderBy("PurchaseOrderDate desc")
        .limit(20),
    ));
    if (!heads.length) return [];
    const items = parseSapRows("A_PurchaseOrderItem", SapPurchaseOrderItemOfPo, await srv.run(
      SELECT.from(`${PO}.A_PurchaseOrderItem`)
        .columns("PurchaseOrder", "PurchaseOrderItemText", "OrderQuantity", "NetPriceAmount", "NetPriceQuantity")
        .where({ PurchaseOrder: { in: heads.map((h) => h.PurchaseOrder) } })
        .limit(400),
    ));
    return heads.map((h) => {
      const mine = items.filter((i) => i.PurchaseOrder === h.PurchaseOrder);
      return {
        PurchaseOrder: h.PurchaseOrder,
        PurchaseOrderDate: h.PurchaseOrderDate,
        CompanyCode: h.CompanyCode,
        netValue: mine.reduce((sum, i) => sum + (i.OrderQuantity ?? 0) * ((i.NetPriceAmount ?? 0) / (i.NetPriceQuantity || 1)), 0),
        itemTexts: mine.map((i) => i.PurchaseOrderItemText).filter(Boolean),
      };
    });
  });
}

/** G/L account + cost center per PO item (A_PurOrdAccountAssignment, first assignment per item). */
export function poAccountAssignments(purchaseOrder: string): Promise<Lookup<AccountAssignment[]>> {
  return attempt(async () => {
    const srv = await cds.connect.to(PO);
    const res = parseSapRows("A_PurOrdAccountAssignment", SapPoAccountAssignment, await srv.run(
      SELECT.from(`${PO}.A_PurOrdAccountAssignment`)
        .columns("PurchaseOrderItem", "AccountAssignmentNumber", "GLAccount", "CostCenter")
        .where({ PurchaseOrder: purchaseOrder })
        .limit(400),
    ));
    const seen = new Set<string>();
    const out: AccountAssignment[] = [];
    for (const r of res) {
      const item = stripZeros(r.PurchaseOrderItem);
      if (seen.has(item)) continue;
      seen.add(item);
      out.push({ PurchaseOrderItem: item, GLAccount: r.GLAccount, CostCenter: r.CostCenter });
    }
    return out;
  });
}

/** Which of these G/L accounts exist (and aren't posting-blocked) in the company code. */
export function validateGlAccounts(companyCode: string, accounts: string[]): Promise<Lookup<Record<string, "ok" | "blocked" | "missing">>> {
  return attempt(async () => {
    const wanted = [...new Set(accounts.filter(Boolean))];
    const result: Record<string, "ok" | "blocked" | "missing"> = Object.fromEntries(wanted.map((a) => [a, "missing"]));
    if (!wanted.length) return result;
    const filter = wanted.map((a) => `GLAccount eq ${lit(a.padStart(10, "0"))}`).join(" or ");
    const hits = await get(GL, `/A_GLAccountInCompanyCode?${q({
      $filter: `CompanyCode eq ${lit(companyCode)} and (${filter})`,
      $select: "GLAccount,AccountIsBlockedForPosting",
    })}`, SapGlAccount);
    for (const h of hits) {
      const key = wanted.find((a) => stripZeros(a) === stripZeros(h.GLAccount));
      if (key) result[key] = h.AccountIsBlockedForPosting ? "blocked" : "ok";
    }
    return result;
  });
}

/** Which of these cost centers exist, are valid today and aren't blocked for primary postings. */
export function validateCostCenters(companyCode: string, costCenters: string[]): Promise<Lookup<Record<string, "ok" | "blocked" | "missing">>> {
  return attempt(async () => {
    const wanted = [...new Set(costCenters.filter(Boolean))];
    const result: Record<string, "ok" | "blocked" | "missing"> = Object.fromEntries(wanted.map((c) => [c, "missing"]));
    if (!wanted.length) return result;
    const today = new Date().toISOString().slice(0, 10);
    const filter = wanted.map((c) => `CostCenter eq ${lit(c.padStart(10, "0"))}`).join(" or ");
    const hits = await get(CC, `/A_CostCenter?${q({
      $filter: `CompanyCode eq ${lit(companyCode)} and (${filter})`,
      $select: "CostCenter,ValidityStartDate,ValidityEndDate,IsBlkdForPrimaryCostsPosting",
    })}`, SapCostCenter);
    for (const h of hits) {
      const key = wanted.find((c) => stripZeros(c) === stripZeros(h.CostCenter));
      if (!key) continue;
      const end = h.ValidityEndDate.slice(0, 10);
      const valid = !end || end >= today || /Date\(/.test(h.ValidityEndDate);
      const blocked = h.IsBlkdForPrimaryCostsPosting || !valid;
      if (result[key] !== "ok") result[key] = blocked ? "blocked" : "ok";
    }
    return result;
  });
}

/** Lists valid G/L accounts / cost centers of a company code - candidate lists for AI predictions. */
export function listPostingObjects(companyCode: string): Promise<Lookup<{ glAccounts: Array<{ id: string; text: string }>; costCenters: Array<{ id: string; text: string }> }>> {
  return attempt(async () => {
    const [gls, ccs] = await Promise.all([
      get(GL, `/A_GLAccountInCompanyCode?${q({
        $filter: `CompanyCode eq ${lit(companyCode)} and AccountIsBlockedForPosting eq false`,
        $select: "GLAccount",
        $top: "300",
      })}`, SapGlAccount),
      get(CC, `/A_CostCenter?${q({ $filter: `CompanyCode eq ${lit(companyCode)}`, $select: "CostCenter,CostCenterName", $top: "300" })}`, SapCostCenter)
        .catch(() => []),
    ]);
    return {
      glAccounts: gls.map((g) => ({ id: stripZeros(g.GLAccount), text: "" })),
      costCenters: ccs.map((c) => ({ id: stripZeros(c.CostCenter), text: c.CostCenterName })),
    };
  });
}

/** Tax codes + rates from the Z service; falls back to the app's TaxCodes table. */
export async function loadTaxCodes(country: string | null, codes: string[]): Promise<{ source: "sap" | "local"; codes: Record<string, TaxCodeInfo>; error?: string }> {
  const wanted = [...new Set(codes.filter(Boolean))];
  const result: Record<string, TaxCodeInfo> = {};
  if (!wanted.length) return { source: "sap", codes: result };
  const cfg = { ...TAXCODE_DEFAULTS, ...(cds.env.requires?.[TAXCODE] as Partial<TaxCodeServiceConfig> | undefined) };
  const f = { ...TAXCODE_DEFAULTS.fields, ...(cfg.fields ?? {}) };
  const remote = await attempt(async () => {
    const filter = [
      `(${wanted.map((c) => `${f.taxCode} eq ${lit(c)}`).join(" or ")})`,
      ...(country ? [`${f.country} eq ${lit(country)}`] : []),
    ].join(" and ");
    return get(TAXCODE, `/${cfg.entitySet}?${q({ $filter: filter })}`, sapTaxCodeSchema(f));
  });
  if (remote.ok) {
    for (const r of remote.value) result[r.taxCode] = r;
    return { source: "sap", codes: result };
  }
  const local = (await cds.db.run(
    SELECT.from("invoiceai.TaxCodes").where({ taxCode: { in: wanted }, ...(country ? { country } : {}) }),
  )) as Array<Record<string, unknown>>;
  for (const r of local) {
    result[str(r.taxCode)] = {
      country: str(r.country), taxCode: str(r.taxCode), rate: Number(r.rate) || 0,
      taxType: str(r.taxType), description: str(r.description),
    };
  }
  return { source: "local", codes: result, error: remote.error };
}

/** Country of a company code (for tax-code lookup), via the supplier-invoice-independent CompanyCode API if present; null when unknown. */
export function countryFromCurrency(currency: string | null | undefined): string | null {
  // Pragmatic fallback used when no company-code master is available.
  return ({ INR: "IN", EUR: "DE", USD: "US", GBP: "GB" } as Record<string, string>)[str(currency).toUpperCase()] ?? null;
}
