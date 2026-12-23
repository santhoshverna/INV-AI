import Controller from "sap/ui/core/mvc/Controller";
import JSONModel from "sap/ui/model/json/JSONModel";
import ResourceModel from "sap/ui/model/resource/ResourceModel";
import ODataModel from "sap/ui/model/odata/v4/ODataModel";
import ODataListBinding from "sap/ui/model/odata/v4/ODataListBinding";
import MessageToast from "sap/m/MessageToast";
import MessageBox from "sap/m/MessageBox";
import type Table from "sap/m/Table";
import Button from "sap/m/Button";
import Input from "sap/m/Input";
import TextArea from "sap/m/TextArea";
import Label from "sap/m/Label";
import VBox from "sap/m/VBox";
import type ColumnListItem from "sap/m/ColumnListItem";
import type ScrollContainer from "sap/m/ScrollContainer";
import type { SegmentedButton$SelectionChangeEvent } from "sap/m/SegmentedButton";
import type { ListBase$ItemPressEvent } from "sap/m/ListBase";
import Dialog from "sap/m/Dialog";
import type HTML from "sap/ui/core/HTML";
import Event from "sap/ui/base/Event";
import type { FileUploader$ChangeEvent } from "sap/ui/unified/FileUploader";
import { applyThemeMode, getStoredThemeMode, storeThemeMode, type ThemeMode } from "../model/theme";
import Tour, { type TourStep } from "../tour/Tour";

const TOUR_STORAGE_PREFIX = "invoiceai.tour.v1";

interface ModelOption {
  key: string;
  text: string;
}

// Kept in sync with the model IDs this environment offers. Presentation-only -
// the backend (srv/settings.ts) doesn't validate against this list, since it
// only ever receives what this dropdown itself produced.
/**
 * Ask AI starter questions per role, shown while the conversation is empty.
 * Text lives in i18n (chatTpl_<key>_title / _query); clicking one sends the query.
 */
const CHAT_TEMPLATES: Record<"Validator" | "Verifier", Array<{ key: string; icon: string }>> = {
  Validator: [
    { key: "summary", icon: "sap-icon://document-text" },
    { key: "amounts", icon: "sap-icon://simple-payment" },
    { key: "lowConfidence", icon: "sap-icon://inspection" },
    { key: "poReceived", icon: "sap-icon://shipping-status" },
    { key: "supplier", icon: "sap-icon://supplier" },
    { key: "duplicate", icon: "sap-icon://documents" },
  ],
  Verifier: [
    { key: "readyToPost", icon: "sap-icon://accept" },
    { key: "explainChecks", icon: "sap-icon://warning" },
    { key: "poReceived", icon: "sap-icon://shipping-status" },
    { key: "paymentTerms", icon: "sap-icon://calendar" },
    { key: "tax", icon: "sap-icon://loan" },
    { key: "duplicate", icon: "sap-icon://documents" },
  ],
};

const MODEL_OPTIONS: ModelOption[] = [
  { key: "claude-opus-5", text: "Opus 5" },
  { key: "claude-sonnet-5", text: "Sonnet 5" },
  { key: "claude-haiku-4-5-20251001", text: "Haiku 4.5" },
  { key: "claude-fable-5-1", text: "Fable 5.1" },
];

type Role = "Extractor" | "Validator" | "Verifier";
type WorkflowStatus = "draft" | "pendingValidation" | "pendingVerification" | "rejected" | "posted";
type ValueState = "None" | "Success" | "Warning" | "Error" | "Information";
type Tone = "neutral" | "info" | "warn" | "error" | "success" | "accent";

const ROLE_STORAGE_KEY = "invoiceai.role";

const ROLE_META: Record<Role, { icon: string; defaultTile: string; defaultSidePane: "document" | "sap" }> = {
  Extractor: { icon: "sap-icon://upload-to-cloud", defaultTile: "all", defaultSidePane: "document" },
  Validator: { icon: "sap-icon://validate", defaultTile: "pendingValidation", defaultSidePane: "document" },
  Verifier: { icon: "sap-icon://shield", defaultTile: "pendingVerification", defaultSidePane: "sap" },
};

// Presentation for the tile keys srv/invoice-service.ts returns per role.
// Labels/hints come from i18n keys tile_<Role>_<tile> / tileHint_<Role>_<tile>.
const TILE_LOOK: Record<string, { icon: string; tone: Tone }> = {
  all: { icon: "sap-icon://documents", tone: "accent" },
  draft: { icon: "sap-icon://write-new-document", tone: "neutral" },
  rejected: { icon: "sap-icon://decline", tone: "error" },
  pendingValidation: { icon: "sap-icon://pending", tone: "info" },
  pendingVerification: { icon: "sap-icon://inspection", tone: "warn" },
  postingFailed: { icon: "sap-icon://error", tone: "error" },
  failed: { icon: "sap-icon://error", tone: "error" },
  modified: { icon: "sap-icon://edit", tone: "accent" },
  headerMismatch: { icon: "sap-icon://header", tone: "warn" },
  itemMismatch: { icon: "sap-icon://list", tone: "warn" },
  taxMismatch: { icon: "sap-icon://money-bills", tone: "warn" },
  autoPosted: { icon: "sap-icon://process", tone: "success" },
  sentBack: { icon: "sap-icon://undo", tone: "warn" },
  posted: { icon: "sap-icon://accept", tone: "success" },
};

const WORKFLOW_META: Record<WorkflowStatus, { state: ValueState; icon: string; text: string }> = {
  draft: { state: "None", icon: "sap-icon://write-new-document", text: "wfDraft" },
  pendingValidation: { state: "Information", icon: "sap-icon://pending", text: "wfPendingValidation" },
  pendingVerification: { state: "Warning", icon: "sap-icon://inspection", text: "wfPendingVerification" },
  rejected: { state: "Error", icon: "sap-icon://decline", text: "wfRejected" },
  posted: { state: "Success", icon: "sap-icon://accept", text: "wfPosted" },
};

const EVENT_META: Record<string, { icon: string; tone: Tone; text: string }> = {
  upload: { icon: "sap-icon://upload-to-cloud", tone: "neutral", text: "evUpload" },
  submit: { icon: "sap-icon://paper-plane", tone: "info", text: "evSubmit" },
  correct: { icon: "sap-icon://edit", tone: "accent", text: "evCorrect" },
  approve: { icon: "sap-icon://accept", tone: "success", text: "evApprove" },
  reject: { icon: "sap-icon://decline", tone: "error", text: "evReject" },
  sendBack: { icon: "sap-icon://undo", tone: "warn", text: "evSendBack" },
  post: { icon: "sap-icon://upload-to-cloud", tone: "success", text: "evPost" },
  postFailed: { icon: "sap-icon://error", tone: "error", text: "evPostFailed" },
  override: { icon: "sap-icon://unlocked", tone: "warn", text: "evOverride" },
  predict: { icon: "sap-icon://ai", tone: "accent", text: "evPredict" },
  setPostingData: { icon: "sap-icon://edit", tone: "accent", text: "evSetPostingData" },
  autoPost: { icon: "sap-icon://process", tone: "success", text: "evAutoPost" },
  autoPostSkipped: { icon: "sap-icon://process", tone: "warn", text: "evAutoPostSkipped" },
  docAdded: { icon: "sap-icon://attachment", tone: "neutral", text: "evDocAdded" },
  docRemoved: { icon: "sap-icon://delete", tone: "neutral", text: "evDocRemoved" },
  creditLimitExtended: { icon: "sap-icon://lead", tone: "warn", text: "evCreditLimitExtended" },
};

const CATEGORY_ORDER = ["header", "item", "tax"] as const;
const STATUS_RANK: Record<string, number> = { info: 0, ok: 1, warn: 2, error: 3 };

const DOC_ICONS: Record<string, string> = {
  po: "sap-icon://sales-order",
  contract: "sap-icon://course-book",
  timesheet: "sap-icon://time-entry-request",
  approvalEmail: "sap-icon://email",
  other: "sap-icon://document",
};

const CHECK_META: Record<string, { icon: string; state: ValueState }> = {
  ok: { icon: "sap-icon://sys-enter-2", state: "Success" },
  warn: { icon: "sap-icon://alert", state: "Warning" },
  error: { icon: "sap-icon://sys-cancel-2", state: "Error" },
  info: { icon: "sap-icon://hint", state: "Information" },
};

interface FieldRow {
  key: string;
  label: string;
  value: string;
  editValue: string;
  type: "text" | "date" | "number";
  confidencePct: number;
  // Read via core:CustomData(writeToDom=true) -> data-tier in the view's CSS -
  // UI5 XML views never resolve bindings embedded in a "class" string.
  confidenceTier: "high" | "med" | "low";
  /** AI confidence >= threshold and not yet human-corrected -> read-only unless unlocked. */
  locked: boolean;
  unlocked: boolean;
  overrideText: string;
}

/** Line item as edited in the view - all strings so they bind straight to Inputs. */
interface ItemRow {
  ID: string;
  description: string;
  quantity: string;
  unitPrice: string;
  amount: string;
  taxRate: string;
  poItem: string;
  unit: string;
  confidenceText: string;
  locked: boolean;
  unlocked: boolean;
  glAccount: string;
  costCenter: string;
  itemText: string;
  predictionSource: string;
}

interface ChatToolCallChip {
  summary: string;
}

interface ChatMessageRow {
  role: "user" | "assistant";
  text: string;
  toolCalls: ChatToolCallChip[];
  usageText: string; // token consumption line under an assistant answer; "" when unknown
}

/** Mirrors ChatUsage in srv/chat/agent.ts. */
interface ChatUsage {
  modelCalls?: number;
  inputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  outputTokens?: number;
}

/** Mirrors SapContext in srv/sap-lookup.ts (only what the UI reads). */
interface SapContext {
  available: boolean;
  error?: string;
  fetchedAt: string;
  purchaseOrder: Record<string, string> | null;
  poItems: Array<{
    PurchaseOrderItem: string; text: string; Material: string; OrderQuantity: number; unit: string;
    unitPrice: number; TaxCode: string; Plant: string; grBased: boolean;
    receivedQty: number; invoicedQty: number; openQty: number;
  }>;
  duplicates: Array<{
    SupplierInvoice: string; FiscalYear: string; DocumentDate: string; InvoiceGrossAmount: number;
    DocumentCurrency: string; SupplierInvoiceStatus: string; InvoicingParty?: string;
  }>;
  /** Set when every matched PO tax code is 0%: posted without tax, gross = net. */
  zeroRatedTaxCodes?: string[] | null;
  checks: Array<{ key: string; label: string; status: string; invoiceValue: string; sapValue: string; message: string; category?: string }>;
  lines: Array<{
    itemId: string; lineNo: number; description: string; quantity: number | null; unitPrice: number | null;
    amount: number | null; poItem: string | null; status: string; message: string;
  }>;
}

interface WorkflowEventRow {
  action: string;
  toStatus: string | null;
  createdBy: string;
  createdAt: string;
  comment: string | null;
}

interface PromptState {
  title: string;
  text: string;
  placeholder: string;
  value: string;
  confirm: string;
  confirmType: string;
  required: boolean;
}

const fmtInt = (n: number): string => n.toLocaleString("en-US");
const fmtQty = (n: number | null | undefined): string =>
  n === null || n === undefined ? "—" : n.toLocaleString(undefined, { maximumFractionDigits: 3 });
const fmtMoney = (n: number | null | undefined): string =>
  n === null || n === undefined ? "—" : n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const str = (v: unknown): string => (v === null || v === undefined ? "" : String(v));
const odataString = (s: string): string => `'${s.replace(/'/g, "''")}'`;

function formatUsage(u: ChatUsage | null | undefined): string {
  if (!u) return "";
  const cached = u.cacheReadTokens ?? 0;
  const input = (u.inputTokens ?? 0) + cached + (u.cacheWriteTokens ?? 0);
  const output = u.outputTokens ?? 0;
  const calls = u.modelCalls ?? 0;
  return `Tokens: ${fmtInt(input + output)} total · ${fmtInt(input)} in` +
    (cached ? ` (${fmtInt(cached)} cached)` : "") +
    ` · ${fmtInt(output)} out · ${calls} model call${calls === 1 ? "" : "s"}`;
}

const HEADER_FIELD_LABELS: Record<string, string> = {
  invoiceNumber: "fieldInvoiceNumber",
  invoiceDate: "fieldInvoiceDate",
  dueDate: "fieldDueDate",
  currency: "fieldCurrency",
  supplierName: "fieldSupplierName",
  supplierVatId: "fieldSupplierVatId",
  poNumber: "fieldPoNumber",
  netAmount: "fieldNetAmount",
  taxAmount: "fieldTaxAmount",
  grossAmount: "fieldGrossAmount",
  paymentTerms: "fieldPaymentTerms",
};
const HEADER_FIELD_ORDER = Object.keys(HEADER_FIELD_LABELS);
const FIELD_TYPES: Record<string, FieldRow["type"]> = {
  invoiceDate: "date",
  dueDate: "date",
  netAmount: "number",
  taxAmount: "number",
  grossAmount: "number",
};

const STATUS_META: Record<string, { state: ValueState; icon: string }> = {
  uploaded: { state: "None", icon: "sap-icon://document" },
  parsing: { state: "Information", icon: "sap-icon://synchronize" },
  parsed: { state: "Success", icon: "sap-icon://sys-enter-2" },
  failed: { state: "Error", icon: "sap-icon://sys-cancel-2" },
};

const NO_PERMISSIONS = {
  parse: false, submit: false, delete: false, edit: false, approve: false,
  reject: false, sendBack: false, post: false, chat: false, sap: false, docEdit: false, extendCredits: false,
};

/** Mirrors PredictionResult in srv/predict.ts (only what the UI reads). */
interface Prediction { value: string | null; confidence: number; source: string; reason: string }
interface Predictions {
  vendor: Prediction & { name?: string };
  poNumber: Prediction;
  lines: Array<{ itemId: string; itemText: Prediction; glAccount: Prediction; costCenter: Prediction }>;
  notes: string[];
  predictedAt: string;
}

/** The four figures each role sees first; the rest go to the secondary strip. */
const HEADLINE_KPIS: Record<Role, Array<{ key: string; icon: string; tone: Tone; caption?: string; args?: string[] }>> = {
  Extractor: [
    { key: "received", icon: "sap-icon://inbox", tone: "accent", caption: "capReceived", args: ["extracted", "failed"] },
    { key: "successRate", icon: "sap-icon://accept", tone: "success" },
    { key: "avgConfidence", icon: "sap-icon://ai", tone: "info", caption: "capConfidence", args: ["avgParseTime"] },
    { key: "aiCredits", icon: "sap-icon://lightbulb", tone: "warn" },
  ],
  Validator: [
    { key: "pendingValidation", icon: "sap-icon://pending", tone: "info", caption: "capQueueNow" },
    { key: "validated", icon: "sap-icon://validate", tone: "success", caption: "capValidated", args: ["modified", "rejected"] },
    { key: "avgValidationTime", icon: "sap-icon://time-entry-request", tone: "accent" },
    { key: "aiCredits", icon: "sap-icon://lightbulb", tone: "warn" },
  ],
  Verifier: [
    { key: "pendingVerification", icon: "sap-icon://inspection", tone: "info", caption: "capFailures", args: ["verificationFailures"] },
    { key: "posted", icon: "sap-icon://upload-to-cloud", tone: "success", caption: "capAutoPosted", args: ["autoPosted"] },
    { key: "postingSuccessRate", icon: "sap-icon://accept", tone: "accent" },
    { key: "aiCredits", icon: "sap-icon://lightbulb", tone: "warn" },
  ],
};

const KPI_FORMAT: Record<string, (v: number) => string> = {
  count: (v) => fmtInt(v),
  percent: (v) => `${v.toLocaleString(undefined, { maximumFractionDigits: 1 })} %`,
  hours: (v) => `${v.toLocaleString(undefined, { maximumFractionDigits: 1 })} h`,
  minutes: (v) => `${v.toLocaleString(undefined, { maximumFractionDigits: 1 })} min`,
  seconds: (v) => `${v.toLocaleString(undefined, { maximumFractionDigits: 1 })} s`,
  credits: (v) => v.toLocaleString(undefined, { maximumFractionDigits: 2 }),
};

/**
 * @namespace invoiceai.ui.controller
 */
export default class App extends Controller {
  private viewModel!: JSONModel;
  /** Raw OData row of the invoice open in the detail screen. */
  private current: Record<string, unknown> | null = null;
  private docUrl: string | null = null;
  private docLoadedFor: string | null = null;
  private sapLoadedFor: string | null = null;
  private promptResolve: ((value: string | null) => void) | null = null;
  /** Validator overrides collected while editing: field key (or item:<ID>) -> reason. */
  private overrideReasons = new Map<string, string>();
  /** invoiceCreditLimit as loaded into the settings dialog, to send it only when changed. */
  private settingsCreditLimit = "";
  private docsLoadedFor: string | null = null;
  private docPreviewUrl: string | null = null;
  private tour: Tour | null = null;

  public onInit(): void {
    this.viewModel = new JSONModel(this.initialState());
    this.getView()?.setModel(this.viewModel, "view");
    void this.loadUser();
  }

  private initialState() {
    return {
      screen: "loading",
      user: "",
      roles: [] as Array<{ key: Role; text: string; icon: string }>,
      role: "" as Role | "",
      roleLabel: "",
      roleTagline: this.i18nText("heroSubtitle"),
      noRoleText: "",

      dashboardTitle: "",
      dashboardSubtitle: "",
      metrics: { kpis: [] as unknown[], primary: [] as unknown[], secondary: [] as unknown[], productivity: [] as unknown[], creditsText: "" },
      emptyTitle: "",
      metricsDays: "30",
      threshold: 0.9,
      documents: [] as unknown[],
      taxLines: [] as unknown[],
      docUploadType: "",
      docBusy: false,
      docPreviewId: "",
      sidePanes: [] as Array<{ key: string; text: string; icon: string }>,
      predicting: false,
      isAdmin: false,
      settingsRules: { thresholdPct: 90, autoPostEnabled: false, autoPostMaxAmount: "10000", creditsPerUsd: "100", invoiceCreditLimit: "100" },
      tiles: [] as unknown[],
      activeTile: "",
      tableTitle: "",
      tableNoData: "",
      search: "",

      detail: {
        title: "", subtitle: "", workflowText: "", workflowState: "None", workflowIcon: "",
        commentText: "", commentType: "Information", postingError: "", postedText: "", autoPosted: false,
        creditsText: "", creditsState: "None", creditsExhausted: false,
      },
      can: { ...NO_PERMISSIONS },
      editing: false,
      saving: false,
      posting: false,
      tab: "fields",
      sidePane: "document" as "document" | "docs" | "sap",
      sap: this.emptySap(),
      events: [] as unknown[],
      prompt: {
        title: "", text: "", placeholder: "", value: "", confirm: "", confirmType: "Emphasized", required: false,
      } as PromptState,

      selectedId: null as string | null,
      fileName: "",
      status: "",
      statusState: "None" as ValueState,
      statusIcon: "sap-icon://document",
      parseMode: "local" as "local" | "llm",
      busy: false,
      noTextLayer: false,
      reconciliationOk: null as boolean | null,
      fields: [] as FieldRow[],
      items: [] as ItemRow[],
      chatMessages: [] as ChatMessageRow[],
      chatTemplates: [] as Array<{ icon: string; title: string; query: string }>,
      chatDraft: "",
      chatBusy: false,
      modelOptions: MODEL_OPTIONS,
      settingsModel: "",
      settingsBusy: false,
      themeMode: getStoredThemeMode(),
    };
  }

  private emptySap() {
    return {
      loading: false,
      loaded: false,
      fetchedText: "",
      purchaseOrder: null as Record<string, string> | null,
      poTitle: "",
      poFacts: [] as Array<{ label: string; value: string }>,
      poItems: [] as unknown[],
      poItemOptions: [] as ModelOption[],
      lines: [] as Array<{ itemId: string; poItem: string; glAccount: string; costCenter: string; itemText: string }>,
      checks: [] as unknown[],
      duplicates: [] as unknown[],
      /** Gross that will be sent to S/4 (= net of the lines for a zero-rated PO), null = invoice gross. */
      postingGross: null as number | null,
      errorCount: 0,
      categories: [] as unknown[],
      vendorInput: "",
      vendorHint: "",
      poInput: "",
      poHint: "",
      predictedPo: "",
      predictedText: "",
      predictionNotes: [] as Array<{ text: string }>,
    };
  }

  private getOData(): ODataModel {
    // During onInit the view has not inherited the component models yet.
    return (this.getView()?.getModel() ?? this.getOwnerComponent()?.getModel()) as ODataModel;
  }

  private i18nText(key: string, args?: unknown[]): string {
    const model = (this.getView()?.getModel("i18n") ?? this.getOwnerComponent()?.getModel("i18n")) as ResourceModel | undefined;
    const bundle = model?.getResourceBundle();
    // getResourceBundle() can resolve async on first call; fall back to the
    // raw key for that one call rather than blocking field rendering on it.
    if (bundle && "getText" in bundle) return bundle.getText(key, args as string[] | undefined) ?? key;
    return key;
  }

  // Not a getter: ui5-tooling-transpile turns the class into Controller.extend({...}),
  // which evaluates getters once at definition time (without a view model).
  private currentRole(): Role | "" {
    return this.viewModel.getProperty("/role") as Role | "";
  }

  // ------------------------------------------------------------------
  // Backend calls (plain fetch for functions/actions whose JSON the
  // controller maps itself; the browser re-sends the session's credentials)
  // ------------------------------------------------------------------

  private serviceUrl(path: string): string {
    return `${this.getOData().getServiceUrl()}${path.replace(/^\//, "")}`;
  }

  private async api<T = Record<string, unknown>>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(this.serviceUrl(path), {
      method,
      headers: { Accept: "application/json", ...(body !== undefined && { "Content-Type": "application/json" }) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      credentials: "same-origin",
    });
    if (res.status === 204) return {} as T;
    const text = await res.text();
    let json: any = {};
    try { json = text ? JSON.parse(text) : {}; } catch { /* non-JSON error body */ }
    if (!res.ok) throw new Error(json?.error?.message ?? `${res.status} ${res.statusText}`);
    return json as T;
  }

  private invoiceAction(name: string, body: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const id = this.viewModel.getProperty("/selectedId") as string;
    return this.api("POST", `Invoices(${id})/InvoiceService.${name}`, body);
  }

  // ------------------------------------------------------------------
  // User + role
  // ------------------------------------------------------------------

  private async loadUser(): Promise<void> {
    try {
      const info = await this.api<{ id: string; roles: string[] }>("GET", "userInfo()");
      // Admin only manages AI credit limits; it isn't a workflow role with its own dashboard.
      const roles = (info.roles ?? []).filter((r): r is Role => r in ROLE_META);
      this.viewModel.setProperty("/isAdmin", (info.roles ?? []).includes("Admin"));
      this.viewModel.setProperty("/user", info.id);
      if (!roles.length) throw new Error("no role");
      this.viewModel.setProperty(
        "/roles",
        roles.map((r) => ({ key: r, text: this.i18nText(`role${r}`), icon: ROLE_META[r].icon })),
      );
      void this.loadThreshold();
      let stored: string | null = null;
      try { stored = localStorage.getItem(ROLE_STORAGE_KEY); } catch { /* storage blocked */ }
      this.setRole(roles.includes(stored as Role) ? (stored as Role) : roles[0]);
    } catch {
      this.viewModel.setProperty("/screen", "noRole");
      this.viewModel.setProperty("/noRoleText", this.i18nText("noRoleText"));
    }
  }

  /** Validator lock threshold (Settings.confidenceThreshold). */
  private async loadThreshold(): Promise<void> {
    try {
      const s = await this.api<{ confidenceThreshold?: number | string }>("GET", "Settings('default')");
      const t = Number(s.confidenceThreshold);
      if (Number.isFinite(t) && t > 0) this.viewModel.setProperty("/threshold", t);
    } catch { /* keep default 0.9 */ }
  }

  private setRole(role: Role): void {
    this.viewModel.setProperty("/role", role);
    this.viewModel.setProperty("/roleLabel", this.i18nText(`role${role}`));
    this.viewModel.setProperty("/roleTagline", this.i18nText(`roleTagline${role}`));
    this.viewModel.setProperty("/dashboardTitle", this.i18nText(`dashTitle${role}`));
    this.viewModel.setProperty("/dashboardSubtitle", this.i18nText(`dashSubtitle${role}`));
    this.viewModel.setProperty("/activeTile", ROLE_META[role].defaultTile);
    this.viewModel.setProperty("/search", "");
    try { localStorage.setItem(ROLE_STORAGE_KEY, role); } catch { /* storage blocked */ }
    this.showDashboard();
  }

  public onRoleChange(event: SegmentedButton$SelectionChangeEvent): void {
    const role = event.getParameter("item")?.getKey() as Role;
    if (role && role !== this.currentRole()) this.setRole(role);
  }

  // ------------------------------------------------------------------
  // Dashboard
  // ------------------------------------------------------------------

  private showDashboard(): void {
    this.leaveDetail();
    this.viewModel.setProperty("/screen", "dashboard");
    void this.loadDashboard();
  }

  private async loadDashboard(): Promise<void> {
    const role = this.currentRole();
    if (!role) return;
    try {
      const res = await this.api<{ value: Array<{ tile: string; count: number; filter: string }> }>(
        "GET", `dashboard(role=${odataString(role)})`,
      );
      if (role !== this.currentRole()) return; // switched meanwhile
      const tiles = res.value.map((t) => ({
        ...t,
        label: this.i18nText(`tile_${role}_${t.tile}`),
        hint: this.i18nText(`tileHint_${role}_${t.tile}`),
        icon: TILE_LOOK[t.tile]?.icon ?? "sap-icon://documents",
        tone: TILE_LOOK[t.tile]?.tone ?? "neutral",
      }));
      this.viewModel.setProperty("/tiles", tiles);
      if (!tiles.some((t) => t.tile === this.viewModel.getProperty("/activeTile"))) {
        this.viewModel.setProperty("/activeTile", tiles[0]?.tile ?? "");
      }
      this.applyTableFilter();
    } catch (err) {
      MessageToast.show(`${this.i18nText("dashboardLoadFailed")}: ${this.errorMessage(err)}`);
    }
    void this.loadMetrics();
    this.maybeAutoTour("dashboard");
  }

  private async loadMetrics(): Promise<void> {
    const role = this.currentRole();
    if (!role) return;
    const days = Number(this.viewModel.getProperty("/metricsDays")) || 30;
    try {
      const res = await this.api<{ value: string }>("GET", `metrics(role=${odataString(role)},days=${days})`);
      if (role !== this.currentRole()) return;
      const m = JSON.parse(res.value) as {
        kpis: Array<{ key: string; value: number | null; unit: string }>;
        productivity?: Array<{ user: string; approved: number; rejected: number; corrections: number; overrides: number; avgMinutes: number | null }>;
        credits: { total: number; costUsd: number };
        scope: string;
      };
      const kpis = m.kpis.map((k) => ({
        ...k,
        label: this.i18nText(`kpi_${role}_${k.key}`),
        valueText: k.value === null ? "–" : (KPI_FORMAT[k.unit] ?? KPI_FORMAT.count)(k.value),
      }));
      const byKey = (key: string) => kpis.find((k) => k.key === key);
      const periodText = this.i18nText(`range${days}`);
      const primary = HEADLINE_KPIS[role].map((h) => {
        const k = byKey(h.key);
        const caption = h.key === "aiCredits"
          ? this.i18nText("creditsCaption", [m.credits.costUsd.toFixed(2)])
          : h.caption
            ? this.i18nText(h.caption, h.args?.map((a) => byKey(a)?.valueText ?? "–"))
            : periodText;
        return { ...k, icon: h.icon, tone: h.tone, caption };
      });
      // Figures already shown as a headline or inside a headline caption stay out of the strip.
      const headlineKeys = new Set(HEADLINE_KPIS[role].flatMap((h) => [h.key, ...(h.args ?? [])]));
      this.viewModel.setProperty("/metrics", {
        kpis,
        primary,
        secondary: kpis.filter((k) => !headlineKeys.has(k.key)),
        productivity: (m.productivity ?? []).map((p) => ({ ...p, avgMinutesText: p.avgMinutes === null ? "—" : String(p.avgMinutes) })),
        creditsText: this.i18nText("creditsText", [KPI_FORMAT.credits(m.credits.total), m.credits.costUsd.toFixed(2)]),
      });
    } catch (err) {
      this.viewModel.setProperty("/metrics", { kpis: [], primary: [], secondary: [], productivity: [], creditsText: this.errorMessage(err) });
    }
  }

  public onMetricsRangeChange(): void {
    void this.loadMetrics();
  }

  public onTilePress(event: ListBase$ItemPressEvent): void {
    const tile = (event.getParameter("listItem")?.getBindingContext("view")?.getObject() as { tile?: string } | undefined)?.tile;
    if (!tile) return;
    this.viewModel.setProperty("/activeTile", tile);
    this.applyTableFilter();
  }

  public onSearch(): void {
    this.applyTableFilter();
  }

  public onRefreshDashboard(): void {
    void this.loadDashboard();
  }

  public onTableUpdated(): void {
    const binding = (this.byId("invoiceTable") as Table).getBinding("items") as ODataListBinding | undefined;
    const count = binding?.getCount?.();
    const tile = (this.viewModel.getProperty("/tiles") as Array<{ tile: string; label: string }>)
      .find((t) => t.tile === this.viewModel.getProperty("/activeTile"));
    this.viewModel.setProperty("/tableTitle", `${tile?.label ?? ""}${count !== undefined ? ` (${count})` : ""}`);
  }

  private applyTableFilter(): void {
    const tiles = this.viewModel.getProperty("/tiles") as Array<{ tile: string; filter: string; label: string }>;
    const tile = tiles.find((t) => t.tile === this.viewModel.getProperty("/activeTile"));
    const q = str(this.viewModel.getProperty("/search")).trim().toLowerCase();
    const parts: string[] = [];
    if (tile?.filter) parts.push(`(${tile.filter})`);
    if (q) {
      const lit = odataString(q);
      parts.push(
        `(${["invoiceNumber", "supplierName", "fileName", "poNumber"]
          .map((f) => `contains(tolower(${f}),${lit})`)
          .join(" or ")})`,
      );
    }
    this.viewModel.setProperty("/tableTitle", tile?.label ?? "");
    this.viewModel.setProperty("/tableNoData", this.i18nText(q ? "tableNoDataSearch" : `emptyHint_${this.currentRole()}`));
    this.viewModel.setProperty("/emptyTitle", this.i18nText(q ? "emptyTitleSearch" : "emptyTitle"));

    const binding = (this.byId("invoiceTable") as Table).getBinding("items") as ODataListBinding;
    const filter = parts.join(" and ") || undefined;
    if (binding.isSuspended()) {
      binding.changeParameters({ $filter: filter });
      binding.resume();
    } else {
      binding.changeParameters({ $filter: filter });
      binding.refresh();
    }
  }

  public onOpenInvoice(event: Event): void {
    const row = event.getSource<ColumnListItem>();
    const id = (row.getBindingContext()?.getObject() as { ID?: string } | undefined)?.ID;
    if (id) void this.openInvoice(id);
  }

  public onBackToDashboard(): void {
    if (this.viewModel.getProperty("/editing")) {
      MessageBox.confirm(this.i18nText("discardChanges"), {
        onClose: (action: string | null) => {
          if (action === MessageBox.Action.OK) this.showDashboard();
        },
      });
      return;
    }
    this.showDashboard();
  }

  // Formatters for the dashboard table (bound straight to OData rows).
  public formatWorkflowText(status: string): string {
    const meta = WORKFLOW_META[status as WorkflowStatus];
    return meta ? this.i18nText(meta.text) : str(status);
  }

  public formatWorkflowState(status: string): ValueState {
    return WORKFLOW_META[status as WorkflowStatus]?.state ?? "None";
  }

  /** Invoice list: AI credits used, with the limit when there is one ("12.3 / 100"). */
  public formatRowCredits(used: unknown, limit: unknown): string {
    const u = Number(used ?? 0) || 0;
    if (limit === null || limit === undefined || limit === "") return u.toFixed(1);
    return `${u.toFixed(1)} / ${Number(limit).toFixed(0)}`;
  }

  /** Same thresholds as the invoice header badge (creditsView): 80% = Warning, limit reached = Error. */
  public formatRowCreditsState(used: unknown, limit: unknown): ValueState {
    if (limit === null || limit === undefined || limit === "") return "None";
    const u = Number(used ?? 0) || 0;
    const l = Number(limit);
    if (u >= l) return "Error";
    return u >= 0.8 * l ? "Warning" : "None";
  }

  public formatWorkflowIcon(status: string): string {
    return WORKFLOW_META[status as WorkflowStatus]?.icon ?? "";
  }

  /** Second line under a row's status: SAP document, posting error, or the last hand-over note. */
  public formatRowNote(
    status: string, sapNo: string | null, sapYear: string | null, postingError: string | null, comment: string | null,
  ): string {
    if (sapNo) return `SAP ${sapNo} / ${sapYear ?? ""}`;
    if (status === "pendingVerification" && postingError) return postingError;
    return comment ?? "";
  }

  public hasRowNote(
    status: string, sapNo: string | null, sapYear: string | null, postingError: string | null, comment: string | null,
  ): boolean {
    return Boolean(this.formatRowNote(status, sapNo, sapYear, postingError, comment));
  }

  public formatDateTime(value: string | null): string {
    if (!value) return "";
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? value : d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  }

  // ------------------------------------------------------------------
  // Upload
  // ------------------------------------------------------------------

  public async onFileChange(event: FileUploader$ChangeEvent): Promise<void> {
    // getFocusDomRef() on sap.ui.unified.FileUploader resolves to the hidden
    // <input type="file"> itself (confirmed live: FocusHandler logs it as the
    // target HTMLInputElement) - querySelector-ing *inside* that element for
    // another input can never match, so file was always undefined here and
    // this silently no-op'd on every upload. The "files" change-event
    // parameter is the documented way to get the picked File(s) instead.
    const files = event.getParameter("files") as File[] | undefined;
    const file = files?.[0];
    if (!file) return;

    this.viewModel.setProperty("/busy", true);
    try {
      const base64 = await this.readFileAsBase64(file);
      const created = await this.api<{ ID?: string }>("POST", "uploadInvoice", {
        fileName: file.name,
        mimeType: file.type || "application/pdf",
        fileContentBase64: base64,
      });
      if (created?.ID) {
        MessageToast.show(this.i18nText("uploaded"));
        await this.openInvoice(created.ID);
      }
    } catch (err) {
      MessageToast.show(`Upload failed: ${this.errorMessage(err)}`);
    } finally {
      this.viewModel.setProperty("/busy", false);
    }
  }

  private readFileAsBase64(file: File): Promise<string> {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const result = reader.result as string; // data:<mime>;base64,<data>
        const comma = result.indexOf(",");
        resolve(comma >= 0 ? result.slice(comma + 1) : result);
      };
      reader.onerror = () => reject(reader.error ?? new Error("Could not read file"));
      reader.readAsDataURL(file);
    });
  }

  // ------------------------------------------------------------------
  // Detail
  // ------------------------------------------------------------------

  private async openInvoice(id: string): Promise<void> {
    const role = this.currentRole() as Role;
    this.leaveDetail();
    this.viewModel.setProperty("/screen", "detail");
    this.viewModel.setProperty("/tab", "fields");
    this.viewModel.setProperty("/sidePane", ROLE_META[role]?.defaultSidePane ?? "document");
    this.viewModel.setProperty("/chatMessages", []);
    this.viewModel.setProperty("/events", []);
    try {
      await this.selectInvoiceById(id);
    } catch (err) {
      MessageToast.show(this.errorMessage(err));
      this.showDashboard();
      return;
    }
    if (this.viewModel.getProperty("/can/chat")) void this.loadChatHistory(id);
    this.loadSidePane();
    this.maybeAutoTour("detail");
  }

  // ------------------------------------------------------------------
  // Guided tour (webapp/tour/Tour.ts)
  // ------------------------------------------------------------------

  /** "?" button: replays the tour for the current screen. */
  public onStartTour(): void {
    const screen = this.viewModel.getProperty("/screen") as string;
    if (screen === "dashboard" || screen === "detail") void this.startTour(screen);
  }

  /** First visit of a screen per role starts its tour once (remembered in localStorage). */
  private maybeAutoTour(screen: "dashboard" | "detail"): void {
    const role = this.currentRole();
    if (!role || /[?&]tour=off\b/.test(window.location.search)) return;
    const key = `${TOUR_STORAGE_PREFIX}.${role}.${screen}`;
    try {
      if (localStorage.getItem(key)) return;
      localStorage.setItem(key, "seen");
    } catch {
      return; // no storage -> don't nag on every visit
    }
    // Let the screen render (tiles, side pane) before pointing at it.
    setTimeout(() => {
      if (this.viewModel.getProperty("/screen") === screen && this.currentRole() === role) void this.startTour(screen);
    }, 900);
  }

  private async startTour(screen: "dashboard" | "detail"): Promise<void> {
    this.tour ??= new Tour({
      back: this.i18nText("tourBack"),
      next: this.i18nText("tourNext"),
      done: this.i18nText("tourDone"),
      skip: this.i18nText("tourSkip"),
      counter: (current, total) => this.i18nText("tourCounter", [current, total]),
    });
    await this.tour.start(screen === "dashboard" ? this.dashboardTourSteps() : this.detailTourSteps());
  }

  private step(selector: string, key: string, extra: Partial<TourStep> = {}): TourStep {
    return { selector, title: this.i18nText(`tour_${key}_title`), text: this.i18nText(`tour_${key}_text`), ...extra };
  }

  private dashboardTourSteps(): TourStep[] {
    const role = this.currentRole();
    return [
      this.step(".aiDashHeading", `dash${role}`),
      ...(role === "Extractor" ? [this.step(".aiPrimaryUpload", "upload")] : []),
      this.step(".aiOverview", `figures${role}`),
      this.step(".aiPeriodSelect", "period"),
      this.step(".aiChips", `tiles${role}`),
      this.step(".aiQueueCard .aiInvoiceTable", "list"),
      this.step(".aiRoleSelector", "roles"),
      this.step(".aiHelpBtn", "help"),
      this.step(".aiSettingsBtn:not(.aiHelpBtn)", "settings"),
    ];
  }

  private detailTourSteps(): TourStep[] {
    const role = this.currentRole();
    const pane = (key: "document" | "docs" | "sap") => () => {
      if (this.viewModel.getProperty("/sidePane") !== key) {
        this.viewModel.setProperty("/sidePane", key);
        this.loadSidePane();
      }
    };
    const common = [
      this.step(".aiFieldList", `fields${role}`),
      this.step(".aiSidePaneSwitch", `panes${role}`),
    ];
    if (role === "Extractor") {
      return [
        this.step(".aiParseControls", "parse"),
        ...common,
        this.step(".aiDocsToolbar", "attachments", { before: pane("docs") }),
        this.step(".tourSubmit", "submit"),
        this.step(".aiTabBar .sapMITH", "history"),
      ];
    }
    if (role === "Validator") {
      return [
        ...common,
        this.step(".tourEdit", "edit", { before: pane("document") }),
        this.step(".aiTabBar .sapMITH", "tabsValidator"),
        this.step(".tourApprove", "approve"),
        this.step(".tourReject", "reject"),
      ];
    }
    return [
      this.step(".aiSidePaneSwitch", "panesVerifier"),
      this.step(".aiCatSummary", "categories", { before: pane("sap") }),
      this.step(".tourPredictions", "predictions"),
      this.step(".aiSapContent .aiCheckList", "checks"),
      this.step(".tourLines", "lines"),
      this.step(".tourSendBack", "sendBack"),
      this.step(".tourPost", "post"),
    ];
  }

  private sidePanes(can: typeof NO_PERMISSIONS): Array<{ key: string; text: string; icon: string }> {
    return [
      ...(can.sap ? [{ key: "sap", text: this.i18nText("sapPane"), icon: "sap-icon://database" }] : []),
      { key: "document", text: this.i18nText("invoicePane"), icon: "sap-icon://pdf-attachment" },
      { key: "docs", text: this.i18nText("docsPane"), icon: "sap-icon://attachment" },
    ];
  }

  /** Clears per-invoice state when leaving the detail screen or switching invoices. */
  private leaveDetail(): void {
    if (this.docUrl) URL.revokeObjectURL(this.docUrl);
    this.docUrl = null;
    this.docLoadedFor = null;
    this.sapLoadedFor = null;
    this.docsLoadedFor = null;
    if (this.docPreviewUrl) URL.revokeObjectURL(this.docPreviewUrl);
    this.docPreviewUrl = null;
    this.overrideReasons.clear();
    this.viewModel.setProperty("/documents", []);
    this.viewModel.setProperty("/taxLines", []);
    this.viewModel.setProperty("/docPreviewId", "");
    (this.byId("docsPreview") as HTML | undefined)?.setContent("<div></div>");
    this.current = null;
    (this.byId("docPreview") as HTML | undefined)?.setContent("<div></div>");
    this.viewModel.setProperty("/editing", false);
    this.viewModel.setProperty("/sap", this.emptySap());
    this.viewModel.setProperty("/selectedId", null);
  }

  private async selectInvoiceById(id: string): Promise<void> {
    const data = await this.api<Record<string, unknown>>("GET", `Invoices(${id})`);
    this.current = data;
    this.applyInvoiceData(data);
    await Promise.all([this.loadItems(id), this.loadEvents(id), this.loadTaxLines(id)]);
  }

  private async loadTaxLines(invoiceId: string): Promise<void> {
    const res = await this.api<{ value: Array<{ taxType: string; rate: number | null; baseAmount: number | null; taxAmount: number | null }> }>(
      "GET", `InvoiceTaxLines?$filter=invoice_ID eq ${invoiceId}`,
    );
    if (this.viewModel.getProperty("/selectedId") !== invoiceId) return;
    this.viewModel.setProperty("/taxLines", res.value.map((t) => ({
      taxType: t.taxType,
      rateText: t.rate ? `${t.rate} %` : "—",
      baseText: t.baseAmount ? fmtMoney(Number(t.baseAmount)) : "—",
      amountText: fmtMoney(Number(t.taxAmount)),
    })));
  }

  private applyInvoiceData(data: Record<string, unknown>): void {
    const id = data.ID as string;
    const status = (data.status as string) ?? "uploaded";
    const meta = STATUS_META[status] ?? STATUS_META.uploaded;
    const ws = (data.workflowStatus as WorkflowStatus) ?? "draft";
    const wsMeta = WORKFLOW_META[ws] ?? WORKFLOW_META.draft;
    const role = this.currentRole();

    let fieldConfidence: Record<string, number> = {};
    try {
      fieldConfidence = JSON.parse((data.fieldConfidence as string) || "{}");
    } catch { /* leave empty */ }
    let corrected = new Set<string>();
    try {
      corrected = new Set(JSON.parse((data.correctedFields as string) || "[]") as string[]);
    } catch { /* leave empty */ }
    const threshold = Number(this.viewModel.getProperty("/threshold")) || 0.9;

    const fields: FieldRow[] = HEADER_FIELD_ORDER.map((key) => {
      const raw = data[key];
      const confidence = fieldConfidence[key] ?? 0;
      const tier: FieldRow["confidenceTier"] = confidence >= 0.8 ? "high" : confidence >= 0.5 ? "med" : "low";
      return {
        key,
        label: this.i18nText(HEADER_FIELD_LABELS[key]),
        value: raw === null || raw === undefined || raw === "" ? "—" : String(raw),
        editValue: str(raw),
        type: FIELD_TYPES[key] ?? "text",
        confidencePct: Math.round(confidence * 100),
        confidenceTier: tier,
        locked: !corrected.has(key) && confidence >= threshold,
        unlocked: this.overrideReasons.has(key),
        overrideText: this.overrideReasons.has(key) ? this.i18nText("overrideNote", [this.overrideReasons.get(key)]) : "",
      };
    });

    const draftLike = ws === "draft" || ws === "rejected";
    const reviewer = role === "Validator" || role === "Verifier";
    const can = {
      parse: role === "Extractor" && draftLike,
      delete: role === "Extractor" && draftLike,
      submit: role === "Extractor" && draftLike && status === "parsed",
      edit: role === "Validator" && ws === "pendingValidation",
      approve: role === "Validator" && ws === "pendingValidation",
      reject: role === "Validator" && ws === "pendingValidation",
      sendBack: role === "Verifier" && ws === "pendingVerification",
      post: role === "Verifier" && ws === "pendingVerification",
      chat: reviewer,
      sap: reviewer,
      docEdit: role === "Extractor" && draftLike,
      extendCredits: Boolean(this.viewModel.getProperty("/isAdmin")) && data.aiCreditLimit !== null && data.aiCreditLimit !== undefined,
    };

    const subtitle = [data.invoiceNumber ? data.fileName : null, data.supplierName, data.createdBy && `↑ ${data.createdBy}`]
      .filter(Boolean)
      .join(" · ");

    this.viewModel.setProperty("/selectedId", id);
    this.viewModel.setProperty("/can", can);
    this.viewModel.setProperty("/chatTemplates", reviewer
      ? CHAT_TEMPLATES[role as "Validator" | "Verifier"].map((t) => ({
        icon: t.icon,
        title: this.i18nText(`chatTpl_${t.key}_title`),
        query: this.i18nText(`chatTpl_${t.key}_query`),
      }))
      : []);
    this.viewModel.setProperty("/detail", {
      title: (data.invoiceNumber as string) || (data.fileName as string) || "",
      subtitle,
      workflowText: this.i18nText(wsMeta.text),
      workflowState: wsMeta.state,
      workflowIcon: wsMeta.icon,
      commentText: "",
      commentType: "Information",
      postingError: ws === "pendingVerification" && data.sapPostingError
        ? this.i18nText("postingErrorText", [data.sapPostingError]) : "",
      postedText: ws === "posted" && data.sapInvoiceNumber
        ? this.i18nText("postedText", [data.sapInvoiceNumber, data.sapFiscalYear, data.sapCompanyCode]) : "",
      sapMessages: ws === "posted" || ws === "pendingVerification" ? this.sapMessageRows(data.sapMessages) : [],
      autoPosted: Boolean(data.autoPosted),
      ...this.creditsView(data),
    });
    const panes = this.sidePanes(can);
    this.viewModel.setProperty("/sidePanes", panes);
    if (!panes.some((p) => p.key === this.viewModel.getProperty("/sidePane"))) this.viewModel.setProperty("/sidePane", "document");
    this.viewModel.setProperty("/fileName", data.fileName ?? "");
    this.viewModel.setProperty("/status", this.i18nText(`status${this.capitalize(status)}`));
    this.viewModel.setProperty("/statusState", meta.state);
    this.viewModel.setProperty("/statusIcon", meta.icon);
    this.viewModel.setProperty("/parseMode", data.activeParseMode === "llm" ? "llm" : "local");
    this.viewModel.setProperty("/noTextLayer", Boolean(data.noTextLayer));
    this.viewModel.setProperty("/reconciliationOk", data.reconciliationOk ?? null);
    this.viewModel.setProperty("/fields", fields);
    if (!can.chat && this.viewModel.getProperty("/tab") === "chat") this.viewModel.setProperty("/tab", "fields");
    if (!can.sap) this.viewModel.setProperty("/sidePane", "document");
  }

  private capitalize(s: string): string {
    return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
  }

  private async loadItems(invoiceId: string): Promise<void> {
    const res = await this.api<{ value: Array<Record<string, unknown>> }>(
      "GET", `InvoiceItems?$filter=invoice_ID eq ${invoiceId}&$orderby=lineNo`,
    );
    const threshold = Number(this.viewModel.getProperty("/threshold")) || 0.9;
    const items: ItemRow[] = res.value.map((row) => {
      const conf = row.confidence === null || row.confidence === undefined ? null : Number(row.confidence);
      const id = str(row.ID);
      return {
        ID: id,
        description: str(row.description),
        quantity: str(row.quantity),
        unitPrice: str(row.unitPrice),
        amount: str(row.amount),
        taxRate: str(row.taxRate),
        poItem: str(row.poItem),
        unit: str(row.unit),
        confidenceText: row.correctedBy ? this.i18nText("lineCorrected") : conf === null ? "—" : `${Math.round(conf * 100)}%`,
        locked: !row.correctedBy && conf !== null && conf >= threshold,
        unlocked: this.overrideReasons.has(`item:${id}`),
        glAccount: str(row.glAccount),
        costCenter: str(row.costCenter),
        itemText: str(row.itemText),
        predictionSource: str(row.predictionSource),
      };
    });
    if (this.viewModel.getProperty("/selectedId") === invoiceId) {
      this.viewModel.setProperty("/items", items);
    }
  }

  private async loadEvents(invoiceId: string): Promise<void> {
    const res = await this.api<{ value: WorkflowEventRow[] }>(
      "GET", `WorkflowEvents?$filter=invoice_ID eq ${invoiceId}&$orderby=createdAt desc`,
    );
    if (this.viewModel.getProperty("/selectedId") !== invoiceId) return;
    const events = res.value.map((e) => {
      const meta = EVENT_META[e.action] ?? { icon: "sap-icon://history", tone: "neutral" as Tone, text: e.action };
      return {
        icon: meta.icon,
        tone: meta.tone,
        title: this.i18nText(meta.text),
        meta: `${e.createdBy} · ${this.formatDateTime(e.createdAt)}`,
        comment: e.comment ?? "",
      };
    });
    this.viewModel.setProperty("/events", events);

    // Surface the note that came with the hand-over into the current status
    // (submit/approve comment, reject/send-back reason).
    const ws = this.current?.workflowStatus;
    const handover = res.value.find((e) => ["submit", "approve", "reject", "sendBack"].includes(e.action));
    if (handover?.comment && handover.toStatus === ws) {
      const warn = handover.action === "reject" || handover.action === "sendBack";
      this.viewModel.setProperty("/detail/commentText", this.i18nText(`note_${handover.action}`, [handover.createdBy, handover.comment]));
      this.viewModel.setProperty("/detail/commentType", warn ? "Warning" : "Information");
    }
  }

  // ------------------------------------------------------------------
  // Side pane: document preview / SAP data
  // ------------------------------------------------------------------

  public onSidePaneChange(): void {
    this.loadSidePane();
  }

  private loadSidePane(): void {
    const id = this.viewModel.getProperty("/selectedId") as string | null;
    if (!id) return;
    const pane = this.viewModel.getProperty("/sidePane");
    if (pane === "sap") {
      if (this.sapLoadedFor !== id) void this.loadSapData(id);
    } else if (pane === "docs") {
      if (this.docsLoadedFor !== id) void this.loadDocuments(id);
    } else if (this.docLoadedFor !== id) {
      void this.loadDocument(id);
    }
  }

  private async loadDocument(id: string): Promise<void> {
    this.docLoadedFor = id;
    const html = this.byId("docPreview") as HTML;
    html.setContent(`<div class="aiDocEmpty">${this.escape(this.i18nText("docLoading"))}</div>`);
    try {
      const res = await fetch(this.serviceUrl(`Invoices(${id})/content`), { credentials: "same-origin" });
      const blob = res.ok ? await res.blob() : null;
      if (this.viewModel.getProperty("/selectedId") !== id) return;
      if (!blob || blob.size === 0) {
        html.setContent(`<div class="aiDocEmpty">${this.escape(this.i18nText("docMissing"))}</div>`);
        return;
      }
      const type = (this.current?.mimeType as string) || blob.type || "application/pdf";
      if (this.docUrl) URL.revokeObjectURL(this.docUrl);
      this.docUrl = URL.createObjectURL(new Blob([blob], { type }));
      const title = this.escape(str(this.current?.fileName));
      html.setContent(
        type.startsWith("image/")
          ? `<div class="aiDocFrameWrap aiDocImageWrap"><img src="${this.docUrl}" alt="${title}" class="aiDocImage"/></div>`
          : `<div class="aiDocFrameWrap"><iframe src="${this.docUrl}" title="${title}" class="aiDocFrame"></iframe></div>`,
      );
    } catch (err) {
      html.setContent(`<div class="aiDocEmpty">${this.escape(this.errorMessage(err))}</div>`);
    }
  }

  private escape(s: string): string {
    return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  }

  public onRefreshSap(): void {
    const id = this.viewModel.getProperty("/selectedId") as string | null;
    if (id) void this.loadSapData(id);
  }

  private async loadSapData(id: string): Promise<void> {
    this.sapLoadedFor = id;
    this.viewModel.setProperty("/sap/loading", true);
    try {
      const res = await this.api<{ value: string }>("GET", `Invoices(${id})/InvoiceService.sapData()`);
      if (this.viewModel.getProperty("/selectedId") !== id) return;
      this.applySapData(JSON.parse(res.value) as SapContext);
    } catch (err) {
      this.sapLoadedFor = null;
      this.applySapData({
        available: false, error: this.errorMessage(err), fetchedAt: new Date().toISOString(),
        purchaseOrder: null, poItems: [], duplicates: [], lines: [],
        checks: [{ key: "sap", label: this.i18nText("sapConnection"), status: "error", invoiceValue: "", sapValue: "", message: this.errorMessage(err) }],
      });
    } finally {
      this.viewModel.setProperty("/sap/loading", false);
    }
  }

  /** "PO · 95%" / "AI · 72% - reason" under a predicted value. */
  private predictionHint(p: Prediction | undefined, rowSource?: string): string {
    if (rowSource === "manual") return this.i18nText("src_manual");
    if (!p || !p.value) return p?.reason ?? "";
    return `${this.i18nText(`src_${p.source}`)} · ${Math.round(p.confidence * 100)}%`;
  }

  private applySapData(ctx: SapContext): void {
    const po = ctx.purchaseOrder;
    const d = this.current ?? {};
    const items = this.viewModel.getProperty("/items") as ItemRow[];
    let predictions: Predictions | null = null;
    try {
      predictions = d.predictions ? (JSON.parse(String(d.predictions)) as Predictions) : null;
    } catch { /* ignore */ }
    const fetched = new Date(ctx.fetchedAt);
    const sap = {
      ...this.emptySap(),
      loaded: true,
      fetchedText: this.i18nText("sapFetchedAt", [fetched.toLocaleTimeString(undefined, { timeStyle: "short" })]),
      purchaseOrder: po,
      poTitle: po ? this.i18nText("sapPoTitle", [po.PurchaseOrder]) : "",
      poFacts: po
        ? [
          { label: this.i18nText("sapSupplier"), value: po.Supplier },
          { label: this.i18nText("sapInvoicingParty"), value: po.InvoicingParty || po.Supplier },
          { label: this.i18nText("sapCompanyCode"), value: po.CompanyCode },
          { label: this.i18nText("fieldCurrency"), value: po.DocumentCurrency },
          { label: this.i18nText("sapPaymentTerms"), value: po.PaymentTerms || "—" },
          { label: this.i18nText("sapPoDate"), value: po.PurchaseOrderDate || "—" },
        ]
        : [],
      checks: ctx.checks.map((c) => ({
        ...c,
        title: c.category && c.category !== "system" ? `${this.i18nText(`cat_${c.category}`)} · ${c.label}` : c.label,
        icon: CHECK_META[c.status]?.icon ?? CHECK_META.info.icon,
        compare: c.invoiceValue || c.sapValue
          ? this.i18nText("sapCompare", [c.invoiceValue || "—", c.sapValue || "—"]) : "",
      })),
      errorCount: ctx.checks.filter((c) => c.status === "error").length
        + ctx.lines.filter((l) => l.status === "error").length,
      poItems: ctx.poItems.map((p) => ({
        ...p,
        sub: [p.Material, p.Plant && `${this.i18nText("sapPlant")} ${p.Plant}`, p.grBased ? this.i18nText("sapGrBased") : ""]
          .filter(Boolean).join(" · "),
        orderedText: `${fmtQty(p.OrderQuantity)} ${p.unit}`,
        receivedText: fmtQty(p.receivedQty),
        invoicedText: fmtQty(p.invoicedQty),
        openText: fmtQty(p.openQty),
        priceText: fmtMoney(p.unitPrice),
      })),
      poItemOptions: [
        { key: "", text: this.i18nText("sapNoPoItem") },
        ...ctx.poItems.map((p) => ({ key: p.PurchaseOrderItem, text: `${p.PurchaseOrderItem} · ${p.text || p.Material}` })),
      ],
      lines: ctx.lines.map((l) => {
        const item = items.find((i) => i.ID === l.itemId);
        const pred = predictions?.lines.find((p) => p.itemId === l.itemId);
        return {
          itemId: l.itemId,
          description: l.description,
          sub: `${fmtQty(l.quantity)} × ${fmtMoney(l.unitPrice)} = ${fmtMoney(l.amount)}`,
          poItem: l.poItem ?? "",
          glAccount: item?.glAccount ?? "",
          costCenter: item?.costCenter ?? "",
          itemText: item?.itemText ?? "",
          glHint: this.predictionHint(pred?.glAccount, item?.predictionSource),
          ccHint: this.predictionHint(pred?.costCenter, item?.predictionSource),
          message: l.message,
          state: CHECK_META[l.status]?.state ?? "None",
          icon: CHECK_META[l.status]?.icon ?? "",
        };
      }),
      categories: CATEGORY_ORDER.map((cat) => {
        const statuses = [
          ...ctx.checks.filter((c) => c.category === cat).map((c) => c.status),
          ...(cat === "item" ? ctx.lines.map((l) => l.status) : []),
        ];
        let worst = statuses.reduce<string | null>((a, b) => (a === null || STATUS_RANK[b] > STATUS_RANK[a] ? b : a), null) ?? "info";
        // Without SAP nothing is verified - a passing offline check must not read as "OK".
        if (!ctx.available && worst === "ok") worst = "info";
        return {
          label: this.i18nText(`cat_${cat}`),
          text: this.i18nText(`checkStatus_${worst}`),
          state: CHECK_META[worst]?.state ?? "None",
          icon: CHECK_META[worst]?.icon ?? "",
        };
      }),
      // No vendor saved yet (prediction not run): fall back to the PO's invoicing party / supplier.
      vendorInput: str(d.supplierNumber) || str(po?.InvoicingParty || po?.Supplier).replace(/^0+(?=\d)/, ""),
      vendorHint: predictions
        ? this.predictionHint(predictions.vendor) + (predictions.vendor.name ? ` · ${predictions.vendor.name}` : "")
        : !d.supplierNumber && (po?.InvoicingParty || po?.Supplier)
          ? `${this.i18nText("src_po")} ${po?.PurchaseOrder ?? ""}`
          : "",
      poInput: str(d.poNumber),
      predictedPo: str(d.predictedPoNumber),
      poHint: d.predictedPoNumber
        ? this.i18nText("predictedPoHint", [d.predictedPoNumber, Math.round(Number(d.predictedPoConfidence ?? 0) * 100)])
        : predictions ? this.predictionHint(predictions.poNumber) : "",
      predictedText: predictions ? this.i18nText("predictedAt", [this.formatDateTime(predictions.predictedAt)]) : this.i18nText("notPredicted"),
      predictionNotes: (predictions?.notes ?? []).map((text) => ({ text })),
      postingGross: ctx.zeroRatedTaxCodes
        ? Math.round(ctx.lines.reduce((s, l) => s + (l.amount ?? (l.quantity ?? 0) * (l.unitPrice ?? 0)), 0) * 100) / 100
        : null,
      duplicates: ctx.duplicates.map((d) => ({
        title: `${d.SupplierInvoice} / ${d.FiscalYear}`,
        description: `${d.DocumentDate} · ${fmtMoney(d.InvoiceGrossAmount)} ${d.DocumentCurrency} · ${this.i18nText("sapStatus")} ${d.SupplierInvoiceStatus}`,
      })),
    };
    this.viewModel.setProperty("/sap", sap);
  }

  // ------------------------------------------------------------------
  // Workflow actions
  // ------------------------------------------------------------------

  /** Opens the shared comment dialog; resolves with the text, or null on cancel. */
  private prompt(key: "submit" | "approve" | "reject" | "sendBack" | "override", confirmType: string, required: boolean, args?: unknown[]): Promise<string | null> {
    this.viewModel.setProperty("/prompt", {
      title: this.i18nText(`prompt_${key}_title`),
      text: this.i18nText(`prompt_${key}_text`, args),
      placeholder: this.i18nText(required ? "promptReasonPlaceholder" : "promptCommentPlaceholder"),
      value: "",
      confirm: this.i18nText(`prompt_${key}_confirm`),
      confirmType,
      required,
    });
    (this.byId("commentDialog") as Dialog).open();
    return new Promise((resolve) => { this.promptResolve = resolve; });
  }

  public onPromptConfirm(): void {
    (this.byId("commentDialog") as Dialog).close();
    this.promptResolve?.(str(this.viewModel.getProperty("/prompt/value")).trim());
    this.promptResolve = null;
  }

  public onPromptCancel(): void {
    (this.byId("commentDialog") as Dialog).close();
    this.promptResolve?.(null);
    this.promptResolve = null;
  }

  private async runWorkflowAction(action: string, body: Record<string, unknown>, doneKey: string): Promise<void> {
    this.viewModel.setProperty("/busy", true);
    try {
      await this.invoiceAction(action, body);
      MessageToast.show(this.i18nText(doneKey));
      this.showDashboard();
    } catch (err) {
      MessageBox.error(this.errorMessage(err));
    } finally {
      this.viewModel.setProperty("/busy", false);
    }
  }

  public async onSubmit(): Promise<void> {
    const comment = await this.prompt("submit", "Emphasized", false);
    if (comment !== null) await this.runWorkflowAction("submitForValidation", { comment }, "doneSubmit");
  }

  public async onApprove(): Promise<void> {
    // Net + tax != gross is a blocking error (the backend refuses it too).
    if (this.viewModel.getProperty("/reconciliationOk") === false) {
      MessageBox.error(this.i18nText("approveUnreconciled"));
      return;
    }
    const comment = await this.prompt("approve", "Accept", false);
    if (comment !== null) await this.runWorkflowAction("approve", { comment }, "doneApprove");
  }

  public async onReject(): Promise<void> {
    const reason = await this.prompt("reject", "Reject", true);
    if (reason) await this.runWorkflowAction("rejectInvoice", { reason }, "doneReject");
  }

  public async onSendBack(): Promise<void> {
    const reason = await this.prompt("sendBack", "Reject", true);
    if (reason) await this.runWorkflowAction("sendBack", { reason }, "doneSendBack");
  }

  /** sapMessages JSON (BAPI return messages from the last posting) -> MessageStrip rows. */
  private sapMessageRows(raw: unknown): Array<{ text: string; state: ValueState }> {
    let msgs: Array<{ type?: string; id?: string; number?: string; message?: string }> = [];
    try {
      msgs = JSON.parse(str(raw) || "[]");
    } catch { /* ignore */ }
    const states: Record<string, ValueState> = { S: "Success", W: "Warning", E: "Error", A: "Error", I: "Information" };
    return msgs.map((m) => {
      const code = [m.id, m.number].filter(Boolean).join(" ");
      return {
        text: this.i18nText("sapMessageText", [m.type || "I", code ? ` ${code}` : "", m.message || ""]),
        state: states[m.type ?? ""] ?? "Information",
      };
    });
  }

  public onPostToSap(): void {
    const sap = this.viewModel.getProperty("/sap") as ReturnType<App["emptySap"]>;
    if (!sap.loaded) {
      this.viewModel.setProperty("/sidePane", "sap");
      this.loadSidePane();
      MessageToast.show(this.i18nText("postLoadSapFirst"));
      return;
    }
    if (!sap.purchaseOrder) {
      MessageBox.error(this.i18nText("postNoPo"));
      return;
    }
    const d = this.current ?? {};
    const text = this.i18nText("postConfirm", [d.invoiceNumber, sap.purchaseOrder.PurchaseOrder, sap.postingGross ?? d.grossAmount, d.currency])
      + (sap.postingGross !== null ? `

${this.i18nText("postConfirmZeroTax")}` : "")
      + (sap.errorCount ? `\n\n${this.i18nText("postConfirmErrors", [sap.errorCount])}` : "");
    MessageBox.confirm(text, {
      title: this.i18nText("postButton"),
      emphasizedAction: MessageBox.Action.OK,
      onClose: (action: string | null) => {
        if (action === MessageBox.Action.OK) void this.postToSap();
      },
    });
  }

  private async postToSap(): Promise<void> {
    const id = this.viewModel.getProperty("/selectedId") as string;
    const lines = this.viewModel.getProperty("/sap/lines") as Array<{ itemId: string; poItem: string; glAccount: string; costCenter: string; itemText: string }>;
    this.viewModel.setProperty("/posting", true);
    try {
      const res = await this.invoiceAction("postToSap", {
        items: lines.map((l) => ({
          itemId: l.itemId,
          poItem: l.poItem || null,
          glAccount: str(l.glAccount).trim() || null,
          costCenter: str(l.costCenter).trim() || null,
          itemText: str(l.itemText).trim() || null,
        })),
      });
      if (res.workflowStatus === "posted") {
        MessageBox.success(this.i18nText("postedText", [res.sapInvoiceNumber, res.sapFiscalYear, res.sapCompanyCode]));
      } else {
        MessageBox.error(str(res.sapPostingError) || this.i18nText("postFailed"));
      }
      await this.selectInvoiceById(id);
      this.sapLoadedFor = null;
      this.loadSidePane();
    } catch (err) {
      MessageBox.error(this.errorMessage(err));
    } finally {
      this.viewModel.setProperty("/posting", false);
    }
  }

  // ------------------------------------------------------------------
  // Verifier: predictions + posting data
  // ------------------------------------------------------------------

  public async onPredict(): Promise<void> {
    const id = this.viewModel.getProperty("/selectedId") as string;
    this.viewModel.setProperty("/predicting", true);
    try {
      await this.invoiceAction("predict");
      await this.selectInvoiceById(id);
      await this.loadSapData(id);
      MessageToast.show(this.i18nText("predictDone"));
    } catch (err) {
      MessageBox.error(this.errorMessage(err));
    } finally {
      this.viewModel.setProperty("/predicting", false);
    }
  }

  /** Header badge for the invoice's AI credit budget (aiCreditsUsed / aiCreditLimit from the backend). */
  private creditsView(data: Record<string, unknown>): { creditsText: string; creditsState: string; creditsExhausted: boolean } {
    const used = Number(data.aiCreditsUsed ?? 0);
    const limit = data.aiCreditLimit === null || data.aiCreditLimit === undefined ? null : Number(data.aiCreditLimit);
    const exhausted = limit !== null && used >= limit;
    return {
      creditsText: limit === null
        ? this.i18nText("creditsBadgeUnlimited", [used.toFixed(1)])
        : this.i18nText("creditsBadge", [used.toFixed(1), limit.toFixed(0)]),
      creditsState: exhausted ? "Error" : limit !== null && used >= 0.8 * limit ? "Warning" : "None",
      creditsExhausted: exhausted,
    };
  }

  /** Re-reads only the credit figures (e.g. after a chat turn) without reloading the whole invoice. */
  private async refreshCredits(id: string): Promise<void> {
    const data = await this.api<Record<string, unknown>>("GET", `Invoices(${id})?$select=ID,aiCreditsUsed,aiCreditLimit`);
    if (this.viewModel.getProperty("/selectedId") !== id) return;
    const detail = this.viewModel.getProperty("/detail") as Record<string, unknown>;
    this.viewModel.setProperty("/detail", { ...detail, ...this.creditsView(data) });
    this.viewModel.setProperty("/can/extendCredits", Boolean(this.viewModel.getProperty("/isAdmin")) && data.aiCreditLimit !== null && data.aiCreditLimit !== undefined);
  }

  /** Admin: raise this invoice's AI credit limit (logged with a reason). */
  public onExtendCredits(): void {
    const id = this.viewModel.getProperty("/selectedId") as string;
    const amount = new Input({ type: "Number", value: "50", width: "100%" });
    const reason = new TextArea({ width: "100%", rows: 3, placeholder: this.i18nText("extendCreditsReason") });
    const dialog = new Dialog({
      title: this.i18nText("extendCreditsTitle"),
      contentWidth: "24rem",
      content: [new VBox({ items: [new Label({ text: this.i18nText("extendCreditsAmount") }), amount, new Label({ text: this.i18nText("extendCreditsReason") }), reason] }).addStyleClass("sapUiSmallMargin")],
      beginButton: new Button({
        text: this.i18nText("extendCreditsButton"),
        type: "Emphasized",
        press: async () => {
          const add = Number(amount.getValue());
          if (!(add > 0) || !reason.getValue().trim()) {
            MessageToast.show(this.i18nText("extendCreditsInvalid"));
            return;
          }
          try {
            await this.invoiceAction("extendCreditLimit", { additionalCredits: add.toFixed(2), reason: reason.getValue().trim() });
            dialog.close();
            await this.selectInvoiceById(id);
            MessageToast.show(this.i18nText("extendCreditsDone"));
          } catch (err) {
            MessageBox.error(this.errorMessage(err));
          }
        },
      }),
      endButton: new Button({ text: this.i18nText("cancelButton"), press: () => dialog.close() }),
      afterClose: () => dialog.destroy(),
    });
    this.getView()?.addDependent(dialog);
    dialog.open();
  }

  public onApplyPredictedPo(): void {
    this.viewModel.setProperty("/sap/poInput", this.viewModel.getProperty("/sap/predictedPo"));
  }

  public async onSavePostingData(): Promise<void> {
    const id = this.viewModel.getProperty("/selectedId") as string;
    try {
      await this.invoiceAction("setPostingData", {
        supplierNumber: str(this.viewModel.getProperty("/sap/vendorInput")).trim() || null,
        poNumber: str(this.viewModel.getProperty("/sap/poInput")).trim() || null,
      });
      await this.selectInvoiceById(id);
      await this.loadSapData(id);
      MessageToast.show(this.i18nText("postingDataSaved"));
    } catch (err) {
      MessageBox.error(this.errorMessage(err));
    }
  }

  // ------------------------------------------------------------------
  // Supporting documents
  // ------------------------------------------------------------------

  private async loadDocuments(invoiceId: string): Promise<void> {
    this.docsLoadedFor = invoiceId;
    try {
      const res = await this.api<{ value: Array<Record<string, unknown>> }>(
        "GET",
        `Documents?$filter=invoice_ID eq ${invoiceId}&$select=ID,docType,fileName,mimeType,fileSize,classifiedBy,classificationConfidence,createdBy,createdAt&$orderby=createdAt`,
      );
      if (this.viewModel.getProperty("/selectedId") !== invoiceId) return;
      this.viewModel.setProperty("/documents", res.value.map((d) => ({
        ...d,
        icon: DOC_ICONS[str(d.docType)] ?? DOC_ICONS.other,
        meta: [
          this.i18nText(`classifiedBy_${str(d.classifiedBy) || "user"}`, [Math.round(Number(d.classificationConfidence ?? 1) * 100)]),
          `${Math.max(1, Math.round(Number(d.fileSize ?? 0) / 1024))} KB`,
          `${str(d.createdBy)} · ${this.formatDateTime(str(d.createdAt))}`,
        ].join(" · "),
      })));
    } catch (err) {
      this.docsLoadedFor = null;
      MessageToast.show(this.errorMessage(err));
    }
  }

  public async onDocFileChange(event: FileUploader$ChangeEvent): Promise<void> {
    const files = (event.getParameter("files") as File[] | undefined) ?? [];
    const id = this.viewModel.getProperty("/selectedId") as string | null;
    if (!id || !files.length) return;
    this.viewModel.setProperty("/docBusy", true);
    const docType = str(this.viewModel.getProperty("/docUploadType")) || null;
    try {
      for (const file of Array.from(files)) {
        const base64 = await this.readFileAsBase64(file);
        const doc = await this.invoiceAction("addDocument", {
          docType,
          fileName: file.name,
          mimeType: file.type || (file.name.toLowerCase().endsWith(".eml") ? "message/rfc822" : "application/octet-stream"),
          fileContentBase64: base64,
        });
        MessageToast.show(this.i18nText("docAdded", [file.name, this.i18nText(`docType_${str(doc.docType)}`)]));
      }
      await Promise.all([this.loadDocuments(id), this.loadEvents(id)]);
    } catch (err) {
      MessageBox.error(this.errorMessage(err));
    } finally {
      this.viewModel.setProperty("/docBusy", false);
      (this.byId("docUploader") as unknown as { clear?: () => void } | undefined)?.clear?.();
    }
  }

  public async onDocTypeChange(event: Event): Promise<void> {
    const ctx = (event.getSource() as unknown as { getBindingContext: (m: string) => { getObject: () => { ID: string; docType: string } } }).getBindingContext("view");
    const doc = ctx.getObject();
    try {
      await this.invoiceAction("setDocumentType", { documentId: doc.ID, docType: doc.docType });
      await this.loadDocuments(this.viewModel.getProperty("/selectedId") as string);
    } catch (err) {
      MessageBox.error(this.errorMessage(err));
    }
  }

  public onRemoveDoc(event: Event): void {
    const doc = (event.getSource<Button>().getBindingContext("view")?.getObject() ?? {}) as { ID?: string; fileName?: string };
    if (!doc.ID) return;
    MessageBox.confirm(this.i18nText("removeDocumentConfirm", [doc.fileName]), {
      onClose: async (action: string | null) => {
        if (action !== MessageBox.Action.OK) return;
        const id = this.viewModel.getProperty("/selectedId") as string;
        try {
          await this.invoiceAction("removeDocument", { documentId: doc.ID });
          if (this.viewModel.getProperty("/docPreviewId") === doc.ID) this.viewModel.setProperty("/docPreviewId", "");
          await Promise.all([this.loadDocuments(id), this.loadEvents(id)]);
        } catch (err) {
          MessageBox.error(this.errorMessage(err));
        }
      },
    });
  }

  public async onPreviewDoc(event: Event): Promise<void> {
    const doc = ((event.getSource() as unknown as { getBindingContext: (m: string) => { getObject: () => unknown } }).getBindingContext("view").getObject() ?? {}) as { ID?: string; fileName?: string; mimeType?: string };
    if (!doc.ID) return;
    const html = this.byId("docsPreview") as HTML;
    this.viewModel.setProperty("/docPreviewId", doc.ID);
    html.setContent(`<div class="aiDocEmpty">${this.escape(this.i18nText("docLoading"))}</div>`);
    try {
      const res = await fetch(this.serviceUrl(`Documents(${doc.ID})/content`), { credentials: "same-origin" });
      if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
      const blob = await res.blob();
      const type = doc.mimeType || blob.type;
      if (this.docPreviewUrl) URL.revokeObjectURL(this.docPreviewUrl);
      this.docPreviewUrl = null;
      const title = this.escape(str(doc.fileName));
      if (type.startsWith("text/") || type === "message/rfc822") {
        html.setContent(`<div class="aiDocFrameWrap aiDocText"><pre>${this.escape(await blob.text())}</pre></div>`);
        return;
      }
      this.docPreviewUrl = URL.createObjectURL(new Blob([blob], { type }));
      html.setContent(
        type.startsWith("image/")
          ? `<div class="aiDocFrameWrap aiDocImageWrap"><img src="${this.docPreviewUrl}" alt="${title}" class="aiDocImage"/></div>`
          : type === "application/pdf"
            ? `<div class="aiDocFrameWrap"><iframe src="${this.docPreviewUrl}" title="${title}" class="aiDocFrame"></iframe></div>`
            : `<div class="aiDocEmpty"><a href="${this.docPreviewUrl}" download="${title}">${this.escape(this.i18nText("docDownload", [doc.fileName]))}</a></div>`,
      );
    } catch (err) {
      html.setContent(`<div class="aiDocEmpty">${this.escape(this.errorMessage(err))}</div>`);
    }
  }

  // ------------------------------------------------------------------
  // Validator corrections
  // ------------------------------------------------------------------

  /** Asks for the mandatory override reason and unlocks one high-confidence field. */
  public async onUnlockField(event: Event): Promise<void> {
    const path = event.getSource<Button>().getBindingContext("view")?.getPath();
    if (!path) return;
    const row = this.viewModel.getProperty(path) as FieldRow;
    const reason = await this.prompt("override", "Emphasized", true, [row.label, row.confidencePct]);
    if (!reason) return;
    this.overrideReasons.set(row.key, reason);
    this.viewModel.setProperty(`${path}/unlocked`, true);
    this.viewModel.setProperty(`${path}/overrideText`, this.i18nText("overrideNote", [reason]));
  }

  public async onUnlockLine(event: Event): Promise<void> {
    const path = event.getSource<Button>().getBindingContext("view")?.getPath();
    if (!path) return;
    const row = this.viewModel.getProperty(path) as ItemRow;
    if (!row.ID) return;
    const reason = await this.prompt("override", "Emphasized", true, [row.description || this.i18nText("colInvoiceLine"), row.confidenceText]);
    if (!reason) return;
    this.overrideReasons.set(`item:${row.ID}`, reason);
    this.viewModel.setProperty(`${path}/unlocked`, true);
  }

  public onEdit(): void {
    this.overrideReasons.clear();
    this.viewModel.setProperty("/editing", true);
    this.viewModel.setProperty("/tab", "fields");
  }

  public onCancelEdit(): void {
    this.overrideReasons.clear();
    this.viewModel.setProperty("/editing", false);
    if (this.current) {
      this.applyInvoiceData(this.current);
      void this.loadItems(this.current.ID as string);
      void this.loadEvents(this.current.ID as string);
    }
  }

  public onAddLine(): void {
    const items = (this.viewModel.getProperty("/items") as ItemRow[]).slice();
    items.push({
      ID: "", description: "", quantity: "", unitPrice: "", amount: "", taxRate: "", poItem: "", unit: "",
      confidenceText: "", locked: false, unlocked: false, glAccount: "", costCenter: "", itemText: "", predictionSource: "",
    });
    this.viewModel.setProperty("/items", items);
  }

  public onRemoveLine(event: Event): void {
    const path = event.getSource<Button>().getBindingContext("view")?.getPath() ?? "";
    const index = Number(path.split("/").pop());
    const items = (this.viewModel.getProperty("/items") as ItemRow[]).slice();
    if (Number.isInteger(index)) items.splice(index, 1);
    this.viewModel.setProperty("/items", items);
  }

  public async onSaveCorrections(): Promise<void> {
    const toNum = (v: string): number | null => {
      const t = v.trim();
      if (!t) return null;
      const n = Number(t.replace(/,/g, ""));
      return Number.isFinite(n) ? n : null;
    };
    const header: Record<string, unknown> = {};
    for (const f of this.viewModel.getProperty("/fields") as FieldRow[]) {
      header[f.key] = f.type === "number" ? toNum(f.editValue) : f.editValue.trim() || null;
    }
    const items = (this.viewModel.getProperty("/items") as ItemRow[])
      .filter((i) => i.description.trim() || i.quantity.trim() || i.amount.trim())
      .map((i) => ({
        ID: i.ID || null,
        unit: i.unit.trim() || null,
        description: i.description.trim() || null,
        quantity: toNum(i.quantity),
        unitPrice: toNum(i.unitPrice),
        amount: toNum(i.amount),
        taxRate: toNum(i.taxRate),
        poItem: i.poItem || null,
      }));

    this.viewModel.setProperty("/saving", true);
    try {
      const overrides = [...this.overrideReasons].map(([field, reason]) => ({ field, reason }));
      await this.invoiceAction("saveCorrections", { header, items, overrides });
      this.overrideReasons.clear();
      this.viewModel.setProperty("/editing", false);
      await this.selectInvoiceById(this.viewModel.getProperty("/selectedId") as string);
      this.sapLoadedFor = null; // amounts/PO may have changed
      this.loadSidePane();
      MessageToast.show(this.i18nText("correctionsSaved"));
    } catch (err) {
      MessageBox.error(this.errorMessage(err));
    } finally {
      this.viewModel.setProperty("/saving", false);
    }
  }

  // ------------------------------------------------------------------
  // Delete
  // ------------------------------------------------------------------

  public onDeleteInvoice(): void {
    const id = this.viewModel.getProperty("/selectedId") as string | null;
    if (!id) return;
    MessageBox.confirm(this.i18nText("deleteConfirmText", [this.viewModel.getProperty("/fileName")]), {
      title: this.i18nText("deleteConfirmTitle"),
      onClose: (action: string | null) => {
        if (action !== MessageBox.Action.OK) return;
        void this.deleteInvoice(id);
      },
    });
  }

  private async deleteInvoice(id: string): Promise<void> {
    try {
      await this.api("DELETE", `Invoices(${id})`);
      MessageToast.show(this.i18nText("invoiceDeleted"));
      this.showDashboard();
    } catch (err) {
      MessageToast.show(`${this.i18nText("deleteFailed")}: ${this.errorMessage(err)}`);
    }
  }

  // ------------------------------------------------------------------
  // Settings
  // ------------------------------------------------------------------

  public async onOpenSettings(): Promise<void> {
    const dialog = this.byId("settingsDialog") as Dialog;
    try {
      const model = this.getOData();
      const context = model.bindContext("/Settings('default')");
      const data = (await context.requestObject()) as {
        model?: string; confidenceThreshold?: string | number; autoPostEnabled?: boolean; autoPostMaxAmount?: string | number; creditsPerUsd?: string | number;
        invoiceCreditLimit?: string | number;
      };
      this.viewModel.setProperty("/settingsModel", data.model || MODEL_OPTIONS[1].key);
      this.viewModel.setProperty("/settingsRules", {
        thresholdPct: Math.round(Number(data.confidenceThreshold ?? 0.9) * 100),
        autoPostEnabled: Boolean(data.autoPostEnabled),
        autoPostMaxAmount: str(data.autoPostMaxAmount ?? "10000"),
        creditsPerUsd: str(data.creditsPerUsd ?? "100"),
        invoiceCreditLimit: str(data.invoiceCreditLimit ?? "100"),
      });
      this.settingsCreditLimit = str(data.invoiceCreditLimit ?? "100");
      dialog.open();
    } catch (err) {
      MessageToast.show(`${this.i18nText("settingsLoadFailed")}: ${this.errorMessage(err)}`);
    }
  }

  public onCancelSettings(): void {
    (this.byId("settingsDialog") as Dialog).close();
  }

  // Applied and persisted immediately (not gated behind Save/Cancel) since
  // it's a local display preference, not a value that round-trips through
  // the backend like the model selection below.
  public onThemeChange(event: SegmentedButton$SelectionChangeEvent): void {
    // selectionChange only populates the "item" parameter in this UI5
    // version, not "key" (confirmed empirically) - read the key off the
    // selected item instead.
    const mode = event.getParameter("item")?.getKey() as ThemeMode;
    applyThemeMode(mode);
    storeThemeMode(mode);
  }

  public async onSaveSettings(): Promise<void> {
    const selected = this.viewModel.getProperty("/settingsModel") as string;
    this.viewModel.setProperty("/settingsBusy", true);
    try {
      const model = this.getOData();
      const context = model.bindContext("/Settings('default')").getBoundContext();
      await context.requestObject();
      await context.setProperty("model", selected);
      const rules = this.viewModel.getProperty("/settingsRules") as { thresholdPct: number; autoPostEnabled: boolean; autoPostMaxAmount: string; creditsPerUsd: string; invoiceCreditLimit: string };
      const threshold = Math.min(100, Math.max(50, Number(rules.thresholdPct) || 90)) / 100;
      // Edm.Decimal values travel as strings in OData V4.
      await context.setProperty("confidenceThreshold", threshold.toFixed(2));
      await context.setProperty("autoPostEnabled", Boolean(rules.autoPostEnabled));
      await context.setProperty("autoPostMaxAmount", (Number(rules.autoPostMaxAmount) || 0).toFixed(2));
      await context.setProperty("creditsPerUsd", (Number(rules.creditsPerUsd) || 0).toFixed(2));
      // Admin-only on the backend; only send it when an Admin actually changed it.
      if (this.viewModel.getProperty("/isAdmin") && str(rules.invoiceCreditLimit) !== this.settingsCreditLimit) {
        await context.setProperty("invoiceCreditLimit", Math.max(0, Number(rules.invoiceCreditLimit) || 0).toFixed(2));
      }
      this.viewModel.setProperty("/threshold", threshold);
      MessageToast.show(this.i18nText("settingsSaved"));
      (this.byId("settingsDialog") as Dialog).close();
    } catch (err) {
      MessageToast.show(`${this.i18nText("settingsSaveFailed")}: ${this.errorMessage(err)}`);
    } finally {
      this.viewModel.setProperty("/settingsBusy", false);
    }
  }

  // ------------------------------------------------------------------
  // Parse
  // ------------------------------------------------------------------

  public async onParse(): Promise<void> {
    const id = this.viewModel.getProperty("/selectedId") as string | null;
    if (!id) return;
    const mode = this.viewModel.getProperty("/parseMode") as string;

    this.viewModel.setProperty("/busy", true);
    try {
      await this.invoiceAction("parse", { mode });
      await this.selectInvoiceById(id);
      MessageToast.show(this.i18nText("parsed"));
    } catch (err) {
      MessageToast.show(`Parse failed: ${this.errorMessage(err)}`);
      // The failed run is recorded on the invoice (status=failed) - show it.
      void this.selectInvoiceById(id).catch(() => undefined);
    } finally {
      this.viewModel.setProperty("/busy", false);
    }
  }

  // ------------------------------------------------------------------
  // Chat
  // ------------------------------------------------------------------

  private makeChatRow(role: "user" | "assistant", text: string, toolCalls: ChatToolCallChip[] = [], usageText = ""): ChatMessageRow {
    return { role, text, toolCalls, usageText };
  }

  /**
   * Keep the newest message in view. Without this the ScrollContainer stays at
   * scrollTop 0, so once the transcript outgrows the pane (~4 answers) new
   * replies render below the fold and the chat looks like it vanished.
   * `force` jumps regardless; otherwise it only follows when the user is
   * already at (or near) the bottom, so reading older messages mid-stream
   * isn't yanked away.
   */
  private scrollChatToBottom(force: boolean): void {
    const scroll = this.byId("chatScroll") as ScrollContainer | undefined;
    const before = scroll?.getDomRef() as HTMLElement | null | undefined;
    if (!scroll || !before) return;
    const nearBottom = before.scrollHeight - before.scrollTop - before.clientHeight < 120;
    if (!force && !nearBottom) return;
    // Let the list re-render the new content before measuring its height.
    setTimeout(() => {
      const dom = scroll.getDomRef() as HTMLElement | null;
      if (dom) scroll.scrollTo(0, dom.scrollHeight, 0);
    }, 0);
  }

  private async loadChatHistory(invoiceId: string): Promise<void> {
    const model = this.getOData();
    const binding = model.bindList("/ChatMessages", undefined, undefined, undefined, {
      $filter: `invoice_ID eq ${invoiceId}`,
      $orderby: "createdAt asc",
    }) as ODataListBinding;
    const contexts = await binding.requestContexts(0, 200);
    const messages: ChatMessageRow[] = contexts.map((c) => {
      const row = c.getObject() as Record<string, unknown>;
      let toolCalls: ChatToolCallChip[] = [];
      try {
        const parsed = JSON.parse((row.toolCalls as string) || "[]") as Array<{ name?: string; resultSummary?: string }>;
        toolCalls = parsed.map((t) => ({ summary: t.resultSummary ?? t.name ?? "SAP query" }));
      } catch { /* ignore */ }
      let usageText = "";
      try {
        usageText = formatUsage(JSON.parse((row.usage as string) || "null") as ChatUsage | null);
      } catch { /* ignore */ }
      return this.makeChatRow((row.role as "user" | "assistant") ?? "assistant", String(row.text ?? ""), toolCalls, usageText);
    });
    if (this.viewModel.getProperty("/selectedId") === invoiceId) {
      this.viewModel.setProperty("/chatMessages", messages);
      this.scrollChatToBottom(true);
    }
  }

  /** Ask AI starter card: sends its question as if typed. */
  public onChatTemplatePress(event: ListBase$ItemPressEvent): void {
    if (this.viewModel.getProperty("/chatBusy")) return;
    const query = event.getParameter("listItem")?.getBindingContext("view")?.getProperty("query") as string | undefined;
    if (!query) return;
    this.viewModel.setProperty("/chatDraft", query);
    void this.onChatSend();
  }

  public async onChatSend(): Promise<void> {
    const invoiceId = this.viewModel.getProperty("/selectedId") as string | null;
    const draft = (this.viewModel.getProperty("/chatDraft") as string)?.trim();
    if (!invoiceId || !draft) return;

    const messages = (this.viewModel.getProperty("/chatMessages") as ChatMessageRow[]).slice();
    messages.push(this.makeChatRow("user", draft));
    const assistantIndex = messages.length;
    messages.push(this.makeChatRow("assistant", ""));
    this.viewModel.setProperty("/chatMessages", messages);
    this.viewModel.setProperty("/chatDraft", "");
    this.viewModel.setProperty("/chatBusy", true);
    this.scrollChatToBottom(true);

    try {
      const response = await fetch("/chat/stream", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ invoiceId, message: draft }),
      });
      if (!response.ok || !response.body) {
        throw new Error(`chat endpoint returned ${response.status}`);
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      // Minimal SSE frame parser: blocks separated by a blank line, each
      // block made of "event: <name>" and "data: <json>" lines.
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        let boundary: number;
        while ((boundary = buffer.indexOf("\n\n")) >= 0) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          this.applyChatFrame(frame, assistantIndex);
        }
      }
    } catch (err) {
      const messages2 = (this.viewModel.getProperty("/chatMessages") as ChatMessageRow[]).slice();
      messages2[assistantIndex] = this.makeChatRow("assistant", `Error: ${this.errorMessage(err)}`);
      this.viewModel.setProperty("/chatMessages", messages2);
      this.scrollChatToBottom(false);
    } finally {
      this.viewModel.setProperty("/chatBusy", false);
      // Each chat turn spends (or is refused for lack of) credits - keep the header badge current.
      void this.refreshCredits(invoiceId).catch(() => undefined);
    }
  }

  private applyChatFrame(frame: string, assistantIndex: number): void {
    let eventName = "message";
    let dataLine = "";
    for (const line of frame.split("\n")) {
      if (line.startsWith("event:")) eventName = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLine += line.slice(5).trim();
    }
    if (!dataLine) return;

    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(dataLine);
    } catch {
      return;
    }

    const messages = (this.viewModel.getProperty("/chatMessages") as ChatMessageRow[]).slice();
    const current = messages[assistantIndex] ?? this.makeChatRow("assistant", "");

    if (eventName === "text_delta" && typeof payload.delta === "string") {
      current.text += payload.delta;
    } else if (eventName === "tool_call") {
      const summary = typeof payload.summary === "string" ? payload.summary : String(payload.name ?? "SAP query");
      current.toolCalls = [...current.toolCalls, { summary }];
    } else if (eventName === "usage") {
      current.usageText = formatUsage(payload as ChatUsage);
    } else if (eventName === "error" && typeof payload.message === "string") {
      current.text = current.text || `Error: ${payload.message}`;
    }

    messages[assistantIndex] = current;
    this.viewModel.setProperty("/chatMessages", messages);
    this.scrollChatToBottom(false);
  }

  private errorMessage(err: unknown): string {
    if (err && typeof err === "object" && "message" in err) return String((err as { message: unknown }).message);
    return String(err);
  }
}
