/**
 * Generates app/invoice-ai/webapp/css/horizon-emerald.css: the SAP Horizon
 * (light + dark) theme colors re-tinted from blue to emerald.
 *
 * Why generated: the runtime Horizon CSS declares ~1,500 --sap* variables on
 * :root with literal values (e.g. --sapHighlightColor: #4db1ff, not
 * var(--sapPrimary2)), so overriding a few base colors does not cascade.
 * This script reads the real theme, takes every blue / blue-grey color and
 * rotates its hue to emerald (informational states to teal, so they stay
 * distinct from success green) while keeping its WCAG relative luminance -
 * so every contrast ratio of stock Horizon is preserved.
 * Categorical palettes (charts, avatars, accents, indications, legends) are
 * left alone.
 *
 * Needs the UI5 dev server running (it serves the compiled theme):
 *   cd app/invoice-ai && npx ui5 serve --port 8080
 *   node scripts/generate-theme-palette.mjs [http://localhost:8080]
 *
 * Re-run after a UI5 version upgrade. Hand-tuned values (page background,
 * emphasized buttons, ...) live in css/style.css and win over this file.
 */
import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const BASE = process.argv[2] ?? "http://localhost:8080";
const OUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../app/invoice-ai/webapp/css/horizon-emerald.css");

const THEMES = [
  { id: "sap_horizon_dark", selector: "html.sapUiTheme-sap_horizon_dark" },
  { id: "sap_horizon", selector: "html.sapUiTheme-sap_horizon" },
];
const HUE = 158; // emerald
const INFO_HUE = 180; // teal for Information / Informative states
const SKIP = /Chart|Avatar|Accent|Indication|Legend|Category|Illustrative_Color[0-9]|_Placeholder$/;

// --- color math -------------------------------------------------------------

const clamp = (n, a, b) => Math.min(b, Math.max(a, n));
function rgbToHsl(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  const h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [h * 60, s, l];
}
function hslToRgb(h, s, l) {
  const k = (n) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return [f(0), f(8), f(4)].map((v) => Math.round(clamp(v, 0, 1) * 255));
}
const lin = (c) => { c /= 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
const luminance = ([r, g, b]) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);

/** Same luminance, new hue: binary search the HSL lightness. */
function retint(rgb, hue) {
  const [h, s, l] = rgbToHsl(...rgb);
  if (s < 0.06 || h < 185 || h > 250) return null; // not blue / blue-grey
  const target = luminance(rgb);
  // Horizon's pale blue tints are fully saturated; the same saturation at a
  // green / teal hue glares (neon aqua), so pale tints are calmed down.
  const sat = l > 0.8 ? Math.min(s, 0.45) : s;
  let lo = 0, hi = 1, best = hslToRgb(hue, sat, l);
  for (let i = 0; i < 30; i++) {
    const mid = (lo + hi) / 2;
    best = hslToRgb(hue, sat, mid);
    if (luminance(best) < target) lo = mid; else hi = mid;
  }
  return best;
}

const hex = (rgb) => `#${rgb.map((v) => v.toString(16).padStart(2, "0")).join("")}`;
const COLOR = /#([0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3})\b|rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+)\s*)?\)/gi;

function retintValue(value, hue) {
  return value.replace(COLOR, (m, hx, r, g, b, a) => {
    let rgb, alpha = "";
    if (hx) {
      const full = hx.length === 3 ? [...hx].map((c) => c + c).join("") : hx;
      rgb = [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16));
      if (full.length === 8) alpha = full.slice(6);
    } else {
      rgb = [+r, +g, +b];
    }
    const out = retint(rgb, hue);
    if (!out) return m;
    if (hx) return hex(out) + alpha;
    return a === undefined ? `rgb(${out.join(", ")})` : `rgba(${out.join(", ")}, ${a})`;
  });
}

// --- generate ---------------------------------------------------------------

const blocks = [];
for (const t of THEMES) {
  const res = await fetch(`${BASE}/resources/sap/ui/core/themes/${t.id}/library.css`);
  if (!res.ok) throw new Error(`${t.id}: HTTP ${res.status} - is the UI5 server running on ${BASE}?`);
  const css = await res.text();
  const root = css.slice(css.indexOf(":root {"), css.indexOf("}", css.indexOf(":root {")));
  const decls = [...root.matchAll(/(--sap[A-Za-z0-9_]+):\s*([^;]+);/g)];
  const lines = [];
  for (const [, name, value] of decls) {
    if (SKIP.test(name) || value.includes("var(")) continue;
    const hue = /Information|Informative/.test(name) ? INFO_HUE : HUE;
    const next = retintValue(value.trim(), hue);
    if (next !== value.trim()) lines.push(`  ${name}: ${next};`);
  }
  blocks.push(`${t.selector} {\n${lines.join("\n")}\n}`);
  console.log(`${t.id}: ${lines.length} of ${decls.length} variables re-tinted`);
}

writeFileSync(OUT, `/* GENERATED by scripts/generate-theme-palette.mjs - do not edit by hand.
   SAP Horizon colors re-tinted from blue to emerald at equal luminance
   (contrast ratios unchanged). Hand-tuned overrides live in style.css. */

${blocks.join("\n\n")}
`);
console.log("wrote", OUT);
