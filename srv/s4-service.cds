using { ZAPI_PURCHASEORDER_PROCESS_SRV as S4PO } from './external/ZAPI_PURCHASEORDER_PROCESS_SRV';
using { ZAPI_MATERIAL_DOCUMENT_SRV as S4MD } from './external/ZAPI_MATERIAL_DOCUMENT_SRV';
using { ZAPI_SUPPLIERINVOICE_PROCESS_SRV as S4SI } from './external/ZAPI_SUPPLIERINVOICE_PROCESS_SRV';

// Read-only view onto the S/4 purchase order, material document (goods
// receipts) and supplier invoice APIs, all consumed via the SAPDCD BTP
// destination (see package.json#cds.requires and the "SAPDCD" comment in
// .env.example). Exposed over the same two protocols as InvoiceService so
// the chat agent's existing MCP tool bridge (chat/mcp-client.ts) picks up
// these entities automatically - no changes needed there, per the plan in
// ARCHITECTURE.md ("M4").
// Extractors have no SAP access; ChatAgent is the chat agent's MCP user.
@requires: ['Validator', 'Verifier', 'ChatAgent']
service S4Service {
  @readonly entity PurchaseOrders     as projection on S4PO.A_PurchaseOrder;
  @readonly entity PurchaseOrderItems as projection on S4PO.A_PurchaseOrderItem;

  @readonly entity MaterialDocuments     as projection on S4MD.A_MaterialDocumentHeader;
  @readonly entity MaterialDocumentItems as projection on S4MD.A_MaterialDocumentItem;

  @readonly entity SupplierInvoices            as projection on S4SI.A_SupplierInvoice;
  @readonly entity SupplierInvoicePOItems      as projection on S4SI.A_SuplrInvcItemPurOrdRef;
  @readonly entity SupplierInvoiceGLItems      as projection on S4SI.A_SupplierInvoiceItemGLAcct;
  @readonly entity SupplierInvoiceTaxes        as projection on S4SI.A_SupplierInvoiceTax;
  @readonly entity SupplierInvoiceWhldgTaxes   as projection on S4SI.A_SuplrInvcHeaderWhldgTax;

  // Master data. These S/4 APIs are consumed untyped (no imported EDMX), so
  // they're offered as read-only functions over the same lookups the
  // Verifier checks use (srv/sap-master.ts) rather than as entities. The doc
  // comments become the MCP tool descriptions the chat agent sees.

  /** Supplier master from S/4 (API_BUSINESS_PARTNER): SupplierName, postingBlocked, taxNumbers (VAT ID / GSTIN / tax numbers, normalized), and - when companyCode is given - company data (PaymentTerms, paymentBlocked, deleted) and withholdingTax. supplier is the S/4 supplier number (e.g. from the PO's Supplier or InvoicingParty). Returns JSON, or null when the supplier doesn't exist. */
  function getSupplier(supplier: String(10) @mandatory, companyCode: String(4)) returns LargeString;

  /** Finds S/4 suppliers by tax number (VAT ID / GSTIN, tried first) or by name. Returns a JSON list of { Supplier, SupplierName, matchedBy }. */
  function findSuppliers(name: String(200), taxId: String(50)) returns LargeString;

  /** Checks G/L accounts in a company code. glAccounts is a comma-separated list. Returns JSON { account: "ok" | "blocked" | "missing" }. */
  function checkGlAccounts(companyCode: String(4) @mandatory, glAccounts: String(500) @mandatory) returns LargeString;

  /** Checks cost centers in a company code (exists, valid today, not blocked for primary postings). costCenters is a comma-separated list. Returns JSON { costCenter: "ok" | "blocked" | "missing" }. */
  function checkCostCenters(companyCode: String(4) @mandatory, costCenters: String(500) @mandatory) returns LargeString;

  /** Tax codes with their rate (%) and type, e.g. the TaxCode of PO items. taxCodes is a comma-separated list; country is the ISO code (optional). Returns JSON { source: "sap" | "local", codes: { code: { rate, taxType, description, country } } } - source "local" means the S/4 tax-code service was unavailable and the app's own table was used. */
  function getTaxCodes(country: String(3), taxCodes: String(200) @mandatory) returns LargeString;
}

annotate S4Service with @protocol: ['odata', 'mcp'];

// Keep remote reads (and the chat agent's tool results) small: @cap-js/mcp
// otherwise auto-injects LIMIT 1000 into every query.
annotate S4Service with @cds.query.limit: { default: 50, max: 200 };
