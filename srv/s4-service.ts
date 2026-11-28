import cds from "@sap/cds";
import { loadSupplier, loadTaxCodes, searchSuppliers, validateCostCenters, validateGlAccounts, type Lookup } from "./sap-master.js";

/** "a, b  c" -> ["a", "b", "c"] (max 50, no duplicates). */
const list = (v: unknown): string[] => [...new Set(String(v ?? "").split(/[,;\s]+/).map((s) => s.trim()).filter(Boolean))].slice(0, 50);
const opt = (v: unknown): string | null => (v === null || v === undefined || String(v).trim() === "" ? null : String(v).trim());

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

    // Master data functions (read-only) over the Verifier's lookups in sap-master.ts.
    // A failed SAP call becomes a 502 with SAP's message, so the chat agent can
    // tell the user that live data is unavailable instead of guessing.
    const reply = <T>(req: cds.Request, res: Lookup<T>) =>
      res.ok ? JSON.stringify(res.value) : req.error(502, `SAP lookup failed: ${res.error}`);

    this.on("getSupplier", async (req) => {
      const { supplier, companyCode } = req.data as { supplier: string; companyCode?: string };
      return reply(req, await loadSupplier(String(supplier).trim(), opt(companyCode)));
    });

    this.on("findSuppliers", async (req) => {
      const { name, taxId } = req.data as { name?: string; taxId?: string };
      if (!opt(name) && !opt(taxId)) return req.error(400, "Give a supplier name or a tax ID.");
      return reply(req, await searchSuppliers(opt(name), opt(taxId)));
    });

    this.on("checkGlAccounts", async (req) => {
      const { companyCode, glAccounts } = req.data as { companyCode: string; glAccounts: string };
      return reply(req, await validateGlAccounts(String(companyCode).trim(), list(glAccounts)));
    });

    this.on("checkCostCenters", async (req) => {
      const { companyCode, costCenters } = req.data as { companyCode: string; costCenters: string };
      return reply(req, await validateCostCenters(String(companyCode).trim(), list(costCenters)));
    });

    this.on("getTaxCodes", async (req) => {
      const { country, taxCodes } = req.data as { country?: string; taxCodes: string };
      // Never fails: falls back to the local TaxCodes table and says so in `source`.
      return JSON.stringify(await loadTaxCodes(opt(country)?.toUpperCase() ?? null, list(taxCodes)));
    });

    return super.init();
  }
}
