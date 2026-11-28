using { cuid, managed } from '@sap/cds/common';

namespace invoiceai;

/**
 * One uploaded invoice document plus its current best-known extracted fields.
 * The extracted fields are denormalized onto the header row (rather than only
 * living in ParseRuns) so the UI and the chat agent always have one obvious
 * "current" answer, even though every parse attempt is also kept in full.
 */
entity Invoices : cuid, managed {
  fileName        : String(255) not null;
  mimeType        : String(100) not null;
  fileSize        : Integer;
  content         : LargeBinary @Core.MediaType: mimeType @Core.ContentDisposition.Filename: fileName;

  // uploaded -> parsing -> parsed | failed
  status          : String(20) default 'uploaded';
  activeParseMode : String(10); // local | llm

  invoiceNumber   : String(50);
  invoiceDate     : Date;
  dueDate         : Date;
  currency        : String(3);
  supplierName    : String(200);
  supplierVatId   : String(50);
  poNumber        : String(50);
  netAmount       : Decimal(15,2);
  taxAmount       : Decimal(15,2);
  grossAmount     : Decimal(15,2);
  // Payment terms as printed ("Net 30", "2/10 net 30") + the net days derived from it.
  paymentTerms     : String(100);
  paymentTermsDays : Integer;

  // JSON: { [fieldName]: 0..1 } - confidence per header field from the active parse run
  fieldConfidence : LargeString;
  // JSON: { [fieldName]: string } - short quoted snippet the value was read from
  sourceSnippets  : LargeString;
  // true when the local parser found no usable text layer (i.e. this is a scan)
  noTextLayer     : Boolean default false;
  // true when net + tax ≈ gross for the active parse run; null if not checkable
  reconciliationOk : Boolean;
  // Mean of the header field confidences of the active parse run (0..1).
  overallConfidence : Decimal(4,3);
  parsedAt          : Timestamp;
  // Duration of the parse run that produced the current data.
  extractionDurationMs : Integer;

  // Validator: JSON array of header fields a human already corrected - those
  // are no longer subject to the read-only-above-threshold rule.
  correctedFields    : LargeString;
  // true once a Validator changed anything; counters feed the dashboards.
  modified           : Boolean default false;
  modifiedFieldCount : Integer default 0;
  overrideCount      : Integer default 0;

  // Approval workflow, independent of the parse `status` above:
  //   draft -> pendingValidation -> pendingVerification -> posted
  // A Validator can reject back to the Extractor (rejected -> resubmit), and a
  // Verifier can send back to the Validator (-> pendingValidation).
  workflowStatus  : String(30) default 'draft';
  submittedBy     : String(255);
  submittedAt     : Timestamp;
  validatedBy     : String(255);
  validatedAt     : Timestamp;
  verifiedBy      : String(255);
  verifiedAt      : Timestamp;
  // Last reject / send-back, shown to whoever receives the invoice next.
  lastActionComment : String(1000);

  // Verifier: AI / rule-based predictions (see srv/predict.ts). The chosen
  // values live here; the full candidate list + reasoning is in `predictions`.
  supplierNumber           : String(10);
  supplierNumberConfidence : Decimal(3,2);
  supplierNumberSource     : String(10); // po | master | history | ai
  predictedPoNumber        : String(10);
  predictedPoConfidence    : Decimal(3,2);
  predictions              : LargeString; // JSON PredictionResult
  predictedAt              : Timestamp;

  // Latest SAP verification run, per category: ok | warn | error | info | null
  verificationStatus : String(10);
  headerCheck        : String(10);
  itemCheck          : String(10);
  taxCheck           : String(10);
  lastVerifiedAt     : Timestamp;

  // Set once the Verifier has created the supplier invoice in S/4.
  sapInvoiceNumber : String(10);
  sapFiscalYear    : String(4);
  sapCompanyCode   : String(4);
  // Error text of the last failed posting attempt (cleared on success).
  sapPostingError  : LargeString;
  // ZFI_ODATA_INVOICE_POST_SRV: TranNum of the last posting attempt, and the
  // MSGS it returned as JSON [{ type, id, number, message }] (kept on success too).
  sapTranNum       : String(10);
  sapMessages      : LargeString;
  // notPosted | posted | failed
  sapPostingStatus : String(20) default 'notPosted';
  postingAttempts  : Integer default 0;

  // AI credit budget. null = Settings.invoiceCreditLimit; raised by an Admin via extendCreditLimit.
  creditLimit      : Decimal(10,2);
  // Filled on READ: credits consumed so far (SUM of AiUsage.credits) and the effective limit (null = unlimited).
  virtual aiCreditsUsed : Decimal(14,4);
  virtual aiCreditLimit : Decimal(10,2);
  postedAt         : Timestamp;
  autoPosted       : Boolean default false;

  items           : Composition of many InvoiceItems on items.invoice = $self;
  taxLines        : Composition of many InvoiceTaxLines on taxLines.invoice = $self;
  documents       : Composition of many Documents on documents.invoice = $self;
  overrides       : Composition of many FieldOverrides on overrides.invoice = $self;
  verificationResults : Composition of many VerificationResults on verificationResults.invoice = $self;
  parseRuns       : Composition of many ParseRuns on parseRuns.invoice = $self;
  messages        : Composition of many ChatMessages on messages.invoice = $self;
  events          : Composition of many WorkflowEvents on events.invoice = $self;
}

entity InvoiceItems : cuid {
  invoice     : Association to Invoices;
  description : String(255);
  quantity    : Decimal(13,3);
  unitPrice   : Decimal(15,2);
  amount      : Decimal(15,2);
  taxRate     : Decimal(5,2);
  confidence  : Decimal(3,2);
  lineNo      : Integer;     // display/posting order
  // PO item this line is invoiced against when posting to S/4 (set by the Verifier).
  poItem      : String(5);
  unit           : String(10);
  materialNumber : String(40);
  // Set when a Validator corrected this line (lifts the confidence lock).
  correctedBy    : String(255);
  // Posting data, predicted (srv/predict.ts) and confirmable by the Verifier.
  itemText             : String(50);
  glAccount            : String(10);
  costCenter           : String(10);
  taxCode              : String(2);
  predictionConfidence : Decimal(3,2);
  predictionSource     : String(10); // po | history | ai
}

/** Tax breakdown as printed on the invoice (VAT/GST/CGST/SGST/IGST/WHT). */
entity InvoiceTaxLines : cuid {
  invoice    : Association to Invoices;
  taxType    : String(10); // VAT | GST | CGST | SGST | IGST | WHT | other
  rate       : Decimal(5,2);
  baseAmount : Decimal(15,2);
  taxAmount  : Decimal(15,2);
}

/** Supporting document attached to an invoice (PO, contract, timesheet, approval email, other). */
entity Documents : cuid, managed {
  invoice      : Association to Invoices;
  docType      : String(20) not null default 'other'; // po | contract | timesheet | approvalEmail | other
  fileName     : String(255) not null;
  mimeType     : String(100) not null;
  fileSize     : Integer;
  content      : LargeBinary @Core.MediaType: mimeType @Core.ContentDisposition.Filename: fileName;
  // Plain text pulled from the file (PDF text layer / email body), for classification + chat.
  extractedText : LargeString;
  classifiedBy : String(10); // user | rules | ai
  classificationConfidence : Decimal(3,2);
}

/** A Validator unlocking a high-confidence field, with the mandatory reason. */
entity FieldOverrides : cuid, managed {
  invoice  : Association to Invoices;
  field    : String(60) not null; // header field name, or item:<InvoiceItems.ID>
  oldValue : String(1000);
  newValue : String(1000);
  reason   : String(1000) not null;
  confidence : Decimal(3,2);
}

/** Result of the latest SAP verification run (rows are replaced on each run). */
entity VerificationResults : cuid {
  invoice      : Association to Invoices;
  runAt        : Timestamp;
  category     : String(10); // header | item | tax | system
  checkKey     : String(40);
  label        : String(100);
  status       : String(10); // ok | warn | error | info
  invoiceValue : String(255);
  sapValue     : String(255);
  message      : String(1000);
}

/** One row per Claude call, for AI credit reporting on every dashboard. */
entity AiUsage : cuid {
  invoice   : Association to Invoices;
  module    : String(12); // extractor | validator | verifier
  operation : String(20); // parse | classify | chat | predict
  model     : String(50);
  tokensIn  : Integer;
  tokensOut : Integer;
  cacheReadTokens  : Integer;
  cacheWriteTokens : Integer;
  costUsd   : Decimal(12,6);
  credits   : Decimal(14,4);
  user      : String(255);
  createdAt : Timestamp @cds.on.insert: $now;
}

/**
 * Fallback tax-code master used when the S/4 tax-code service (ZFI_TAXCODE_SRV)
 * is unavailable. Same shape as that service's entity.
 */
entity TaxCodes {
  key country : String(3);
  key taxCode : String(2);
  rate        : Decimal(5,2);
  taxType     : String(10); // VAT | CGST+SGST | IGST | exempt
  description : String(100);
}

/**
 * Audit trail of workflow transitions (submit, approve, reject, post, ...).
 */
entity WorkflowEvents : cuid, managed {
  invoice    : Association to Invoices;
  action     : String(30) not null; // upload | submit | correct | approve | reject | sendBack | post | postFailed
  fromStatus : String(30);
  toStatus   : String(30);
  role       : String(20);
  comment    : String(1000);
}

/**
 * One parse attempt (mode='local' or mode='llm').
 */
entity ParseRuns : cuid {
  invoice     : Association to Invoices;
  mode        : String(10) not null; // local | llm
  startedAt   : Timestamp;
  durationMs  : Integer;
  tokensIn    : Integer;
  tokensOut   : Integer;
  costUsd     : Decimal(10,4);
  rawText     : LargeString;
  resultJson  : LargeString; // full InvoiceExtraction JSON for this run
  error       : LargeString;
}

entity ChatMessages : cuid, managed {
  invoice   : Association to Invoices;
  role      : String(10) not null; // user | assistant
  text      : LargeString;
  toolCalls : LargeString; // JSON array of { name, input, resultSummary }
  usage     : LargeString; // JSON ChatUsage (srv/chat/agent.ts) - assistant rows only
}

/**
 * App-wide configuration, one fixed row (key = 'default'). Not per-user -
 * this is a single shared deployment setting, not per-invoice state.
 */
entity Settings {
  key ID : String(10) default 'default';
  // Anthropic model ID used for both LLM/vision invoice parsing and the chat agent.
  model  : String(50) not null default 'claude-sonnet-5';
  // Validator: header fields / lines at or above this AI confidence are read-only
  // unless the Validator overrides them with a reason.
  confidenceThreshold : Decimal(3,2) default 0.90 @assert.range: [0.5, 1];
  // Verifier: post automatically after approval when every check is green.
  autoPostEnabled   : Boolean default false;
  autoPostMaxAmount : Decimal(15,2) default 10000 @assert.range: [0, 9999999999999.99];
  // Relative tolerances for price / tax comparisons against SAP (0.01 = 1%).
  priceTolerance    : Decimal(5,4) default 0.01 @assert.range: [0, 1];
  taxTolerance      : Decimal(5,4) default 0.01 @assert.range: [0, 1];
  // Conversion of Anthropic API cost into the AI credits shown to users.
  creditsPerUsd     : Decimal(10,2) default 100 @assert.range: [0.01, 1000000]; // credits = API cost (USD) x this
  // Default AI credit budget per invoice (parse + classify + predict + chat). 0 = unlimited.
  invoiceCreditLimit : Decimal(10,2) default 100 @assert.range: [0, 99999999.99];
}
