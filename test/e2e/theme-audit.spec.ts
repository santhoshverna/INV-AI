import { test, expect, type Page } from "@playwright/test";
import { api, closeContexts, closePages, openApp, openInvoice, pageErrors, press, pressButton } from "./helpers";
import fs from "node:fs";

/**
 * Theme audit: Dark + Light x desktop/laptop/tablet/phone x dashboard,
 * settings, invoice detail and chat, plus every role's screens (side panes,
 * history, dialogs) on desktop and phone. For each case it checks
 *   - no horizontal overflow (nothing sticks out past the viewport),
 *   - smoothness: average fps and worst frame while idle,
 *   - no stock-Horizon blue left: the emerald theme covers every control,
 * and saves a screenshot to test/e2e/.tmp/theme/ for visual review.
 *
 *   npx playwright test theme-audit
 *
 * The theme is switched through the real Settings toggle.
 */
const OUT = "test/e2e/.tmp/theme";
const INVOICE = "INV-2024-00931";
/** A second copy, approved in setup, so the Verifier has an invoice (each role's queue shows only its own). */
const VERIFIER_INVOICE = INVOICE;

const VIEWPORTS = [
  { name: "desktop", width: 1440, height: 900 },
  { name: "laptop", width: 1024, height: 768 },
  { name: "tablet", width: 768, height: 1024 },
  { name: "phone", width: 390, height: 844 },
];

/** Idle smoothness over `ms`: average fps and the longest frame. */
async function smoothness(page: Page, ms = 2000) {
  return page.evaluate((dur) => new Promise<{ fps: number; worstFrameMs: number }>((resolve) => {
    const t: number[] = [];
    const start = performance.now();
    const tick = (now: number) => {
      t.push(now);
      if (now - start < dur) return requestAnimationFrame(tick);
      let worst = 0;
      for (let i = 1; i < t.length; i++) worst = Math.max(worst, t[i] - t[i - 1]);
      resolve({ fps: Math.round(((t.length - 1) * 1000) / (t[t.length - 1] - t[0])), worstFrameMs: Math.round(worst) });
    };
    requestAnimationFrame(tick);
  }), ms);
}

/** Visible elements that stick out past the right edge and are not clipped by a scrolling ancestor. */
async function overflowing(page: Page) {
  return page.evaluate(() => {
    const vw = document.documentElement.clientWidth;
    const out: string[] = [];
    if (document.scrollingElement!.scrollWidth > vw + 1) out.push(`document ${document.scrollingElement!.scrollWidth}px`);
    for (const el of Array.from(document.querySelectorAll("#app-root *, .sapMDialog *"))) {
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height || r.right <= vw + 1) continue;
      let clipped = false;
      for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
        if (/(hidden|auto|scroll|clip)/.test(getComputedStyle(p).overflowX) && p.getBoundingClientRect().right <= vw + 1) { clipped = true; break; }
      }
      if (!clipped) out.push(`${el.tagName.toLowerCase()}.${[...el.classList].slice(0, 3).join(".")} right=${Math.round(r.right)}`);
    }
    // A container left scrolled sideways: content too wide for it was
    // scrolled into view (e.g. by a click) and the column now sits shifted.
    for (const el of Array.from(document.querySelectorAll("#app-root *"))) {
      if (el.scrollLeft > 0) {
        out.push(`${el.tagName.toLowerCase()}.${[...el.classList].slice(0, 3).join(".")} scrolled sideways by ${el.scrollLeft}px`);
      }
    }
    return out.slice(0, 8);
  });
}

/**
 * Visible elements still painted in stock-Horizon blue (text, icon, fill,
 * border or focus outline): the emerald theme (css/horizon-emerald.css +
 * style.css) must re-tint every control. The PDF preview iframe is skipped.
 */
async function blueLeftovers(page: Page) {
  return page.evaluate(() => {
    const blue = (c: string) => {
      const m = c.match(/rgba?\(([\d.]+), ([\d.]+), ([\d.]+)(?:, ([\d.]+))?/);
      if (!m) return false;
      const [r, g, b, a] = [+m[1], +m[2], +m[3], m[4] === undefined ? 1 : +m[4]];
      return a > 0.15 && b > 120 && b > r + 50 && b > g + 25;
    };
    const out = new Set<string>();
    for (const el of Array.from(document.querySelectorAll("body *"))) {
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height || r.bottom < 0 || r.top > innerHeight) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === "hidden" || +cs.opacity === 0) continue;
      const hasText = Array.from(el.childNodes).some((n) => n.nodeType === 3 && n.textContent!.trim());
      const checks: Array<[string, string]> = [["background", cs.backgroundColor]];
      if (hasText || el.matches(".sapUiIcon")) checks.push(["color", cs.color]);
      if (parseFloat(cs.borderTopWidth)) checks.push(["border", cs.borderTopColor]);
      if (parseFloat(cs.borderLeftWidth)) checks.push(["border-left", cs.borderLeftColor]);
      if (cs.outlineStyle !== "none" && parseFloat(cs.outlineWidth)) checks.push(["outline", cs.outlineColor]);
      for (const [prop, v] of checks) {
        if (blue(v)) out.add(`${el.tagName.toLowerCase()}.${Array.from(el.classList).slice(0, 3).join(".")} ${prop} ${v}`);
      }
    }
    return [...out].slice(0, 8);
  });
}

async function check(page: Page, label: string) {
  await page.waitForTimeout(500);
  const perf = await smoothness(page);
  const overflow = await overflowing(page);
  const blue = await blueLeftovers(page);
  await page.screenshot({ path: `${OUT}/${label}.png` });
  console.log(label.padEnd(34), `${perf.fps} fps, worst frame ${perf.worstFrameMs} ms`,
    overflow.length ? `OVERFLOW ${overflow.join(", ")}` : "", blue.length ? `BLUE ${blue.join(", ")}` : "");
  expect(overflow, `${label}: horizontal overflow`).toEqual([]);
  expect(blue, `${label}: stock blue left in the emerald theme`).toEqual([]);
  // Generous bound: headless Chrome on a busy machine is noisy; the old
  // animated backdrop scored 14-17 fps here.
  expect(perf.fps, `${label}: idle fps`).toBeGreaterThanOrEqual(40);
}

const settingsBtn = (page: Page) => page.locator(".aiSettingsBtn:not(.aiHelpBtn)").filter({ visible: true }).first();

async function switchTheme(page: Page, mode: "dark" | "light") {
  await settingsBtn(page).click();
  const dialog = page.locator(".aiSettingsDialog");
  await dialog.waitFor();
  await dialog.locator(".sapMSegBBtn").filter({ hasText: mode === "dark" ? "Dark" : "Light" }).click();
  await expect(page.locator("html")).toHaveClass(new RegExp(`sapUiTheme-sap_horizon${mode === "dark" ? "_dark" : ""}(\\s|$)`));
  // The <html> class flips before UI5 has loaded the new theme's CSS: wait
  // for Theming's "applied" event (fires at once if already applied).
  await page.evaluate(() => new Promise<void>((resolve) => {
    const Theming = (window as any).sap.ui.require("sap/ui/core/Theming");
    const done = () => { Theming.detachApplied(done); resolve(); };
    Theming.attachApplied(done);
  }));
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
}

test.describe.serial("theme audit", () => {
  test.beforeAll(() => fs.mkdirSync(OUT, { recursive: true }));
  test.afterEach(closePages);
  test.afterAll(closeContexts);

  test("setup: an invoice waiting for the Validator", async ({ browser }) => {
    const page = await openApp(browser, "extractor");
    await page.setInputFiles("input[type=file]", "samples/acme-invoice-00931.pdf");
    await page.getByText("Local Parser", { exact: true }).click();
    await pressButton(page, "Parse Invoice");
    await expect(page.locator(".aiDetailTitle")).toHaveText(INVOICE);
    await pressButton(page, "Submit to Validator");
    await page.locator(".sapMDialog textarea").fill("theme audit");
    await press(page.locator(".sapMDialog").getByRole("button", { name: "Submit" }));
    await expect(page.locator(".aiDashTitle")).toBeVisible();

    // A second invoice, approved, so the Verifier has something to open.
    const inv = await api("extractor", "POST", "uploadInvoice", {
      fileName: "acme-invoice-00931.pdf", mimeType: "application/pdf",
      fileContentBase64: fs.readFileSync("samples/acme-invoice-00931.pdf").toString("base64"),
    });
    await api("extractor", "POST", `Invoices(${inv.ID})/InvoiceService.parse`, { mode: "local" });
    await api("extractor", "POST", `Invoices(${inv.ID})/InvoiceService.submitForValidation`, { comment: "theme audit" });
    await api("validator", "POST", `Invoices(${inv.ID})/InvoiceService.approve`, { comment: "theme audit" });
  });

  for (const mode of ["dark", "light"] as const) {
    test(`${mode} theme on every screen size`, async ({ browser }) => {
      const page = await openApp(browser, "validator");
      await switchTheme(page, mode);

      for (const vp of VIEWPORTS) {
        await page.setViewportSize(vp);
        const at = (screen: string) => `${mode}-${vp.name}-${screen}`;

        await check(page, at("dashboard"));

        await settingsBtn(page).click();
        await page.locator(".aiSettingsDialog").waitFor();
        await check(page, at("settings"));
        await page.keyboard.press("Escape");
        await page.locator(".aiSettingsDialog").waitFor({ state: "hidden" });

        await openInvoice(page, INVOICE);
        await check(page, at("detail"));

        await page.getByRole("tab", { name: /Ask AI/ }).filter({ visible: true }).first().click();
        await page.locator(".aiChatWelcome").waitFor();
        await check(page, at("chat"));

        await page.locator(".aiBackBtn").filter({ visible: true }).first().click();
        await page.locator(".aiDashTitle").waitFor();
      }
      expect(pageErrors(page)).toEqual([]);
    });
  }

  const SCREENS = [VIEWPORTS[0], VIEWPORTS[3]]; // desktop + phone

  /** Clicks each side-pane option (Invoice / SAP data / Attachments) and checks it. */
  async function sidePanes(page: Page, at: (s: string) => string) {
    const sw = page.locator(".aiSidePaneSwitch").filter({ visible: true }).first();
    for (const pane of ["Invoice", "SAP data", "Attachments"]) {
      const btn = sw.locator(".sapMSegBBtn").filter({ hasText: pane });
      if (!(await btn.count())) continue;
      await btn.first().click();
      await page.locator(".aiSapLoading").waitFor({ state: "hidden" }).catch(() => undefined);
      if (pane === "Invoice") {
        // Let the browser's PDF viewer finish its first render before measuring fps.
        const frame = page.locator("iframe.aiDocFrame").filter({ visible: true }).first();
        await frame.waitFor().catch(() => undefined);
        await page.waitForTimeout(2500);
      } else {
        await page.waitForTimeout(800);
      }
      await check(page, at(`pane-${pane.toLowerCase().replace(/ /g, "")}`));
    }
  }

  for (const mode of ["dark", "light"] as const) {
    test(`${mode} theme: every role's screens`, async ({ browser }) => {
      for (const vp of SCREENS) {
        const at = (screen: string) => `${mode}-${vp.name}-${screen}`;

        // Extractor: queue, upload area, an invoice (read-only once submitted).
        const ex = await openApp(browser, "extractor");
        await switchTheme(ex, mode);
        await ex.setViewportSize(vp);
        await check(ex, at("extractor-dashboard"));
        await openInvoice(ex, INVOICE);
        await check(ex, at("extractor-detail"));
        await ex.close();

        // Validator: detail, side panes, history, approve dialog.
        const va = await openApp(browser, "validator");
        await switchTheme(va, mode);
        await va.setViewportSize(vp);
        await openInvoice(va, INVOICE);
        await sidePanes(va, (s) => at(`validator-${s}`));
        await va.getByRole("tab", { name: /History/ }).filter({ visible: true }).first().click();
        await va.waitForTimeout(800);
        await check(va, at("validator-history"));
        await pressButton(va, "Approve");
        await va.locator(".sapMDialog textarea").waitFor();
        await check(va, at("validator-approve-dialog"));
        await va.keyboard.press("Escape");
        await va.locator(".sapMDialog").waitFor({ state: "hidden" });
        expect(pageErrors(va)).toEqual([]);
        await va.close();

        // Verifier: queue, detail with the SAP pane (SAP is not connected in this suite).
        const ve = await openApp(browser, "verifier");
        await switchTheme(ve, mode);
        await ve.setViewportSize(vp);
        await check(ve, at("verifier-dashboard"));
        await openInvoice(ve, VERIFIER_INVOICE);
        await sidePanes(ve, (s) => at(`verifier-${s}`));
        expect(pageErrors(ve)).toEqual([]);
        await ve.close();
      }
    });
  }
});
