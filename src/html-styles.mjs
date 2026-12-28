/**
 * Native VS Code / Antigravity (`agy`) stylesheet and configuration validation
 * for `.mdo` and `.opt.md` interactive document viewers (Option A: Compact IDE Tool Density).
 */

import { formatCssVariablesBlock } from "./host-theme.mjs";

const ALLOWED_CONFIG_KEYS = new Set(["fontFamily", "fontSize", "lineHeight"]);
const ALLOWED_STYLE_OPTIONS = new Set([
  "vscodeWebview",
  "mcpAppMode",
  "markdownPreviewConfig",
  "hostTheme",
]);

/**
 * Checks whether a value is a non-null plain object.
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validates an optional `markdown.preview` configuration subset (`fontFamily`, `fontSize`, `lineHeight`).
 * Rejects invalid types, unknown keys, empty strings, and non-positive numbers.
 * @param {unknown} config
 * @returns {{ fontFamily: string | null, fontSize: number | null, lineHeight: number | null }}
 */
export function validateMarkdownPreviewConfig(config) {
  if (config === undefined) {
    return { fontFamily: null, fontSize: null, lineHeight: null };
  }
  if (!isPlainObject(config)) {
    throw new TypeError("CRITICAL: options.markdownPreviewConfig must be a plain object when provided.");
  }
  for (const key of Object.keys(config)) {
    if (!ALLOWED_CONFIG_KEYS.has(key)) {
      throw new TypeError(`CRITICAL: Unknown markdownPreviewConfig key '${key}'.`);
    }
  }

  /** @type {string | null} */
  let fontFamily = null;
  if (config.fontFamily !== undefined) {
    if (typeof config.fontFamily !== "string" || !config.fontFamily.trim()) {
      throw new TypeError("CRITICAL: markdownPreviewConfig.fontFamily must be a non-empty string.");
    }
    if (/[\r\n{};<>\\]/.test(config.fontFamily) || /\/\*|\*\//.test(config.fontFamily)) {
      throw new TypeError("CRITICAL: markdownPreviewConfig.fontFamily contains disallowed CSS characters.");
    }
    fontFamily = config.fontFamily.trim();
  }

  /** @type {number | null} */
  let fontSize = null;
  if (config.fontSize !== undefined) {
    if (
      typeof config.fontSize !== "number" ||
      !Number.isFinite(config.fontSize) ||
      config.fontSize <= 0
    ) {
      throw new TypeError("CRITICAL: markdownPreviewConfig.fontSize must be a positive finite number.");
    }
    fontSize = config.fontSize;
  }

  /** @type {number | null} */
  let lineHeight = null;
  if (config.lineHeight !== undefined) {
    if (
      typeof config.lineHeight !== "number" ||
      !Number.isFinite(config.lineHeight) ||
      config.lineHeight <= 0
    ) {
      throw new TypeError("CRITICAL: markdownPreviewConfig.lineHeight must be a positive finite number.");
    }
    lineHeight = config.lineHeight;
  }

  return { fontFamily, fontSize, lineHeight };
}

/**
 * Renders the `<style>` block matching native VS Code / Antigravity (`agy`) host tokens,
 * 4-level host-scaled typography, Option A Compact IDE Tool Density top panel (`#mdo-top-panel`),
 * shared `.mdo-btn` / `.mdo-popover-surface` / `.mdo-banner-error` primitives, and soft chips.
 * @param {{
 *   vscodeWebview: boolean,
 *   mcpAppMode?: boolean,
 *   markdownPreviewConfig?: { fontFamily?: string | null, fontSize?: number | null, lineHeight?: number | null },
 *   hostTheme?: { mode?: "light" | "dark", contrast?: "normal" | "high", cssVariables?: Record<string, string> }
 * }} options
 * @returns {string}
 */
export function renderViewerStylesheet(options) {
  if (!isPlainObject(options)) {
    throw new TypeError("CRITICAL: renderViewerStylesheet options must be a plain object.");
  }
  for (const key of Object.keys(options)) {
    if (!ALLOWED_STYLE_OPTIONS.has(key)) {
      throw new TypeError(`CRITICAL: Unknown option '${key}' in renderViewerStylesheet.`);
    }
  }
  if (typeof options.vscodeWebview !== "boolean") {
    throw new TypeError("CRITICAL: renderViewerStylesheet requires a boolean vscodeWebview.");
  }
  if (options.mcpAppMode !== undefined && typeof options.mcpAppMode !== "boolean") {
    throw new TypeError("CRITICAL: renderViewerStylesheet requires a boolean mcpAppMode when provided.");
  }
  const mcpAppMode = options.mcpAppMode === true;
  if (options.vscodeWebview && mcpAppMode) {
    throw new Error("CRITICAL: options.vscodeWebview and options.mcpAppMode are mutually exclusive.");
  }
  if (options.hostTheme !== undefined && !isPlainObject(options.hostTheme)) {
    throw new TypeError("CRITICAL: options.hostTheme must be a plain object when provided.");
  }

  const normalizedConfigInput = isPlainObject(options.markdownPreviewConfig)
    ? Object.fromEntries(
        Object.entries(options.markdownPreviewConfig).filter(([, value]) => value !== null)
      )
    : options.markdownPreviewConfig;
  const mdConfig = validateMarkdownPreviewConfig(normalizedConfigInput);

  const rootMarkdownOverrides = [
    mdConfig.fontFamily !== null ? `--markdown-font-family: ${mdConfig.fontFamily};` : "",
    mdConfig.fontSize !== null ? `--markdown-font-size: ${mdConfig.fontSize}px;` : "",
    mdConfig.lineHeight !== null ? `--markdown-line-height: ${mdConfig.lineHeight};` : "",
  ]
    .filter(Boolean)
    .join(" ");

  const injectedHostVars =
    mcpAppMode && options.hostTheme?.cssVariables
      ? formatCssVariablesBlock(options.hostTheme.cssVariables)
      : "";

  const fallbackSemanticTokens = `
      --background: #18181b;
      --foreground: #e4e4e7;
      --shell: #202024;
      --card: #232328;
      --secondary: rgba(255, 255, 255, 0.08);
      --secondary-foreground: #bcbdc6;
      --muted: rgba(255, 255, 255, 0.045);
      --border: rgba(255, 255, 255, 0.12);
      --card-border: rgba(255, 255, 255, 0.16);
      --muted-foreground: #8e9099;
      --primary: #2f71e3;
      --primary-foreground: #ffffff;
      --accent: #3794ff;
      --link: #6a9fcb;
      --scrim: rgba(0, 0, 0, 0.48);
      --success: #3fb950;
      --warning: #e3b341;
      --error: #f85149;
      --code-foreground: #d7ba7d;
      --app-font-scale: 1;`;

  const lightSemanticTokens = `
      color-scheme: light;
      --background: #ffffff;
      --foreground: #18181b;
      --shell: #f6f8fa;
      --card: #ffffff;
      --secondary: rgba(10, 10, 12, 0.06);
      --secondary-foreground: #3f3f46;
      --muted: #f3f4f6;
      --border: rgba(10, 10, 12, 0.12);
      --card-border: rgba(10, 10, 12, 0.16);
      --muted-foreground: #656d76;
      --primary: #0969da;
      --primary-foreground: #ffffff;
      --accent: #0969da;
      --link: #0969da;
      --scrim: rgba(10, 10, 12, 0.2);
      --success: #1a7f37;
      --warning: #9a6700;
      --error: #cf222e;
      --code-foreground: #953800;
      --mdo-md-rule-border: rgba(10, 10, 12, 0.14);
      --mdo-md-th-border: rgba(10, 10, 12, 0.42);
      --mdo-shadow-overlay: 0 8px 24px rgba(10, 10, 12, 0.12), 0 2px 6px rgba(10, 10, 12, 0.06);`;

  const webviewSemanticTokens = `
    body.mdo-viewer-body {
      --background: var(--vscode-editor-background, #18181b);
      --foreground: var(--vscode-editor-foreground, #e4e4e7);
      --shell: var(--vscode-editorGroupHeader-tabsBackground, var(--vscode-sideBar-background, #202024));
      --card: var(--vscode-editorWidget-background, #232328);
      --secondary: var(--vscode-toolbar-hoverBackground, var(--vscode-list-hoverBackground, rgba(128, 128, 128, 0.16)));
      --secondary-foreground: var(--vscode-foreground, var(--foreground));
      --muted: var(--vscode-textCodeBlock-background, var(--vscode-input-background, rgba(128, 128, 128, 0.1)));
      --border: var(--vscode-panel-border, var(--vscode-widget-border, rgba(128, 128, 128, 0.22)));
      --card-border: var(--vscode-menu-border, var(--vscode-editorGroup-border, rgba(128, 128, 128, 0.22)));
      --muted-foreground: var(--vscode-descriptionForeground, #8e9099);
      --primary: var(--vscode-focusBorder, var(--vscode-button-background, #007acc));
      --primary-foreground: var(--vscode-button-foreground, #ffffff);
      --accent: var(--vscode-textLink-foreground, #3794ff);
      --link: var(--vscode-textLink-foreground, var(--accent));
      --success: var(--vscode-testing-iconPassed, #3fb950);
      --warning: var(--vscode-editorWarning-foreground, #e3b341);
      --error: var(--vscode-errorForeground, #f85149);
      --code-foreground: var(--vscode-textPreformat-foreground, #d7ba7d);
      --mdo-bg: var(--background);
      --mdo-surface: var(--shell);
      --mdo-card: var(--card);
      --mdo-popover: var(--vscode-menu-background, var(--card));
      --mdo-sunken: var(--muted);
      --mdo-hover: var(--secondary);
      --mdo-border: var(--border);
      --mdo-border-strong: var(--card-border);
      --mdo-fg: var(--foreground);
      --mdo-fg-secondary: var(--secondary-foreground);
      --mdo-muted-fg: var(--muted-foreground);
      --mdo-primary: var(--primary);
      --mdo-primary-fg: var(--primary-foreground);
      --mdo-link: var(--link);
      --mdo-code-fg: var(--code-foreground);
      --mdo-code-bg: var(--vscode-textPreformat-background, color-mix(in srgb, var(--foreground) 8%, transparent));
      --mdo-success: var(--success);
      --mdo-warning: var(--warning);
      --mdo-error: var(--error);
    }`;

  const mcpAppSemanticTokens = `
    body.mdo-viewer-body {
      --mdo-bg: var(--color-background-primary, var(--background));
      --mdo-surface: var(--color-background-secondary, var(--shell, var(--card)));
      --mdo-card: var(--color-background-secondary, var(--card));
      --mdo-popover: var(--color-background-secondary, var(--card));
      --mdo-sunken: var(--color-background-tertiary, var(--muted));
      --mdo-hover: var(--color-background-tertiary, var(--secondary));
      --mdo-border: var(--color-border-primary, var(--border));
      --mdo-border-strong: var(--color-border-secondary, var(--card-border, var(--border)));
      --mdo-fg: var(--color-text-primary, var(--foreground));
      --mdo-fg-secondary: var(--color-text-secondary, var(--secondary-foreground));
      --mdo-muted-fg: var(--color-text-tertiary, var(--muted-foreground));
      --mdo-primary: var(--color-ring-primary, var(--color-text-info, var(--primary)));
      --mdo-primary-fg: var(--color-text-inverse, var(--primary-foreground, #ffffff));
      --mdo-link: var(--color-text-info, var(--link, var(--primary)));
      --mdo-success: var(--color-text-success, var(--success));
      --mdo-warning: var(--color-text-warning, var(--warning));
      --mdo-error: var(--color-text-danger, var(--error));
      --mdo-code-bg: color-mix(in srgb, var(--mdo-fg) 8%, transparent);
    }
    .mdo-mcp-state {
      max-width: 480px;
      margin: 36px auto 0;
      padding: 0 20px;
      display: flex;
      flex-direction: column;
      align-items: flex-start;
      gap: 8px;
    }
    .mdo-mcp-state-title {
      margin: 0;
      font-size: var(--mdo-text-lg);
      font-weight: 600;
      color: var(--mdo-fg);
    }
    .mdo-mcp-state-desc {
      margin: 0;
      font-size: var(--mdo-text-sm);
      color: var(--mdo-muted-fg);
      line-height: 1.5;
    }
    .mdo-mcp-state-path {
      width: 100%;
      padding: 8px 10px;
      border-radius: var(--mdo-radius-sm);
      background: var(--mdo-sunken);
      border: 1px solid var(--mdo-border);
      font-family: var(--mdo-font-mono);
      font-size: var(--mdo-text-xs);
      color: var(--mdo-fg);
      overflow-wrap: anywhere;
    }
    .mdo-comments-header-actions {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      margin-left: auto;
    }`;

  return `<style>
    :root {
      --mdo-md-rule-border: rgba(255, 255, 255, 0.16);
      --mdo-md-th-border: rgba(255, 255, 255, 0.55);
      --mdo-shadow-overlay: 0 8px 24px rgba(0, 0, 0, 0.36), 0 2px 6px rgba(0, 0, 0, 0.22);
      --mdo-z-header: 20;
      --mdo-z-dropdown: 30;
      --mdo-z-backdrop: 40;
      --mdo-z-spotlight: 45;
      --mdo-z-popover: 50;
      --mdo-radius-xs: 4px;
      --mdo-radius-sm: 5px;
      --mdo-radius-md: 8px;
      --mdo-radius-pill: 9999px;
      ${!options.vscodeWebview ? fallbackSemanticTokens : ""}
      ${injectedHostVars}
      ${rootMarkdownOverrides}
      --mdo-font-sans: var(--vscode-font-family, var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe WPC", "Segoe UI", system-ui, sans-serif));
      --mdo-font-mono: var(--monaco-monospace-font, var(--vscode-editor-font-family, var(--editor-font-family, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace)));
      --mdo-font-prose: var(--markdown-font-family, var(--mdo-font-sans));
      --mdo-text-xs: calc(11px * var(--app-font-scale, 1));
      --mdo-text-sm: calc(12px * var(--app-font-scale, 1));
      --mdo-text-base: var(--markdown-font-size, calc(14px * var(--app-font-scale, 1)));
      --mdo-text-lg: calc(16px * var(--app-font-scale, 1));
      --mdo-bg: var(--background);
      --mdo-surface: var(--shell, var(--card));
      --mdo-card: var(--card);
      --mdo-popover: var(--glass, var(--card));
      --mdo-sunken: var(--muted, color-mix(in srgb, var(--foreground) 4%, var(--background)));
      --mdo-hover: var(--secondary, color-mix(in srgb, var(--foreground) 7%, transparent));
      --mdo-border: var(--border);
      --mdo-border-strong: var(--card-border, var(--border));
      --mdo-scrim: var(--scrim, rgba(0, 0, 0, 0.45));
      --mdo-fg: var(--foreground);
      --mdo-fg-secondary: var(--secondary-foreground, color-mix(in srgb, var(--foreground) 78%, var(--background)));
      --mdo-muted-fg: var(--muted-foreground);
      --mdo-primary: var(--primary);
      --mdo-primary-fg: var(--primary-foreground, #ffffff);
      --mdo-link: var(--link, var(--accent, var(--primary)));
      --mdo-code-fg: var(--code-foreground);
      --mdo-code-bg: color-mix(in srgb, var(--foreground) 8%, transparent);
      --mdo-success: var(--success);
      --mdo-warning: var(--warning);
      --mdo-error: var(--error);
      color-scheme: dark;
    }
    ${!options.vscodeWebview ? `
    @media (prefers-color-scheme: light) {
      :root:not([data-theme="dark"]) {
        ${lightSemanticTokens}
      }
    }
    :root[data-theme="light"], html.light {
      ${lightSemanticTokens}
    }` : ""}
    ${options.vscodeWebview ? webviewSemanticTokens : ""}
    ${mcpAppMode ? mcpAppSemanticTokens : ""}
    body.vscode-light, body.vscode-high-contrast-light, :root[data-theme="light"], html.light {
      color-scheme: light;
      --mdo-md-rule-border: rgba(10, 10, 12, 0.14);
      --mdo-md-th-border: rgba(10, 10, 12, 0.42);
      --mdo-shadow-overlay: 0 8px 24px rgba(10, 10, 12, 0.12), 0 2px 6px rgba(10, 10, 12, 0.06);
      --mdo-scrim: var(--scrim, rgba(10, 10, 12, 0.2));
    }
    *, *::before, *::after { box-sizing: border-box; }
    html, body.mdo-viewer-body {
      margin: 0;
      padding: 0;
      min-height: 100vh;
      background-color: var(--vscode-editor-background, var(--mdo-bg));
      color: var(--vscode-editor-foreground, var(--mdo-fg));
      font-family: var(--mdo-font-sans);
      -webkit-font-smoothing: antialiased;
      word-wrap: break-word;
    }
    .hidden { display: none !important; }
    .truncate { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

    /* Shared SVG icon sizing */
    .mdo-svg-icon { width: 14px; height: 14px; flex-shrink: 0; display: inline-block; vertical-align: middle; }
    .mdo-svg-icon-xs { width: 12px; height: 12px; flex-shrink: 0; display: inline-block; vertical-align: middle; }

    /* Shared Button, Input & Banner Primitives */
    .mdo-btn {
      height: 26px;
      padding: 0 9px;
      border-radius: var(--mdo-radius-sm);
      border: 1px solid var(--mdo-border-strong);
      background: var(--mdo-card);
      color: var(--mdo-fg);
      font-family: var(--mdo-font-sans);
      font-size: var(--mdo-text-sm);
      font-weight: 500;
      line-height: 1;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 5px;
      cursor: pointer;
      white-space: nowrap;
      transition: background-color 0.12s ease, border-color 0.12s ease, color 0.12s ease;
    }
    .mdo-btn:hover:not(:disabled) {
      background: var(--mdo-hover);
    }
    .mdo-btn:focus-visible,
    .mdo-icon-btn:focus-visible,
    .tab-btn:focus-visible,
    .mdo-file-pill:focus-visible,
    .mdo-example-select:focus-visible,
    .mdo-repo-link:focus-visible,
    .mdo-option-row:focus-visible,
    .mdo-numeric-chip:focus-visible,
    .mdo-popover-clear-btn:focus-visible,
    .mdo-find-btn:focus-visible,
    .mdo-boolean-menu-btn:focus-visible,
    .mdo-stepper-btn:focus-visible,
    .mdo-when-inline-badge:focus-visible {
      outline: 2px solid var(--mdo-primary);
      outline-offset: 1px;
    }
    .mdo-btn:disabled {
      opacity: 0.42;
      cursor: not-allowed;
    }
    .mdo-btn-primary {
      background: var(--vscode-button-background, var(--mdo-primary));
      border-color: var(--vscode-button-background, var(--mdo-primary));
      color: var(--vscode-button-foreground, var(--mdo-primary-fg));
    }
    .mdo-btn-primary:hover:not(:disabled) {
      background: var(--vscode-button-hoverBackground, color-mix(in srgb, var(--mdo-primary) 88%, #ffffff));
      border-color: var(--vscode-button-hoverBackground, color-mix(in srgb, var(--mdo-primary) 88%, #ffffff));
    }
    .mdo-btn-danger {
      background: transparent;
      border-color: color-mix(in srgb, var(--mdo-error) 40%, var(--mdo-border));
      color: var(--mdo-error);
    }
    .mdo-btn-danger:hover:not(:disabled) {
      background: color-mix(in srgb, var(--mdo-error) 12%, transparent);
    }
    .mdo-btn-icon-sq {
      width: 26px;
      padding: 0;
    }
    .mdo-input,
    .mdo-select {
      height: 28px;
      padding: 0 8px;
      border-radius: var(--mdo-radius-sm);
      border: 1px solid var(--vscode-input-border, var(--mdo-border-strong));
      background: var(--vscode-input-background, var(--mdo-sunken));
      color: var(--vscode-input-foreground, var(--mdo-fg));
      font-family: var(--mdo-font-sans);
      font-size: var(--mdo-text-sm);
      outline: none;
    }
    .mdo-input:focus,
    .mdo-select:focus {
      border-color: var(--vscode-focusBorder, var(--mdo-primary));
    }

    /* Option A: Single-row compact IDE top panel (36px; preserves 40px rhythm compat) */
    #mdo-top-panel {
      position: sticky;
      top: 0;
      z-index: var(--mdo-z-header);
      width: 100%;
      box-sizing: border-box;
      height: 40px;
      padding: 0 12px;
      display: flex;
      flex-wrap: nowrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      background: var(--vscode-editorGroupHeader-tabsBackground, var(--mdo-surface));
      border-bottom: 1px solid var(--vscode-panel-border, var(--mdo-border));
      font-family: var(--mdo-font-sans);
      font-size: var(--mdo-text-sm);
      line-height: 1.4;
      user-select: none;
    }
    #mdo-top-panel .mdo-panel-tabs {
      display: flex;
      align-items: stretch;
      height: 100%;
      gap: 16px;
      flex-shrink: 0;
    }
    #mdo-top-panel .tab-btn {
      height: 100%;
      padding: 0 2px;
      margin: 0;
      border: none;
      border-bottom: 2px solid transparent;
      border-radius: 0;
      background: transparent;
      color: var(--vscode-panelTitle-inactiveForeground, var(--mdo-muted-fg));
      font-family: inherit;
      font-size: var(--mdo-text-sm);
      font-weight: 500;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      white-space: nowrap;
      transition: color 0.12s, border-color 0.12s;
    }
    #mdo-top-panel .tab-btn:hover {
      color: var(--vscode-panelTitle-activeForeground, var(--mdo-fg));
    }
    #mdo-top-panel .tab-btn.tab-btn-active {
      color: var(--vscode-panelTitle-activeForeground, var(--mdo-fg));
      border-bottom-color: var(--vscode-panelTitle-activeBorder, var(--mdo-primary));
      font-weight: 600;
    }
    #mdo-top-panel .mdo-toolbar-center {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      min-width: 0;
      flex: 1 1 auto;
    }
    #mdo-top-panel .mdo-toolbar-actions {
      display: flex;
      align-items: center;
      gap: 2px;
      flex-shrink: 0;
    }
    #mdo-top-panel .mdo-toolbar-sep {
      width: 1px;
      height: 16px;
      background: var(--vscode-panel-border, var(--mdo-border-strong));
      margin: 0 4px;
      opacity: 0.85;
    }
    #mdo-top-panel .mdo-toolbar-svg {
      width: 14px;
      height: 14px;
      flex-shrink: 0;
    }
    #mdo-top-panel .mdo-icon-btn {
      position: relative;
      width: 28px;
      height: 28px;
      padding: 0;
      border-radius: 6px;
      border: 1px solid transparent;
      background: transparent;
      color: var(--vscode-descriptionForeground, var(--mdo-muted-fg));
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      transition: background-color 0.12s, color 0.12s, opacity 0.12s;
    }
    #mdo-top-panel .mdo-icon-btn:hover:not(:disabled) {
      background: var(--vscode-toolbar-hoverBackground, var(--mdo-hover));
      color: var(--vscode-foreground, var(--mdo-fg));
    }
    #mdo-top-panel .mdo-icon-btn.mdo-toolbar-btn-active {
      background: color-mix(in srgb, var(--primary) 15%, transparent);
      color: var(--primary);
      border-color: color-mix(in srgb, var(--primary) 30%, transparent);
    }
    #mdo-top-panel .mdo-icon-btn:disabled,
    #mdo-top-panel .mdo-icon-btn.mdo-icon-btn-disabled {
      opacity: 0.4;
      cursor: default;
    }
    #mdo-top-panel .mdo-icon-badge {
      position: absolute;
      top: 1px;
      right: 1px;
      min-width: 14px;
      height: 14px;
      padding: 0 3px;
      border-radius: var(--mdo-radius-pill);
      background: var(--primary);
      color: var(--primary-foreground, #ffffff);
      font-size: 9.5px;
      font-weight: 600;
      line-height: 14px;
      text-align: center;
      pointer-events: none;
    }
    .mdo-toolbar-btn {
      height: 24px;
      padding: 0 8px;
      border-radius: var(--mdo-radius-xs);
      border: 1px solid transparent;
      background: transparent;
      color: inherit;
      font-family: var(--mdo-font-sans);
      font-size: 11.5px;
      font-weight: 500;
      line-height: 1;
      display: inline-flex;
      align-items: center;
      gap: 4px;
      cursor: pointer;
    }
    .mdo-toolbar-btn:hover {
      background: var(--vscode-toolbar-hoverBackground, var(--mdo-hover));
    }
    #mdo-top-panel .mdo-file-pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      max-width: 100%;
      padding: 3px 10px;
      border-radius: 6px;
      border: 1px solid var(--vscode-dropdown-border, var(--mdo-border-strong));
      background: var(--vscode-dropdown-background, var(--mdo-sunken));
      color: var(--vscode-dropdown-foreground, var(--mdo-fg));
      font-family: var(--mdo-font-mono);
      font-size: 11.5px;
      line-height: 1.35;
      cursor: pointer;
      transition: border-color 0.12s, background-color 0.12s;
    }
    #mdo-top-panel .mdo-file-pill:hover {
      border-color: var(--vscode-focusBorder, var(--mdo-primary));
      background: var(--vscode-toolbar-hoverBackground, var(--mdo-hover));
    }
    #mdo-top-panel .mdo-file-pill-label {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    #mdo-top-panel .mdo-example-select {
      max-width: 300px;
      min-width: 140px;
      padding: 3px 26px 3px 10px;
      border-radius: 6px;
      border: 1px solid var(--vscode-dropdown-border, var(--mdo-border-strong));
      background-color: var(--vscode-dropdown-background, var(--mdo-sunken));
      color: var(--vscode-dropdown-foreground, var(--mdo-fg));
      font-family: var(--mdo-font-sans);
      font-size: 12px;
      font-weight: 500;
      line-height: 1.35;
      cursor: pointer;
      text-overflow: ellipsis;
      transition: border-color 0.12s, background-color 0.12s;
    }
    #mdo-top-panel .mdo-example-select:hover {
      border-color: var(--vscode-focusBorder, var(--mdo-primary));
      background-color: var(--vscode-toolbar-hoverBackground, var(--mdo-hover));
    }
    #mdo-top-panel .mdo-example-select option {
      background-color: var(--vscode-menu-background, var(--mdo-popover));
      color: var(--vscode-menu-foreground, var(--mdo-fg));
    }
    #mdo-top-panel .mdo-repo-link {
      text-decoration: none;
      color: var(--vscode-icon-foreground, var(--mdo-muted));
    }
    #mdo-top-panel .mdo-repo-link:hover {
      color: var(--vscode-foreground, var(--mdo-fg));
    }
    #mdo-top-panel #maturity-badge {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 2px 8px;
      border-radius: 9999px;
      font-family: var(--mdo-font-mono);
      font-size: 11px;
      font-variant-numeric: tabular-nums;
      line-height: 1.3;
      white-space: nowrap;
      flex-shrink: 0;
      background: color-mix(in srgb, var(--foreground) 18%, transparent);
      color: var(--foreground);
      border: 1px solid transparent;
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.06);
    }
    #mdo-top-panel .mdo-lock-icon {
      width: 11px;
      height: 11px;
      flex-shrink: 0;
    }
    #mdo-top-panel #maturity-badge.mdo-maturity-complete .mdo-lock-icon {
      color: var(--mdo-success);
    }

    /* Docked comments drawer directly below the top panel */
    #comments-panel {
      width: 100%;
      box-sizing: border-box;
      padding: 10px 26px 12px 26px;
      background: var(--vscode-editorWidget-background, var(--mdo-surface));
      border-bottom: 1px solid var(--vscode-panel-border, var(--mdo-border));
      font-family: var(--mdo-font-sans);
      font-size: var(--mdo-text-sm);
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .mdo-comments-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding-bottom: 6px;
      border-bottom: 1px solid var(--mdo-border);
    }
    .mdo-comments-title {
      font-weight: 600;
      color: var(--mdo-fg);
    }
    .mdo-comments-meta {
      color: var(--mdo-muted-fg);
      font-size: var(--mdo-text-xs);
    }
    .mdo-comments-meta code {
      font-family: var(--mdo-font-mono);
      color: var(--mdo-code-fg);
    }
    #comments-list {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .mdo-comments-empty {
      color: var(--mdo-muted-fg);
      font-size: var(--mdo-text-sm);
    }
    .mdo-comment-card {
      border-radius: 6px;
      border: 1px solid var(--mdo-border);
      background: var(--mdo-bg);
      padding: 8px 12px;
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 12px;
    }
    .mdo-comment-body {
      min-width: 0;
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .mdo-comment-meta-row {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
    }
    .mdo-comment-target-badge {
      padding: 1px 6px;
      border-radius: var(--mdo-radius-xs);
      background: var(--mdo-sunken);
      border: 1px solid var(--mdo-border);
      font-family: var(--mdo-font-mono);
      font-size: var(--mdo-text-xs);
      color: var(--mdo-fg-secondary);
    }
    .mdo-comment-resolved-tag {
      color: var(--mdo-success);
      font-size: var(--mdo-text-xs);
      font-weight: 500;
    }
    .mdo-comment-text {
      color: var(--mdo-fg);
      overflow-wrap: anywhere;
    }
    .mdo-comment-actions {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-shrink: 0;
    }
    .mdo-comment-form {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
      padding-top: 6px;
      border-top: 1px solid var(--mdo-border);
    }
    .mdo-comment-input {
      flex: 1 1 200px;
      min-width: 180px;
    }

    /* Shared Error Alert Banner (#viewer-file-error & #source-validation-error) */
    .mdo-banner-error,
    #viewer-file-error,
    #source-validation-error {
      border-radius: 6px;
      border: 1px solid color-mix(in srgb, var(--error) 45%, var(--mdo-border));
      background: var(--vscode-inputValidation-errorBackground, color-mix(in srgb, var(--error) 10%, var(--mdo-card)));
      padding: 8px 12px;
      font-family: var(--mdo-font-sans);
      font-size: var(--mdo-text-sm);
      line-height: 1.4;
      color: var(--vscode-errorForeground, var(--error));
    }
    #viewer-file-error {
      margin: 12px 26px 0 26px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }
    .mdo-banner-msg {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
      overflow-wrap: anywhere;
    }

    /* Native Markdown Preview document shell & typography (matches markdown.css) */
    #mdo-document-shell {
      width: 100%;
      max-width: none;
      box-sizing: border-box;
      padding: 1em 26px 32px 26px;
      font-family: var(--mdo-font-prose);
      font-size: var(--mdo-text-base);
      line-height: var(--markdown-line-height, 1.6);
      word-wrap: break-word;
    }
    #pane-interactive {
      padding: 0;
      margin: 0;
    }
    #pane-interactive h1,
    #pane-interactive h2,
    #pane-interactive h3,
    #pane-interactive h4,
    #pane-interactive h5,
    #pane-interactive h6 {
      font-weight: 600;
      margin-top: 24px;
      margin-bottom: 16px;
      line-height: 1.25;
    }
    #pane-interactive h1 {
      font-size: 2em;
      margin-top: 0;
      padding-bottom: 0.3em;
      border-bottom: 1px solid var(--mdo-md-rule-border);
    }
    #pane-interactive h2 {
      font-size: 1.5em;
      padding-bottom: 0.3em;
      border-bottom: 1px solid var(--mdo-md-rule-border);
    }
    #pane-interactive h3 { font-size: 1.25em; }
    #pane-interactive h4 { font-size: 1em; }
    #pane-interactive h5 { font-size: 0.875em; }
    #pane-interactive h6 { font-size: 0.85em; }
    #pane-interactive p {
      margin-top: 0;
      margin-bottom: 16px;
    }
    #pane-interactive img {
      max-width: 100%;
      height: auto;
      border-radius: 6px;
    }
    #pane-interactive img[data-mdo-image-loading="true"] {
      opacity: 0.4;
    }
    #pane-interactive ul,
    #pane-interactive ol {
      margin-top: 0;
      margin-bottom: 0.7em;
      padding-inline-start: 2em;
    }
    #pane-interactive ul { list-style-type: disc; }
    #pane-interactive ol { list-style-type: decimal; }
    #pane-interactive ul ul,
    #pane-interactive ol ul {
      list-style-type: circle;
    }
    #pane-interactive ul ul:first-child,
    #pane-interactive ul ol:first-child,
    #pane-interactive ol ul:first-child,
    #pane-interactive ol ol:first-child {
      margin-bottom: 0;
    }
    #pane-interactive li p {
      margin-bottom: 0.7em;
    }
    #pane-interactive a {
      color: var(--vscode-textLink-foreground, var(--mdo-link));
      text-decoration: none;
    }
    #pane-interactive a:hover {
      color: var(--vscode-textLink-activeForeground, var(--mdo-link));
      text-decoration: underline;
    }
    #pane-interactive hr {
      border: 0;
      height: 1px;
      border-bottom: 1px solid var(--mdo-md-rule-border);
      margin: 16px 0;
    }
    #pane-interactive blockquote {
      margin: 0 0 16px 0;
      padding: 0 16px 0 10px;
      border-left: 4px solid var(--vscode-textBlockQuote-border, color-mix(in srgb, var(--mdo-primary) 50%, transparent));
      background: var(--vscode-textBlockQuote-background, var(--mdo-sunken));
      border-radius: 2px;
      color: inherit;
    }
    #pane-interactive blockquote > :last-child {
      margin-bottom: 0;
    }
    #pane-interactive code {
      font-family: var(--mdo-font-mono);
      font-size: 0.92em;
      line-height: 1.357em;
      color: var(--vscode-textPreformat-foreground, var(--mdo-code-fg));
      background-color: var(--vscode-textPreformat-background, var(--mdo-code-bg));
      padding: 1px 4px;
      border-radius: var(--mdo-radius-xs);
      border: none;
    }
    #pane-interactive pre {
      background-color: var(--vscode-textCodeBlock-background, var(--mdo-sunken));
      border: 1px solid var(--vscode-widget-border, var(--mdo-border));
      padding: 14px 16px;
      border-radius: 6px;
      overflow: auto;
      margin-top: 0;
      margin-bottom: 16px;
    }
    #pane-interactive pre code {
      display: inline-block;
      padding: 0;
      font-size: 13px;
      background: none;
      border: none;
      border-radius: 0;
      color: var(--vscode-editor-foreground, var(--mdo-fg));
      tab-size: 4;
    }
    #pane-interactive table {
      border-collapse: collapse;
      margin-bottom: 0.7em;
      width: auto;
    }
    #pane-interactive th {
      text-align: left;
      border-bottom: 1px solid var(--mdo-md-th-border);
      padding: 5px 10px;
      font-weight: 600;
    }
    #pane-interactive td {
      padding: 5px 10px;
    }
    #pane-interactive table > tbody > tr + tr > td {
      border-top: 1px solid var(--mdo-md-rule-border);
    }

    /* Secondary preview / raw source tabs inside #mdo-document-shell */
    #pane-markdown .mdo-subpane-bar,
    #pane-source .mdo-subpane-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding-bottom: 8px;
      margin-bottom: 12px;
      border-bottom: 1px solid var(--mdo-md-rule-border);
      font-family: var(--mdo-font-sans);
      font-size: var(--mdo-text-sm);
    }
    .mdo-subpane-label {
      color: var(--mdo-muted-fg);
    }
    .mdo-subpane-label code {
      font-family: var(--mdo-font-mono);
      color: var(--mdo-code-fg);
    }
    .mdo-subpane-actions {
      display: flex;
      align-items: center;
      gap: 6px;
    }
    #pane-markdown pre,
    #pane-source pre,
    #pane-source textarea#source-editor {
      font-family: var(--mdo-font-mono);
      font-size: 13px;
      line-height: 1.5;
      white-space: pre-wrap;
      background-color: var(--vscode-textCodeBlock-background, var(--mdo-sunken));
      border: 1px solid var(--vscode-widget-border, var(--mdo-border-strong));
      border-radius: 6px;
      padding: 14px 16px;
      overflow-x: auto;
      color: var(--vscode-editor-foreground, var(--mdo-fg));
      margin: 0;
    }
    #pane-source textarea#source-editor {
      display: block;
      width: 100%;
      min-height: calc(100vh - 180px);
      resize: vertical;
      outline: none;
      tab-size: 2;
      box-sizing: border-box;
    }
    #pane-source textarea#source-editor.hidden {
      display: none;
    }
    #pane-source textarea#source-editor:focus {
      border-color: var(--vscode-focusBorder, var(--mdo-primary));
    }
    #pane-source textarea#source-editor[aria-invalid="true"] {
      border-color: var(--vscode-inputValidation-errorBorder, var(--error));
    }
    #source-validation-error {
      margin-bottom: 10px;
      white-space: pre-wrap;
      word-break: break-word;
    }
    #source-validation-error.hidden {
      display: none;
    }

    /* In-webview find bar for Compiled .md and .mdo/.opt.md views */
    #mdo-find-bar {
      position: fixed;
      top: 48px;
      right: 16px;
      z-index: var(--mdo-z-dropdown);
      display: flex;
      align-items: center;
      gap: 4px;
      padding: 5px 8px;
      border-radius: var(--mdo-radius-md);
      background: var(--vscode-editorWidget-background, var(--mdo-popover));
      border: 1px solid var(--vscode-widget-border, var(--mdo-border-strong));
      box-shadow: var(--mdo-shadow-overlay);
      font-family: var(--mdo-font-sans);
    }
    #mdo-find-bar.hidden {
      display: none;
    }
    .mdo-find-input {
      width: 180px;
      padding: 3px 7px;
      font-size: var(--mdo-text-sm);
      border-radius: var(--mdo-radius-xs);
      border: 1px solid var(--vscode-input-border, var(--mdo-border-strong));
      background: var(--vscode-input-background, var(--mdo-sunken));
      color: var(--vscode-input-foreground, var(--mdo-fg));
      outline: none;
    }
    .mdo-find-input:focus {
      border-color: var(--vscode-focusBorder, var(--mdo-primary));
    }
    .mdo-find-count {
      min-width: 56px;
      text-align: center;
      font-size: var(--mdo-text-xs);
      color: var(--mdo-muted-fg);
      font-variant-numeric: tabular-nums;
      user-select: none;
    }
    .mdo-find-count.mdo-find-no-results {
      color: var(--mdo-error);
    }
    .mdo-find-btn {
      width: 24px;
      height: 24px;
      padding: 0;
      font-size: var(--mdo-text-sm);
      line-height: 1;
      border-radius: var(--mdo-radius-xs);
      border: 1px solid transparent;
      background: transparent;
      color: var(--mdo-fg);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
    }
    .mdo-find-btn:hover {
      background: var(--vscode-toolbar-hoverBackground, var(--mdo-hover));
    }
    .mdo-find-btn-active {
      background: color-mix(in srgb, var(--primary) 18%, transparent);
      border-color: color-mix(in srgb, var(--primary) 45%, transparent);
      color: var(--primary);
      font-weight: 600;
    }
    mark.mdo-find-match {
      background: var(--vscode-editor-findMatchHighlightBackground, color-mix(in srgb, var(--warning) 28%, transparent));
      color: inherit;
      border-radius: 2px;
      padding: 0;
    }
    mark.mdo-find-match-active {
      background: var(--vscode-editor-findMatchBackground, color-mix(in srgb, var(--warning) 52%, transparent));
      outline: 1px solid var(--vscode-editor-findMatchBorder, var(--warning));
    }

    /* Interactive MDO pills, choice chips, and reactive bounds */
    .mdo-pill-open {
      background: color-mix(in srgb, var(--success) 36%, transparent);
      color: var(--foreground);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.08);
    }
    .mdo-pill-open:hover {
      background: color-mix(in srgb, var(--success) 44%, transparent);
    }
    .mdo-pill-implied {
      background: color-mix(in srgb, var(--success) 36%, transparent);
      color: var(--foreground);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.08);
    }
    .mdo-pill-implied:hover {
      background: color-mix(in srgb, var(--success) 44%, transparent);
    }
    .mdo-pill-undecided {
      background: color-mix(in srgb, var(--warning) 36%, transparent);
      color: var(--foreground);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.08);
    }
    .mdo-pill-undecided:hover {
      background: color-mix(in srgb, var(--warning) 44%, transparent);
    }
    .mdo-pill-locked {
      background: color-mix(in srgb, var(--foreground) 18%, transparent);
      color: var(--foreground);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.06);
    }
    .mdo-pill-locked:hover {
      background: color-mix(in srgb, var(--foreground) 24%, transparent);
    }
    .mdo-pill-conflict {
      background: color-mix(in srgb, var(--error) 38%, transparent);
      color: var(--foreground);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.08);
    }
    .mdo-pill-conflict:hover {
      background: color-mix(in srgb, var(--error) 46%, transparent);
    }
    /* High Contrast accessibility borders */
    :root[data-contrast="high"] .mdo-pill-open,
    :root[data-contrast="high"] .mdo-pill-implied,
    body.vscode-high-contrast .mdo-pill-open,
    body.vscode-high-contrast .mdo-pill-implied,
    body.vscode-high-contrast-light .mdo-pill-open,
    body.vscode-high-contrast-light .mdo-pill-implied {
      border-color: var(--success);
    }
    :root[data-contrast="high"] .mdo-pill-undecided,
    body.vscode-high-contrast .mdo-pill-undecided,
    body.vscode-high-contrast-light .mdo-pill-undecided {
      border-color: var(--warning);
    }
    :root[data-contrast="high"] .mdo-pill-locked,
    body.vscode-high-contrast .mdo-pill-locked,
    body.vscode-high-contrast-light .mdo-pill-locked {
      border-color: var(--mdo-border-strong);
    }
    :root[data-contrast="high"] .mdo-pill-conflict,
    body.vscode-high-contrast .mdo-pill-conflict,
    body.vscode-high-contrast-light .mdo-pill-conflict {
      border-color: var(--error);
    }
    .mdo-pill-active-trigger { position: relative; z-index: 45; }
    .mdo-decision-pill:hover,
    .mdo-decision-pill:focus-visible,
    .mdo-decision-pill.mdo-decision-hover-target,
    .mdo-numeric-pill:has(.mdo-decision-hover-target) {
      position: relative;
      z-index: 2;
      outline: none;
      box-shadow: 0 0 0 1px var(--primary);
    }
    .mdo-decision-pill.mdo-pill-undecided.mdo-decision-hover-target,
    .mdo-decision-pill.mdo-decision-hover-preview {
      background: color-mix(in srgb, var(--warning) 38%, transparent);
      box-shadow: 0 0 0 1px color-mix(in srgb, var(--warning) 75%, transparent);
    }
    .mdo-decision-pill.mdo-decision-hover-preview.mdo-decision-hover-preview-true,
    .mdo-decision-pill.mdo-decision-hover-preview.mdo-decision-hover-preview-true .mdo-pill-title {
      text-decoration: none;
    }
    .mdo-decision-pill.mdo-decision-hover-preview.mdo-decision-hover-preview-false,
    .mdo-decision-pill.mdo-decision-hover-preview.mdo-decision-hover-preview-false .mdo-pill-title {
      text-decoration: line-through;
    }
    .mdo-decision-pill {
      display: inline-flex;
      align-items: center;
      gap: 0.35rem;
      font-family: var(--vscode-font-family, inherit);
      font-size: 0.88em;
      line-height: 1.35;
      padding: 1px 7px;
      margin: 0 2px;
      border: 1px solid transparent;
      border-radius: 5px;
      font-weight: 500;
      color: var(--foreground);
      cursor: pointer;
      transition: background 120ms ease, box-shadow 120ms ease;
      vertical-align: baseline;
    }
    .mdo-decision-boolean {
      display: inline-flex;
      align-items: baseline;
      vertical-align: baseline;
    }
    .mdo-pill-boolean-false,
    .mdo-pill-implied.mdo-boolean-false {
      background: color-mix(in srgb, var(--foreground) 5%, transparent);
      color: var(--muted-foreground);
      text-decoration: line-through;
      box-shadow: none;
    }
    .mdo-pill-boolean-false:hover,
    .mdo-pill-implied.mdo-boolean-false:hover {
      background: color-mix(in srgb, var(--foreground) 9%, transparent);
    }
    .mdo-boolean-false .mdo-pill-title {
      text-decoration: line-through;
    }
    .mdo-implied-icon {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
      color: var(--success);
      line-height: 1;
    }
    .mdo-boolean-false .mdo-implied-icon {
      color: var(--muted-foreground);
    }
    .mdo-conflict-icon {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
      color: var(--error);
      font-weight: 800;
      line-height: 1;
    }
    .mdo-decision-pill .mdo-lock-icon {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
      opacity: 0.65;
      line-height: 1;
    }
    .mdo-boolean-menu-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-size: 0.75em;
      line-height: 1.35;
      padding: 2px 3px;
      margin-left: -1px;
      margin-right: 2px;
      border-radius: 5px;
      border: none;
      background: transparent;
      color: var(--muted-foreground);
      cursor: pointer;
      vertical-align: baseline;
    }
    .mdo-boolean-menu-btn svg {
      width: 11px;
      height: 11px;
    }
    .mdo-boolean-menu-btn:hover {
      background: var(--mdo-hover);
      color: var(--foreground);
    }
    .mdo-decision-numeric {
      display: inline-flex;
      align-items: baseline;
      vertical-align: baseline;
    }
    .mdo-numeric-pill {
      padding: 0;
      gap: 0;
      overflow: hidden;
      cursor: default;
    }
    .mdo-numeric-trigger {
      display: inline-flex;
      align-items: center;
      gap: 0.25rem;
      padding: 1px 7px;
      border: none;
      background: transparent;
      color: inherit;
      font: inherit;
      cursor: pointer;
    }
    .mdo-numeric-trigger:hover {
      background: color-mix(in srgb, var(--foreground) 8%, transparent);
    }
    .mdo-numeric-value {
      font-family: var(--mdo-font-mono);
      font-variant-numeric: tabular-nums;
    }
    .mdo-stepper-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      padding: 2px 5px;
      border: none;
      background: transparent;
      color: inherit;
      font-family: var(--mdo-font-mono);
      font-size: 0.92em;
      font-weight: 700;
      line-height: 1.35;
      cursor: pointer;
      user-select: none;
    }
    .mdo-stepper-btn svg {
      width: 10px;
      height: 10px;
    }
    .mdo-stepper-btn:hover:not(:disabled) {
      background: color-mix(in srgb, var(--foreground) 12%, transparent);
    }
    .mdo-stepper-btn:disabled {
      opacity: 0.38;
      cursor: not-allowed;
    }
    .mdo-numeric-slider-wrap {
      position: relative;
      display: flex;
      align-items: center;
      height: 22px;
    }
    .mdo-numeric-slider-track {
      position: absolute;
      left: 0;
      right: 0;
      height: 6px;
      border-radius: 999px;
      background: color-mix(in srgb, var(--foreground) 14%, transparent);
      overflow: hidden;
      pointer-events: none;
    }
    .mdo-numeric-slider-feasible {
      position: absolute;
      top: 0;
      bottom: 0;
      border-radius: 999px;
      background: color-mix(in srgb, var(--success) 55%, transparent);
      pointer-events: none;
    }
    .mdo-numeric-slider-marker {
      position: absolute;
      top: 50%;
      width: 5px;
      height: 5px;
      border-radius: 999px;
      transform: translate(-50%, -50%);
      background: var(--primary);
      box-shadow: 0 0 0 1px var(--card);
      pointer-events: none;
    }
    .mdo-numeric-slider-marker-infeasible {
      background: var(--mdo-muted-fg);
      opacity: 0.5;
    }
    .mdo-numeric-slider {
      position: relative;
      z-index: 1;
      width: 100%;
      height: 22px;
      margin: 0;
      background: transparent;
      -webkit-appearance: none;
      appearance: none;
      cursor: pointer;
    }
    .mdo-numeric-slider:focus {
      outline: none;
    }
    .mdo-numeric-slider::-webkit-slider-runnable-track {
      height: 6px;
      background: transparent;
      border-radius: 999px;
    }
    .mdo-numeric-slider::-webkit-slider-thumb {
      -webkit-appearance: none;
      appearance: none;
      width: 14px;
      height: 14px;
      margin-top: -4px;
      border-radius: 999px;
      background: var(--foreground);
      border: 2px solid var(--mdo-popover);
      box-shadow: 0 1px 3px rgba(0, 0, 0, 0.3);
      transition: transform 0.1s ease;
    }
    .mdo-numeric-slider:hover:not(:disabled)::-webkit-slider-thumb,
    .mdo-numeric-slider:focus-visible::-webkit-slider-thumb {
      transform: scale(1.12);
    }
    .mdo-numeric-slider::-moz-range-track {
      height: 6px;
      background: transparent;
      border-radius: 999px;
    }
    .mdo-numeric-slider::-moz-range-thumb {
      width: 14px;
      height: 14px;
      border-radius: 999px;
      background: var(--foreground);
      border: 2px solid var(--mdo-popover);
      box-shadow: 0 1px 3px rgba(0, 0, 0, 0.3);
    }
    .mdo-numeric-slider:disabled {
      opacity: 0.45;
      cursor: not-allowed;
    }
    .mdo-numeric-feasible-label {
      font-family: var(--mdo-font-mono);
      font-variant-numeric: tabular-nums;
      font-size: var(--mdo-text-xs);
      color: color-mix(in srgb, var(--success) 72%, var(--foreground));
    }
    .mdo-numeric-chip-grid {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }
    .mdo-numeric-presets {
      display: flex;
      flex-direction: column;
      gap: 4px;
      padding-top: 2px;
    }
    .mdo-numeric-chip {
      padding: 4px 10px;
      border-radius: 6px;
      border: 1px solid var(--mdo-border);
      background: var(--mdo-hover);
      color: var(--foreground);
      font-family: var(--mdo-font-mono);
      font-variant-numeric: tabular-nums;
      font-size: 11.5px;
      line-height: 1.35;
      display: inline-flex;
      align-items: center;
      gap: 4px;
      cursor: pointer;
    }
    .mdo-numeric-chip:hover:not([data-disabled-opt="true"]) {
      background: color-mix(in srgb, var(--foreground) 14%, transparent);
    }
    .mdo-numeric-chip-infeasible {
      opacity: 0.45;
    }
    .mdo-numeric-chip.mdo-option-selected {
      background: color-mix(in srgb, var(--success) 20%, var(--card));
      border-color: color-mix(in srgb, var(--success) 45%, transparent);
      color: var(--foreground);
      font-weight: 600;
    }
    .mdo-numeric-chip.mdo-option-implied {
      background: color-mix(in srgb, var(--success) 16%, var(--card));
      border-left: none;
      box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--success) 55%, transparent);
      font-weight: 600;
    }
    .mdo-materialized-permutation {
      display: flex;
      flex-direction: column;
      align-items: flex-start;
      gap: 2px;
      text-align: left;
      margin: 8px 0;
    }
    .mdo-perm-mat-line {
      display: block;
      font-weight: 500;
    }
    .mdo-decision-permutation {
      display: block;
      margin: 10px 0;
    }
    .mdo-perm-card {
      position: relative;
      display: flex;
      flex-direction: column;
      width: fit-content;
      min-width: 280px;
      max-width: 100%;
      padding: 0 30px 0 12px;
      border-left: 2px solid var(--mdo-border-strong);
      background: transparent;
      font-family: var(--mdo-font-prose);
      font-size: inherit;
      transition: border-color 140ms ease;
    }
    .mdo-perm-card-undecided {
      border-left-color: var(--warning);
    }
    .mdo-perm-card-selected,
    .mdo-perm-card-implied {
      border-left-color: var(--success);
    }
    .mdo-perm-card-locked {
      border-left-color: var(--mdo-border-strong);
    }
    .mdo-perm-card-conflict {
      border-left-color: var(--error);
    }
    .mdo-perm-header {
      position: absolute;
      top: 3px;
      right: 0;
      z-index: 2;
      display: flex;
      align-items: center;
      justify-content: flex-end;
      gap: 6px;
      font-family: var(--mdo-font-sans);
    }
    .mdo-perm-card-conflict .mdo-perm-header,
    .mdo-perm-card-cyclic .mdo-perm-header {
      position: relative;
      top: 0;
      justify-content: space-between;
      margin-bottom: 4px;
      margin-right: -30px;
    }
    .mdo-perm-header-left {
      display: none;
      align-items: center;
      gap: 5px;
      min-width: 0;
    }
    .mdo-perm-card-conflict .mdo-perm-header-left,
    .mdo-perm-card-cyclic .mdo-perm-header-left {
      display: inline-flex;
    }
    .mdo-perm-card-cyclic:not(.mdo-perm-card-conflict) .mdo-perm-header-left > :not(.mdo-perm-cyclic-badge) {
      display: none;
    }
    .mdo-perm-cyclic-badge {
      display: inline-flex;
      align-items: center;
      gap: 3px;
      padding: 1px 6px;
      border-radius: 999px;
      font-family: var(--mdo-font-sans);
      font-size: 11px;
      font-weight: 500;
      line-height: 1.35;
      color: var(--mdo-muted-fg);
      background: var(--mdo-surface-subtle, rgba(127, 127, 127, 0.12));
      white-space: nowrap;
    }
    .mdo-perm-status-badge {
      font-size: var(--mdo-text-xs);
      color: var(--mdo-muted-fg);
    }
    .mdo-perm-card-conflict .mdo-perm-status-badge {
      color: var(--error);
      font-weight: 500;
    }
    .mdo-perm-header-right {
      display: inline-flex;
      align-items: center;
      gap: 4px;
    }
    .mdo-perm-confirm-btn {
      position: absolute;
      top: 0;
      right: 26px;
      height: 20px;
      padding: 0 7px;
      font-size: var(--mdo-text-xs);
      opacity: 0;
      pointer-events: none;
      transition: opacity 140ms ease;
    }
    .mdo-perm-card:hover .mdo-perm-confirm-btn,
    .mdo-perm-card:focus-within .mdo-perm-confirm-btn {
      opacity: 1;
      pointer-events: auto;
    }
    .mdo-perm-menu-btn {
      width: 22px;
      height: 20px;
      font-size: 13px;
      line-height: 1;
      color: var(--mdo-muted-fg);
      border-radius: var(--mdo-radius-xs);
    }
    .mdo-perm-menu-btn:hover {
      color: var(--mdo-fg);
      background: var(--mdo-hover);
    }
    .mdo-perm-list {
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .mdo-perm-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 3px 6px;
      border-radius: var(--mdo-radius-sm);
      border: 1px solid transparent;
      background: transparent;
      transition: border-color 120ms ease, background-color 120ms ease;
    }
    .mdo-perm-row[draggable="true"] {
      cursor: grab;
    }
    .mdo-perm-row[draggable="true"]:active {
      cursor: grabbing;
    }
    .mdo-perm-row[draggable="false"],
    .mdo-perm-row-pinned {
      cursor: default;
    }
    .mdo-perm-row:hover {
      background: var(--mdo-hover);
    }
    .mdo-perm-row-pinned {
      background: color-mix(in srgb, var(--success) 7%, transparent);
    }
    .mdo-perm-pin-icon {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      color: var(--mdo-muted-fg);
      opacity: 0.8;
      user-select: none;
      align-self: center;
      flex-shrink: 0;
    }
    .mdo-perm-row-conflict {
      background: color-mix(in srgb, var(--error) 10%, transparent);
    }
    .mdo-perm-list-dragging .mdo-perm-row {
      border-color: var(--mdo-border-strong);
      background: var(--mdo-card);
    }
    .mdo-perm-list-dragging .mdo-perm-row-dragging {
      border-style: dashed;
      border-color: var(--mdo-primary);
      background: color-mix(in srgb, var(--primary) 12%, var(--mdo-card));
    }
    .mdo-perm-list-dragging .mdo-perm-move-group {
      opacity: 0 !important;
      pointer-events: none;
    }
    .mdo-perm-row-left {
      display: flex;
      align-items: baseline;
      gap: 6px;
      min-width: 0;
      flex: 1 1 auto;
    }
    .mdo-perm-grip {
      display: inline-flex;
      align-items: center;
      color: var(--mdo-muted-fg);
      font-size: 11px;
      line-height: 1;
      opacity: 0;
      user-select: none;
      align-self: center;
      flex-shrink: 0;
      transition: opacity 120ms ease;
    }
    .mdo-perm-row:hover .mdo-perm-grip,
    .mdo-perm-row:focus-within .mdo-perm-grip,
    .mdo-perm-list-dragging .mdo-perm-grip {
      opacity: 0.7;
    }
    .mdo-perm-index {
      font-variant-numeric: tabular-nums;
      color: var(--mdo-muted-fg);
      min-width: 18px;
      flex-shrink: 0;
    }
    .mdo-perm-item-label {
      color: var(--mdo-fg);
    }
    .mdo-perm-row-right {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      flex-shrink: 0;
      font-family: var(--mdo-font-sans);
    }
    .mdo-perm-pin-badge,
    .mdo-perm-bounds-badge {
      display: inline-flex;
      align-items: center;
      gap: 3px;
      font-family: var(--mdo-font-mono);
      font-variant-numeric: tabular-nums;
      font-size: 10.5px;
      padding: 1px 5px;
      border-radius: var(--mdo-radius-xs);
      background: color-mix(in srgb, var(--success) 16%, transparent);
      color: color-mix(in srgb, var(--success) 75%, var(--mdo-fg));
    }
    .mdo-perm-move-group {
      display: inline-flex;
      align-items: center;
      gap: 2px;
      opacity: 0;
      transition: opacity 120ms ease;
    }
    .mdo-perm-row:hover .mdo-perm-move-group,
    .mdo-perm-row:focus-within .mdo-perm-move-group {
      opacity: 1;
    }
    .mdo-perm-move-btn {
      padding: 3px 4px;
      border-radius: var(--mdo-radius-xs);
    }
    .mdo-perm-popover-presets {
      display: flex;
      flex-direction: column;
      gap: 3px;
    }
    .mdo-perm-popover-preset-row {
      width: 100%;
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 8px;
      padding: 6px 7px;
      border-radius: var(--mdo-radius-xs);
      border: 1px solid transparent;
      background: transparent;
      color: var(--mdo-fg);
      font-size: var(--mdo-text-xs);
      line-height: 1.4;
      text-align: left;
      cursor: pointer;
    }
    .mdo-perm-popover-preset-seq {
      min-width: 0;
      white-space: normal;
      overflow-wrap: break-word;
    }
    .mdo-perm-popover-preset-row:hover {
      background: var(--mdo-hover);
    }
    .mdo-perm-popover-preset-active {
      background: color-mix(in srgb, var(--success) 16%, var(--mdo-card));
      border-color: color-mix(in srgb, var(--success) 42%, transparent);
      font-weight: 600;
    }

    /* Mode B: Reorderable Markdown Body Blocks (<Permutation> / <Item>, Option A) */
    mdo-permutation.mdo-permutation {
      display: block;
      margin: 12px 0;
    }
    .mdo-perm-block-item {
      position: relative;
      display: block;
      margin: 6px 0;
      padding: 6px 10px 6px 12px;
      border-top: 1px solid transparent;
      border-right: 1px solid transparent;
      border-bottom: 1px solid transparent;
      border-left: 2px solid var(--mdo-border-strong);
      border-radius: 0 var(--mdo-radius-sm) var(--mdo-radius-sm) 0;
      background: transparent;
      transition: border-color 120ms ease, background-color 120ms ease;
    }
    .mdo-perm-block-item-undecided {
      border-left-color: var(--warning);
    }
    .mdo-perm-block-item-selected,
    .mdo-perm-block-item-implied {
      border-left-color: var(--success);
    }
    .mdo-perm-block-item-locked {
      border-left-color: var(--mdo-border-strong);
    }
    .mdo-perm-block-item-conflict {
      border-left-color: var(--error);
    }
    .mdo-perm-block-item-row-conflict {
      background: color-mix(in srgb, var(--error) 8%, transparent);
    }
    .mdo-perm-block-item:hover,
    .mdo-perm-block-item:focus-within {
      background: color-mix(in srgb, var(--foreground) 3.5%, transparent);
    }
    .mdo-perm-block-item-row-conflict:hover,
    .mdo-perm-block-item-row-conflict:focus-within {
      background: color-mix(in srgb, var(--error) 12%, transparent);
    }
    .mdo-perm-list-dragging .mdo-perm-block-item {
      border-top-color: var(--mdo-border-strong);
      border-right-color: var(--mdo-border-strong);
      border-bottom-color: var(--mdo-border-strong);
      background: var(--mdo-card);
    }
    .mdo-perm-list-dragging .mdo-perm-block-item.mdo-perm-row-dragging {
      border-top: 1px dashed var(--mdo-primary);
      border-right: 1px dashed var(--mdo-primary);
      border-bottom: 1px dashed var(--mdo-primary);
      border-left: 2px dashed var(--mdo-primary);
      background: color-mix(in srgb, var(--primary) 12%, var(--mdo-card));
    }
    .mdo-perm-block-sep {
      transition: opacity 140ms ease;
    }
    .mdo-perm-block-sep > :first-child {
      margin-top: 0;
    }
    .mdo-perm-block-sep > :last-child {
      margin-bottom: 0;
    }
    .mdo-perm-list-dragging .mdo-perm-block-sep {
      opacity: 0.5;
    }
    .mdo-perm-block-controls {
      position: absolute;
      top: 4px;
      right: 6px;
      z-index: 4;
      display: inline-flex;
      align-items: center;
      gap: 3px;
      padding: 2px 5px;
      border-radius: var(--mdo-radius-sm);
      border: 1px solid var(--mdo-border-strong);
      background: var(--mdo-popover);
      box-shadow: 0 2px 8px rgba(0, 0, 0, 0.14);
      font-family: var(--mdo-font-sans);
      opacity: 0;
      pointer-events: none;
      transition: opacity 120ms ease;
    }
    .mdo-perm-block-item:hover .mdo-perm-block-controls,
    .mdo-perm-block-item:focus-within .mdo-perm-block-controls,
    .mdo-perm-list-dragging .mdo-perm-block-item .mdo-perm-block-controls,
    .mdo-perm-block-item-persistent .mdo-perm-block-controls {
      opacity: 1;
      pointer-events: auto;
    }
    .mdo-perm-block-item-persistent:not(:hover):not(:focus-within) .mdo-perm-block-hover-only {
      display: none;
    }
    .mdo-perm-block-item:hover .mdo-perm-move-group,
    .mdo-perm-block-item:focus-within .mdo-perm-move-group {
      opacity: 1;
    }
    .mdo-perm-block-handle {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      padding: 2px;
      border-radius: var(--mdo-radius-xs);
      color: var(--mdo-muted-fg);
      cursor: grab;
      user-select: none;
    }
    .mdo-perm-block-handle:hover {
      color: var(--mdo-fg);
      background: var(--mdo-hover);
    }
    .mdo-perm-block-handle:active {
      cursor: grabbing;
    }
    .mdo-perm-block-pos {
      font-family: var(--mdo-font-mono);
      font-variant-numeric: tabular-nums;
      font-size: 11px;
      color: var(--mdo-muted-fg);
      padding: 0 2px;
    }
    .mdo-perm-block-lock {
      display: inline-flex;
      align-items: center;
      color: var(--mdo-muted-fg);
    }
    .mdo-perm-block-badge-conflict {
      display: inline-flex;
      align-items: center;
      gap: 3px;
      padding: 1px 5px;
      border-radius: var(--mdo-radius-xs);
      background: color-mix(in srgb, var(--error) 16%, transparent);
      color: var(--error);
    }
    .mdo-perm-block-badge-conflict .mdo-perm-block-pos {
      color: var(--error);
      font-weight: 600;
      padding: 0;
    }
    .mdo-perm-block-outline-btn {
      padding: 3px 4px;
      border-radius: var(--mdo-radius-xs);
      color: var(--mdo-muted-fg);
    }
    .mdo-perm-block-outline-btn[aria-pressed="true"] {
      color: var(--mdo-fg);
      background: var(--mdo-hover);
    }
    .mdo-perm-block-confirm-btn {
      height: 20px;
      padding: 0 7px;
      font-size: var(--mdo-text-xs);
      background: var(--mdo-primary);
      color: var(--mdo-primary-fg);
      border-color: transparent;
    }
    .mdo-perm-block-body > :first-child {
      margin-top: 0;
    }
    .mdo-perm-block-body > :last-child {
      margin-bottom: 0;
    }
    .mdo-perm-block-outline-title {
      display: block;
      font-weight: 600;
      color: var(--mdo-fg);
      padding-right: 120px;
    }
    .mdo-perm-block-unmaterialize {
      display: inline-block;
      margin-top: 4px;
      font-size: var(--mdo-text-xs);
    }
    .mdo-materialized-value {
      font: inherit;
      font-weight: 600;
      padding: 0;
      border: none;
      background: transparent;
      color: var(--foreground);
      border-bottom: 1px dotted var(--success);
      cursor: pointer;
    }
    .mdo-choice-chip {
      font-family: var(--mdo-font-mono);
      font-size: 0.92em;
      line-height: 1.35;
      padding: 1px 5px;
      border-radius: var(--mdo-radius-xs);
      background: var(--vscode-textPreformat-background, var(--mdo-code-bg));
      color: var(--vscode-textPreformat-foreground, var(--mdo-code-fg));
      border: 1px dashed var(--mdo-border-strong);
      cursor: pointer;
    }
    .mdo-choice-pending { border-style: dashed; border-color: color-mix(in srgb, var(--warning) 60%, transparent); color: var(--warning); }
    .mdo-value-chip {
      font-family: var(--mdo-font-mono);
      font-size: 0.92em;
      font-variant-numeric: tabular-nums;
      line-height: 1.35;
      padding: 1px 5px;
      border-radius: var(--mdo-radius-xs);
      background: var(--vscode-textPreformat-background, var(--mdo-code-bg));
      color: var(--foreground);
      border: 1px solid var(--mdo-border-strong);
    }
    .mdo-value-range { border-style: dashed; border-color: color-mix(in srgb, var(--warning) 60%, transparent); color: var(--warning); }
    .mdo-value-resolved { border-style: solid; font-weight: 600; }
    .mdo-reactive-highlight { border-color: var(--accent); }
    mdo-when { display: inline; }
    mdo-when[data-layout="block"] { display: block; margin: 0.5rem 0; }
    .mdo-when-reactive[data-layout="block"] {
      border-left: 2px solid var(--accent);
      padding-left: 0.875rem;
      margin: 0.65rem 0;
    }
    .mdo-when-reactive[data-layout="block"]::before {
      content: attr(data-reactive-label);
      display: block;
      font-family: var(--mdo-font-mono);
      font-size: 0.72rem;
      color: var(--muted-foreground);
      margin-bottom: 0.25rem;
    }
    mdo-when-group {
      display: block;
      margin: 12px 0 12px -12px;
      padding: 6px 12px 6px 10px;
      border-left: 2px solid color-mix(in srgb, var(--warning) 75%, transparent);
      border-radius: 0 6px 6px 0;
      background: linear-gradient(90deg, color-mix(in srgb, var(--warning) 6%, transparent), transparent 65%);
    }
    mdo-when-group.mdo-when-group-preview {
      border-left-color: color-mix(in srgb, var(--foreground) 45%, transparent);
      background: linear-gradient(90deg, color-mix(in srgb, var(--foreground) 5%, transparent), transparent 65%);
    }
    .mdo-when-group-bar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
      padding: 0;
      border: none;
      background: transparent;
      font-family: var(--mdo-font-sans);
      font-size: var(--mdo-text-sm);
      line-height: 1.4;
    }
    .mdo-when-amber-dot,
    .mdo-when-inline-group-icon {
      display: inline-block;
      width: 6px;
      height: 6px;
      border-radius: 999px;
      background: var(--warning);
      flex-shrink: 0;
    }
    .mdo-when-group-title {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      color: var(--vscode-descriptionForeground, var(--muted-foreground));
      font-size: 10.5px;
      font-weight: 600;
      letter-spacing: 0.04em;
      text-transform: uppercase;
      white-space: nowrap;
    }
    .mdo-when-group-tabs {
      display: inline-flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 0;
      border-radius: 6px;
      overflow: hidden;
      background: color-mix(in srgb, var(--foreground) 7%, transparent);
    }
    .mdo-when-branch-btn {
      padding: 2px 9px;
      border-radius: 0;
      border: none;
      background: transparent;
      color: var(--vscode-foreground, var(--foreground));
      font-family: inherit;
      font-size: 11.5px;
      font-weight: 500;
      line-height: 1.4;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      text-align: left;
      cursor: default;
      transition: background 120ms ease, color 120ms ease;
    }
    :where(.mdo-when-group-single) .mdo-when-branch-btn {
      border-radius: 6px;
      background: color-mix(in srgb, var(--foreground) 7%, transparent);
    }
    .mdo-when-branch-btn:hover,
    .mdo-when-branch-btn.mdo-when-branch-btn-preview {
      background: color-mix(in srgb, var(--foreground) 18%, transparent);
      color: var(--foreground);
    }
    .mdo-when-branch-btn.mdo-when-branch-btn-neg {
      text-decoration: line-through;
      text-decoration-thickness: 1.5px;
      color: var(--vscode-descriptionForeground, var(--muted-foreground));
    }
    .mdo-when-branch-btn.mdo-when-branch-btn-neg:hover,
    .mdo-when-branch-btn.mdo-when-branch-btn-neg.mdo-when-branch-btn-preview {
      color: var(--vscode-foreground, var(--foreground));
    }
    .mdo-when-group-compound .mdo-when-group-bar {
      flex-direction: column;
      align-items: stretch;
      gap: 6px;
      padding: 0;
    }
    .mdo-when-group-compound .mdo-when-group-tabs {
      display: flex;
      flex-direction: column;
      align-items: stretch;
      gap: 5px;
      width: 100%;
      border-radius: 0;
      overflow: visible;
      background: transparent;
    }
    .mdo-when-branch-btn.mdo-when-branch-formula {
      width: 100%;
      padding: 4px 8px;
      border-radius: 6px;
      background: color-mix(in srgb, var(--foreground) 6%, transparent);
      border: 1px solid transparent;
      font-weight: 400;
    }
    .mdo-when-branch-btn.mdo-when-branch-formula:hover,
    .mdo-when-branch-btn.mdo-when-branch-formula.mdo-when-branch-btn-preview {
      background: color-mix(in srgb, var(--foreground) 14%, transparent);
      color: var(--foreground);
      border-color: transparent;
    }
    .mdo-when-branch-chevron {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      color: var(--vscode-descriptionForeground, var(--muted-foreground));
      transition: transform 120ms ease;
      flex-shrink: 0;
    }
    .mdo-when-branch-chevron svg {
      width: 11px;
      height: 11px;
    }
    .mdo-when-branch-btn-preview .mdo-when-branch-chevron {
      transform: rotate(90deg);
      color: var(--vscode-foreground, var(--foreground));
    }
    .mdo-formula {
      display: inline-flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 5px;
    }
    .mdo-formula-atom {
      display: inline-flex;
      align-items: baseline;
      gap: 4px;
      padding: 1px 7px;
      border-radius: var(--mdo-radius-xs);
      background: var(--vscode-editor-background, var(--mdo-bg));
      border: 1px solid color-mix(in srgb, var(--accent) 42%, var(--vscode-widget-border, var(--mdo-border)));
      white-space: nowrap;
      font-size: 11.5px;
      line-height: 1.4;
    }
    .mdo-formula-atom-neg {
      border-color: var(--vscode-widget-border, var(--mdo-border));
    }
    .mdo-formula-val {
      color: var(--vscode-foreground, var(--foreground));
      font-weight: 600;
    }
    .mdo-formula-atom-neg .mdo-formula-val {
      text-decoration: line-through;
      text-decoration-thickness: 1.5px;
      color: var(--vscode-descriptionForeground, var(--muted-foreground));
    }
    .mdo-when-branch-btn:hover .mdo-formula-atom-neg .mdo-formula-val,
    .mdo-when-branch-btn.mdo-when-branch-btn-preview .mdo-formula-atom-neg .mdo-formula-val {
      color: var(--vscode-foreground, var(--foreground));
    }
    .mdo-formula-op {
      font-family: var(--mdo-font-mono);
      font-size: 10.5px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.03em;
      color: var(--vscode-descriptionForeground, var(--muted-foreground));
      padding: 0 2px;
    }
    .mdo-formula-paren {
      font-family: var(--mdo-font-mono);
      font-size: 13px;
      font-weight: 600;
      color: var(--vscode-descriptionForeground, var(--muted-foreground));
    }
    .mdo-when-branch-panel {
      padding: 8px 0 2px 0;
    }
    .mdo-when-branch-panel > :first-child {
      margin-top: 0;
    }
    .mdo-when-branch-panel > :last-child {
      margin-bottom: 0;
    }
    .mdo-when-branch-panel.mdo-when-branch-panel-preview {
      background: transparent;
    }
    .mdo-when-inline-badge {
      display: inline-flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 5px;
      padding: 1px 8px;
      margin: 0 2px;
      border-radius: 999px;
      border: 1px solid transparent;
      background: color-mix(in srgb, var(--foreground) 8%, transparent);
      color: var(--vscode-descriptionForeground, var(--muted-foreground));
      font-family: var(--vscode-font-family, inherit);
      font-size: 11.5px;
      line-height: 1.35;
      cursor: pointer;
    }
    .mdo-when-inline-preview {
      border-bottom: 1px dashed var(--warning);
      padding: 0 2px;
    }
    .mdo-when-inline-group-preview {
      border-bottom: none;
      background: color-mix(in srgb, var(--foreground) 15%, transparent);
      color: var(--foreground);
      border-radius: 3px;
      padding: 0 3px;
    }
    .mdo-when-preview-spotlight {
      position: relative;
      z-index: 45;
      background: color-mix(in srgb, var(--foreground) 15%, transparent);
      color: var(--foreground);
    }
    mdo-when-inline-group {
      display: inline;
    }
    .mdo-when-inline-group-trigger {
      display: inline-flex;
      align-items: center;
      vertical-align: baseline;
      gap: 5px;
      margin: 0 2px;
      padding: 1px 8px;
      border-radius: 999px;
      border: 1px solid transparent;
      background: color-mix(in srgb, var(--foreground) 8%, transparent);
      color: var(--vscode-descriptionForeground, var(--muted-foreground));
      font-family: inherit;
      font-size: 12.5px;
      font-weight: 500;
      line-height: 1.35;
      cursor: default;
    }
    .mdo-when-inline-group-trigger.mdo-when-inline-group-code {
      font-family: var(--monaco-monospace-font, var(--vscode-editor-font-family, "SF Mono", Monaco, Menlo, Consolas, "Ubuntu Mono", "Liberation Mono", "DejaVu Sans Mono", "Courier New", monospace));
      font-size: 1em;
      line-height: 1.357em;
    }
    .mdo-when-inline-group-trigger:hover,
    .mdo-when-inline-group-trigger.mdo-decision-hover-target {
      position: relative;
      z-index: 10;
      background: color-mix(in srgb, var(--foreground) 14%, transparent);
      color: var(--vscode-foreground, var(--foreground));
      border-color: transparent;
    }
    .mdo-when-inline-group-count {
      font-size: inherit;
    }
    .mdo-when-inline-group-icon,
    .mdo-when-inline-group-count {
      pointer-events: none;
    }
    .mdo-pill-active-trigger,
    .mdo-pill-active-trigger:hover,
    .mdo-pill-active-trigger:focus-visible,
    .mdo-pill-active-trigger.mdo-decision-hover-target {
      position: relative;
      z-index: 45;
    }
    mdo-constraint[hidden] { display: none; }

    /* Shared Popover, Decision Menu, Hover Card & Backdrop Primitives */
    .mdo-backdrop {
      position: fixed;
      inset: 0;
      z-index: var(--mdo-z-backdrop);
      background: var(--mdo-scrim);
      backdrop-filter: blur(1.5px);
    }
    .mdo-popover-surface {
      background: var(--vscode-menu-background, var(--mdo-popover));
      border: 1.5px solid var(--vscode-menu-border, var(--mdo-border-strong));
      border-radius: var(--mdo-radius-md);
      box-shadow: var(--mdo-shadow-overlay);
      color: var(--mdo-fg);
      font-family: var(--mdo-font-sans);
      font-size: var(--mdo-text-sm);
      overflow-wrap: anywhere;
    }
    #decision-menu {
      position: fixed;
      z-index: var(--mdo-z-popover);
      width: min(276px, calc(100vw - 16px));
      overflow: hidden;
    }
    #option-hover-card {
      position: fixed;
      z-index: var(--mdo-z-popover);
      width: min(304px, calc(100vw - 16px));
      max-height: min(420px, calc(100vh - 24px));
      overflow-y: auto;
      padding: 12px 14px;
      display: flex;
      flex-direction: column;
      gap: 10px;
      pointer-events: none;
    }
    .mdo-popover-header {
      padding: 8px 12px;
      background: var(--mdo-surface);
      border-bottom: 1px solid var(--mdo-border);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .mdo-popover-title {
      font-weight: 600;
      color: var(--mdo-fg);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .mdo-popover-rationale {
      padding: 6px 12px;
      font-size: var(--mdo-text-xs);
      color: var(--mdo-muted-fg);
      background: var(--mdo-sunken);
      border-bottom: 1px solid var(--mdo-border);
    }
    .mdo-popover-footer {
      padding: 8px 12px;
      background: var(--mdo-surface);
      border-top: 1px solid var(--mdo-border);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .mdo-popover-footer-actions {
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .mdo-popover-clear-btn {
      padding: 2px 8px;
      border-radius: var(--mdo-radius-sm);
      border: 1px solid transparent;
      background: var(--mdo-hover);
      color: var(--mdo-muted-fg);
      font-family: var(--mdo-font-sans);
      font-size: var(--mdo-text-xs);
      font-weight: 500;
      line-height: 1.35;
      cursor: pointer;
      flex-shrink: 0;
    }
    .mdo-popover-clear-btn:hover {
      background: color-mix(in srgb, var(--foreground) 14%, transparent);
      color: var(--mdo-fg);
    }
    .mdo-options-list {
      padding: 6px;
      display: flex;
      flex-direction: column;
      gap: 2px;
      max-height: 280px;
      overflow-y: auto;
    }
    .mdo-option-row {
      width: 100%;
      flex-shrink: 0;
      text-align: left;
      padding: 6px 9px;
      border-radius: 6px;
      border: none;
      background: transparent;
      color: var(--mdo-fg);
      font-family: var(--mdo-font-sans);
      font-size: var(--mdo-text-sm);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      cursor: pointer;
    }
    .mdo-option-row:hover {
      background: var(--mdo-hover);
    }
    .mdo-option-row-left {
      display: flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
    }
    .mdo-option-sym {
      width: 15px;
      flex-shrink: 0;
      display: inline-flex;
      align-items: center;
      justify-content: center;
    }
    .mdo-option-right {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-shrink: 0;
    }
    .mdo-option-selected {
      background: color-mix(in srgb, var(--success) 16%, var(--card));
      font-weight: 600;
    }
    .mdo-option-implied {
      background: color-mix(in srgb, var(--success) 16%, var(--card));
      border-left: 2.5px dashed color-mix(in srgb, var(--success) 65%, transparent);
      font-weight: 600;
    }
    .mdo-opt-implied-sym { color: var(--success); }
    .mdo-opt-implied-hint {
      color: color-mix(in srgb, var(--success) 62%, var(--foreground));
      font-size: 10.5px;
      font-weight: 400;
      flex-shrink: 0;
    }
    .mdo-option-conflict {
      background: color-mix(in srgb, var(--error) 16%, var(--card));
      color: var(--error);
      font-weight: 600;
    }
    .mdo-numeric-body {
      padding: 10px 12px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .mdo-numeric-readout-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .mdo-numeric-readout-val {
      font-family: var(--mdo-font-mono);
      font-weight: 600;
      font-size: 14px;
    }
    .mdo-numeric-undecided {
      color: var(--mdo-muted-fg);
      font-style: italic;
    }
    .mdo-numeric-steppers {
      display: inline-flex;
      align-items: center;
      gap: 4px;
    }
    .mdo-popover-conflict-wrap {
      margin: 8px 12px 0;
    }
    .mdo-constraint-conflict-row {
      display: flex;
      flex-direction: column;
      gap: 6px;
      overflow: hidden;
      border-radius: var(--mdo-radius-xs);
      padding: 7px 9px;
      background: color-mix(in srgb, var(--error) 12%, var(--mdo-bg));
      border: 1px solid color-mix(in srgb, var(--error) 50%, var(--mdo-border));
      color: color-mix(in srgb, var(--error) 65%, var(--foreground));
    }
    .mdo-constraint-conflict-row .mdo-formula-atom {
      max-width: 100%;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .mdo-opt-sym-hover { display: none; }
    .mdo-option-toggleable:hover .mdo-opt-sym-default { display: none; }
    .mdo-option-toggleable:hover .mdo-opt-sym-hover { display: inline-flex; }

    /* Hover card sections (Neutral Pros & Cons — zero decorative rainbow headings) */
    .mdo-hover-header {
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .mdo-hover-header-divider {
      padding-bottom: 8px;
      border-bottom: 1px solid var(--mdo-border);
    }
    .mdo-hover-title-row {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 8px;
    }
    .mdo-hover-title {
      font-weight: 600;
      color: var(--mdo-fg);
    }
    .mdo-hover-summary {
      color: var(--mdo-muted-fg);
    }
    .mdo-option-attributes {
      padding-top: 2px;
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }
    .mdo-hover-section {
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .mdo-hover-section-label {
      font-size: var(--mdo-text-xs);
      font-weight: 600;
      color: var(--mdo-muted-fg);
    }
    .mdo-hover-list {
      list-style: none;
      margin: 0;
      padding: 0;
      display: flex;
      flex-direction: column;
      gap: 3px;
      color: var(--mdo-fg);
    }
    .mdo-hover-constraints {
      padding-top: 6px;
      border-top: 1px solid var(--mdo-border);
      color: var(--mdo-muted-fg);
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .mdo-confidence-pill {
      display: inline-flex;
      align-items: center;
      padding: 1px 6px;
      border-radius: 999px;
      background: var(--mdo-hover);
      color: var(--mdo-muted-fg);
      font-family: var(--mdo-font-mono);
      font-variant-numeric: tabular-nums;
      font-size: 10.5px;
      font-weight: 500;
      line-height: 1.4;
      flex-shrink: 0;
    }
    .mdo-attr-pill {
      display: inline-flex;
      align-items: baseline;
      gap: 4px;
      padding: 2px 7px;
      border-radius: var(--mdo-radius-sm);
      border: none;
      background: var(--mdo-hover);
      color: var(--mdo-muted-fg);
      font-size: 11px;
      line-height: 1.4;
    }
    .mdo-attr-key {
      text-transform: uppercase;
      letter-spacing: 0.04em;
      font-size: 10px;
    }
    .mdo-attr-val {
      font-family: var(--mdo-font-mono);
      font-weight: 600;
      color: var(--mdo-fg);
    }
    #option-hover-card .mdo-formula-atom {
      border: 1px solid var(--mdo-border);
      border-radius: var(--mdo-radius-sm);
      background: var(--mdo-sunken);
    }
    #option-hover-card .mdo-formula-atom-neg {
      background: color-mix(in srgb, var(--foreground) 4%, var(--mdo-sunken));
      border-color: var(--mdo-border);
    }

    /* Standalone Drag-and-Drop Overlay */
    .mdo-drop-overlay {
      position: fixed;
      inset: 0;
      z-index: var(--mdo-z-popover);
      display: flex;
      align-items: center;
      justify-content: center;
      background: var(--mdo-scrim);
      backdrop-filter: blur(2px);
      pointer-events: none;
    }
    .mdo-drop-card {
      padding: 24px 32px;
      border-radius: var(--mdo-radius-md);
      border: 2px dashed var(--mdo-primary);
      background: var(--mdo-popover);
      box-shadow: var(--mdo-shadow-overlay);
      text-align: center;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 6px;
    }
    .mdo-drop-title {
      font-size: 14px;
      font-weight: 600;
      color: var(--mdo-fg);
    }
    .mdo-drop-desc {
      font-size: var(--mdo-text-sm);
      color: var(--mdo-muted-fg);
    }

    /* Downstream implication 5s Soft Halo Glow Pulse */
    @keyframes mdoHaloGreen {
      0%, 100% { box-shadow: 0 0 0 0 transparent; }
      50% {
        box-shadow:
          0 0 0 2px color-mix(in srgb, var(--success) 75%, transparent),
          0 0 12px color-mix(in srgb, var(--success) 40%, transparent);
      }
    }
    @keyframes mdoHaloAmber {
      0%, 100% { box-shadow: 0 0 0 0 transparent; }
      50% {
        box-shadow:
          0 0 0 2px color-mix(in srgb, var(--warning) 75%, transparent),
          0 0 12px color-mix(in srgb, var(--warning) 40%, transparent);
      }
    }
    @keyframes mdoHaloError {
      0%, 100% { box-shadow: 0 0 0 0 transparent; }
      50% {
        box-shadow:
          0 0 0 2px color-mix(in srgb, var(--error) 75%, transparent),
          0 0 12px color-mix(in srgb, var(--error) 40%, transparent);
      }
    }
    @keyframes mdoHaloGray {
      0%, 100% { box-shadow: 0 0 0 0 transparent; }
      50% {
        box-shadow:
          0 0 0 1.5px color-mix(in srgb, var(--foreground) 38%, transparent),
          0 0 10px color-mix(in srgb, var(--foreground) 18%, transparent);
      }
    }
    .mdo-halo-green { animation: mdoHaloGreen 1.66s ease-in-out 3; }
    .mdo-halo-amber { animation: mdoHaloAmber 1.66s ease-in-out 3; }
    .mdo-halo-error { animation: mdoHaloError 1.66s ease-in-out 3; }
    .mdo-halo-gray  { animation: mdoHaloGray 1.66s ease-in-out 3; }
    .mdo-halo-green.mdo-halo-continuous,
    .mdo-halo-amber.mdo-halo-continuous,
    .mdo-halo-error.mdo-halo-continuous,
    .mdo-halo-gray.mdo-halo-continuous {
      animation-iteration-count: infinite;
    }
    .mdo-halo-text  {
      border-radius: 4px;
      box-decoration-break: clone;
      -webkit-box-decoration-break: clone;
      background: color-mix(in srgb, var(--foreground) 10%, transparent);
      animation: mdoHaloGray 1.66s ease-in-out 3;
    }
    /* LaTeX MathML rendering (offline KaTeX MathML output) */
    .mdo-math {
      color: inherit;
    }
    .mdo-math math {
      font-size: 1.05em;
      color: inherit;
    }
    .mdo-math-inline {
      display: inline;
    }
    .mdo-math-display {
      display: block;
      margin: 0.9em 0;
      padding: 0.25em 0;
      overflow-x: auto;
      overflow-y: hidden;
      text-align: center;
    }
    .mdo-math-display math,
    .mdo-math-display-inline math {
      font-size: 1.12em;
    }
    .mdo-math-display-inline {
      display: inline-block;
      max-width: 100%;
      overflow-x: auto;
      vertical-align: middle;
    }
    p > .mdo-math-display-inline:only-child {
      display: block;
      margin: 0.9em 0;
      padding: 0.25em 0;
      text-align: center;
    }
    td .mdo-math,
    th .mdo-math {
      vertical-align: middle;
    }
    .mdo-math .katex-error {
      color: var(--error, #f85149);
      font-family: var(--vscode-editor-font-family, ui-monospace, SFMono-Regular, Menlo, monospace);
      font-size: 0.9em;
    }
    @media (prefers-reduced-motion: reduce) {
      .mdo-halo-green,
      .mdo-halo-amber,
      .mdo-halo-error,
      .mdo-halo-gray,
      .mdo-halo-text,
      .mdo-halo-continuous {
        animation: none;
      }
      .mdo-halo-green { box-shadow: 0 0 0 2px color-mix(in srgb, var(--success) 75%, transparent); }
      .mdo-halo-amber { box-shadow: 0 0 0 2px color-mix(in srgb, var(--warning) 75%, transparent); }
      .mdo-halo-error { box-shadow: 0 0 0 2px color-mix(in srgb, var(--error) 75%, transparent); }
      .mdo-halo-gray  { box-shadow: 0 0 0 1.5px color-mix(in srgb, var(--foreground) 38%, transparent); }
      .mdo-halo-text  { box-shadow: 0 0 0 1.5px color-mix(in srgb, var(--foreground) 38%, transparent); }
    }
  </style>`;
}
