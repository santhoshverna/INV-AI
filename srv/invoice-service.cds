using { invoiceai as my } from '../db/schema';

// No explicit @path: with two protocols (@protocol below), an explicit
// absolute path is reused verbatim for *every* protocol and they collide on
// the same mount point. Leaving it unset lets each protocol fall back to its
// own default prefix + the slugified service name ("InvoiceService" ->
// "invoice") - odata-v4 at /odata/v4/invoice (unchanged), mcp at /mcp/invoice.
//
// Roles (see package.json#cds.requires.auth for the dev users):
//   Extractor - uploads + parses own invoices, submits them for validation
//   Validator - reviews/corrects extracted data, approves or rejects
//   Verifier  - checks against S/4, posts the supplier invoice to S/4
//   Admin     - manages AI credit limits (global default + per-invoice extension)
//   ChatAgent - technical user of the in-process chat agent's MCP client;
//               read-only, so the model can never trigger a workflow action
@requires: ['Extractor', 'Validator', 'Verifier', 'Admin', 'ChatAgent']
service InvoiceService {

  // Allowed values of action parameters - checked by CAP before the handler
  // runs, and published in $metadata / the MCP tool descriptions.
  // (@assert.range on an enum = value must be one of its entries.)
  @assert.range type ParseMode : String(5) enum { local; llm };
  @assert.range type DocType   : String(20) enum { po; contract; timesheet; approvalEmail; other };
  @assert.range type Role      : String(20) enum { Extractor; Validator; Verifier };

  type HeaderInput {
    invoiceNumber : String(50);
    invoiceDate   : Date;
    dueDate       : Date;
    currency      : String(3);
    supplierName  : String(200);
    supplierVatId : String(50);
    poNumber      : String(50);
    netAmount     : Decimal(15,2);
    taxAmount     : Decimal(15,2);
    grossAmount   : Decimal(15,2);
    paymentTerms  : String(100);
  }

  type ItemInput {
    ID          : UUID;     // existing InvoiceItems.ID; empty for a new line
    unit        : String(10);
    description : String(255);
    quantity    : Decimal(13,3);
    unitPrice   : Decimal(15,2);
    amount      : Decimal(15,2);
    taxRate     : Decimal(5,2);
    poItem      : String(5);
  }

  type PostingItem {
    itemId     : UUID;       // InvoiceItems.ID
    poItem     : String(5);  // S/4 PurchaseOrderItem to invoice it against
    glAccount  : String(10);
    costCenter : String(10);
    itemText   : String(50);
  }

  // Validator unlocking a field whose AI confidence is at/above the threshold.
  type OverrideInput {
    field  : String(60);   // header field name, or item:<InvoiceItems.ID>
    reason : String(1000);
  }

  type UserInfo {
    id    : String;
    roles : many String;
  }

  type DashboardTile {
    tile   : String;   // tile key, e.g. 'pendingValidation'
    count  : Integer;
    filter : String;   // OData $filter the UI applies to /Invoices for this tile
  }

  // Extractors only ever see their own uploads; Validators/Verifiers see
  // everything that has entered the workflow (drafts stay private).
  // Workflow rules (who may act in which status) are enforced in the
  // handlers - @restrict only gates by role.
  @restrict: [
    { grant: ['READ', 'DELETE'], to: 'Extractor', where: 'createdBy = $user' },
    { grant: ['parse', 'submitForValidation', 'addDocument', 'removeDocument', 'setDocumentType'], to: 'Extractor', where: 'createdBy = $user' },
    { grant: 'READ', to: ['Validator', 'Verifier'], where: 'workflowStatus <> ''draft''' },
    { grant: 'READ', to: 'ChatAgent' },
    { grant: ['saveCorrections', 'approve', 'rejectInvoice'], to: 'Validator' },
    { grant: ['sendBack', 'postToSap', 'predict', 'setPostingData'], to: 'Verifier' },
    { grant: 'sapData', to: ['Validator', 'Verifier'] },
    { grant: ['READ', 'extendCreditLimit'], to: 'Admin' }
  ]
  entity Invoices as projection on my.Invoices actions {
    // mode: 'local' | 'llm'. Runs the parser, writes a ParseRuns row, and
    // updates the header fields on this Invoice from the result.
    action parse(mode: ParseMode @mandatory) returns Invoices;

    // Extractor: draft|rejected -> pendingValidation
    action submitForValidation(comment: String(1000)) returns Invoices;
    // Validator: overwrite header fields + line items while pendingValidation.
    // Fields / lines whose AI confidence is >= Settings.confidenceThreshold
    // can only be changed when listed in `overrides` with a reason.
    action saveCorrections(header: HeaderInput, items: many ItemInput, overrides: many OverrideInput) returns Invoices;
    // Validator: pendingValidation -> pendingVerification
    action approve(comment: String(1000)) returns Invoices;
    // Validator: pendingValidation -> rejected (back to the Extractor)
    action rejectInvoice(reason: String(1000) @mandatory) returns Invoices;
    // Verifier: pendingVerification -> pendingValidation (back to the Validator)
    action sendBack(reason: String(1000) @mandatory) returns Invoices;
    // Verifier: creates the supplier invoice in S/4; pendingVerification -> posted
    action postToSap(items: many PostingItem) returns Invoices;

    // Verifier: AI / rule-based vendor, PO, item text, G/L and cost center predictions.
    action predict() returns Invoices;
    // Verifier: confirm / override vendor number and PO number (marks them manual).
    action setPostingData(supplierNumber: String(10), poNumber: String(50)) returns Invoices;

    // Extractor (draft / rejected only): supporting documents.
    // docType empty -> classified automatically (rules, then Claude).
    action addDocument(docType: DocType, fileName: String(255) @mandatory, mimeType: String(100), fileContentBase64: LargeString @mandatory) returns Documents;
    action removeDocument(documentId: UUID @mandatory) returns Invoices;
    action setDocumentType(documentId: UUID @mandatory, docType: DocType @mandatory) returns Documents;

    // Live S/4 context for this invoice (PO, goods receipts, already-posted
    // invoices, master data, header/item/tax checks) as a JSON string - see
    // srv/sap-lookup.ts for the shape. Also stores the check results.
    function sapData() returns LargeString;

    // Admin: raise this invoice's AI credit limit once it has run out
    // (new limit = max(limit, used) + additionalCredits). Logged as a workflow event.
    action extendCreditLimit(additionalCredits: Decimal(10,2) @mandatory @assert.range: [0.01, 99999999.99], reason: String(1000) @mandatory) returns Invoices;
  };

  @restrict: [{ grant: 'READ' }]
  entity InvoiceItems   as projection on my.InvoiceItems;
  @restrict: [{ grant: 'READ' }]
  entity ParseRuns      as projection on my.ParseRuns;
  @restrict: [{ grant: 'READ' }]
  entity ChatMessages   as projection on my.ChatMessages;
  @restrict: [{ grant: 'READ' }]
  entity WorkflowEvents as projection on my.WorkflowEvents;
  @restrict: [{ grant: 'READ' }]
  entity InvoiceTaxLines as projection on my.InvoiceTaxLines;
  @restrict: [{ grant: 'READ' }]
  entity FieldOverrides as projection on my.FieldOverrides;
  @restrict: [{ grant: 'READ' }]
  entity VerificationResults as projection on my.VerificationResults;
  @restrict: [{ grant: 'READ' }]
  entity TaxCodes as projection on my.TaxCodes;

  // Same visibility as the invoice they belong to: Extractors their own
  // uploads, reviewers everything that left draft.
  @restrict: [
    { grant: 'READ', to: 'Extractor', where: 'createdBy = $user' },
    { grant: 'READ', to: ['Validator', 'Verifier'], where: 'invoice.workflowStatus <> ''draft''' },
    { grant: 'READ', to: 'ChatAgent' }
  ]
  entity Documents as projection on my.Documents;
  // invoiceCreditLimit can only be changed by an Admin (checked in the handler).
  @restrict: [{ grant: ['READ', 'UPDATE'], to: ['Extractor', 'Validator', 'Verifier', 'Admin'] }]
  entity Settings       as projection on my.Settings;

  // Convenience single-call upload: base64 body in, a fully-formed Invoices
  // row out. Avoids a two-step create-then-PUT-media round trip from the UI.
  // (The standard OData media stream at Invoices(ID)/content still works for
  // GET/PUT, e.g. for tools that stream large files.)
  @requires: 'Extractor'
  action uploadInvoice(
    fileName          : String(255) @mandatory,
    mimeType          : String(100) @mandatory,
    fileContentBase64 : LargeString @mandatory
  ) returns Invoices;

  // Current user + roles, so the UI can pick the right dashboard.
  function userInfo() returns UserInfo;

  // KPI tiles for the current user's dashboard (role-specific keys).
  function dashboard(role: Role @mandatory) returns many DashboardTile;

  // Dashboard metrics (KPIs, AI credits, Validator productivity) for the last
  // `days` days, as JSON - see srv/metrics.ts for the shape.
  function metrics(role: Role @mandatory, days: Integer @assert.range: [1, 3650]) returns LargeString;
}

// Expose this service over MCP (@cap-js/mcp, beta), in addition to OData, so
// the chat agent - and any other MCP client, e.g. Claude Desktop pointed at
// /mcp/invoice - can read invoice data through the standard
// describe/query/call_action tools. This stands in for a real S/4 S4Service
// (M4): once that's imported and annotated the same way, the chat agent's
// tool bridge needs no changes - only the MCP server's tool list grows.
//
// Plain `@mcp` alone is not enough here: CAP only auto-detects protocols
// from per-kind annotations (@odata, @mcp, ...) when the service has no
// other protocol source; a bare `@mcp` then silently replaces odata instead
// of adding to it. The explicit array is what actually serves both.
annotate InvoiceService with @protocol: ['odata', 'mcp'];
