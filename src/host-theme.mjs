/**
 * Host theme seed resolution (Antigravity `agy` config + Onyx presets), contrast/font-scale
 * normalization, monochrome stroke SVG icon catalog, and shared host status/error page renderer.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Built-in Antigravity theme seed presets (light & dark).
 */
export const BUILT_IN_THEME_PRESETS = Object.freeze({
  light: Object.freeze({
    "Default Light": Object.freeze({ background: "#F9F9F9", foregroundOverride: "#101010", primary: "#007acc" }),
    "Legacy Light": Object.freeze({ background: "#F9F9F9", foregroundOverride: "#101010", primary: "#007acc" }),
    "Onyx Light": Object.freeze({ background: "#FFFFFF", foregroundOverride: "#0A0A0C", primary: "#2F75C3" }),
    Catppuccin: Object.freeze({ background: "#EAECF0", foregroundOverride: "#4C4F69", primary: "#8839EF" }),
    "Gruvbox Material": Object.freeze({ background: "#f9f5d7", foregroundOverride: "#4f3829", primary: "#c35e0a" }),
    "One Light": Object.freeze({ background: "#F5F5F5", foregroundOverride: "#383A42", primary: "#4078F2" }),
    "Solarized Light": Object.freeze({ background: "#FAF4E5", foregroundOverride: "#435155", primary: "#CB4B16" }),
  }),
  dark: Object.freeze({
    "Default Dark": Object.freeze({ background: "#101010", foregroundOverride: "#cccccc", primary: "#007acc" }),
    "Legacy Dark": Object.freeze({ background: "#101010", foregroundOverride: "#cccccc", primary: "#007acc" }),
    "Onyx Dark": Object.freeze({ background: "#070708", foregroundOverride: "#FFFFFF", primary: "#2F71E3" }),
    Catppuccin: Object.freeze({ background: "#24273A", foregroundOverride: "#CAD3F5", primary: "#C6A0F6" }),
    Dracula: Object.freeze({ background: "#282A36", foregroundOverride: "#F8F8F2", primary: "#BD93F9" }),
    "Gruvbox Material": Object.freeze({
      background: "#141617",
      foregroundOverride: "#d4be98",
      primary: "#e78a4e",
      primaryForegroundOverride: "#141617",
      codeForegroundOverride: "#a9b665",
    }),
    Monokai: Object.freeze({ background: "#272822", foregroundOverride: "#F8F8F2", primary: "#F92672" }),
    "One Dark Pro": Object.freeze({ background: "#282C34", foregroundOverride: "#ABB2BF", primary: "#61AFEF" }),
    "Tokyo Night": Object.freeze({ background: "#1A1B26", foregroundOverride: "#A9B1D6", primary: "#7AA2F7" }),
    "Solarized Dark": Object.freeze({ background: "#002B36", foregroundOverride: "#93A1A1", primary: "#268BD2" }),
    Vesper: Object.freeze({ background: "#101010", foregroundOverride: "#FFFFFF", primary: "#FFC799" }),
  }),
});

export const ONYX_TOKENS = Object.freeze({
  light: Object.freeze({
    normal: Object.freeze({
      "--background": "#FFFFFF",
      "--foreground": "#0A0A0C",
      "--primary": "#2F75C3",
      "--primary-foreground": "#FFFFFF",
      "--shell": "#FAFAFA",
      "--secondary": "rgb(10 10 12 / 0.06)",
      "--secondary-foreground": "#3F3F46",
      "--muted": "rgb(10 10 12 / 0.038)",
      "--muted-foreground": "#71717A",
      "--card": "#FFFFFF",
      "--card-border": "rgb(10 10 12 / 0.12)",
      "--border": "rgb(10 10 12 / 0.08)",
      "--scrim": "rgb(10 10 12 / 0.24)",
      "--link": "#2F75C3",
      "--error": "#cf222e",
      "--warning": "#9a6700",
      "--success": "#1a7f37",
      "--code-foreground": "#953800",
    }),
    high: Object.freeze({
      "--background": "#FFFFFF",
      "--foreground": "#000000",
      "--primary": "#2560A3",
      "--primary-foreground": "#FFFFFF",
      "--shell": "#F3F3F3",
      "--secondary": "rgb(10 10 12 / 0.095)",
      "--secondary-foreground": "#27272A",
      "--muted": "rgb(10 10 12 / 0.06)",
      "--muted-foreground": "#52525B",
      "--card": "#FFFFFF",
      "--card-border": "rgb(10 10 12 / 0.22)",
      "--border": "rgb(10 10 12 / 0.16)",
      "--scrim": "rgb(10 10 12 / 0.36)",
      "--link": "#2560A3",
      "--error": "#cf222e",
      "--warning": "#9a6700",
      "--success": "#1a7f37",
      "--code-foreground": "#953800",
    }),
  }),
  dark: Object.freeze({
    normal: Object.freeze({
      "--background": "#070708",
      "--foreground": "#FFFFFF",
      "--primary": "#2F71E3",
      "--primary-foreground": "#FFFFFF",
      "--shell": "#111114",
      "--secondary": "rgb(255 255 255 / 0.075)",
      "--secondary-foreground": "#BCBDC6",
      "--muted": "rgb(255 255 255 / 0.042)",
      "--muted-foreground": "#87888F",
      "--card": "#131317",
      "--card-border": "rgb(255 255 255 / 0.12)",
      "--border": "rgb(255 255 255 / 0.08)",
      "--scrim": "rgb(0 0 0 / 0.56)",
      "--link": "#6a9fcb",
      "--error": "#de5555",
      "--warning": "#f3c949",
      "--success": "#7aae66",
      "--code-foreground": "#d7ba7d",
    }),
    high: Object.freeze({
      "--background": "#050507",
      "--foreground": "#FFFFFF",
      "--primary": "#2F71E3",
      "--primary-foreground": "#FFFFFF",
      "--shell": "#121216",
      "--secondary": "rgb(255 255 255 / 0.115)",
      "--secondary-foreground": "#EAEBF1",
      "--muted": "rgb(255 255 255 / 0.068)",
      "--muted-foreground": "#A8A9B2",
      "--card": "#17171C",
      "--card-border": "rgb(255 255 255 / 0.24)",
      "--border": "rgb(255 255 255 / 0.18)",
      "--scrim": "rgb(0 0 0 / 0.72)",
      "--link": "#6a9fcb",
      "--error": "#de5555",
      "--warning": "#f3c949",
      "--success": "#7aae66",
      "--code-foreground": "#d7ba7d",
    }),
  }),
});

/**
 * Monochrome `currentColor` stroke SVG catalog (16 icons, zero OS Unicode emoji).
 */
export const MDO_ICONS = Object.freeze({
  file: '<svg class="mdo-svg-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.5 2H4.5A1.5 1.5 0 0 0 3 3.5v9A1.5 1.5 0 0 0 4.5 14h7a1.5 1.5 0 0 0 1.5-1.5V5.5L9.5 2Z"/><path d="M9.5 2v3.5H13"/></svg>',
  lockSm: '<svg class="mdo-lock-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3.5" y="7" width="9" height="6.5" rx="1.5"/><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2"/></svg>',
  lock: '<svg class="mdo-svg-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3.5" y="7" width="9" height="6.5" rx="1.5"/><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2"/></svg>',
  unlock: '<svg class="mdo-svg-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3.5" y="7" width="9" height="6.5" rx="1.5"/><path d="M5.5 7V5a2.5 2.5 0 0 1 4.8-1"/></svg>',
  layers: '<svg class="mdo-toolbar-svg" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m8 2 6 3.2-6 3.2-6-3.2L8 2Z"/><path d="m2 8 6 3.2L14 8"/><path d="m2 10.8 6 3.2 6-3.2"/></svg>',
  comment: '<svg class="mdo-toolbar-svg" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13.5 8a5 5 0 0 1-7.4 4.4L2.5 13.5l1.1-3.3A5 5 0 1 1 13.5 8Z"/></svg>',
  undo: '<svg class="mdo-toolbar-svg" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.5 6.5H10a3.5 3.5 0 1 1 0 7H7.5"/><path d="M7 4 4.5 6.5 7 9"/></svg>',
  redo: '<svg class="mdo-toolbar-svg" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11.5 6.5H6a3.5 3.5 0 1 0 0 7h2.5"/><path d="M9 4l2.5 2.5L9 9"/></svg>',
  code: '<svg class="mdo-toolbar-svg" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5.5 5-3 3 3 3"/><path d="m10.5 5 3 3-3 3"/><path d="m9 3.5-2 9"/></svg>',
  reset: '<svg class="mdo-toolbar-svg" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 8a5 5 0 1 0 1.46-3.54L3 6"/><path d="M3 2.5V6h3.5"/></svg>',
  chevronDown: '<svg class="mdo-file-chevron" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m4.5 6 3.5 3.5L11.5 6"/></svg>',
  check: '<svg class="mdo-svg-icon-xs" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m3 8.5 3.2 3.2L13 4.5"/></svg>',
  close: '<svg class="mdo-svg-icon-xs" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.5 4.5 11.5 11.5M11.5 4.5l-7 7"/></svg>',
  conflict: '<svg class="mdo-svg-icon-xs mdo-conflict-svg" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="6"/><path d="M8 5v3.5"/><circle cx="8" cy="11.2" r="0.6" fill="currentColor"/></svg>',
  minus: '<svg class="mdo-svg-icon-xs" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 8h9"/></svg>',
  plus: '<svg class="mdo-svg-icon-xs" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 8h9M8 3.5v9"/></svg>',
  findPrev: '<svg class="mdo-svg-icon-xs" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 12.5v-9m0 0L4.5 7M8 3.5 11.5 7"/></svg>',
  findNext: '<svg class="mdo-svg-icon-xs" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 3.5v9m0 0L4.5 9M8 12.5 11.5 9"/></svg>',
});

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readJsonSafe(filePath) {
  try {
    if (!filePath || typeof filePath !== "string" || !fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function sanitizeCssValue(raw) {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed || /[\r\n{};<>]/.test(trimmed)) return "";
  return trimmed;
}

/**
 * Normalizes a host font size setting (`small`/`default`/`large`, scale, or px) to `{ fontSizePx, fontScale }`.
 * @param {unknown} raw
 * @returns {{ fontSizePx: number, fontScale: number }}
 */
export function normalizeHostFontSize(raw) {
  if (raw === undefined || raw === null || raw === "") {
    return { fontSizePx: 14, fontScale: 1 };
  }
  if (typeof raw === "string") {
    const lower = raw.trim().toLowerCase();
    if (lower === "small" || lower === "sm") return { fontSizePx: 12, fontScale: +(12 / 14).toFixed(6) };
    if (lower === "default" || lower === "normal" || lower === "md") return { fontSizePx: 14, fontScale: 1 };
    if (lower === "large" || lower === "lg") return { fontSizePx: 16, fontScale: +(16 / 14).toFixed(6) };
  }
  const num = Number(typeof raw === "string" ? raw.replace(/px$/i, "").trim() : raw);
  if (!Number.isFinite(num) || num <= 0) {
    return { fontSizePx: 14, fontScale: 1 };
  }
  if (num < 4) {
    const clampedScale = Math.max(0.75, Math.min(1.5, num));
    const scale = +clampedScale.toFixed(6);
    return { fontSizePx: +(scale * 14).toFixed(2), fontScale: scale };
  }
  const clampedPx = Math.max(10.5, Math.min(21, num));
  const scale = +(clampedPx / 14).toFixed(6);
  return { fontSizePx: +clampedPx.toFixed(2), fontScale: scale };
}

/**
 * Resolves Antigravity (`agy`) host theme mode, contrast, font scale, and CSS custom properties
 * from `~/.gemini/config/config.json` and optional app storage JSON (or an inline settings object).
 * @param {{
 *   configPath?: string,
 *   storagePath?: string,
 *   settings?: Record<string, unknown>
 * }} [options={}]
 * @returns {{
 *   mode: "light" | "dark",
 *   contrast: "normal" | "high",
 *   fontSizePx: number,
 *   fontScale: number,
 *   cssVariables: Record<string, string>
 * }}
 */
export function resolveAntigravityHostTheme(options = {}) {
  if (!isPlainObject(options)) {
    throw new TypeError("CRITICAL: resolveAntigravityHostTheme options must be a plain object.");
  }
  const defaultConfigPath = path.join(os.homedir(), ".gemini", "config", "config.json");
  const configData = options.settings
    ? (isPlainObject(options.settings.userSettings) ? options.settings.userSettings : options.settings)
    : (() => {
        const parsed = readJsonSafe(options.configPath ?? defaultConfigPath);
        return isPlainObject(parsed?.userSettings) ? parsed.userSettings : (isPlainObject(parsed) ? parsed : {});
      })();
  const storageData = options.storagePath ? readJsonSafe(options.storagePath) : null;

  const rawMode = configData?.themeMode;
  const isLight =
    rawMode === 1 ||
    rawMode === "1" ||
    rawMode === "THEME_MODE_LIGHT" ||
    rawMode === "light" ||
    rawMode === "hcLight";
  /** @type {"light" | "dark"} */
  const mode = isLight ? "light" : "dark";

  const rawContrast =
    configData?.contrast ??
    (isPlainObject(storageData) ? storageData["jetski.contrast"] : undefined) ??
    1;
  const highContrast =
    rawContrast === 2 ||
    rawContrast === "2" ||
    rawContrast === "CONTRAST_HIGH" ||
    rawMode === "hcDark" ||
    rawMode === "hcLight";
  /** @type {"normal" | "high"} */
  const contrast = highContrast ? "high" : "normal";

  const storagePresetKey = isLight ? "theme-preset-light" : "theme-preset-dark";
  const storagePreset =
    isPlainObject(storageData) && typeof storageData[storagePresetKey] === "string"
      ? storageData[storagePresetKey].trim()
      : "";
  const rawPreset = String(
    configData?.preset ||
      (isLight
        ? configData?.themePresetLight || configData?.["theme-preset-light"]
        : configData?.themePresetDark || configData?.["theme-preset-dark"]) ||
      storagePreset ||
      ""
  ).trim();

  const rawUserSeeds = isPlainObject(
    isLight ? configData?.customThemeSeedsLight : configData?.customThemeSeedsDark
  )
    ? /** @type {Record<string, unknown>} */ (
        isLight ? configData.customThemeSeedsLight : configData.customThemeSeedsDark
      )
    : {};
  const hasCustomSeeds = Object.keys(rawUserSeeds).length > 0;

  const normalizedPreset =
    rawPreset === "Default" ||
    rawPreset === "Default Light" ||
    rawPreset === "Default Dark" ||
    rawPreset === "Onyx" ||
    rawPreset === "onyx" ||
    (!rawPreset && !hasCustomSeeds)
      ? isLight
        ? "Onyx Light"
        : "Onyx Dark"
      : rawPreset;

  const isOnyx = normalizedPreset === "Onyx Light" || normalizedPreset === "Onyx Dark";
  const onyx = isOnyx ? ONYX_TOKENS[mode][contrast] : null;
  const presetTable = BUILT_IN_THEME_PRESETS[mode];
  const presetSeeds = presetTable[/** @type {keyof typeof presetTable} */ (normalizedPreset)] || null;

  const defaultBg = isLight ? "#FFFFFF" : "#070708";
  const defaultFg = isLight ? "#0A0A0C" : "#FFFFFF";
  const defaultPri = isLight ? "#2F75C3" : "#2F71E3";

  const bg =
    sanitizeCssValue(String(rawUserSeeds.background || "")) ||
    (onyx ? onyx["--background"] : sanitizeCssValue(String(presetSeeds?.background || ""))) ||
    defaultBg;
  const fg =
    sanitizeCssValue(String(rawUserSeeds.foregroundOverride || rawUserSeeds.foreground || "")) ||
    (onyx ? onyx["--foreground"] : sanitizeCssValue(String(presetSeeds?.foregroundOverride || ""))) ||
    defaultFg;
  const primary =
    sanitizeCssValue(String(rawUserSeeds.primary || "")) ||
    (onyx ? onyx["--primary"] : sanitizeCssValue(String(presetSeeds?.primary || ""))) ||
    defaultPri;

  const rawFontSize =
    configData?.["jetski.fontSize"] ??
    configData?.fontSize ??
    (isPlainObject(storageData) ? storageData["jetski.fontSize"] : undefined) ??
    14;
  const { fontSizePx, fontScale } = normalizeHostFontSize(rawFontSize);

  const fontSans =
    sanitizeCssValue(String(configData?.["font.family"] || configData?.fontFamily || "")) ||
    'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
  const fontMono =
    sanitizeCssValue(
      String(configData?.["editor.font.family"] || configData?.["editor.fontFamily"] || configData?.editorFontFamily || "")
    ) || 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';

  const cardPct = highContrast ? "8%" : "5%";
  const borderPct = highContrast ? (isLight ? "18%" : "16%") : isLight ? "10%" : "8%";
  const hoverPct = highContrast ? "11%" : "7%";

  /** @type {Record<string, string>} */
  const cssVariables = {
    "--background": bg,
    "--foreground": fg,
    "--primary": primary,
    "--primary-foreground": onyx ? onyx["--primary-foreground"] : "#FFFFFF",
    "--shell": onyx ? onyx["--shell"] : `color-mix(in srgb, ${fg} 3%, ${bg})`,
    "--card": onyx ? onyx["--card"] : isLight ? "#FFFFFF" : `color-mix(in srgb, ${fg} ${cardPct}, ${bg})`,
    "--secondary": onyx ? onyx["--secondary"] : `color-mix(in srgb, ${fg} ${hoverPct}, transparent)`,
    "--secondary-foreground": onyx ? onyx["--secondary-foreground"] : `color-mix(in srgb, ${fg} 78%, ${bg})`,
    "--muted": onyx ? onyx["--muted"] : `color-mix(in srgb, ${fg} 4%, ${bg})`,
    "--muted-foreground": onyx ? onyx["--muted-foreground"] : `color-mix(in srgb, ${fg} 55%, ${bg})`,
    "--border": onyx ? onyx["--border"] : `color-mix(in srgb, ${fg} ${borderPct}, transparent)`,
    "--card-border": onyx ? onyx["--card-border"] : `color-mix(in srgb, ${fg} ${borderPct}, ${bg})`,
    "--scrim": onyx ? onyx["--scrim"] : isLight ? "rgb(10 10 12 / 0.24)" : "rgb(0 0 0 / 0.56)",
    "--accent": primary,
    "--link": onyx ? onyx["--link"] : primary,
    "--success": onyx ? onyx["--success"] : isLight ? "#1a7f37" : "#7aae66",
    "--warning": onyx ? onyx["--warning"] : isLight ? "#9a6700" : "#f3c949",
    "--error": onyx ? onyx["--error"] : isLight ? "#cf222e" : "#de5555",
    "--code-foreground": onyx ? onyx["--code-foreground"] : isLight ? "#953800" : "#d7ba7d",
    "--app-font-scale": String(fontScale),
    "--font-size": `${fontSizePx}px`,
    "--font-sans": fontSans,
    "--editor-font-family": fontMono,
  };

  return { mode, contrast, fontSizePx, fontScale, cssVariables };
}

/**
 * Serializes resolved host CSS variables into a safe `:root` declaration string.
 * @param {Record<string, string> | undefined} cssVariables
 * @returns {string}
 */
export function formatCssVariablesBlock(cssVariables) {
  if (!isPlainObject(cssVariables)) return "";
  return Object.entries(cssVariables)
    .filter(([k, v]) => k.startsWith("--") && sanitizeCssValue(v))
    .map(([k, v]) => `${k}: ${sanitizeCssValue(v)};`)
    .join(" ");
}

/**
 * Renders a native-themed full-surface status/empty/loading page for the Antigravity sidecar
 * with live `theme-change` message reactivity and zero hardcoded dark hex colors.
 * @param {{
 *   kind: "loading" | "waiting" | "empty",
 *   workspacePath?: string,
 *   hostTheme?: { mode?: "light" | "dark", contrast?: "normal" | "high", cssVariables?: Record<string, string> },
 *   includeBootstrapScript?: boolean
 * }} options
 * @returns {string}
 */
export function renderSidecarStateHtml(options) {
  if (!isPlainObject(options)) {
    throw new TypeError("CRITICAL: renderSidecarStateHtml requires an options object.");
  }
  const theme = options.hostTheme ?? resolveAntigravityHostTheme();
  const mode = theme.mode === "light" ? "light" : "dark";
  const contrast = theme.contrast === "high" ? "high" : "normal";
  const inlineVars = formatCssVariablesBlock(theme.cssVariables);

  let innerBody = "";
  if (options.kind === "loading") {
    innerBody = `
      <div id="status" class="mdo-state-page" role="status" aria-live="polite">
        <div class="mdo-spinner" aria-hidden="true"></div>
        <p class="mdo-state-desc">Loading workspace .mdo and .opt.md documents…</p>
      </div>`;
  } else if (options.kind === "waiting") {
    innerBody = `
      <div id="status" class="mdo-state-page">
        <span class="mdo-state-icon">${MDO_ICONS.file}</span>
        <h3 class="mdo-state-title">Waiting for workspace</h3>
        <p class="mdo-state-desc">Open a workspace containing <code>*.mdo</code> or <code>*.opt.md</code> files to explore interactive decisions here.</p>
      </div>`;
  } else {
    const ws = typeof options.workspacePath === "string" ? options.workspacePath : "";
    innerBody = `
      <div class="mdo-state-page">
        <span class="mdo-state-icon">${MDO_ICONS.file}</span>
        <h3 class="mdo-state-title">No .mdo or .opt.md documents found</h3>
        <p class="mdo-state-desc">Create a <code>*.mdo</code> or <code>*.opt.md</code> document in this workspace to explore its interactive decisions here.</p>
        ${ws ? `<div class="mdo-state-box">${escapeHtml(ws)}</div>` : ""}
      </div>`;
  }

  const bootstrapJs = options.includeBootstrapScript
    ? `
      (async () => {
        let loaded = false;
        async function loadWithUri(wsUri) {
          if (loaded) return;
          loaded = true;
          const params = new URLSearchParams(window.location.search);
          if (wsUri) params.set("workspaceUri", wsUri);
          const fetchFn = window.sidecar && typeof window.sidecar.fetch === "function"
            ? window.sidecar.fetch.bind(window.sidecar)
            : fetch;
          const res = await fetchFn("/api/render?" + params.toString(), { cache: "no-store" });
          const html = await res.text();
          document.open();
          document.write(html);
          document.close();
        }
        if (window.sidecar && typeof window.sidecar.onWorkspaceChange === "function") {
          window.sidecar.onWorkspaceChange((uris) => {
            if (uris && uris.length > 0) loadWithUri(uris[0]);
          });
        }
        let wsUri = null;
        if (window.sidecar && typeof window.sidecar.getWorkspaceUris === "function") {
          try {
            const uris = await Promise.race([
              window.sidecar.getWorkspaceUris(),
              new Promise((r) => setTimeout(() => r(null), 2500))
            ]);
            if (uris && uris.length > 0) wsUri = uris[0];
          } catch {}
        }
        if (wsUri) {
          await loadWithUri(wsUri);
        } else {
          const statusEl = document.getElementById("status");
          if (statusEl) {
            statusEl.innerHTML =
              '<span class="mdo-state-icon">' + ${JSON.stringify(MDO_ICONS.file)} + '</span>' +
              '<h3 class="mdo-state-title">Waiting for workspace</h3>' +
              '<p class="mdo-state-desc">Open a workspace containing <code>*.mdo</code> or <code>*.opt.md</code> files to explore interactive decisions here.</p>';
          }
        }
      })();`
    : "";

  return `<!DOCTYPE html>
<html lang="en" class="${mode}" data-theme="${mode}" data-contrast="${contrast}" style="color-scheme: ${mode};">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>MDO Explorer</title>
  <script src="/preload.js"></script>
  <style>
    :root {
      --background: #070708;
      --foreground: #f4f4f5;
      --muted: rgba(255, 255, 255, 0.045);
      --muted-foreground: #87888f;
      --border: rgba(255, 255, 255, 0.12);
      --primary: #2f71e3;
      --code-foreground: #d7ba7d;
      --app-font-scale: 1;
      ${inlineVars}
    }
    :root[data-theme="light"], html.light {
      color-scheme: light;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 28px 20px;
      background: var(--background);
      color: var(--foreground);
      font-family: var(--vscode-font-family, var(--font-sans, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif));
      font-size: calc(13px * var(--app-font-scale, 1));
      line-height: 1.5;
    }
    .mdo-state-page {
      max-width: 440px;
      margin: 12px auto 0;
      display: flex;
      flex-direction: column;
      align-items: flex-start;
      gap: 8px;
    }
    .mdo-state-icon { color: var(--muted-foreground); display: inline-flex; }
    .mdo-state-icon svg { width: 20px; height: 20px; }
    .mdo-state-title {
      margin: 0;
      font-size: calc(15px * var(--app-font-scale, 1));
      font-weight: 600;
      color: var(--foreground);
    }
    .mdo-state-desc {
      margin: 0;
      color: var(--muted-foreground);
      font-size: calc(12.5px * var(--app-font-scale, 1));
    }
    .mdo-state-desc code {
      font-family: var(--editor-font-family, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
      color: var(--code-foreground, var(--foreground));
      background: var(--muted);
      padding: 1px 4px;
      border-radius: 4px;
    }
    .mdo-state-box {
      width: 100%;
      margin-top: 4px;
      padding: 8px 10px;
      border-radius: 6px;
      background: var(--muted);
      border: 1px solid var(--border);
      font-family: var(--editor-font-family, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
      font-size: calc(11.5px * var(--app-font-scale, 1));
      color: var(--foreground);
      overflow-wrap: anywhere;
    }
    .mdo-spinner {
      width: 16px;
      height: 16px;
      border-radius: 999px;
      border: 2px solid var(--border);
      border-top-color: var(--primary);
      animation: mdoSpin 0.75s linear infinite;
    }
    @keyframes mdoSpin { to { transform: rotate(360deg); } }
    @media (prefers-reduced-motion: reduce) { .mdo-spinner { animation: none; } }
  </style>
</head>
<body>
  ${innerBody}
  <script>
    window.addEventListener("message", (event) => {
      const msg = event && event.data;
      if (!msg || typeof msg !== "object") return;
      const payload = msg.payload && typeof msg.payload === "object" ? msg.payload : msg;
      const isThemeMsg =
        msg.type === "theme-change" ||
        msg.type === "themeChange" ||
        msg.method === "ui/notifications/host-context-changed" ||
        Boolean(payload.cssVariables || payload.theme === "light" || payload.theme === "dark");
      if (!isThemeMsg) return;
      const nextMode = payload.theme ?? payload.themeType ?? payload.mode ?? (payload.params && payload.params.theme);
      if (nextMode === "light" || nextMode === "dark") {
        document.documentElement.dataset.theme = nextMode;
        document.documentElement.classList.toggle("light", nextMode === "light");
        document.documentElement.classList.toggle("dark", nextMode === "dark");
        document.documentElement.style.colorScheme = nextMode;
      }
      if (payload.contrast === "high" || payload.contrast === "normal") {
        document.documentElement.dataset.contrast = payload.contrast;
      }
      const vars = payload.cssVariables || payload.variables || payload.vars || (payload.params && payload.params.styles && payload.params.styles.variables);
      if (vars && typeof vars === "object") {
        for (const [k, v] of Object.entries(vars)) {
          if (k.startsWith("--") && typeof v === "string") {
            document.documentElement.style.setProperty(k, v);
          }
        }
      }
    });
    ${bootstrapJs}
  </script>
</body>
</html>`;
}
