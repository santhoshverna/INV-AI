import { test, expect, type Page } from "@playwright/test";
import { closeContexts, closePages, openApp, openInvoice, pageErrors, press, pressButton } from "./helpers";
import fs from "node:fs";

/**
 * Theme audit: Dark + Light x desktop/laptop/tablet/phone x dashboard,
 * settings, invoice detail and chat. For each case it checks
 *   - no horizontal overflow (nothing sticks out past the viewport),
 *   - smoothness: average fps and worst frame while idle,
 * and saves a screenshot to test/e2e/.tmp/theme/ for visual review.
 *
 *   npx playwright test theme-audit
 *
 * The theme is switched through the real Settings toggle.
 */
const OUT = "test/e2e/.tmp/theme";
const INVOICE = "INV-2024-00931";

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
    return out.slice(0, 8);
  });
}

async function check(page: Page, label: string) {
  await page.waitForTimeout(500);
  const perf = await smoothness(page);
  const overflow = await overflowing(page);
  await page.screenshot({ path: `${OUT}/${label}.png` });
  console.log(label.padEnd(26), `${perf.fps} fps, worst frame ${perf.worstFrameMs} ms`, overflow.length ? `OVERFLOW ${overflow.join(", ")}` : "");
  expect(overflow, `${label}: horizontal overflow`).toEqual([]);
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
});
