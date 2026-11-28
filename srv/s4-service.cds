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
}

annotate S4Service with @protocol: ['odata', 'mcp'];

// Keep remote reads (and the chat agent's tool results) small: @cap-js/mcp
// otherwise auto-injects LIMIT 1000 into every query.
annotate S4Service with @cds.query.limit: { default: 50, max: 200 };
