import { expect, type Browser, type BrowserContext, type Page, type Locator } from "@playwright/test";
// 4106 for the default suite; the live-SAP suite sets E2E_API_PORT (playwright.sap.config.ts).
const BACKEND = `http://localhost:${process.env.E2E_API_PORT ?? "4106"}`;
const API = `${BACKEND}/odata/v4/invoice`;

export type User = "extractor" | "validator" | "verifier" | "admin";
export type Role = "Extractor" | "Validator" | "Verifier";

const auth = (user: User) => `Basic ${Buffer.from(`${user}:`).toString("base64")}`;

/** OData call as a mocked user, for setup and server-side assertions. */
export async function api<T = any>(user: User, method: string, urlPath: string, body?: unknown): Promise<T> {
  const res = await fetch(`${API}/${urlPath}`, {
    method,
    headers: { Authorization: auth(user), Accept: "application/json", ...(body !== undefined && { "Content-Type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${urlPath} -> ${res.status}: ${text}`);
  return (text ? JSON.parse(text) : {}) as T;
}

/**
 * Records AI usage for an invoice through the test-only route in
 * test/e2e/hooks.mjs - stands in for real Claude calls so credit-limit
 * behaviour can be tested without an API key or cost.
 */
export async function seedCredits(invoiceId: string, credits: number, operation = "parse"): Promise<void> {
  const res = await fetch(`${BACKEND}/e2e/ai-usage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ invoiceId, credits, operation }),
  });
  if (res.status !== 204) throw new Error(`seedCredits -> ${res.status}: ${await res.text()}`);
}

/**
 * One browser context per mocked user for the whole (serial) run: `ui5 serve`
 * delivers the UI5 framework as ~600 separate files, so a fresh context per test
 * spends a minute just loading it. Reusing the context keeps its HTTP cache.
 */
const contexts = new Map<User, BrowserContext>();
const openPages: Page[] = [];

/**
 * Opens the app as `user` (HTTP basic auth of the mocked users) on a new page.
 * `role` preselects the role for multi-role users. Uncaught page errors are
 * collected for pageErrors().
 */
export async function openApp(browser: Browser, user: User, role?: Role): Promise<Page> {
  let context = contexts.get(user);
  if (!context) {
    context = await browser.newContext({ httpCredentials: { username: user, password: "" } });
    contexts.set(user, context);
  }
  const page = await context.newPage();
  openPages.push(page);
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  uncaught.set(page, errors);
  await page.addInitScript((r) => {
    // Runs in every frame; the PDF preview iframe (blob:) has no localStorage.
    if (window !== window.top) return;
    try {
      if (r) localStorage.setItem("invoiceai.role", r);
      else localStorage.removeItem("invoiceai.role");
    } catch { /* storage unavailable */ }
  }, role ?? "");
  await page.goto("/index.html?tour=off");
  await expect(page.locator(".aiDashTitle")).toBeVisible({ timeout: 120_000 });
  return page;
}

/** Closes the pages a test opened (call in afterEach); contexts and their cache stay. */
export async function closePages(): Promise<void> {
  await Promise.all(openPages.splice(0).map((p) => p.close().catch(() => undefined)));
}

/** Closes all per-user contexts (call in afterAll). */
export async function closeContexts(): Promise<void> {
  await Promise.all([...contexts.values()].map((c) => c.close().catch(() => undefined)));
  contexts.clear();
}

const uncaught = new WeakMap<Page, string[]>();
/** Uncaught errors thrown in the page since openApp(). */
export const pageErrors = (page: Page): string[] => uncaught.get(page) ?? [];

export const button = (page: Page, name: string | RegExp): Locator => page.getByRole("button", { name }).filter({ visible: true }).first();

/**
 * Clicks a UI5 button once it is idle. A busy UI5 control (aria-busy, e.g. the
 * Parse button while the upload is still loading) swallows clicks, while
 * Playwright still considers it enabled - clicking it then silently does nothing.
 */
export async function press(target: Locator): Promise<void> {
  await expect(target).toBeVisible();
  await expect(target).not.toHaveAttribute("aria-busy", "true");
  await target.click();
}

/** Clicks a named UI5 button once it is idle (see press()). */
export const pressButton = (page: Page, name: string | RegExp): Promise<void> => press(button(page, name));

/** Opens an invoice from the dashboard table by its title (invoice number or file name). */
export async function openInvoice(page: Page, title: string | RegExp): Promise<void> {
  const row = page.locator(".aiTableRow").filter({ hasText: title }).first();
  await expect(row).toBeVisible();
  await row.click();
  await expect(page.locator(".aiDetailTitle")).toBeVisible();
}

export const creditsBadge = (page: Page): Locator => page.locator(".aiDetailMeta").getByText(/^AI credits/);

/** Text of the most recent MessageToast. */
export const toast = (page: Page): Locator => page.locator(".sapMMessageToast").last();
