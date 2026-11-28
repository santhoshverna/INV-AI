import Theming from "sap/ui/core/Theming";

export type ThemeMode = "dark" | "light";

const STORAGE_KEY = "invoiceai.themeMode";

const THEME_IDS: Record<ThemeMode, string> = {
  dark: "sap_horizon_dark",
  light: "sap_horizon",
};

export function getStoredThemeMode(): ThemeMode {
  return localStorage.getItem(STORAGE_KEY) === "light" ? "light" : "dark";
}

export function storeThemeMode(mode: ThemeMode): void {
  localStorage.setItem(STORAGE_KEY, mode);
}

export function applyThemeMode(mode: ThemeMode): void {
  Theming.setTheme(THEME_IDS[mode]);
}
