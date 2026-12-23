import cds from "@sap/cds";
import { Readable } from "node:stream";
import { buffer as streamToBuffer } from "node:stream/consumers";
import { parseLocal } from "./parsing/local.js";
import { parseVision } from "./parsing/vision.js";
import { HEADER_FIELDS, paymentTermsToDays, type InvoiceExtractionT } from "./parsing/schema.js";
import { getSettings, type AppSettings } from "./settings.js";
import { loadSapContext, type InvoiceForSap, type ItemForSap, type SapContext } from "./sap-lookup.js";
import { postInvoiceViaZfi } from "./sap-invoice-post.js";
import { blockingIssues, categoryStatuses, worstStatus } from "./checks.js";
import { creditLimitMessage, effectiveCreditLimit, fmtCredits, getInvoiceCredits, recordUsage } from "./ai-usage.js";
import { classifyByRules, classifyWithAi, extractDocumentText, isDocType, timesheetTotalHours } from "./documents.js";
import { aiChooseWithClaude, predict, type PredictDeps, type PredictionResult } from "./predict.js";
import { listPostingObjects, openPurchaseOrders, searchSuppliers } from "./sap-master.js";
import { autoPostDecision } from "./autopost.js";
import { parseStored, StoredConfidence, StoredFieldList, StoredSnippets } from "./stored-json.js";
import { computeMetrics, type MetricsData, type Role as MetricsRole } from "./metrics.js";

type ParseMode = "local" | "llm";

type WorkflowStatus = "draft" | "pendingValidation" | "pendingVerification" | "rejected" | "posted";
type Role = "Extractor" | "Validator" | "Verifier";
/** Admin is not a workflow role: it only manages AI credit limits. */
type EventRole = Role | "Admin";
const ROLES: Role[] = ["Extractor", "Validator", "Verifier"];

const EDITABLE_HEADER_FIELDS = [
  "invoiceNumber", "invoiceDate", "dueDate", "currency", "supplierName", "supplierVatId",
  "poNumber", "netAmount", "taxAmount", "grossAmount", "paymentTerms",
] as const;
const DECIMAL_FIELDS = new Set(["netAmount", "taxAmount", "grossAmount"]);
const ITEM_FIELDS = ["description", "quantity", "unitPrice", "amount", "taxRate", "unit"] as const;
const ITEM_DECIMALS = new Set(["quantity", "unitPrice", "amount", "taxRate"]);

interface TileDef {
  tile: string;
  cql: string;   // WHERE clause for counting (CQL)
  odata: string; // equivalent $filter for the UI's list binding
}

const statusTile = (s: WorkflowStatus): TileDef => ({
  tile: s,
  cql: `workflowStatus = '${s}'`,
  odata: `workflowStatus eq '${s}'`,
});

/** Verifier tile: open invoices whose latest verification flags a mismatch in one category. */
const mismatchTile = (tile: string, column: string): TileDef => ({
  tile,
  cql: `workflowStatus = 'pendingVerification' and (${column} = 'error' or ${column} = 'warn')`,
  odata: `workflowStatus eq 'pendingVerification' and (${column} eq 'error' or ${column} eq 'warn')`,
});

/**
 * Dashboard tiles per role. The CQL and OData variants of each filter sit side
 * by side so the count on a tile and the rows behind it can't drift apart.
 * Row visibility (own uploads only, no drafts for reviewers) is additionally
 * enforced by @restrict in invoice-service.cds.
 */
const TILES: Record<Role, TileDef[]> = {
  Extractor: [
    { tile: "all", cql: "", odata: "" },
    statusTile("draft"),
    statusTile("rejected"),
    { tile: "failed", cql: "status = 'failed'", odata: "status eq 'failed'" },
    statusTile("pendingValidation"),
    statusTile("pendingVerification"),
    statusTile("posted"),
  ],
  Validator: [
    { tile: "all", cql: "workflowStatus <> 'draft'", odata: "workflowStatus ne 'draft'" },
    statusTile("pendingValidation"),
    statusTile("pendingVerification"),
    statusTile("rejected"),
    { tile: "modified", cql: "modified = true and validatedAt is not null", odata: "modified eq true and validatedAt ne null" },
    statusTile("posted"),
  ],
  Verifier: [
    // Everything a Validator has ever approved has reached the Verifiers.
    { tile: "all", cql: "validatedAt is not null", odata: "validatedAt ne null" },
    statusTile("pendingVerification"),
    mismatchTile("headerMismatch", "headerCheck"),
    mismatchTile("itemMismatch", "itemCheck"),
    mismatchTile("taxMismatch", "taxCheck"),
    {
      tile: "postingFailed",
      cql: "workflowStatus = 'pendingVerification' and sapPostingError is not null",
      odata: "workflowStatus eq 'pendingVerification' and sapPostingError ne null",
    },
    {
      tile: "sentBack",
      cql: "workflowStatus = 'pendingValidation' and validatedAt is not null",
      odata: "workflowStatus eq 'pendingValidation' and validatedAt ne null",
    },
    { tile: "autoPosted", cql: "autoPosted = true", odata: "autoPosted eq true" },
    statusTile("posted"),
  ],
};

const quote = (s: string) => `'${s.replace(/'/g, "''")}'`;
const str = (v: unknown): string => (v === null || v === undefined ? "" : String(v));
const numOrNull = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/** LargeBinary columns come back as a Buffer for a plain row but as a Readable when explicitly `.columns()`-selected (driver-dependent). Normalize to Buffer either way. */
async function toBuffer(content: unknown): Promise<Buffer> {
  if (Buffer.isBuffer(content)) return content;
  if (content instanceof Readable) return streamToBuffer(content);
  if (content instanceof Uint8Array) return Buffer.from(content);
  throw new Error(`Unexpected content type from DB: ${Object.prototype.toString.call(content)}`);
}

/** One readable message for a gate that found blocking check errors. */
function blockedMessage(what: "approved" | "posted", issues: string[]): string {
  const shown = issues.slice(0, 8).map((i) => `• ${i}`).join("\n");
  const more = issues.length > 8 ? `\n• ... and ${issues.length - 8} more` : "";
  return `The invoice cannot be ${what}: ${issues.length} validation error(s) must be fixed first (correct the data, or reject the invoice).\n${shown}${more}`;
}

const INV = "invoiceai.Invoices";
const ITEMS = "invoiceai.InvoiceItems";
const DOCS = "invoiceai.Documents";

export default class InvoiceService extends cds.ApplicationService {
  async init() {
    const { Invoices, InvoiceItems, ParseRuns } = this.entities;

    this.on("uploadInvoice", async (req) => this.onUploadInvoice(req, Invoices));
    this.on("parse", "Invoices", async (req) => this.onParse(req, Invoices, InvoiceItems, ParseRuns));

    this.on("userInfo", (req) => ({ id: req.user.id, roles: [...ROLES, "Admin"].filter((r) => req.user.is(r)) }));
    this.on("dashboard", (req) => this.onDashboard(req, Invoices));
    this.on("metrics", (req) => this.onMetrics(req));

    this.on("submitForValidation", "Invoices", (req) =>
      this.transition(req, Invoices, {
        from: ["draft", "rejected"], to: "pendingValidation", action: "submit", role: "Extractor",
        comment: (req.data as { comment?: string }).comment,
        guard: (inv) => (inv.status === "parsed" ? null : "Parse the invoice before submitting it."),
        set: (user, now) => ({ submittedBy: user, submittedAt: now }),
      }));
    this.on("approve", "Invoices", async (req) => {
      const result = await this.transition(req, Invoices, {
        from: ["pendingValidation"], to: "pendingVerification", action: "approve", role: "Validator",
        comment: (req.data as { comment?: string }).comment,
        // Errors stop the invoice here, at validation: it never reaches the
        // Verifier with a known blocking mismatch (qty > GR, price > PO,
        // amount / tax / supplier mismatch, ...). The Validator corrects the
        // data or rejects the invoice.
        guard: async (inv) => {
          if (!inv.invoiceNumber || inv.grossAmount === null || inv.grossAmount === undefined) {
            return "Invoice number and gross amount are required before approval.";
          }
          const verified = await this.verifyInvoice(inv.ID);
          const issues = verified ? blockingIssues(verified.ctx) : [];
          return issues.length ? blockedMessage("approved", issues) : null;
        },
        set: (user, now) => ({ validatedBy: user, validatedAt: now, sapPostingError: null }),
      });
      // Entry to the Verifier: predict + verify + (maybe) auto-post, after this
      // transaction committed so the background job sees the new status.
      const id = this.keyFromParams(req);
      req.on("succeeded", () => {
        cds.spawn({ user: cds.User.privileged }, () => this.afterApproval(id));
      });
      return result;
    });
    this.on("rejectInvoice", "Invoices", (req) =>
      this.transition(req, Invoices, {
        from: ["pendingValidation"], to: "rejected", action: "reject", role: "Validator",
        comment: (req.data as { reason?: string }).reason, commentRequired: true,
      }));
    this.on("sendBack", "Invoices", (req) =>
      this.transition(req, Invoices, {
        from: ["pendingVerification"], to: "pendingValidation", action: "sendBack", role: "Verifier",
        comment: (req.data as { reason?: string }).reason, commentRequired: true,
      }));

    this.on("saveCorrections", "Invoices", (req) => this.onSaveCorrections(req, Invoices));
    this.on("sapData", "Invoices", async (req) => {
      const id = this.keyFromParams(req);
      const result = await this.verifyInvoice(id);
      if (!result) return req.error(404, "Invoice not found");
      return JSON.stringify(result.ctx);
    });
    this.on("postToSap", "Invoices", (req) => this.onPostToSap(req, Invoices));
    this.on("predict", "Invoices", (req) => this.onPredict(req, Invoices));
    this.on("setPostingData", "Invoices", (req) => this.onSetPostingData(req, Invoices));

    this.on("addDocument", "Invoices", (req) => this.onAddDocument(req));
    this.on("removeDocument", "Invoices", (req) => this.onRemoveDocument(req, Invoices));
    this.on("setDocumentType", "Invoices", (req) => this.onSetDocumentType(req));
    this.on("extendCreditLimit", "Invoices", (req) => this.onExtendCreditLimit(req, Invoices));

    // AI credit budget per invoice, shown in the UI.
    this.after("READ", "Invoices", async (rows: unknown) => this.fillCredits(rows));

    // The global per-invoice credit limit is an Admin setting, not a business-user one.
    this.before("UPDATE", "Settings", (req) => {
      if ("invoiceCreditLimit" in (req.data as object) && !req.user.is("Admin")) {
        return req.reject(403, "Only an Admin can change the AI credit limit per invoice.");
      }
    });

    // Extractors may only delete invoices that haven't entered review yet.
    this.before("DELETE", "Invoices", async (req) => {
      const id = this.keyFromParams(req);
      const row = await cds.db.run(SELECT.one.from(Invoices, id).columns("workflowStatus"));
      if (row && !["draft", "rejected"].includes(row.workflowStatus)) {
        return req.reject(409, "Only draft or rejected invoices can be deleted.");
      }
    });

    // Never ship document bytes in list reads (the media stream serves them).
    this.after("READ", "Documents", (rows: unknown) => {
      for (const r of (Array.isArray(rows) ? rows : [rows]) as Array<Record<string, unknown>>) {
        if (r && typeof r === "object" && "extractedText" in r && typeof r.extractedText === "string") {
          r.extractedText = r.extractedText.slice(0, 4000);
        }
      }
    });

    return super.init();
  }

  // ------------------------------------------------------------------
  // Workflow
  // ------------------------------------------------------------------

  private async logEvent(
    invoiceId: string,
    action: string,
    fromStatus: string | null,
    toStatus: string | null,
    role: EventRole,
    comment?: string | null,
  ) {
    await cds.db.run(
      INSERT.into("invoiceai.WorkflowEvents").entries({
        invoice_ID: invoiceId, action, fromStatus, toStatus, role, comment: comment ? comment.slice(0, 1000) : null,
      }),
    );
  }

  private async transition(
    req: cds.Request,
    Invoices: cds.entity,
    opts: {
      from: WorkflowStatus[];
      to: WorkflowStatus;
      action: string;
      role: Role;
      comment?: string;
      commentRequired?: boolean;
      guard?: (invoice: Record<string, any>) => string | null | Promise<string | null>;
      set?: (user: string, now: string) => Record<string, unknown>;
    },
  ) {
    const id = this.keyFromParams(req);
    const invoice = await cds.db.run(SELECT.one.from(Invoices, id));
    if (!invoice) return req.error(404, `Invoice ${id} not found`);
    if (!opts.from.includes(invoice.workflowStatus)) {
      return req.error(409, `Not allowed while the invoice is '${invoice.workflowStatus}'.`);
    }
    const comment = opts.comment?.trim();
    if (opts.commentRequired && !comment) return req.error(400, "Please give a reason.");
    const blocked = await opts.guard?.(invoice);
    if (blocked) return req.error(409, blocked);

    const now = new Date().toISOString();
    await cds.db.run(
      UPDATE(Invoices, id).with({
        workflowStatus: opts.to,
        lastActionComment: comment || null,
        ...opts.set?.(req.user.id, now),
      }),
    );
    await this.logEvent(id, opts.action, invoice.workflowStatus, opts.to, opts.role, comment);
    return this.run(SELECT.one.from(Invoices, id));
  }

  private async onDashboard(req: cds.Request, Invoices: cds.entity) {
    const role = (req.data as { role?: string }).role as Role;
    if (!ROLES.includes(role) || !req.user.is(role)) return req.error(403, `You don't have the ${role} role.`);

    // A multi-role user's Extractor dashboard still shows only their own uploads -
    // except for an Admin, who manages AI credit limits and must be able to reach
    // any upload (a draft that ran out of credits is only visible on this dashboard).
    const own = role === "Extractor" && !req.user.is("Admin")
      ? { cql: `createdBy = ${quote(req.user.id)}`, odata: `createdBy eq ${quote(req.user.id)}` }
      : { cql: "", odata: "" };
    const and = (a: string, b: string) => (a && b ? `(${a}) and (${b})` : a || b);

    return Promise.all(
      TILES[role].map(async (t) => {
        const where = and(t.cql, own.cql);
        const query = SELECT.one.from(Invoices).columns("count(1) as n");
        if (where) query.where(where);
        const row = await cds.db.run(query);
        return { tile: t.tile, count: Number(row?.n ?? 0), filter: and(t.odata, own.odata) };
      }),
    );
  }

  private isAdmin(user: cds.User): boolean {
    return ROLES.every((r) => user.is(r));
  }

  private async onMetrics(req: cds.Request) {
    const { role, days } = req.data as { role?: string; days?: number };
    if (!ROLES.includes(role as Role) || !req.user.is(role as string)) return req.error(403, `You don't have the ${role} role.`);
    const span = Number(days) > 0 ? Math.min(Number(days), 3650) : 30;
    const to = new Date(Date.now() + 60_000).toISOString();
    const from = new Date(Date.now() - span * 86_400_000).toISOString();

    const data: MetricsData = {
      invoices: await cds.db.run(SELECT.from(INV).columns(
        "ID", "createdBy", "createdAt", "status", "workflowStatus", "submittedAt", "validatedAt", "validatedBy",
        "modified", "overallConfidence", "autoPosted", "postedAt", "verificationStatus", "headerCheck", "itemCheck", "taxCheck",
      )),
      parseRuns: await cds.db.run(SELECT.from("invoiceai.ParseRuns").columns("invoice_ID", "startedAt", "durationMs", "error").where({ startedAt: { ">=": from } })),
      events: await cds.db.run(SELECT.from("invoiceai.WorkflowEvents").columns("invoice_ID", "action", "createdBy", "createdAt").where({ createdAt: { ">=": from } })),
      usage: await cds.db.run(SELECT.from("invoiceai.AiUsage").columns("invoice_ID", "module", "credits", "costUsd", "createdAt", "user").where({ createdAt: { ">=": from } })),
    };
    return JSON.stringify(computeMetrics(data, role as MetricsRole, {
      user: req.user.id,
      scope: this.isAdmin(req.user) || req.user.is("Admin") ? "all" : "own",
      from,
      to,
    }));
  }

  // ------------------------------------------------------------------
  // Validator corrections (confidence lock + overrides)
  // ------------------------------------------------------------------

  private async onSaveCorrections(req: cds.Request, Invoices: cds.entity) {
    const id = this.keyFromParams(req);
    const invoice = await cds.db.run(SELECT.one.from(Invoices, id));
    if (!invoice) return req.error(404, `Invoice ${id} not found`);
    if (invoice.workflowStatus !== "pendingValidation") {
      return req.error(409, "Corrections are only possible while the invoice is pending validation.");
    }

    const { header, items, overrides } = req.data as {
      header?: Record<string, unknown> | null;
      items?: Array<Record<string, unknown>> | null;
      overrides?: Array<{ field?: string; reason?: string }> | null;
    };
    const { confidenceThreshold } = await getSettings();
    const norm = (field: string, v: unknown) =>
      v === null || v === undefined || v === "" ? null : DECIMAL_FIELDS.has(field) ? Number(v) : String(v);

    const confidence = parseStored("fieldConfidence", StoredConfidence, invoice.fieldConfidence, {});
    const snippets = parseStored("sourceSnippets", StoredSnippets, invoice.sourceSnippets, {});
    const corrected = new Set(parseStored("correctedFields", StoredFieldList, invoice.correctedFields, []));
    const overrideReasons = new Map<string, string>();
    for (const o of overrides ?? []) {
      const field = str(o.field).trim();
      const reason = str(o.reason).trim();
      if (!field) continue;
      if (!reason) return req.error(400, `A reason is required to override '${field}'.`);
      overrideReasons.set(field, reason);
    }
    /** AI-sourced and at/above the threshold -> locked unless overridden. */
    const locked = (key: string, conf: number | null, alreadyCorrected: boolean) =>
      !alreadyCorrected && conf !== null && conf >= confidenceThreshold && !overrideReasons.has(key);

    const update: Record<string, unknown> = {};
    const changed: string[] = [];
    const usedOverrides: Array<{ field: string; oldValue: string; newValue: string; confidence: number | null }> = [];
    const violations: string[] = [];

    for (const field of EDITABLE_HEADER_FIELDS) {
      if (!header || !(field in header)) continue;
      const next = norm(field, header[field]);
      const prev = norm(field, invoice[field]);
      if (next === prev) continue;
      const conf = typeof confidence[field] === "number" ? confidence[field] : null;
      if (locked(field, conf, corrected.has(field))) {
        violations.push(field);
        continue;
      }
      if (overrideReasons.has(field) && !corrected.has(field) && conf !== null && conf >= confidenceThreshold) {
        usedOverrides.push({ field, oldValue: str(prev), newValue: str(next), confidence: conf });
      }
      update[field] = next;
      changed.push(field);
      corrected.add(field);
      // A human-confirmed value is certain by definition.
      confidence[field] = 1;
      snippets[field] = `Corrected by ${req.user.id}`;
    }
    if ("paymentTerms" in update) update.paymentTermsDays = paymentTermsToDays(str(update.paymentTerms));

    // Line items: diff against the stored lines by ID.
    let itemsChanged = false;
    let itemRows: Array<Record<string, unknown>> | null = null;
    if (Array.isArray(items)) {
      const existing = (await cds.db.run(SELECT.from(ITEMS).where({ invoice_ID: id }))) as Array<Record<string, any>>;
      const byId = new Map(existing.map((e) => [String(e.ID), e]));
      const seen = new Set<string>();
      const lineNorm = (f: string, v: unknown) => (v === null || v === undefined || v === "" ? null : ITEM_DECIMALS.has(f) ? Number(v) : String(v));
      itemRows = items.map((item, i) => {
        const prior = item.ID ? byId.get(String(item.ID)) : undefined;
        if (prior) seen.add(String(prior.ID));
        const values = Object.fromEntries(ITEM_FIELDS.map((f) => [f, lineNorm(f, item[f])]));
        const differs = !prior || ITEM_FIELDS.some((f) => lineNorm(f, prior[f]) !== values[f]) || i + 1 !== prior.lineNo;
        const valueDiffers = !prior || ITEM_FIELDS.some((f) => lineNorm(f, prior[f]) !== values[f]);
        if (differs) itemsChanged = true;
        if (prior && valueDiffers) {
          const key = `item:${prior.ID}`;
          const conf = numOrNull(prior.confidence);
          if (locked(key, conf, Boolean(prior.correctedBy))) violations.push(`line ${prior.lineNo}`);
          else if (overrideReasons.has(key) && !prior.correctedBy && conf !== null && conf >= confidenceThreshold) {
            usedOverrides.push({ field: key, oldValue: str(prior.description), newValue: str(values.description), confidence: conf });
          }
        }
        return {
          ID: prior ? prior.ID : cds.utils.uuid(),
          invoice_ID: id,
          lineNo: i + 1,
          ...values,
          poItem: item.poItem || prior?.poItem || null,
          materialNumber: prior?.materialNumber ?? null,
          confidence: prior && !valueDiffers ? prior.confidence : 1,
          correctedBy: prior && !valueDiffers ? prior.correctedBy ?? null : req.user.id,
          glAccount: prior?.glAccount ?? null,
          costCenter: prior?.costCenter ?? null,
          itemText: prior?.itemText ?? null,
          taxCode: prior?.taxCode ?? null,
        };
      });
      for (const e of existing) {
        if (seen.has(String(e.ID))) continue;
        itemsChanged = true;
        const key = `item:${e.ID}`;
        const conf = numOrNull(e.confidence);
        if (locked(key, conf, Boolean(e.correctedBy))) violations.push(`line ${e.lineNo} (removed)`);
        else if (overrideReasons.has(key) && !e.correctedBy && conf !== null && conf >= confidenceThreshold) {
          usedOverrides.push({ field: key, oldValue: str(e.description), newValue: "(removed)", confidence: conf });
        }
      }
    }

    if (violations.length) {
      return req.error(403,
        `These values were extracted with ≥ ${Math.round(confidenceThreshold * 100)}% confidence and are read-only: ${violations.join(", ")}. ` +
        "Unlock them with a reason to change them.");
    }

    const merged = { ...invoice, ...update };
    const [net, tax, gross] = ["netAmount", "taxAmount", "grossAmount"].map((f) => norm(f, merged[f]) as number | null);
    update.reconciliationOk = net !== null && tax !== null && gross !== null ? Math.abs(net + tax - gross) <= 0.01 : null;
    update.fieldConfidence = JSON.stringify(confidence);
    update.sourceSnippets = JSON.stringify(snippets);
    update.correctedFields = JSON.stringify([...corrected]);
    const changeCount = changed.length + (itemsChanged ? 1 : 0);
    if (changeCount) {
      update.modified = true;
      update.modifiedFieldCount = (Number(invoice.modifiedFieldCount) || 0) + changeCount;
    }
    if (usedOverrides.length) update.overrideCount = (Number(invoice.overrideCount) || 0) + usedOverrides.length;
    await cds.db.run(UPDATE(Invoices, id).with(update));

    if (itemsChanged && itemRows) {
      await cds.db.run(DELETE.from(ITEMS).where({ invoice_ID: id }));
      if (itemRows.length) await cds.db.run(INSERT.into(ITEMS).entries(itemRows));
      changed.push("line items");
    }

    for (const o of usedOverrides) {
      const reason = overrideReasons.get(o.field)!;
      await cds.db.run(INSERT.into("invoiceai.FieldOverrides").entries({
        invoice_ID: id, field: o.field, oldValue: o.oldValue.slice(0, 1000), newValue: o.newValue.slice(0, 1000),
        reason: reason.slice(0, 1000), confidence: o.confidence,
      }));
      await this.logEvent(id, "override", invoice.workflowStatus, invoice.workflowStatus, "Validator",
        `${o.field} (${Math.round((o.confidence ?? 0) * 100)}%): ${reason}`);
    }
    if (changed.length) {
      await this.logEvent(id, "correct", invoice.workflowStatus, invoice.workflowStatus, "Validator", `Changed: ${changed.join(", ")}`);
    }
    return this.run(SELECT.one.from(Invoices, id));
  }

  // ------------------------------------------------------------------
  // Verifier: verification, predictions, posting
  // ------------------------------------------------------------------

  private async loadForSap(id: string) {
    const invoice = (await cds.db.run(
      SELECT.one.from(INV, id).columns(
        "ID", "fileName", "invoiceNumber", "invoiceDate", "currency", "supplierName", "supplierVatId", "poNumber",
        "netAmount", "taxAmount", "grossAmount", "workflowStatus", "supplierNumber", "supplierNumberSource", "paymentTerms",
      ),
    )) as (InvoiceForSap & { workflowStatus: string; supplierNumberSource: string | null }) | undefined;
    if (invoice) {
      invoice.taxLines = await cds.db.run(
        SELECT.from("invoiceai.InvoiceTaxLines").columns("taxType", "rate", "baseAmount", "taxAmount").where({ invoice_ID: id }),
      );
    }
    const items = (await cds.db.run(
      SELECT.from(ITEMS)
        .columns("ID", "lineNo", "description", "quantity", "unitPrice", "amount", "poItem", "unit", "glAccount", "costCenter", "itemText", "predictionSource")
        .where({ invoice_ID: id }),
    )) as Array<ItemForSap & { itemText: string | null; predictionSource: string | null }>;
    return { invoice, items };
  }

  private async documentFacts(id: string) {
    const docs = (await cds.db.run(SELECT.from(DOCS).columns("docType", "extractedText").where({ invoice_ID: id }))) as Array<{ docType: string; extractedText: string | null }>;
    const timesheet = docs.find((d) => d.docType === "timesheet" && d.extractedText);
    return {
      types: [...new Set(docs.map((d) => d.docType))],
      timesheetHours: timesheet ? timesheetTotalHours(timesheet.extractedText!) : null,
    };
  }

  /** Loads live SAP data, runs all checks and stores the result on the invoice. */
  private async verifyInvoice(id: string): Promise<{ ctx: SapContext; invoice: InvoiceForSap & { workflowStatus: string }; items: ItemForSap[]; settings: AppSettings } | null> {
    const { invoice, items } = await this.loadForSap(id);
    if (!invoice) return null;
    const settings = await getSettings();
    const ctx = await loadSapContext(invoice, items, {
      docs: await this.documentFacts(id),
      priceTolerance: settings.priceTolerance,
      taxTolerance: settings.taxTolerance,
    });
    const cats = categoryStatuses(ctx);
    const runAt = new Date().toISOString();
    await cds.db.run(DELETE.from("invoiceai.VerificationResults").where({ invoice_ID: id }));
    const rows = [
      ...ctx.checks.map((c) => ({
        invoice_ID: id, runAt, category: c.category, checkKey: c.key, label: c.label, status: c.status,
        invoiceValue: c.invoiceValue.slice(0, 255), sapValue: c.sapValue.slice(0, 255), message: c.message.slice(0, 1000),
      })),
      ...ctx.lines.map((l) => ({
        invoice_ID: id, runAt, category: "item", checkKey: `line:${l.lineNo}`, label: `Line ${l.lineNo}`, status: l.status,
        invoiceValue: l.description.slice(0, 255), sapValue: l.poItem ?? "", message: l.message.slice(0, 1000),
      })),
    ];
    if (rows.length) await cds.db.run(INSERT.into("invoiceai.VerificationResults").entries(rows));
    await cds.db.run(UPDATE(INV, id).with({
      headerCheck: cats.header,
      itemCheck: cats.item,
      taxCheck: cats.tax,
      verificationStatus: worstStatus([cats.header, cats.item, cats.tax, cats.system].filter((s): s is NonNullable<typeof s> => s !== null)),
      lastVerifiedAt: runAt,
    }));
    return { ctx, invoice, items, settings };
  }

  /** `budget.blocked` is set when an AI choice was skipped because the invoice is out of credits. */
  private predictDeps(model: string, invoiceId: string, user: string, budget: { blocked: string | null }): PredictDeps {
    return {
      searchSuppliers,
      openPurchaseOrders,
      listPostingObjects,
      history: async () => {
        const posted = (await cds.db.run(
          SELECT.from(INV).columns("ID", "supplierNumber", "supplierName").where({ workflowStatus: "posted" }).limit(500),
        )) as Array<{ ID: string; supplierNumber: string | null; supplierName: string | null }>;
        if (!posted.length) return [];
        const byId = new Map(posted.map((p) => [p.ID, p]));
        const lines = (await cds.db.run(
          SELECT.from(ITEMS).columns("invoice_ID", "description", "itemText", "glAccount", "costCenter").where({ invoice_ID: { in: posted.map((p) => p.ID) } }),
        )) as Array<{ invoice_ID: string; description: string | null; itemText: string | null; glAccount: string | null; costCenter: string | null }>;
        const out = lines.map((l) => ({ ...l, supplierNumber: byId.get(l.invoice_ID)?.supplierNumber ?? null, supplierName: byId.get(l.invoice_ID)?.supplierName ?? null }));
        // Posted invoices whose lines carried no account data still teach the vendor number.
        for (const p of posted) if (!lines.some((l) => l.invoice_ID === p.ID)) out.push({ invoice_ID: p.ID, description: null, itemText: null, glAccount: null, costCenter: null, supplierNumber: p.supplierNumber, supplierName: p.supplierName });
        return out;
      },
      aiChoose: async (context, tasks) => {
        // Out of credits: answer nothing, so predict() keeps its rule-based result.
        const credits = await getInvoiceCredits(invoiceId);
        if (credits.remaining <= 0) {
          budget.blocked = creditLimitMessage(credits);
          return [];
        }
        const res = await aiChooseWithClaude(model, context, tasks);
        await recordUsage({ invoiceId, module: "verifier", operation: "predict", model, usage: res.usage, user });
        return res.choices;
      },
    };
  }

  /** Runs predictions against an already verified context and stores them. */
  private async runPredictions(id: string, verified: NonNullable<Awaited<ReturnType<InvoiceService["verifyInvoice"]>>>, user: string): Promise<PredictionResult> {
    const { ctx, invoice, items, settings } = verified;
    const existingItems = items as Array<ItemForSap & { itemText: string | null; predictionSource: string | null }>;
    const budget = { blocked: null as string | null };
    const result = await predict(invoice, items, ctx, this.predictDeps(settings.model, id, user, budget), {
      supplierNumber: invoice.supplierNumber,
      supplierNumberSource: (invoice as { supplierNumberSource?: string | null }).supplierNumberSource,
      items: existingItems.map((i) => ({ ID: i.ID, itemText: i.itemText, glAccount: i.glAccount, costCenter: i.costCenter, predictionSource: i.predictionSource })),
    });
    if (budget.blocked) result.notes.push(`${budget.blocked} AI suggestions were skipped; rule-based results only.`);
    await cds.db.run(UPDATE(INV, id).with({
      supplierNumber: result.vendor.value,
      supplierNumberConfidence: result.vendor.confidence,
      supplierNumberSource: result.vendor.source,
      predictedPoNumber: result.poNumber.source === "invoice" ? null : result.poNumber.value,
      predictedPoConfidence: result.poNumber.source === "invoice" ? null : result.poNumber.confidence,
      predictions: JSON.stringify(result),
      predictedAt: result.predictedAt,
    }));
    for (const l of result.lines) {
      const sources = [l.glAccount, l.costCenter].map((p) => p.source).filter((s) => s !== "none");
      const lineCheck = ctx.lines.find((x) => x.itemId === l.itemId);
      const confidences = [l.glAccount, l.costCenter].filter((p) => p.value).map((p) => p.confidence);
      await cds.db.run(UPDATE(ITEMS).set({
        itemText: l.itemText.value,
        glAccount: l.glAccount.value,
        costCenter: l.costCenter.value,
        // Keep the PO item the checks matched, so posting has it without a manual pick.
        ...(lineCheck?.poItem ? { poItem: lineCheck.poItem } : {}),
        predictionSource: sources.includes("manual") ? "manual" : sources.includes("ai") ? "ai" : sources.includes("history") ? "history" : sources[0] ?? null,
        predictionConfidence: confidences.length ? Math.min(...confidences) : null,
      }).where({ ID: l.itemId }));
    }
    return result;
  }

  private async onPredict(req: cds.Request, Invoices: cds.entity) {
    const id = this.keyFromParams(req);
    const verified = await this.verifyInvoice(id);
    if (!verified) return req.error(404, "Invoice not found");
    if (!["pendingVerification", "pendingValidation"].includes(verified.invoice.workflowStatus)) {
      return req.error(409, `Not allowed while the invoice is '${verified.invoice.workflowStatus}'.`);
    }
    try {
      const result = await this.runPredictions(id, verified, req.user.id);
      await this.logEvent(id, "predict", verified.invoice.workflowStatus, verified.invoice.workflowStatus, "Verifier",
        `Vendor ${result.vendor.value ?? "?"} (${result.vendor.source}), PO ${result.poNumber.value ?? "?"} (${result.poNumber.source})${result.aiUsed ? ", AI used" : ""}`);
    } catch (err) {
      return req.error(502, `Prediction failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    return this.run(SELECT.one.from(Invoices, id));
  }

  private async onSetPostingData(req: cds.Request, Invoices: cds.entity) {
    const id = this.keyFromParams(req);
    const { supplierNumber, poNumber } = req.data as { supplierNumber?: string | null; poNumber?: string | null };
    const inv = await cds.db.run(SELECT.one.from(Invoices, id).columns("workflowStatus", "supplierNumber", "poNumber"));
    if (!inv) return req.error(404, "Invoice not found");
    if (inv.workflowStatus !== "pendingVerification") return req.error(409, `Not allowed while the invoice is '${inv.workflowStatus}'.`);
    const update: Record<string, unknown> = {};
    const notes: string[] = [];
    if (supplierNumber !== undefined && str(supplierNumber).trim() !== str(inv.supplierNumber)) {
      update.supplierNumber = str(supplierNumber).trim() || null;
      update.supplierNumberSource = "manual";
      update.supplierNumberConfidence = 1;
      notes.push(`vendor ${str(inv.supplierNumber) || "—"} → ${str(update.supplierNumber) || "—"}`);
    }
    if (poNumber !== undefined && str(poNumber).trim() !== str(inv.poNumber)) {
      update.poNumber = str(poNumber).trim() || null;
      notes.push(`PO ${str(inv.poNumber) || "—"} → ${str(update.poNumber) || "—"}`);
    }
    if (notes.length) {
      await cds.db.run(UPDATE(Invoices, id).with(update));
      await this.logEvent(id, "setPostingData", inv.workflowStatus, inv.workflowStatus, "Verifier", notes.join("; "));
    }
    return this.run(SELECT.one.from(Invoices, id));
  }

  private async onPostToSap(req: cds.Request, Invoices: cds.entity) {
    const id = this.keyFromParams(req);
    const mapping = (req.data as { items?: Array<{ itemId: string; poItem?: string | null; glAccount?: string | null; costCenter?: string | null; itemText?: string | null }> }).items ?? [];

    const current = await cds.db.run(SELECT.one.from(Invoices, id).columns("workflowStatus"));
    if (!current) return req.error(404, `Invoice ${id} not found`);
    if (current.workflowStatus !== "pendingVerification") {
      return req.error(409, `Not allowed while the invoice is '${current.workflowStatus}'.`);
    }

    // Persist the Verifier's assignment first so it survives a failed post.
    const existing = (await cds.db.run(SELECT.from(ITEMS).columns("ID", "glAccount", "costCenter", "itemText", "predictionSource").where({ invoice_ID: id }))) as Array<Record<string, any>>;
    for (const m of mapping) {
      const prior = existing.find((e) => e.ID === m.itemId);
      const set: Record<string, unknown> = { poItem: m.poItem || null };
      let manual = false;
      for (const f of ["glAccount", "costCenter", "itemText"] as const) {
        if (m[f] === undefined) continue;
        const v = str(m[f]).trim() || null;
        set[f] = v;
        if (prior && str(prior[f]) !== str(v)) manual = true;
      }
      if (manual) set.predictionSource = "manual";
      await cds.db.run(UPDATE(ITEMS).set(set).where({ ID: m.itemId, invoice_ID: id }));
    }
    await this.postInvoice(id, req.user.id, false);
    return this.run(SELECT.one.from(Invoices, id));
  }

  /** Verifies and posts; failures are stored on the invoice (not thrown) so they show on the dashboard. */
  private async postInvoice(id: string, user: string, auto: boolean, verified?: Awaited<ReturnType<InvoiceService["verifyInvoice"]>>): Promise<boolean> {
    const role: Role = "Verifier";
    const inv = await cds.db.run(SELECT.one.from(INV, id).columns("postingAttempts"));
    const attempts = (Number(inv?.postingAttempts) || 0) + 1;
    try {
      const v = verified ?? (await this.verifyInvoice(id));
      if (!v) throw new Error("Invoice not found.");
      const { ctx, invoice, items } = v;
      if (ctx.duplicates.length) {
        throw new Error(`Already posted in S/4 as ${ctx.duplicates.map((d) => `${d.SupplierInvoice}/${d.FiscalYear}`).join(", ")}.`);
      }
      const issues = blockingIssues(ctx, { includeSystem: true });
      if (issues.length) throw new Error(blockedMessage("posted", issues));
      const file = await cds.db.run(SELECT.one.from(INV, id).columns("fileName", "content"));
      const result = await postInvoiceViaZfi(invoice, items, ctx, {
        name: String(file?.fileName ?? ""),
        content: file?.content ? await toBuffer(file.content) : null,
      });
      const sapMessages = JSON.stringify(result.messages);
      if (!result.ok) {
        await cds.db.run(UPDATE(INV, id).with({ sapTranNum: result.tranNum, sapMessages }));
        throw new Error(result.error);
      }
      const now = new Date().toISOString();
      await cds.db.run(
        UPDATE(INV, id).with({
          workflowStatus: "posted",
          sapInvoiceNumber: result.SupplierInvoice,
          sapFiscalYear: result.FiscalYear,
          sapCompanyCode: result.CompanyCode,
          sapTranNum: result.tranNum,
          sapMessages,
          sapPostingError: null,
          sapPostingStatus: "posted",
          postingAttempts: attempts,
          postedAt: now,
          autoPosted: auto,
          verifiedBy: user,
          verifiedAt: now,
          lastActionComment: null,
        }),
      );
      await this.logEvent(id, auto ? "autoPost" : "post", "pendingVerification", "posted", role,
        `S/4 invoice ${result.SupplierInvoice}/${result.FiscalYear} (TranNum ${result.tranNum})`);
      return true;
    } catch (err) {
      // Deliberately not req.error(): that would roll back the error
      // bookkeeping below. The UI checks sapPostingError on the returned row.
      const message = err instanceof Error ? err.message : String(err);
      await cds.db.run(UPDATE(INV, id).with({ sapPostingError: message, sapPostingStatus: "failed", postingAttempts: attempts }));
      await this.logEvent(id, "postFailed", "pendingVerification", "pendingVerification", role, `${auto ? "Auto-post: " : ""}${message}`);
      return false;
    }
  }

  /** Background job after approval: verify, predict, and auto-post when everything is green. */
  private async afterApproval(id: string): Promise<void> {
    try {
      let verified = await this.verifyInvoice(id);
      if (!verified || verified.invoice.workflowStatus !== "pendingVerification") return;
      try {
        await this.runPredictions(id, verified, "auto-post");
        verified = (await this.verifyInvoice(id)) ?? verified; // re-check with predicted vendor / cost objects
      } catch (err) {
        console.warn("[auto-post] prediction failed:", err);
      }
      const decision = autoPostDecision(verified.settings, verified.invoice, verified.ctx);
      if (!verified.settings.autoPostEnabled) return; // nothing to record - feature off
      if (!decision.eligible) {
        await this.logEvent(id, "autoPostSkipped", "pendingVerification", "pendingVerification", "Verifier", decision.reasons.join(" "));
        return;
      }
      await this.postInvoice(id, "auto-post", true, verified);
    } catch (err) {
      console.error("[auto-post] failed for", id, err);
    }
  }

  // ------------------------------------------------------------------
  // AI credit budget
  // ------------------------------------------------------------------

  private async fillCredits(rows: unknown) {
    const list = (Array.isArray(rows) ? rows : [rows]).filter(
      (r): r is Record<string, unknown> => !!r && typeof r === "object" && typeof (r as { ID?: unknown }).ID === "string",
    );
    if (!list.length) return;
    const ids = list.map((r) => r.ID as string);
    const [settings, sums, limits] = await Promise.all([
      getSettings(),
      cds.db.run(SELECT.from("invoiceai.AiUsage").columns("invoice_ID", "sum(credits) as used").where({ invoice_ID: { in: ids } }).groupBy("invoice_ID")),
      cds.db.run(SELECT.from(INV).columns("ID", "creditLimit").where({ ID: { in: ids } })),
    ]) as [AppSettings, Array<{ invoice_ID: string; used: unknown }>, Array<{ ID: string; creditLimit: unknown }>];
    const used = new Map(sums.map((s) => [s.invoice_ID, Number(s.used) || 0]));
    const own = new Map(limits.map((l) => [l.ID, l.creditLimit]));
    for (const r of list) {
      const limit = effectiveCreditLimit(own.get(r.ID as string), settings.invoiceCreditLimit);
      r.aiCreditsUsed = Number((used.get(r.ID as string) ?? 0).toFixed(4));
      r.aiCreditLimit = Number.isFinite(limit) ? limit : null;
    }
  }

  private async onExtendCreditLimit(req: cds.Request, Invoices: cds.entity) {
    if (!req.user.is("Admin")) return req.error(403, "Only an Admin can extend the AI credit limit.");
    const id = this.keyFromParams(req);
    const { additionalCredits, reason } = req.data as { additionalCredits?: unknown; reason?: string };
    const add = Number(additionalCredits);
    if (!Number.isFinite(add) || add <= 0) return req.error(400, "additionalCredits must be a positive number.");
    if (!reason?.trim()) return req.error(400, "A reason is required.");
    const inv = await cds.db.run(SELECT.one.from(INV, id).columns("ID", "workflowStatus"));
    if (!inv) return req.error(404, "Invoice not found");
    const budget = await getInvoiceCredits(id);
    if (!Number.isFinite(budget.limit)) return req.error(409, "This invoice has no credit limit.");
    // Extend from what's been used when already over the limit, so the admin's grant is fully usable.
    const newLimit = Number((Math.max(budget.limit, budget.used) + add).toFixed(2));
    await cds.db.run(UPDATE(INV, id).with({ creditLimit: newLimit }));
    await this.logEvent(id, "creditLimitExtended", inv.workflowStatus, inv.workflowStatus, "Admin",
      `${fmtCredits(budget.limit)} -> ${fmtCredits(newLimit)} credits (used ${fmtCredits(budget.used)}): ${reason.trim()}`);
    return this.run(SELECT.one.from(Invoices, id));
  }

  // ------------------------------------------------------------------
  // Supporting documents
  // ------------------------------------------------------------------

  private async ownDraftInvoice(req: cds.Request): Promise<{ id: string; workflowStatus: string } | undefined> {
    const id = this.keyFromParams(req);
    const inv = await cds.db.run(SELECT.one.from(INV, id).columns("ID", "workflowStatus"));
    if (!inv) {
      req.error(404, `Invoice ${id} not found`);
      return undefined;
    }
    if (!["draft", "rejected"].includes(inv.workflowStatus)) {
      req.error(409, "Supporting documents can only be changed while the invoice is a draft or rejected.");
      return undefined;
    }
    return { id, workflowStatus: inv.workflowStatus };
  }

  private async onAddDocument(req: cds.Request) {
    const inv = await this.ownDraftInvoice(req);
    if (!inv) return;
    const { docType, fileName, mimeType, fileContentBase64 } = req.data as { docType?: string; fileName?: string; mimeType?: string; fileContentBase64?: string };
    if (!fileName || !fileContentBase64) return req.error(400, "fileName and fileContentBase64 are required");
    if (docType && !isDocType(docType)) return req.error(400, `docType must be one of po, contract, timesheet, approvalEmail, other`);
    const content = Buffer.from(fileContentBase64, "base64");
    if (!content.length) return req.error(400, "Uploaded file is empty");
    const type = mimeType || (fileName.toLowerCase().endsWith(".eml") ? "message/rfc822" : "application/octet-stream");

    const text = await extractDocumentText(content, type, fileName);
    let classification: { docType: string; confidence: number; classifiedBy: string } = docType
      ? { docType, confidence: 1, classifiedBy: "user" }
      : classifyByRules(fileName, text, type);
    if (!docType && classification.confidence < 0.7 && process.env.ANTHROPIC_API_KEY && (await getInvoiceCredits(inv.id)).remaining > 0) {
      try {
        const ai = await classifyWithAi(content, type, fileName, text);
        classification = ai;
        await recordUsage({ invoiceId: inv.id, module: "extractor", operation: "classify", model: ai.model, usage: ai.usage, user: req.user.id });
      } catch (err) {
        console.warn("[documents] AI classification failed, keeping rules result:", err);
      }
    }
    const ID = cds.utils.uuid();
    await cds.db.run(INSERT.into(DOCS).entries({
      ID, invoice_ID: inv.id, docType: classification.docType, fileName, mimeType: type, fileSize: content.length, content,
      extractedText: text || null, classifiedBy: classification.classifiedBy, classificationConfidence: Number(classification.confidence.toFixed(2)),
    }));
    await this.logEvent(inv.id, "docAdded", inv.workflowStatus, inv.workflowStatus, "Extractor", `${fileName} (${classification.docType})`);
    return cds.db.run(SELECT.one.from(DOCS, ID).columns("ID", "invoice_ID", "docType", "fileName", "mimeType", "fileSize", "classifiedBy", "classificationConfidence", "createdAt", "createdBy"));
  }

  private async onRemoveDocument(req: cds.Request, Invoices: cds.entity) {
    const inv = await this.ownDraftInvoice(req);
    if (!inv) return;
    const { documentId } = req.data as { documentId?: string };
    const doc = documentId ? await cds.db.run(SELECT.one.from(DOCS).columns("ID", "fileName").where({ ID: documentId, invoice_ID: inv.id })) : null;
    if (!doc) return req.error(404, "Document not found on this invoice");
    await cds.db.run(DELETE.from(DOCS).where({ ID: documentId }));
    await this.logEvent(inv.id, "docRemoved", inv.workflowStatus, inv.workflowStatus, "Extractor", doc.fileName);
    return this.run(SELECT.one.from(Invoices, inv.id));
  }

  private async onSetDocumentType(req: cds.Request) {
    const inv = await this.ownDraftInvoice(req);
    if (!inv) return;
    const { documentId, docType } = req.data as { documentId?: string; docType?: string };
    if (!isDocType(docType)) return req.error(400, "docType must be one of po, contract, timesheet, approvalEmail, other");
    const n = await cds.db.run(UPDATE(DOCS).set({ docType, classifiedBy: "user", classificationConfidence: 1 }).where({ ID: documentId, invoice_ID: inv.id }));
    if (!n) return req.error(404, "Document not found on this invoice");
    return cds.db.run(SELECT.one.from(DOCS, documentId!).columns("ID", "invoice_ID", "docType", "fileName", "mimeType", "fileSize", "classifiedBy", "classificationConfidence", "createdAt", "createdBy"));
  }

  // ------------------------------------------------------------------
  // Upload + parse
  // ------------------------------------------------------------------

  private async onUploadInvoice(req: cds.Request, Invoices: cds.entity) {
    const { fileName, mimeType, fileContentBase64 } = req.data as {
      fileName?: string;
      mimeType?: string;
      fileContentBase64?: string;
    };
    if (!fileName || !mimeType || !fileContentBase64) {
      return req.error(400, "fileName, mimeType and fileContentBase64 are all required");
    }

    let content: Buffer;
    try {
      content = Buffer.from(fileContentBase64, "base64");
    } catch {
      return req.error(400, "fileContentBase64 is not valid base64");
    }
    if (content.length === 0) {
      return req.error(400, "Uploaded file is empty");
    }

    // Via cds.db, not this.create(): Extractors deliberately have no generic
    // CREATE grant on Invoices (@restrict) - this action is the only way in.
    // createdBy (which scopes what the Extractor sees) is still filled from
    // the request's user by the managed aspect.
    const ID = cds.utils.uuid();
    await cds.db.run(
      INSERT.into(Invoices).entries({
        ID,
        fileName,
        mimeType,
        fileSize: content.length,
        content,
        status: "uploaded",
        workflowStatus: "draft",
      }),
    );
    await this.logEvent(ID, "upload", null, "draft", "Extractor", fileName);
    return this.run(SELECT.one.from(Invoices, ID));
  }

  private async onParse(req: cds.Request, Invoices: cds.entity, InvoiceItems: cds.entity, ParseRuns: cds.entity) {
    const id = this.keyFromParams(req);
    const mode = (req.data as { mode?: string }).mode as ParseMode | undefined;
    if (!mode || !["local", "llm"].includes(mode)) {
      return req.error(400, "mode must be one of: local, llm");
    }

    const invoice = await this.run(
      SELECT.one.from(Invoices, id).columns("ID", "fileName", "mimeType", "content", "workflowStatus"),
    );
    if (!invoice) return req.error(404, `Invoice ${id} not found`);
    if (!invoice.content) return req.error(409, "Invoice has no uploaded content yet");
    if (!["draft", "rejected"].includes(invoice.workflowStatus)) {
      return req.error(409, "Invoices under review can no longer be re-parsed.");
    }
    if (mode === "llm") {
      const budget = await getInvoiceCredits(id);
      if (budget.remaining <= 0) return req.error(429, creditLimitMessage(budget));
    }

    try {
      // Explicitly-selected LargeBinary columns come back as a Readable
      // stream (not a Buffer) from the sqlite driver - drain it up front.
      const buffer = await toBuffer(invoice.content);
      // Internal bookkeeping writes go through cds.db (not this.run/this.<verb>)
      // to bypass the generic CRUD-request handlers, which reject UPDATE/DELETE
      // with 404 when they match zero rows - correct for real OData requests,
      // wrong for "there are no line items yet to replace" here. cds.db still
      // participates in the current request's transaction.
      await cds.db.run(UPDATE(Invoices, id).with({ status: "parsing" }));

      const started = Date.now();
      const extraction =
        mode === "llm"
          ? await this.runVisionParse(ParseRuns, id, started, buffer, invoice.mimeType, (await getSettings()).model, req.user.id)
          : await this.runLocalParse(ParseRuns, id, started, buffer);

      await this.applyExtraction(Invoices, InvoiceItems, id, mode, extraction, Date.now() - started);
    } catch (err: any) {
      console.error("[invoice-service] parse failed:", err);
      await cds.db.run(UPDATE(Invoices, id).with({ status: "failed" }));
      await cds.db.run(
        INSERT.into(ParseRuns).entries({
          invoice_ID: id,
          mode,
          startedAt: new Date().toISOString(),
          error: err?.message ?? String(err),
        }),
      );
      return req.error(500, `Parsing failed: ${err?.message ?? err}`);
    }

    return this.run(SELECT.one.from(Invoices, id));
  }

  private keyFromParams(req: cds.Request): string {
    const [key] = req.params as unknown as Array<string | { ID: string }>;
    return typeof key === "string" ? key : key.ID;
  }

  private async runLocalParse(
    ParseRuns: cds.entity,
    invoiceId: string,
    startedAtMs: number,
    buffer: Buffer,
  ): Promise<InvoiceExtractionT> {
    const result = await parseLocal(buffer);
    await this.writeParseRun(ParseRuns, invoiceId, "local", startedAtMs, result.extraction, result.rawText);
    return result.extraction;
  }

  private async runVisionParse(
    ParseRuns: cds.entity,
    invoiceId: string,
    startedAtMs: number,
    buffer: Buffer,
    mimeType: string,
    model: string,
    user: string,
  ): Promise<InvoiceExtractionT> {
    const result = await parseVision(buffer, mimeType, model);
    await this.writeParseRun(
      ParseRuns,
      invoiceId,
      "llm",
      startedAtMs,
      result.extraction,
      result.rawText,
      result.tokensIn,
      result.tokensOut,
      result.costUsd,
    );
    await recordUsage({
      invoiceId, module: "extractor", operation: "parse", model: result.model, user, costUsd: result.costUsd,
      usage: { inputTokens: result.tokensIn, outputTokens: result.tokensOut, cacheReadTokens: result.cacheReadTokens, cacheWriteTokens: result.cacheWriteTokens },
    });
    return result.extraction;
  }

  private async writeParseRun(
    ParseRuns: cds.entity,
    invoiceId: string,
    mode: "local" | "llm",
    startedAtMs: number,
    extraction: InvoiceExtractionT,
    rawText: string,
    tokensIn = 0,
    tokensOut = 0,
    costUsd = 0,
  ) {
    await cds.db.run(
      INSERT.into(ParseRuns).entries({
        invoice_ID: invoiceId,
        mode,
        startedAt: new Date(startedAtMs).toISOString(),
        durationMs: Date.now() - startedAtMs,
        tokensIn,
        tokensOut,
        costUsd,
        rawText,
        resultJson: JSON.stringify(extraction),
      }),
    );
  }

  private async applyExtraction(
    Invoices: cds.entity,
    InvoiceItems: cds.entity,
    invoiceId: string,
    mode: ParseMode,
    extraction: InvoiceExtractionT,
    durationMs: number,
  ) {
    const header: Record<string, unknown> = { status: "parsed", activeParseMode: mode };
    for (const field of HEADER_FIELDS) {
      const v = extraction[field];
      header[field] = v === "" ? null : v;
    }
    header.paymentTermsDays = paymentTermsToDays(extraction.paymentTerms);
    header.fieldConfidence = JSON.stringify(extraction.fieldConfidence);
    header.sourceSnippets = JSON.stringify(extraction.sourceSnippets ?? {});
    header.noTextLayer = extraction.noTextLayer ?? false;
    header.reconciliationOk = extraction.reconciliationOk ?? null;
    const confidences = HEADER_FIELDS.map((f) => extraction.fieldConfidence[f]).filter((c) => typeof c === "number");
    header.overallConfidence = confidences.length ? Number((confidences.reduce((a, b) => a + b, 0) / confidences.length).toFixed(3)) : null;
    header.parsedAt = new Date().toISOString();
    header.extractionDurationMs = durationMs;
    // A fresh extraction resets what the Validator corrected on an earlier round.
    header.correctedFields = null;

    await cds.db.run(UPDATE(Invoices, invoiceId).with(header));

    // Replace line items for this invoice with the winning run's items.
    await cds.db.run(DELETE.from(InvoiceItems).where({ invoice_ID: invoiceId }));
    if (extraction.items.length > 0) {
      await cds.db.run(
        INSERT.into(InvoiceItems).entries(
          extraction.items.map((item, i) => ({
            ...item,
            unit: item.unit || null,
            materialNumber: item.materialNumber || null,
            invoice_ID: invoiceId,
            lineNo: i + 1,
          })),
        ),
      );
    }

    await cds.db.run(DELETE.from("invoiceai.InvoiceTaxLines").where({ invoice_ID: invoiceId }));
    if (extraction.taxLines?.length) {
      await cds.db.run(
        INSERT.into("invoiceai.InvoiceTaxLines").entries(extraction.taxLines.map((t) => ({ ...t, invoice_ID: invoiceId }))),
      );
    }
  }
}

