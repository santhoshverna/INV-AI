import cds from "@sap/cds";
import { sapErrorMessage, type InvoiceForSap, type ItemForSap, type SapContext } from "./sap-lookup.js";

/**
 * Posts a PO-based invoice (MIRO) through the custom gateway service
 * ZFI_ODATA_INVOICE_POST_SRV: one deep insert into INVOICE_HEADERSet with the
 * ITEM lines, and the backend's BAPI return messages coming back in MSGS.
 *
 * Unlike API_SUPPLIERINVOICE_PROCESS_SRV, a business failure is not
 * necessarily an HTTP error here - the call can succeed while MSGS carries
 * type E/A messages - so the outcome is decided from MSGS.
 */

const ZFI = "ZFI_ODATA_INVOICE_POST_SRV";

/**
 * Optional account-assignment fields on the ITEM lines (G/L, cost center,
 * item text). Off by default: the field names of the custom service must be
 * confirmed first - sending unknown properties makes Gateway reject the whole
 * request. Enable + map them in package.json:
 *   "ZFI_ODATA_INVOICE_POST_SRV": { ..., "accountAssignment": {
 *       "enabled": true, "glAccount": "GlAccount", "costCenter": "Costcenter", "itemText": "ItemText" } }
 */
interface AccountAssignmentConfig {
  enabled?: boolean;
  glAccount?: string;
  costCenter?: string;
  itemText?: string;
}
function accountAssignmentConfig(): AccountAssignmentConfig {
  return ((cds.env.requires as Record<string, any>)?.[ZFI]?.accountAssignment ?? {}) as AccountAssignmentConfig;
}

export interface SapMessage {
  type: string; // S | W | I | E | A (BAPIRET2 semantics)
  id: string;
  number: string;
  message: string;
}

export interface ZfiPostingResult {
  ok: boolean;
  tranNum: string;
  messages: SapMessage[];
  SupplierInvoice: string;
  FiscalYear: string;
  CompanyCode: string;
  /** Joined E/A message texts (or the transport error) when !ok. */
  error: string;
}

const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const str = (v: unknown): string => (v === null || v === undefined ? "" : String(v));
const stripZeros = (s: string): string => s.replace(/^0+(?=\d)/, "");
const pad = (s: string, len: number): string => s.padStart(len, "0");

/** "2026-08-19" -> "2026-08-19T00:00:00" (the format the service accepts for its date fields). */
const gwDate = (isoDate: string): string => `${isoDate.slice(0, 10)}T00:00:00`;

/** Case-insensitive property pick across the spellings a Z service may use. */
function pick(row: Record<string, unknown>, ...names: string[]): string {
  const keys = Object.keys(row);
  for (const name of names) {
    const k = keys.find((x) => x.toLowerCase() === name.toLowerCase());
    if (k && row[k] !== null && row[k] !== undefined && row[k] !== "") return str(row[k]);
  }
  return "";
}

/** V2 returns navigation collections as { results: [...] }; accept a plain array too. */
const collection = (v: unknown): Array<Record<string, unknown>> =>
  (Array.isArray(v) ? v : Array.isArray((v as { results?: unknown })?.results) ? (v as { results: unknown[] }).results : []) as Array<Record<string, unknown>>;

function toMessages(raw: unknown): SapMessage[] {
  return collection(raw).map((m) => ({
    type: pick(m, "Type", "MsgType", "MessageType", "MsgTyp").toUpperCase(),
    id: pick(m, "Id", "MsgId", "MessageId", "MsgClass"),
    number: pick(m, "Number", "MsgNo", "MessageNumber", "MsgNumber"),
    message: pick(m, "Message", "MsgText", "MessageText", "Text", "Msg"),
  }));
}

/** 10-digit transaction number, unique per posting attempt. */
function newTranNum(): string {
  return pad(String(Date.now() % 1e10), 10);
}

export async function postInvoiceViaZfi(
  invoice: InvoiceForSap,
  items: ItemForSap[],
  ctx: SapContext,
  file: { name: string; content: Buffer | null },
): Promise<ZfiPostingResult> {
  const po = ctx.purchaseOrder;
  if (!ctx.available) throw new Error(`SAP is unavailable: ${ctx.error}`);
  if (!po) throw new Error("No matching purchase order in S/4 - cannot post a PO-based invoice.");
  if (!invoice.invoiceNumber) throw new Error("Invoice number is missing.");
  if (!invoice.invoiceDate) throw new Error("Invoice date is missing.");
  if (num(invoice.grossAmount) === null) throw new Error("Gross amount is missing.");
  if (!items.length) throw new Error("The invoice has no line items to post.");

  const tranNum = newTranNum();
  const aa = accountAssignmentConfig();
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
      TranNum: tranNum,
      InvItemNo: pad(String(i + 1), 6),
      PoNumber: po.PurchaseOrder,
      PoItem: pad(p.PurchaseOrderItem, 5),
      RefDoc: gr?.MaterialDocument ?? "",
      RefDocYear: gr?.MaterialDocumentYear ?? "",
      RefDocIt: gr ? pad(gr.MaterialDocumentItem, 4) : "",
      TaxCode: p.TaxCode || "",
      ItemAmount: amount.toFixed(2),
      Quantity: qty.toFixed(3),
      PoUnit: p.unit || "",
      ...(aa.enabled && {
        ...(aa.glAccount && item.glAccount ? { [aa.glAccount]: pad(item.glAccount, 10) } : {}),
        ...(aa.costCenter && item.costCenter ? { [aa.costCenter]: pad(item.costCenter, 10) } : {}),
        ...(aa.itemText && item.itemText ? { [aa.itemText]: String(item.itemText).slice(0, 50) } : {}),
      }),
    };
  });

  // Zero-rated PO (all tax codes 0%): post without tax. The header gross is
  // what S/4 balances against the items + tax, so any gross/net difference
  // on the document would otherwise be booked as tax.
  const grossAmount = ctx.zeroRatedTaxCodes
    ? lines.reduce((s, l) => s + Number(l.ItemAmount), 0)
    : num(invoice.grossAmount)!;

  const today = new Date().toISOString();
  const payload = {
    TranNum: tranNum,
    PostInd: "X", // X = post; blank would park the document
    DocumentType: "RE",
    DocumentDate: gwDate(invoice.invoiceDate),
    PostingDate: gwDate(today),
    // S/4 limits: reference 16 chars, header text 25 chars.
    RefDocNo: invoice.invoiceNumber.slice(0, 16),
    CompanyCode: po.CompanyCode,
    Currency: (invoice.currency || po.DocumentCurrency).toUpperCase(),
    GrossAmount: grossAmount.toFixed(2),
    Pmnttrms: po.PaymentTerms || "",
    BlineDate: gwDate(invoice.invoiceDate),
    HeaderTxt: `Invoice AI ${invoice.invoiceNumber}`.slice(0, 25),
    DelCostsTaxc: "",
    // The original document, attached to the posted invoice by the backend.
    DocName: file.content ? file.name : "",
    DocContent: file.content ? file.content.toString("base64") : "",
    ITEM: lines,
    // Must be sent (empty) so the deep insert returns the messages in the response.
    MSGS: [],
  };

  const base = { tranNum, CompanyCode: po.CompanyCode, SupplierInvoice: "", FiscalYear: "" };
  let d: Record<string, unknown>;
  try {
    const srv = await cds.connect.to(ZFI);
    // Raw send - the payload is already in the service's wire format.
    // CSRF token fetch is handled by `csrf: true` in package.json.
    const res = (await srv.send({ method: "POST", path: "/INVOICE_HEADERSet", data: payload })) as Record<string, unknown>;
    d = ((res?.d as Record<string, unknown>) ?? res) || {};
  } catch (err) {
    // Gateway raises business errors as HTTP 4xx/5xx too; keep their text.
    const message = sapErrorMessage(err);
    return { ...base, ok: false, messages: [{ type: "E", id: "", number: "", message }], error: message };
  }

  const messages = toMessages(d.MSGS);
  const errors = messages.filter((m) => m.type === "E" || m.type === "A");

  // Document number / year: from the header if the service fills them,
  // otherwise from the success message ("Document no. 5105600123 created").
  let docNo = pick(d, "InvoiceDocNo", "InvDocNo", "InvoiceDocNumber", "DocNo", "DocumentNo", "Belnr", "SupplierInvoice");
  let year = pick(d, "FiscalYear", "FiscYear", "Gjahr", "Year");
  if (!docNo) {
    // Prefer type S, but the service doesn't always fill the type (or uses
    // another field name), so fall back to any non-error message.
    const hasDocNo = (m: SapMessage) => /\b\d{10}\b/.test(m.message);
    const success =
      messages.find((m) => m.type === "S" && hasDocNo(m)) ??
      messages.find((m) => m.type !== "E" && m.type !== "A" && hasDocNo(m));
    docNo = success?.message.match(/\b\d{10}\b/)?.[0] ?? "";
    if (!year) year = success?.message.match(/fiscal year\s+(\d{4})/i)?.[1] ?? "";
  }
  // MIRO posts into the posting date's year (calendar = fiscal year assumed).
  if (!year && docNo) year = today.slice(0, 4);

  if (errors.length) {
    return { ...base, ok: false, messages, error: errors.map((m) => m.message || `${m.id} ${m.number}`).join(" | ") };
  }
  if (!docNo) {
    return {
      ...base, ok: false, messages,
      error: messages.length
        ? `SAP did not return an invoice document number: ${messages.map((m) => m.message).join(" | ")}`
        : "SAP returned no messages and no invoice document number.",
    };
  }
  return { ...base, ok: true, messages, SupplierInvoice: docNo, FiscalYear: year, error: "" };
}
