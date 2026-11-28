import { existsSync } from "node:fs";
import path from "node:path";
import { test, expect, type Page } from "@playwright/test";
import { api, closeContexts, closePages, creditsBadge, openApp, openInvoice, pageErrors, press, pressButton } from "../e2e/helpers";

/**
 * One real supplier invoice through Extractor -> Validator -> Verifier against
 * LIVE S/4 data (hybrid profile, SAP tunnel). Asserts what the Verifier sees in
 * the SAP data panel, the rule-based predictions, and the master-data
 * functions the Ask AI agent uses.
 *
 * Read-only towards SAP: nothing is posted (auto-posting is switched off first
 * and "Create invoice in SAP" is never clicked); the invoice ends "sent back".
 * Run with playwright.sap.config.ts - see test/e2e-sap/README.md.
 */

// --- Test data: a real invoice and the SAP values it must match ----------------

const cfg = {
  pdf: process.env.SAP_E2E_PDF ?? "test/e2e-sap/fixtures/invoice.pdf",
  po: process.env.SAP_E2E_PO ?? "",
  supplier: process.env.SAP_E2E_SUPPLIER ?? "",
  companyCode: process.env.SAP_E2E_COMPANY_CODE ?? "",
  /** Parser for the upload: "local" (free, default) or "llm" (AI Vision, needs SAP_E2E_AI=1). */
  parser: process.env.SAP_E2E_PARSER === "llm" ? "llm" : "local",
  ai: process.env.SAP_E2E_AI === "1",
};
const fileName = path.basename(cfg.pdf);
const missing = [
  !existsSync(cfg.pdf) && `SAP_E2E_PDF (${cfg.pdf} not found)`,
  !cfg.po && "SAP_E2E_PO",
  !cfg.supplier && "SAP_E2E_SUPPLIER",
  !cfg.companyCode && "SAP_E2E_COMPANY_CODE",
].filter(Boolean);

const S4 = `http://localhost:${process.env.E2E_API_PORT ?? "4107"}/odata/v4/s4`;

/** S4Service call as a mocked user (OData V4 in front of the live S/4 APIs). */
async function s4<T = any>(user: string, urlPath: string): Promise<T> {
  const res = await fetch(`${S4}/${urlPath}`, {
    headers: { Authorization: `Basic ${Buffer.from(`${user}:`).toString("base64")}`, Accept: "application/json" },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`GET s4/${urlPath} -> ${res.status}: ${text}`);
  return JSON.parse(text) as T;
}
const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;
/** S4Service functions return their result as a JSON string in `value`. */
const fn = async <T = any>(user: string, call: string): Promise<T> => JSON.parse((await s4<{ value: string }>(user, call)).value) as T;

/** Opens the SAP data side pane and waits until live data is shown. */
async function openSapPane(page: Page): Promise<void> {
  await page.locator(".aiSidePaneSwitch").getByText("SAP data", { exact: true }).click();
  await expect(page.locator(".aiSapLoading")).toBeHidden();
  await expect(page.getByText(/^Live from SAP · /)).toBeVisible();
}

const checkRow = (page: Page, title: string) => page.locator(".aiSapScroll .aiCheckRow").filter({ hasText: title }).first();

test.describe.serial("live SAP: one real invoice from upload to verification", () => {
  test.skip(missing.length > 0, `Live-SAP test data missing: ${missing.join(", ")} - see test/e2e-sap/README.md`);

  let invoiceId = "";

  test.afterEach(closePages);
  test.afterAll(closeContexts);

  test("SAP is reachable and the test PO exists with the expected supplier and company code", async () => {
    // Fails fast with a clear message when the tunnel / destination is down,
    // instead of every later test failing on a missing PO.
    let po: { value: Array<{ PurchaseOrder: string; Supplier: string; CompanyCode: string }> };
    try {
      po = await s4("verifier", `PurchaseOrders?$filter=PurchaseOrder eq ${lit(cfg.po)}&$select=PurchaseOrder,Supplier,CompanyCode&$top=1`);
    } catch (err) {
      throw new Error(`Live SAP not reachable - is "npm run tunnel" running? ${String(err)}`);
    }
    expect(po.value, `PO ${cfg.po} not found in S/4`).toHaveLength(1);
    expect(po.value[0].Supplier).toBe(cfg.supplier);
    expect(po.value[0].CompanyCode).toBe(cfg.companyCode);

    // Never post to the real system from a test.
    await api("admin", "PATCH", "Settings('default')", { autoPostEnabled: false });
    const settings = await api("admin", "GET", "Settings('default')?$select=autoPostEnabled");
    expect(settings.autoPostEnabled).toBe(false);
  });

  test("Extractor uploads the real invoice, parses it and submits it", async ({ browser }) => {
    const page = await openApp(browser, "extractor");
    await page.setInputFiles("input[type=file]", cfg.pdf);
    await expect(page.locator(".aiDetailTitle")).toHaveText(fileName);

    await page.getByText(cfg.parser === "llm" ? "AI Vision" : "Local Parser", { exact: true }).click();
    await pressButton(page, "Parse Invoice");

    const rows = await api("extractor", "GET", `Invoices?$filter=fileName eq ${lit(fileName)}&$select=ID&$orderby=createdAt desc&$top=1`);
    invoiceId = rows.value[0].ID;
    await expect.poll(async () => (await api("extractor", "GET", `Invoices(${invoiceId})?$select=status`)).status, { timeout: 120_000 }).toBe("parsed");

    await pressButton(page, "Submit to Validator");
    await page.locator(".sapMDialog textarea").fill("e2e live SAP");
    await press(page.locator(".sapMDialog").getByRole("button", { name: "Submit" }));
    await expect(page.locator(".aiDashTitle")).toBeVisible();
    expect((await api("extractor", "GET", `Invoices(${invoiceId})?$select=workflowStatus`)).workflowStatus).toBe("pendingValidation");
    expect(pageErrors(page)).toEqual([]);
  });

  test("Validator approves; the background run checks the invoice against live SAP", async ({ browser }) => {
    // The local parser may read the PO number differently (prefix, OCR); align it
    // with the SAP test PO so the rest of the run is about SAP, not extraction.
    const inv = await api("validator", "GET", `Invoices(${invoiceId})?$select=poNumber`);
    if (String(inv.poNumber ?? "").replace(/\D/g, "") !== cfg.po) {
      await api("validator", "POST", `Invoices(${invoiceId})/InvoiceService.saveCorrections`, {
        header: { poNumber: cfg.po },
        items: null,
        overrides: [{ field: "poNumber", reason: "e2e: align with the SAP test PO" }],
      });
    }

    const page = await openApp(browser, "validator");
    await openInvoice(page, fileName);
    await pressButton(page, "Approve");
    // Only shown when net + tax != gross on the extracted values.
    const unreconciled = page.locator(".sapMMessageBox").filter({ hasText: "Approve anyway?" });
    if (await unreconciled.isVisible({ timeout: 3_000 }).catch(() => false)) {
      await press(unreconciled.getByRole("button", { name: "OK" }));
    }
    await page.locator(".sapMDialog textarea").fill("e2e live SAP");
    await press(page.locator(".sapMDialog").getByRole("button", { name: "Approve" }));
    await expect(page.locator(".aiDashTitle")).toBeVisible();

    // Verification + predictions run in the background after approval.
    await expect.poll(
      async () => (await api("verifier", "GET", `Invoices(${invoiceId})?$select=workflowStatus,lastVerifiedAt,predictedAt`)),
      { timeout: 180_000, message: "background verification after approval did not finish" },
    ).toMatchObject({ workflowStatus: "pendingVerification", lastVerifiedAt: expect.any(String), predictedAt: expect.any(String) });

    const results = await api("verifier", "GET", `VerificationResults?$filter=invoice_ID eq ${invoiceId}&$select=category,checkKey,status,message`);
    const system = results.value.filter((r: { category: string }) => r.category === "system");
    expect(system, `SAP was unavailable during verification: ${JSON.stringify(system)}`).toEqual([]);
    expect(pageErrors(page)).toEqual([]);
  });

  test("Verifier sees the live PO, its items and the header checks", async ({ browser }) => {
    const page = await openApp(browser, "verifier");
    await openInvoice(page, fileName);
    await openSapPane(page);

    // Category summary: Header / Items / Tax, each with a status.
    for (const cat of ["Header", "Items", "Tax"]) {
      await expect(page.locator(".aiCatStatus").filter({ hasText: cat })).toBeVisible();
    }
    await expect(page.locator(".aiSapScroll .aiCheckRow").filter({ hasText: "SAP connection" })).toHaveCount(0);

    const poCheck = checkRow(page, "Header · Purchase order");
    await expect(poCheck).toHaveAttribute("data-status", "ok");
    await expect(poCheck).toContainText(`Found PO ${cfg.po}`);
    await expect(poCheck).toContainText(`company code ${cfg.companyCode}`);
    await expect(poCheck).toContainText(`supplier ${cfg.supplier}`);
    await expect(checkRow(page, "Header · Duplicate check")).toBeVisible();

    // PO header + items from S/4.
    await expect(page.getByText(`Purchase order ${cfg.po}`, { exact: true })).toBeVisible();
    const poItems = page.locator(".aiSapCard").filter({ hasText: "PO items - received / invoiced / open" }).locator("tbody tr.sapMListTblRow");
    expect(await poItems.count()).toBeGreaterThan(0);

    // Every invoice line can be assigned to a PO item.
    const lines = page.locator(".aiSapCard").filter({ hasText: "Invoice lines → PO items" }).locator("tbody tr.sapMListTblRow");
    expect(await lines.count()).toBeGreaterThan(0);

    // Posting is possible from here - but this suite never posts.
    await expect(page.getByRole("button", { name: "Create invoice in SAP" })).toBeVisible();
    expect(pageErrors(page)).toEqual([]);
  });

  test("Predictions take vendor and PO from the live PO (rules, no AI)", async ({ browser }) => {
    const page = await openApp(browser, "verifier");
    await openInvoice(page, fileName);
    await openSapPane(page);

    const card = page.locator(".tourPredictions");
    const vendor = card.locator(".aiFact").filter({ hasText: "Vendor number" });
    const po = card.locator(".aiFact").filter({ hasText: "PO number" });
    await expect(vendor.locator("input")).toHaveValue(cfg.supplier);
    await expect(vendor).toContainText("from PO");
    await expect(po.locator("input")).toHaveValue(cfg.po);

    const inv = await api("verifier", "GET", `Invoices(${invoiceId})?$select=supplierNumber,supplierNumberSource`);
    expect(inv).toMatchObject({ supplierNumber: cfg.supplier, supplierNumberSource: "po" });
    expect(pageErrors(page)).toEqual([]);
  });

  test("Master-data functions used by Ask AI return live supplier and tax-code data", async () => {
    const supplier = await fn("verifier", `getSupplier(supplier=${lit(cfg.supplier)},companyCode=${lit(cfg.companyCode)})`);
    expect(supplier, `supplier ${cfg.supplier} not found in S/4`).not.toBeNull();
    expect(supplier.Supplier).toBe(cfg.supplier);
    expect(supplier.SupplierName).not.toBe("");
    expect(supplier.company?.CompanyCode).toBe(cfg.companyCode);
    expect(typeof supplier.postingBlocked).toBe("boolean");

    // Tax codes of the PO's items, through the same function the chat agent calls.
    const items = await s4("verifier", `PurchaseOrderItems?$filter=PurchaseOrder eq ${lit(cfg.po)}&$select=PurchaseOrderItem,TaxCode&$top=50`);
    const codes = [...new Set(items.value.map((i: { TaxCode: string }) => i.TaxCode).filter(Boolean))] as string[];
    test.skip(codes.length === 0, `PO ${cfg.po} has no tax codes on its items`);
    const tax = await fn("verifier", `getTaxCodes(country=null,taxCodes=${lit(codes.join(","))})`);
    // "local" = the custom ZFI_TAXCODE_SRV wasn't reachable and the app's table answered; report it, don't fail.
    test.info().annotations.push({ type: "tax-code source", description: `${tax.source}${tax.error ? ` (${tax.error})` : ""}` });
    for (const code of codes) expect(tax.codes[code], `tax code ${code} unknown (source ${tax.source})`).toBeDefined();
  });

  test("Ask AI answers a template question with live SAP lookups (opt-in, uses AI credits)", async ({ browser }) => {
    test.skip(!cfg.ai, "Set SAP_E2E_AI=1 to run - makes a real Claude call and uses AI credits.");
    const page = await openApp(browser, "verifier");
    await openInvoice(page, fileName);
    const before = await creditsBadge(page).textContent();

    await page.getByRole("tab", { name: /Ask AI/ }).click();
    await page.locator(".aiChatTemplate").filter({ hasText: "Is the PO received?" }).click();

    // The agent queries S/4 through MCP (tool chips) and names the PO in its answer.
    const answer = page.locator(".aiChatBubbleRow[data-role='assistant']").last();
    await expect(answer.locator(".aiToolCallChip").filter({ hasText: "S4Service" }).first()).toBeVisible({ timeout: 180_000 });
    await expect(answer.locator(".aiChatUsage")).toBeVisible({ timeout: 180_000 }); // shown once the turn has finished
    await expect(answer.locator(".aiChatText")).toContainText(cfg.po);
    await expect(answer.locator(".aiChatText")).not.toContainText(/live SAP data is unavailable/i);

    // The turn was charged to this invoice.
    await expect(creditsBadge(page)).not.toHaveText(before ?? "");
    expect(pageErrors(page)).toEqual([]);
  });

  test("Verifier sends the invoice back instead of posting (leaves SAP untouched)", async ({ browser }) => {
    const page = await openApp(browser, "verifier");
    await openInvoice(page, fileName);
    await pressButton(page, "Send back");
    await page.locator(".sapMDialog textarea").fill("e2e live SAP - not posted");
    await press(page.locator(".sapMDialog").getByRole("button", { name: "Send back" }));
    await expect(page.locator(".aiDashTitle")).toBeVisible();

    const inv = await api("verifier", "GET", `Invoices(${invoiceId})?$select=workflowStatus,sapInvoiceNumber,postingAttempts`);
    expect(inv).toMatchObject({ workflowStatus: "pendingValidation", sapInvoiceNumber: null });
    expect(Number(inv.postingAttempts ?? 0)).toBe(0);
    expect(pageErrors(page)).toEqual([]);
  });
});
