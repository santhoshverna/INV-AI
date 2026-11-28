import { test, expect } from "@playwright/test";
import { api, button, closeContexts, closePages, creditsBadge, openApp, openInvoice, pageErrors, press, pressButton, seedCredits, toast } from "./helpers";

/**
 * One invoice through Extractor -> Validator -> Verifier in the real UI, plus the
 * per-invoice AI credit limit: badge, LLM-parse block, chat block, Admin-only
 * default limit, Admin extension. No Anthropic key is set and SAP is unreachable,
 * so AI usage is seeded through a test-only backend route (helpers.seedCredits).
 */
test.describe.serial("invoice workflow with AI credit limits", () => {
  const ACME = "samples/acme-invoice-00931.pdf";
  const GLOBEX = "samples/globex-services-inv-2088.pdf";
  let acmeId = "";
  let globexId = "";

  test.afterEach(closePages);
  test.afterAll(closeContexts);

  test("Extractor uploads, parses locally and sees the credits badge", async ({ browser }) => {
    const page = await openApp(browser, "extractor");
    await page.setInputFiles("input[type=file]", ACME);
    await expect(page.locator(".aiDetailTitle")).toHaveText("acme-invoice-00931.pdf");
    await expect(creditsBadge(page)).toHaveText("AI credits 0.0 / 100");

    await page.getByText("Local Parser", { exact: true }).click();
    await pressButton(page, "Parse Invoice");
    await expect(page.locator(".aiDetailTitle")).toHaveText("INV-2024-00931");
    // Local parsing uses no AI.
    await expect(creditsBadge(page)).toHaveText("AI credits 0.0 / 100");

    const rows = await api("extractor", "GET", "Invoices?$filter=invoiceNumber eq 'INV-2024-00931'&$select=ID,aiCreditsUsed,aiCreditLimit");
    acmeId = rows.value[0].ID;
    expect(rows.value[0]).toMatchObject({ aiCreditsUsed: 0, aiCreditLimit: 100 });
    expect(pageErrors(page)).toEqual([]);
  });

  test("LLM parsing is blocked once the invoice is out of credits", async ({ browser }) => {
    const page = await openApp(browser, "extractor");
    await page.setInputFiles("input[type=file]", GLOBEX);
    await expect(page.locator(".aiDetailTitle")).toHaveText("globex-services-inv-2088.pdf");
    const rows = await api("extractor", "GET", "Invoices?$filter=fileName eq 'globex-services-inv-2088.pdf'&$select=ID");
    globexId = rows.value[0].ID;

    await seedCredits(globexId, 100);
    await page.reload();
    await openInvoice(page, "globex-services-inv-2088.pdf");
    await expect(creditsBadge(page)).toHaveText("AI credits 100.0 / 100");
    await expect(page.locator(".aiDetailMeta .sapMObjStatusError").filter({ hasText: "AI credits" })).toBeVisible();

    await page.getByText("AI Vision", { exact: true }).click();
    await pressButton(page, "Parse Invoice");
    await expect(toast(page)).toContainText("AI credit limit reached for this invoice");
    // Blocked before the parser ran: no failed parse recorded.
    const inv = await api("extractor", "GET", `Invoices(${globexId})?$select=status`);
    expect(inv.status).toBe("uploaded");
    expect(pageErrors(page)).toEqual([]);
  });

  test("Extractor submits the parsed invoice", async ({ browser }) => {
    const page = await openApp(browser, "extractor");
    await openInvoice(page, "INV-2024-00931");
    await pressButton(page, "Submit to Validator");
    await page.locator(".sapMDialog textarea").fill("e2e submit");
    await press(page.locator(".sapMDialog").getByRole("button", { name: "Submit" }));
    await expect(page.locator(".aiDashTitle")).toBeVisible();
    const inv = await api("extractor", "GET", `Invoices(${acmeId})?$select=workflowStatus`);
    expect(inv.workflowStatus).toBe("pendingValidation");
    expect(pageErrors(page)).toEqual([]);
  });

  test("Validator: chat refuses when the invoice is out of credits, badge refreshes", async ({ browser }) => {
    await seedCredits(acmeId, 99.5, "chat");
    const page = await openApp(browser, "validator");
    await openInvoice(page, "INV-2024-00931");
    await expect(creditsBadge(page)).toHaveText("AI credits 99.5 / 100");

    // Push it over the limit while the page is open: the server is the source of truth.
    await seedCredits(acmeId, 1, "chat");
    await page.getByRole("tab", { name: /Ask AI/ }).click();
    await page.getByPlaceholder("Ask about this invoice or related SAP data…").fill("Does this match the PO?");
    await page.keyboard.press("Enter");
    await expect(page.locator(".aiChatText").last()).toContainText("AI credit limit reached for this invoice");
    // The badge reflects the server state after a chat turn.
    await expect(creditsBadge(page)).toHaveText("AI credits 100.5 / 100");

    // A refused question is not stored in the transcript.
    const msgs = await api("validator", "GET", `ChatMessages?$filter=invoice_ID eq ${acmeId}&$count=true`);
    expect(msgs["@odata.count"]).toBe(0);
    expect(pageErrors(page)).toEqual([]);
  });

  test("Validator approves; out of credits does not block the workflow", async ({ browser }) => {
    const page = await openApp(browser, "validator");
    await openInvoice(page, "INV-2024-00931");
    await pressButton(page, "Approve");
    // Local parse leaves totals unreconciled on some samples: confirm the warning if shown.
    const warning = page.locator(".sapMMessageBoxWarning");
    if (await warning.isVisible().catch(() => false)) await warning.getByRole("button", { name: "OK" }).click();
    await page.locator(".sapMDialog textarea").fill("e2e approve");
    await press(page.locator(".sapMDialog").getByRole("button", { name: "Approve" }));
    await expect(page.locator(".aiDashTitle")).toBeVisible();
    await expect.poll(async () => (await api("validator", "GET", `Invoices(${acmeId})?$select=workflowStatus`)).workflowStatus).toBe("pendingVerification");
    expect(pageErrors(page)).toEqual([]);
  });

  test("Verifier: predict runs rules-only without spending credits", async ({ browser }) => {
    const page = await openApp(browser, "verifier");
    await openInvoice(page, "INV-2024-00931");
    const before = (await api("verifier", "GET", `Invoices(${acmeId})?$select=aiCreditsUsed`)).aiCreditsUsed;
    await pressButton(page, "Predict");
    // SAP is unreachable in e2e: either predictions update or a clear error is shown - never a crash.
    await expect(page.locator(".sapMMessageToast, .sapMMessageBoxError").first()).toBeVisible();
    const after = (await api("verifier", "GET", `Invoices(${acmeId})?$select=aiCreditsUsed`)).aiCreditsUsed;
    expect(after).toBe(before);
    expect(pageErrors(page)).toEqual([]);
  });

  test("Only an Admin can change the default credit limit", async ({ browser }) => {
    const validator = await openApp(browser, "validator");
    await press(validator.getByRole("button", { name: "Settings" }));
    const limitInput = validator.locator("[id$=invoiceCreditLimitInput] input");
    await expect(limitInput).toBeDisabled();
    // Saving other settings as a non-admin still works (the limit isn't sent).
    await press(validator.locator(".sapMDialog").getByRole("button", { name: "Save" }));
    await expect(toast(validator)).toHaveText("Settings saved");

    const admin = await openApp(browser, "admin", "Validator");
    await press(admin.getByRole("button", { name: "Settings" }));
    const adminInput = admin.locator("[id$=invoiceCreditLimitInput] input");
    await expect(adminInput).toBeEnabled();
    await adminInput.fill("120");
    await press(admin.locator(".sapMDialog").getByRole("button", { name: "Save" }));
    await expect(toast(admin)).toHaveText("Settings saved");
    expect((await api("admin", "GET", "Settings('default')")).invoiceCreditLimit).toBe(120);

    // New default applies to invoices without their own limit.
    expect((await api("extractor", "GET", `Invoices(${globexId})?$select=aiCreditLimit`)).aiCreditLimit).toBe(120);
    await api("admin", "PATCH", "Settings('default')", { invoiceCreditLimit: "100" });
    expect([...pageErrors(validator), ...pageErrors(admin)]).toEqual([]);
  });

  test("Admin extends an exhausted invoice and LLM parsing is allowed again", async ({ browser }) => {
    const extractor = await openApp(browser, "extractor");
    await openInvoice(extractor, "globex-services-inv-2088.pdf");
    // Non-admins never see the extend button.
    await expect(extractor.getByRole("button", { name: "Extend credits" })).toHaveCount(0);

    const page = await openApp(browser, "admin", "Extractor");
    await openInvoice(page, "globex-services-inv-2088.pdf");
    await expect(creditsBadge(page)).toHaveText("AI credits 100.0 / 100");
    await pressButton(page, "Extend credits");
    const dialog = page.locator(".sapMDialog").filter({ hasText: "Extend AI credit limit" });
    await dialog.locator("input").fill("50");
    await dialog.locator("textarea").fill("multi-page invoice");
    await press(dialog.getByRole("button", { name: "Extend credits" }));
    await expect(toast(page)).toHaveText("Credit limit extended");
    await expect(creditsBadge(page)).toHaveText("AI credits 100.0 / 150");

    const events = await api("admin", "GET", `WorkflowEvents?$filter=invoice_ID eq ${globexId} and action eq 'creditLimitExtended'&$select=role,comment`);
    expect(events.value).toEqual([expect.objectContaining({ role: "Admin", comment: "100.00 -> 150.00 credits (used 100.00): multi-page invoice" })]);

    // Back under the limit: the LLM parse is attempted now (and fails only for lack of an API key).
    await page.getByText("AI Vision", { exact: true }).click();
    await pressButton(page, "Parse Invoice");
    await expect(toast(page)).toContainText("Parse failed");
    await expect(toast(page)).not.toContainText("credit limit");
    expect([...pageErrors(extractor), ...pageErrors(page)]).toEqual([]);
  });
});
