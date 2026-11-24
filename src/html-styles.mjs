/**
 * Native VS Code / Antigravity Markdown Preview stylesheet and configuration validation
 * for `.mdo` and `.opt.md` interactive document viewers.
 */

const ALLOWED_CONFIG_KEYS = new Set(["fontFamily", "fontSize", "lineHeight"]);
const ALLOWED_STYLE_OPTIONS = new Set(["vscodeWebview", "sidecarMode", "markdownPreviewConfig"]);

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
    if (/[\r\n{};<>]/.test(config.fontFamily)) {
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
 * Renders the `<style>` block matching native VS Code / Antigravity Markdown Preview
 * typography, full-bleed docked top panel (`#mdo-top-panel`), and interactive pill styling.
 * @param {{
 *   vscodeWebview: boolean,
 *   sidecarMode: boolean,
 *   markdownPreviewConfig?: { fontFamily?: string | null, fontSize?: number | null, lineHeight?: number | null }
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
  if (typeof options.sidecarMode !== "boolean") {
    throw new TypeError("CRITICAL: renderViewerStylesheet requires a boolean sidecarMode.");
  }
  if (options.vscodeWebview && options.sidecarMode) {
    throw new Error("CRITICAL: options.vscodeWebview and options.sidecarMode cannot both be true.");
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

  const fallbackSemanticTokens = `
      --background: #1e1e1e;
      --foreground: #cccccc;
      --card: #252526;
      --border: rgba(128, 128, 128, 0.25);
      --card-border: rgba(128, 128, 128, 0.2);
      --muted-foreground: #9d9d9d;
      --primary: #007acc;
      --primary-foreground: #ffffff;
      --accent: #3794ff;
      --success: #22c55e;
      --warning: #eab308;
      --error: #ef4444;
      --code-foreground: #d7ba7d;`;

  const webviewSemanticTokens = `
    body.mdo-viewer-body {
      --background: var(--vscode-editor-background, #1e1e1e);
      --foreground: var(--vscode-editor-foreground, #cccccc);
      --card: var(--vscode-editorWidget-background, #252526);
      --border: var(--vscode-panel-border, var(--vscode-widget-border, rgba(128, 128, 128, 0.25)));
      --card-border: var(--vscode-editorGroup-border, rgba(128, 128, 128, 0.2));
      --muted-foreground: var(--vscode-descriptionForeground, #9d9d9d);
      --primary: var(--vscode-focusBorder, var(--vscode-button-background, #007acc));
      --primary-foreground: var(--vscode-button-foreground, #ffffff);
      --accent: var(--vscode-textLink-foreground, #3794ff);
      --success: var(--vscode-testing-iconPassed, #22c55e);
      --warning: var(--vscode-editorWarning-foreground, #eab308);
      --error: var(--vscode-errorForeground, #ef4444);
      --code-foreground: var(--vscode-textPreformat-foreground, #d7ba7d);
    }`;

  return `<style>
    :root {
      --mdo-md-rule-border: rgba(255, 255, 255, 0.18);
      --mdo-md-th-border: rgba(255, 255, 255, 0.69);
      ${!options.vscodeWebview ? fallbackSemanticTokens : ""}
      ${rootMarkdownOverrides}
    }
    ${!options.vscodeWebview && !options.sidecarMode ? `
    @media (prefers-color-scheme: light) {
      :root {
        --background: #ffffff;
        --foreground: #1f2328;
        --card: #f6f8fa;
        --border: rgba(31, 35, 40, 0.15);
        --card-border: rgba(31, 35, 40, 0.12);
        --muted-foreground: #656d76;
        --primary: #0969da;
        --primary-foreground: #ffffff;
        --accent: #0969da;
        --success: #1a7f37;
        --warning: #9a6700;
        --error: #cf222e;
        --code-foreground: #953800;
        --mdo-md-rule-border: rgba(0, 0, 0, 0.18);
        --mdo-md-th-border: rgba(0, 0, 0, 0.69);
      }
    }` : ""}
    ${options.vscodeWebview ? webviewSemanticTokens : ""}
    body.vscode-light, html.light {
      --mdo-md-rule-border: rgba(0, 0, 0, 0.18);
      --mdo-md-th-border: rgba(0, 0, 0, 0.69);
    }
    html, body.mdo-viewer-body {
      margin: 0;
      padding: 0;
      background-color: var(--vscode-editor-background, var(--background));
      color: var(--vscode-editor-foreground, var(--foreground));
      word-wrap: break-word;
    }
    .hidden { display: none !important; }

    /* Single-row docked IDE top panel (40px) */
    #mdo-top-panel {
      position: sticky;
      top: 0;
      z-index: 20;
      width: 100%;
      box-sizing: border-box;
      height: 40px;
      padding: 0 12px;
      display: flex;
      flex-wrap: nowrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      background: var(--vscode-editorGroupHeader-tabsBackground, var(--vscode-editorWidget-background, var(--card)));
      border-bottom: 1px solid var(--vscode-panel-border, var(--vscode-editorGroup-border, var(--card-border, var(--border))));
      font-family: var(--vscode-font-family, -apple-system, BlinkMacSystemFont, "Segoe WPC", "Segoe UI", system-ui, sans-serif);
      font-size: 12px;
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
      color: var(--vscode-panelTitle-inactiveForeground, var(--vscode-descriptionForeground, var(--muted-foreground)));
      font-size: 12px;
      font-weight: 500;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      white-space: nowrap;
      transition: color 0.12s, border-color 0.12s;
    }
    #mdo-top-panel .tab-btn:hover {
      color: var(--vscode-panelTitle-activeForeground, var(--vscode-foreground, var(--foreground)));
    }
    #mdo-top-panel .tab-btn.tab-btn-active {
      color: var(--vscode-panelTitle-activeForeground, var(--vscode-foreground, var(--foreground)));
      border-bottom-color: var(--vscode-panelTitle-activeBorder, var(--vscode-focusBorder, var(--primary)));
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
      background: var(--vscode-panel-border, var(--card-border, var(--border)));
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
      color: var(--vscode-descriptionForeground, var(--muted-foreground));
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      transition: background-color 0.12s, color 0.12s, opacity 0.12s;
    }
    #mdo-top-panel .mdo-icon-btn:hover:not(:disabled) {
      background: var(--vscode-toolbar-hoverBackground, rgba(90, 93, 94, 0.24));
      color: var(--vscode-foreground, var(--foreground));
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
      border-radius: 9999px;
      background: var(--primary);
      color: var(--primary-foreground, #ffffff);
      font-size: 9.5px;
      font-weight: 600;
      line-height: 14px;
      text-align: center;
      pointer-events: none;
    }
    #mdo-top-panel .mdo-toolbar-btn {
      height: 24px;
      padding: 0 8px;
      border-radius: 4px;
      border: 1px solid transparent;
      background: transparent;
      color: var(--vscode-foreground, var(--foreground));
      font-size: 11.5px;
      line-height: 1;
      display: inline-flex;
      align-items: center;
      gap: 4px;
      cursor: pointer;
    }
    #mdo-top-panel .mdo-toolbar-btn:hover {
      background: var(--vscode-toolbar-hoverBackground, rgba(90, 93, 94, 0.24));
    }
    #mdo-top-panel .mdo-file-picker {
      position: relative;
      min-width: 0;
      max-width: 260px;
    }
    #mdo-top-panel .mdo-file-pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      max-width: 100%;
      padding: 3px 10px;
      border-radius: 6px;
      border: 1px solid var(--vscode-dropdown-border, var(--card-border, var(--border)));
      background: var(--vscode-dropdown-background, color-mix(in srgb, var(--background) 80%, var(--card)));
      color: var(--vscode-dropdown-foreground, var(--foreground));
      font-family: var(--monaco-monospace-font, var(--vscode-editor-font-family, ui-monospace, monospace));
      font-size: 11.5px;
      line-height: 1.35;
      cursor: pointer;
      transition: border-color 0.12s, background-color 0.12s;
    }
    #mdo-top-panel .mdo-file-pill:hover {
      border-color: var(--vscode-focusBorder, var(--primary));
      background: var(--vscode-toolbar-hoverBackground, color-mix(in srgb, var(--card) 92%, var(--foreground) 8%));
    }
    #mdo-top-panel .mdo-file-pill-label {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    #mdo-top-panel .mdo-file-chevron {
      width: 12px;
      height: 12px;
      flex-shrink: 0;
      opacity: 0.7;
    }
    #mdo-top-panel .mdo-file-menu {
      position: absolute;
      top: calc(100% + 4px);
      left: 50%;
      transform: translateX(-50%);
      min-width: 220px;
      max-width: 340px;
      max-height: 280px;
      overflow-y: auto;
      padding: 4px;
      border-radius: 8px;
      border: 1px solid var(--vscode-menu-border, var(--card-border, var(--border)));
      background: var(--vscode-menu-background, var(--card));
      color: var(--vscode-menu-foreground, var(--foreground));
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.25);
      z-index: 40;
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    #mdo-top-panel .mdo-file-option {
      width: 100%;
      text-align: left;
      padding: 5px 8px;
      border: none;
      border-radius: 5px;
      background: transparent;
      color: inherit;
      font-family: var(--monaco-monospace-font, var(--vscode-editor-font-family, ui-monospace, monospace));
      font-size: 11.5px;
      line-height: 1.35;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      cursor: pointer;
    }
    #mdo-top-panel .mdo-file-option:hover {
      background: var(--vscode-menu-selectionBackground, var(--vscode-list-hoverBackground, rgba(128, 128, 128, 0.16)));
      color: var(--vscode-menu-selectionForeground, var(--foreground));
    }
    #mdo-top-panel .mdo-file-option.mdo-file-option-active {
      background: color-mix(in srgb, var(--primary) 16%, transparent);
      color: var(--primary);
      font-weight: 600;
    }
    #mdo-top-panel #maturity-badge {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 2px 8px;
      border-radius: 9999px;
      font-family: var(--monaco-monospace-font, var(--vscode-editor-font-family, ui-monospace, monospace));
      font-size: 11px;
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

    /* Docked comments drawer directly below the top panel */
    #comments-panel {
      width: 100%;
      box-sizing: border-box;
      padding: 10px 26px 12px 26px;
      background: var(--vscode-editorWidget-background, var(--card));
      border-bottom: 1px solid var(--vscode-panel-border, var(--border));
      font-family: var(--vscode-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif);
      font-size: 12px;
    }
    #viewer-file-error {
      margin: 12px 26px 0 26px;
      border-radius: 4px;
      border: 1px solid var(--error);
      background: var(--vscode-editorWidget-background, var(--card));
      padding: 8px 12px;
      font-size: 12px;
      color: var(--error);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }

    /* Native Markdown Preview document shell & typography (matches markdown.css) */
    #mdo-document-shell {
      width: 100%;
      max-width: none;
      box-sizing: border-box;
      padding: 1em 26px 32px 26px;
      font-family: var(--markdown-font-family, -apple-system, BlinkMacSystemFont, "Segoe WPC", "Segoe UI", system-ui, "Ubuntu", "Droid Sans", sans-serif);
      font-size: var(--markdown-font-size, 14px);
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
      color: var(--vscode-textLink-foreground, var(--accent));
      text-decoration: none;
    }
    #pane-interactive a:hover {
      color: var(--vscode-textLink-activeForeground, var(--accent));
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
      border-left: 5px solid var(--vscode-textBlockQuote-border, rgba(0, 122, 204, 0.5));
      background: var(--vscode-textBlockQuote-background, rgba(127, 127, 127, 0.1));
      border-radius: 2px;
      color: inherit;
    }
    #pane-interactive blockquote > :last-child {
      margin-bottom: 0;
    }
    #pane-interactive code {
      font-family: var(--monaco-monospace-font, var(--vscode-editor-font-family, "SF Mono", Monaco, Menlo, Consolas, "Ubuntu Mono", "Liberation Mono", "DejaVu Sans Mono", "Courier New", monospace));
      font-size: 1em;
      line-height: 1.357em;
      color: var(--vscode-textPreformat-foreground, var(--code-foreground));
      background-color: var(--vscode-textPreformat-background, rgba(127, 127, 127, 0.16));
      padding: 1px 3px;
      border-radius: 4px;
      border: none;
    }
    #pane-interactive pre {
      background-color: var(--vscode-textCodeBlock-background, rgba(10, 10, 10, 0.4));
      border: 1px solid var(--vscode-widget-border, transparent);
      padding: 16px;
      border-radius: 3px;
      overflow: auto;
      margin-top: 0;
      margin-bottom: 16px;
    }
    #pane-interactive pre code {
      display: inline-block;
      padding: 0;
      background: none;
      border: none;
      border-radius: 0;
      color: var(--vscode-editor-foreground, var(--foreground));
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
      padding-bottom: 8px;
      margin-bottom: 12px;
      border-bottom: 1px solid var(--mdo-md-rule-border);
      font-family: var(--vscode-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif);
      font-size: 12px;
    }
    #pane-markdown pre,
    #pane-source pre,
    #pane-source textarea#source-editor {
      font-family: var(--monaco-monospace-font, var(--vscode-editor-font-family, "SF Mono", Monaco, Menlo, Consolas, monospace));
      font-size: 13px;
      line-height: 1.5;
      white-space: pre-wrap;
      background-color: var(--vscode-textCodeBlock-background, rgba(10, 10, 10, 0.4));
      border: 1px solid var(--vscode-widget-border, var(--border));
      border-radius: 3px;
      padding: 16px;
      overflow-x: auto;
      color: var(--vscode-editor-foreground, var(--foreground));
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
      border-color: var(--vscode-focusBorder, var(--primary));
    }
    #pane-source textarea#source-editor[aria-invalid="true"] {
      border-color: var(--vscode-inputValidation-errorBorder, var(--destructive));
    }
    #source-validation-error {
      margin-bottom: 10px;
      padding: 8px 12px;
      border-radius: 3px;
      border: 1px solid var(--vscode-inputValidation-errorBorder, var(--destructive));
      background-color: var(--vscode-inputValidation-errorBackground, rgba(239, 68, 68, 0.12));
      color: var(--vscode-errorForeground, var(--destructive));
      font-family: var(--vscode-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif);
      font-size: 12px;
      line-height: 1.4;
      white-space: pre-wrap;
      word-break: break-word;
    }
    #source-validation-error.hidden {
      display: none;
    }

    /* In-webview find bar for Compiled .md and .mdo/.opt.md views */
    #mdo-find-bar {
      position: fixed;
      top: 52px;
      right: 20px;
      z-index: 45;
      display: flex;
      align-items: center;
      gap: 4px;
      padding: 5px 8px;
      border-radius: 6px;
      background: var(--vscode-editorWidget-background, var(--card));
      border: 1px solid var(--vscode-widget-border, var(--border));
      box-shadow: 0 4px 14px rgba(0, 0, 0, 0.24);
      font-family: var(--vscode-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif);
    }
    #mdo-find-bar.hidden {
      display: none;
    }
    .mdo-find-input {
      width: 190px;
      padding: 3px 7px;
      font-size: 12px;
      border-radius: 3px;
      border: 1px solid var(--vscode-input-border, var(--border));
      background: var(--vscode-input-background, var(--background));
      color: var(--vscode-input-foreground, var(--foreground));
      outline: none;
    }
    .mdo-find-input:focus {
      border-color: var(--vscode-focusBorder, var(--primary));
    }
    .mdo-find-count {
      min-width: 52px;
      text-align: center;
      font-size: 11px;
      color: var(--muted-foreground);
      font-variant-numeric: tabular-nums;
      user-select: none;
    }
    .mdo-find-btn {
      padding: 2px 6px;
      font-size: 12px;
      line-height: 1.3;
      border-radius: 3px;
      border: 1px solid transparent;
      background: transparent;
      color: var(--foreground);
      cursor: pointer;
    }
    .mdo-find-btn:hover {
      background: var(--vscode-toolbar-hoverBackground, rgba(128, 128, 128, 0.16));
    }
    .mdo-find-btn-active {
      background: color-mix(in srgb, var(--primary) 20%, transparent);
      border-color: var(--primary);
      color: var(--primary);
    }
    mark.mdo-find-match {
      background: var(--vscode-editor-findMatchHighlightBackground, rgba(234, 179, 8, 0.32));
      color: inherit;
      border-radius: 2px;
      padding: 0;
    }
    mark.mdo-find-match-active {
      background: var(--vscode-editor-findMatchBackground, rgba(249, 115, 22, 0.55));
      outline: 1px solid var(--vscode-editor-findMatchBorder, #f97316);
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
      padding: 1px 4px;
      margin-left: -1px;
      margin-right: 2px;
      border-radius: 5px;
      border: none;
      background: transparent;
      color: var(--muted-foreground);
      cursor: pointer;
      vertical-align: baseline;
    }
    .mdo-boolean-menu-btn:hover {
      background: color-mix(in srgb, var(--foreground) 10%, var(--card));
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
      align-items: baseline;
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
      font-family: var(--monaco-monospace-font, var(--vscode-editor-font-family, ui-monospace, monospace));
      font-variant-numeric: tabular-nums;
    }
    .mdo-stepper-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      padding: 1px 6px;
      border: none;
      background: transparent;
      color: inherit;
      font-family: var(--monaco-monospace-font, ui-monospace, monospace);
      font-size: 0.92em;
      font-weight: 700;
      line-height: 1.35;
      cursor: pointer;
      user-select: none;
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
      border: 2px solid var(--card);
      box-shadow: 0 1px 3px rgba(0, 0, 0, 0.4);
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
      border: 2px solid var(--card);
      box-shadow: 0 1px 3px rgba(0, 0, 0, 0.4);
    }
    .mdo-numeric-slider:disabled {
      opacity: 0.45;
      cursor: not-allowed;
    }
    .mdo-numeric-feasible-label {
      font-family: var(--monaco-monospace-font, ui-monospace, monospace);
      font-variant-numeric: tabular-nums;
      font-size: 10.5px;
      color: color-mix(in srgb, var(--success) 68%, var(--foreground));
    }
    .mdo-numeric-chip {
      padding: 4px 10px;
      border-radius: 6px;
      border: none;
      background: color-mix(in srgb, var(--foreground) 8%, transparent);
      color: var(--foreground);
      font-family: var(--monaco-monospace-font, ui-monospace, monospace);
      font-variant-numeric: tabular-nums;
      font-size: 11.5px;
      line-height: 1.35;
      cursor: pointer;
    }
    .mdo-numeric-chip:hover:not([data-disabled-opt="true"]) {
      background: color-mix(in srgb, var(--foreground) 15%, transparent);
    }
    .mdo-numeric-chip.mdo-option-selected {
      background: color-mix(in srgb, var(--success) 20%, var(--card));
      color: var(--foreground);
      font-weight: 600;
    }
    .mdo-numeric-chip.mdo-option-implied {
      background: color-mix(in srgb, var(--success) 16%, var(--card));
      border-left: none;
      box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--success) 55%, transparent);
      font-weight: 600;
    }
    .mdo-materialized-value {
      font-weight: 600;
      color: var(--foreground);
      border-bottom: 1px dotted var(--success);
      cursor: pointer;
    }
    .mdo-choice-chip {
      font-family: var(--monaco-monospace-font, var(--vscode-editor-font-family, ui-monospace, monospace));
      font-size: 0.95em;
      line-height: 1.35;
      padding: 1px 5px;
      border-radius: 4px;
      background: var(--vscode-textPreformat-background, rgba(127, 127, 127, 0.16));
      color: var(--vscode-textPreformat-foreground, var(--code-foreground));
      border: 1px dashed rgba(127, 127, 127, 0.35);
      cursor: pointer;
    }
    .mdo-choice-pending { border-style: dashed; color: var(--warning); }
    .mdo-value-chip {
      font-family: var(--monaco-monospace-font, var(--vscode-editor-font-family, ui-monospace, monospace));
      font-size: 0.95em;
      font-variant-numeric: tabular-nums;
      line-height: 1.35;
      padding: 1px 5px;
      border-radius: 4px;
      background: var(--vscode-textPreformat-background, rgba(127, 127, 127, 0.16));
      color: var(--foreground);
      border: 1px solid rgba(127, 127, 127, 0.35);
    }
    .mdo-value-range { border-style: dashed; color: var(--warning); }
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
      font-family: var(--monaco-monospace-font, ui-monospace, monospace);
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
      font-family: var(--vscode-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif);
      font-size: 12px;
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
      color: color-mix(in srgb, var(--warning) 80%, var(--vscode-foreground, var(--foreground)));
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
      display: inline-block;
      font-size: 11px;
      color: var(--vscode-descriptionForeground, var(--muted-foreground));
      transition: transform 120ms ease;
      flex-shrink: 0;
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
      border-radius: 4px;
      background: var(--vscode-editor-background, var(--background));
      border: 1px solid color-mix(in srgb, var(--accent) 42%, var(--vscode-widget-border, var(--border)));
      white-space: nowrap;
      font-size: 11.5px;
      line-height: 1.4;
    }
    .mdo-formula-atom-neg {
      border-color: color-mix(in srgb, var(--warning) 48%, var(--vscode-widget-border, var(--border)));
    }
    .mdo-formula-val {
      color: var(--vscode-foreground, var(--foreground));
      font-weight: 600;
    }
    .mdo-formula-atom-neg .mdo-formula-val {
      text-decoration: line-through;
      text-decoration-thickness: 1.5px;
      color: color-mix(in srgb, var(--warning) 80%, var(--vscode-foreground, var(--foreground)));
    }
    .mdo-formula-op {
      font-family: var(--monaco-monospace-font, ui-monospace, monospace);
      font-size: 10.5px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.03em;
      color: var(--vscode-descriptionForeground, var(--muted-foreground));
      padding: 0 2px;
    }
    .mdo-formula-paren {
      font-family: var(--monaco-monospace-font, ui-monospace, monospace);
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
    .mdo-popover-surface {
      background: color-mix(in srgb, var(--foreground) 9%, var(--card));
      border: 1.5px solid color-mix(in srgb, var(--foreground) 26%, var(--border));
      box-shadow: 0 18px 40px rgba(0, 0, 0, 0.65), 0 4px 12px rgba(0, 0, 0, 0.35);
    }
    .mdo-popover-header {
      background: color-mix(in srgb, var(--foreground) 13%, var(--card));
      border-bottom: 1px solid color-mix(in srgb, var(--foreground) 18%, var(--border));
    }
    .mdo-popover-clear-btn {
      padding: 2px 8px;
      border-radius: 5px;
      border: none;
      background: color-mix(in srgb, var(--foreground) 9%, transparent);
      color: var(--muted-foreground);
      font-size: 11px;
      font-weight: 500;
      line-height: 1.35;
      cursor: pointer;
      flex-shrink: 0;
    }
    .mdo-popover-clear-btn:hover {
      background: color-mix(in srgb, var(--foreground) 16%, transparent);
      color: var(--foreground);
    }
    .mdo-option-row { border-radius: 6px; }
    .mdo-option-row:hover { background: color-mix(in srgb, var(--foreground) 15%, var(--card)); }
    .mdo-option-selected { background: color-mix(in srgb, var(--success) 16%, var(--card)); }
    .mdo-option-implied {
      background: color-mix(in srgb, var(--success) 16%, var(--card));
      border-left: 2.5px dashed color-mix(in srgb, var(--success) 65%, transparent);
    }
    .mdo-opt-implied-sym { color: var(--success); }
    .mdo-opt-implied-hint { color: color-mix(in srgb, var(--success) 55%, var(--foreground)); }
    .mdo-option-conflict { background: color-mix(in srgb, var(--error) 18%, var(--card)); }
    .mdo-constraint-conflict-row {
      background: color-mix(in srgb, var(--error) 14%, var(--background));
      border: 1px solid color-mix(in srgb, var(--error) 55%, var(--border));
      color: color-mix(in srgb, var(--error) 55%, var(--foreground));
    }
    .mdo-opt-sym-hover { display: none; }
    .mdo-option-toggleable:hover .mdo-opt-sym-default { display: none; }
    .mdo-option-toggleable:hover .mdo-opt-sym-hover { display: inline; }
    .mdo-confidence-pill {
      display: inline-flex;
      align-items: center;
      padding: 1px 6px;
      border-radius: 999px;
      background: color-mix(in srgb, var(--foreground) 8%, transparent);
      color: var(--muted-foreground);
      font-family: var(--monaco-monospace-font, ui-monospace, monospace);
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
      border-radius: 5px;
      border: none;
      background: color-mix(in srgb, var(--foreground) 8%, transparent);
      color: var(--muted-foreground);
      font-size: 11px;
      line-height: 1.4;
    }
    #option-hover-card .mdo-formula-atom {
      border: none;
      border-radius: 5px;
      background: color-mix(in srgb, var(--foreground) 8%, transparent);
    }
    #option-hover-card .mdo-formula-atom-neg {
      background: color-mix(in srgb, var(--warning) 12%, transparent);
    }
    .mdo-backdrop { background: color-mix(in srgb, var(--background) 62%, transparent); backdrop-filter: blur(1.5px); }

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
