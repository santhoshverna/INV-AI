import cds from "@sap/cds";

/**
 * @namespace invoiceai.s4
 */
export default class S4Service extends cds.ApplicationService {
  async init(): Promise<void> {
    // Projections onto @cds.external entities aren't served generically -
    // CAP only auto-proxies a remote service under its own requires name,
    // not a differently-named wrapper service that merely projects onto it
    // (confirmed live: READ on the plain projection returned 501
    // "annotated with @cds.persistence.skip and cannot be served
    // generically"). Forwarding each READ to the remote connection is the
    // documented way to re-expose it under S4Service's own name/shape.
    const s4po = await cds.connect.to("ZAPI_PURCHASEORDER_PROCESS_SRV");
    const s4md = await cds.connect.to("ZAPI_MATERIAL_DOCUMENT_SRV");
    const s4si = await cds.connect.to("ZAPI_SUPPLIERINVOICE_PROCESS_SRV");

    this.on("READ", "PurchaseOrders", (req) => s4po.tx(req).run(req.query));
    this.on("READ", "PurchaseOrderItems", (req) => s4po.tx(req).run(req.query));

    this.on("READ", "MaterialDocuments", (req) => s4md.tx(req).run(req.query));
    this.on("READ", "MaterialDocumentItems", (req) => s4md.tx(req).run(req.query));

    this.on("READ", "SupplierInvoices", (req) => s4si.tx(req).run(req.query));
    this.on("READ", "SupplierInvoicePOItems", (req) => s4si.tx(req).run(req.query));
    this.on("READ", "SupplierInvoiceGLItems", (req) => s4si.tx(req).run(req.query));
    this.on("READ", "SupplierInvoiceTaxes", (req) => s4si.tx(req).run(req.query));
    this.on("READ", "SupplierInvoiceWhldgTaxes", (req) => s4si.tx(req).run(req.query));

    return super.init();
  }
}
