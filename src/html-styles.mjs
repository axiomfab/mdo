/**
 * Native VS Code / Antigravity Markdown Preview stylesheet and configuration validation
 * for `.mdo` and `.opt.md` interactive specification viewers.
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
 * typography, full-bleed docked top panel (`#xspec-top-panel`), and interactive pill styling.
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
    body.xspec-viewer-body {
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
      --xspec-md-rule-border: rgba(255, 255, 255, 0.18);
      --xspec-md-th-border: rgba(255, 255, 255, 0.69);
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
        --xspec-md-rule-border: rgba(0, 0, 0, 0.18);
        --xspec-md-th-border: rgba(0, 0, 0, 0.69);
      }
    }` : ""}
    ${options.vscodeWebview ? webviewSemanticTokens : ""}
    body.vscode-light, html.light {
      --xspec-md-rule-border: rgba(0, 0, 0, 0.18);
      --xspec-md-th-border: rgba(0, 0, 0, 0.69);
    }
    html, body.xspec-viewer-body {
      margin: 0;
      padding: 0;
      background-color: var(--vscode-editor-background, var(--background));
      color: var(--vscode-editor-foreground, var(--foreground));
      word-wrap: break-word;
    }
    .hidden { display: none !important; }

    /* Native docked IDE top panel */
    #xspec-top-panel {
      position: sticky;
      top: 0;
      z-index: 20;
      width: 100%;
      box-sizing: border-box;
      min-height: 34px;
      padding: 0 26px;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      background: var(--vscode-editorGroupHeader-tabsBackground, var(--vscode-editorWidget-background, var(--card)));
      border-bottom: 1px solid var(--vscode-panel-border, var(--vscode-editorGroup-border, var(--border)));
      font-family: var(--vscode-font-family, -apple-system, BlinkMacSystemFont, "Segoe WPC", "Segoe UI", system-ui, sans-serif);
      font-size: 12px;
      line-height: 1.4;
      user-select: none;
    }
    #xspec-top-panel .xspec-panel-group {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
    }
    #xspec-top-panel .xspec-panel-tabs {
      display: flex;
      align-items: stretch;
      gap: 6px;
    }
    #xspec-top-panel .tab-btn {
      height: 34px;
      padding: 0 8px;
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
    }
    #xspec-top-panel .tab-btn:hover {
      color: var(--vscode-panelTitle-activeForeground, var(--vscode-foreground, var(--foreground)));
    }
    #xspec-top-panel .tab-btn.tab-btn-active {
      color: var(--vscode-panelTitle-activeForeground, var(--vscode-foreground, var(--foreground)));
      border-bottom-color: var(--vscode-panelTitle-activeBorder, var(--vscode-focusBorder, var(--primary)));
    }
    #xspec-top-panel .xspec-toolbar-sep {
      width: 1px;
      height: 14px;
      background: var(--vscode-panel-border, var(--border));
      opacity: 0.8;
    }
    #xspec-top-panel .xspec-toolbar-btn {
      height: 22px;
      padding: 0 7px;
      border-radius: 3px;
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
    #xspec-top-panel .xspec-toolbar-btn:hover {
      background: var(--vscode-toolbar-hoverBackground, rgba(90, 93, 94, 0.31));
    }
    #xspec-top-panel .xspec-toolbar-btn.xspec-toolbar-btn-active {
      background: var(--vscode-toolbar-activeBackground, rgba(99, 102, 103, 0.31));
      border-color: var(--vscode-contrastActiveBorder, transparent);
    }
    #xspec-top-panel .xspec-toolbar-toggle {
      height: 22px;
      padding: 0 6px;
      border-radius: 3px;
      color: var(--vscode-descriptionForeground, var(--muted-foreground));
      font-size: 11.5px;
      display: inline-flex;
      align-items: center;
      gap: 5px;
      cursor: pointer;
    }
    #xspec-top-panel .xspec-toolbar-toggle:hover {
      background: var(--vscode-toolbar-hoverBackground, rgba(90, 93, 94, 0.31));
      color: var(--vscode-foreground, var(--foreground));
    }
    #xspec-top-panel #maturity-badge {
      color: var(--vscode-descriptionForeground, var(--muted-foreground));
      font-family: var(--monaco-monospace-font, var(--vscode-editor-font-family, ui-monospace, monospace));
      font-size: 11px;
      padding: 0 4px;
    }
    #sidecar-file-select {
      height: 22px;
      padding: 0 6px;
      border-radius: 2px;
      font-size: 11.5px;
      background: var(--vscode-dropdown-background, var(--background));
      color: var(--vscode-dropdown-foreground, var(--foreground));
      border: 1px solid var(--vscode-dropdown-border, var(--border));
      max-width: 240px;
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
    #xspec-document-shell {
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
      border-bottom: 1px solid var(--xspec-md-rule-border);
    }
    #pane-interactive h2 {
      font-size: 1.5em;
      padding-bottom: 0.3em;
      border-bottom: 1px solid var(--xspec-md-rule-border);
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
      border-bottom: 1px solid var(--xspec-md-rule-border);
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
      border-bottom: 1px solid var(--xspec-md-th-border);
      padding: 5px 10px;
      font-weight: 600;
    }
    #pane-interactive td {
      padding: 5px 10px;
    }
    #pane-interactive table > tbody > tr + tr > td {
      border-top: 1px solid var(--xspec-md-rule-border);
    }

    /* Secondary preview / raw source tabs inside #xspec-document-shell */
    #pane-markdown .xspec-subpane-bar,
    #pane-source .xspec-subpane-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding-bottom: 8px;
      margin-bottom: 12px;
      border-bottom: 1px solid var(--xspec-md-rule-border);
      font-family: var(--vscode-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif);
      font-size: 12px;
    }
    #pane-markdown pre,
    #pane-source pre {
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

    /* Interactive xspec pills, choice chips, and reactive bounds */
    .xspec-pill-open {
      background: color-mix(in srgb, var(--success) 11%, color-mix(in srgb, var(--foreground) 6%, var(--card)));
      border: 1.5px solid color-mix(in srgb, var(--success) 52%, var(--muted-foreground));
      color: color-mix(in srgb, var(--success) 32%, var(--foreground));
    }
    .xspec-pill-open:hover {
      background: color-mix(in srgb, var(--success) 16%, color-mix(in srgb, var(--foreground) 8%, var(--card)));
    }
    .xspec-pill-undecided {
      background: color-mix(in srgb, var(--warning) 10%, color-mix(in srgb, var(--foreground) 5%, var(--card)));
      border: 1.5px dashed color-mix(in srgb, var(--warning) 55%, var(--muted-foreground));
      color: color-mix(in srgb, var(--warning) 42%, var(--foreground));
    }
    .xspec-pill-locked {
      background: color-mix(in srgb, var(--success) 4%, color-mix(in srgb, var(--foreground) 8%, var(--card)));
      border: 1.5px solid color-mix(in srgb, var(--success) 18%, color-mix(in srgb, var(--foreground) 34%, var(--border)));
      color: color-mix(in srgb, var(--success) 10%, var(--foreground));
    }
    .xspec-pill-locked:hover {
      background: color-mix(in srgb, var(--success) 6%, color-mix(in srgb, var(--foreground) 12%, var(--card)));
    }
    .xspec-pill-conflict {
      background: color-mix(in srgb, var(--error) 12%, color-mix(in srgb, var(--foreground) 5%, var(--card)));
      border: 1.5px solid color-mix(in srgb, var(--error) 58%, var(--muted-foreground));
      color: color-mix(in srgb, var(--error) 48%, var(--foreground));
    }
    .xspec-pill-conflict:hover {
      background: color-mix(in srgb, var(--error) 18%, color-mix(in srgb, var(--foreground) 7%, var(--card)));
    }
    .xspec-pill-active-trigger { position: relative; z-index: 45; }
    .xspec-decision-pill.xspec-decision-hover-target {
      outline: 2px solid var(--accent);
      outline-offset: 2px;
      box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 24%, transparent);
    }
    .xspec-decision-pill {
      display: inline-flex;
      align-items: center;
      gap: 0.35rem;
      font-family: var(--vscode-font-family, inherit);
      font-size: 0.88em;
      line-height: 1.35;
      padding: 1px 8px;
      margin: 0 2px;
      border-radius: 4px;
      font-weight: 600;
      cursor: pointer;
      transition: background 120ms ease, border-color 120ms ease;
      vertical-align: baseline;
    }
    .xspec-materialized-value {
      font-weight: 600;
      color: var(--foreground);
      border-bottom: 1px dotted var(--success);
      cursor: pointer;
    }
    .xspec-choice-chip {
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
    .xspec-choice-pending { border-style: dashed; color: var(--warning); }
    .xspec-reactive-highlight { border-color: var(--accent); }
    xspec-when { display: inline; }
    xspec-when[data-layout="block"] { display: block; margin: 0.5rem 0; }
    .xspec-when-reactive[data-layout="block"] {
      border-left: 2px solid var(--accent);
      padding-left: 0.875rem;
      margin: 0.65rem 0;
    }
    .xspec-when-reactive[data-layout="block"]::before {
      content: attr(data-reactive-label);
      display: block;
      font-family: var(--monaco-monospace-font, ui-monospace, monospace);
      font-size: 0.72rem;
      color: var(--muted-foreground);
      margin-bottom: 0.25rem;
    }
    xspec-when-group {
      display: block;
      margin: 12px 0;
      border: 1px dashed var(--vscode-panel-border, var(--border));
      border-radius: 4px;
      background: color-mix(in srgb, var(--card) 75%, transparent);
    }
    .xspec-when-group-bar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
      padding: 5px 10px;
      font-family: var(--vscode-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif);
      font-size: 12px;
      line-height: 1.4;
    }
    .xspec-when-group-title {
      color: var(--vscode-descriptionForeground, var(--muted-foreground));
      font-weight: 500;
    }
    .xspec-when-group-tabs {
      display: inline-flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 4px;
    }
    .xspec-when-branch-btn {
      padding: 1px 7px;
      border-radius: 4px;
      border: 1px solid color-mix(in srgb, var(--accent) 42%, var(--vscode-widget-border, var(--border)));
      background: var(--vscode-editor-background, var(--background));
      color: var(--vscode-foreground, var(--foreground));
      font-size: 11.5px;
      font-weight: 600;
      line-height: 1.4;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      text-align: left;
      cursor: pointer;
    }
    .xspec-when-branch-btn:hover {
      background: color-mix(in srgb, var(--accent) 12%, var(--vscode-editor-background, var(--background)));
      border-color: color-mix(in srgb, var(--accent) 70%, var(--vscode-widget-border, var(--border)));
    }
    .xspec-when-branch-btn.xspec-when-branch-btn-active {
      border-color: var(--vscode-focusBorder, var(--primary));
      background: color-mix(in srgb, var(--primary) 18%, var(--card));
      font-weight: 600;
    }
    .xspec-when-group-compound .xspec-when-group-bar {
      flex-direction: column;
      align-items: stretch;
      gap: 6px;
      padding: 7px 10px;
    }
    .xspec-when-group-compound .xspec-when-group-tabs {
      display: flex;
      flex-direction: column;
      align-items: stretch;
      gap: 5px;
      width: 100%;
    }
    .xspec-when-branch-btn.xspec-when-branch-formula {
      width: 100%;
      padding: 4px 8px;
      border-radius: 4px;
      background: color-mix(in srgb, var(--foreground) 3%, transparent);
      border: 1px solid color-mix(in srgb, var(--border) 70%, transparent);
      font-weight: 400;
    }
    .xspec-when-branch-btn.xspec-when-branch-formula:hover {
      background: color-mix(in srgb, var(--foreground) 6%, transparent);
      border-color: var(--vscode-focusBorder, var(--border));
    }
    .xspec-when-branch-btn.xspec-when-branch-formula.xspec-when-branch-btn-active {
      border-color: var(--vscode-focusBorder, var(--primary));
      background: color-mix(in srgb, var(--primary) 12%, var(--card));
      font-weight: 400;
    }
    .xspec-when-branch-chevron {
      display: inline-block;
      font-size: 11px;
      color: var(--vscode-descriptionForeground, var(--muted-foreground));
      transition: transform 120ms ease;
      flex-shrink: 0;
    }
    .xspec-when-branch-btn-active .xspec-when-branch-chevron,
    .xspec-when-single-toggle[aria-expanded="true"] .xspec-when-branch-chevron {
      transform: rotate(90deg);
      color: var(--vscode-foreground, var(--foreground));
    }
    .xspec-formula {
      display: inline-flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 5px;
    }
    .xspec-formula-atom {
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
    .xspec-formula-atom-neg {
      border-color: color-mix(in srgb, var(--warning) 48%, var(--vscode-widget-border, var(--border)));
    }
    .xspec-formula-val {
      color: var(--vscode-foreground, var(--foreground));
      font-weight: 600;
    }
    .xspec-formula-atom-neg .xspec-formula-val {
      text-decoration: line-through;
      text-decoration-thickness: 1.5px;
      color: color-mix(in srgb, var(--warning) 80%, var(--vscode-foreground, var(--foreground)));
    }
    .xspec-formula-op {
      font-family: var(--monaco-monospace-font, ui-monospace, monospace);
      font-size: 10.5px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.03em;
      color: var(--vscode-descriptionForeground, var(--muted-foreground));
      padding: 0 2px;
    }
    .xspec-formula-paren {
      font-family: var(--monaco-monospace-font, ui-monospace, monospace);
      font-size: 13px;
      font-weight: 600;
      color: var(--vscode-descriptionForeground, var(--muted-foreground));
    }
    .xspec-when-single-toggle {
      width: 100%;
      text-align: left;
      padding: 0;
      border: none;
      background: transparent;
      color: var(--vscode-descriptionForeground, var(--muted-foreground));
      font-size: 12px;
      font-weight: 500;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
      cursor: pointer;
    }
    .xspec-when-single-toggle:hover {
      color: var(--vscode-foreground, var(--foreground));
    }
    .xspec-when-branch-panel {
      border-top: 1px dashed var(--vscode-panel-border, var(--border));
      padding: 12px 14px 4px 14px;
    }
    .xspec-when-branch-caption {
      font-family: var(--vscode-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif);
      font-size: 11.5px;
      color: var(--vscode-descriptionForeground, var(--muted-foreground));
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
      margin-bottom: 8px;
    }
    .xspec-when-inline-badge {
      display: inline-flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 5px;
      padding: 1px 6px;
      margin: 0 2px;
      border-radius: 3px;
      border: 1px dashed var(--warning);
      background: color-mix(in srgb, var(--warning) 12%, var(--card));
      color: var(--vscode-descriptionForeground, var(--muted-foreground));
      font-family: var(--vscode-font-family, inherit);
      font-size: 0.84em;
      line-height: 1.35;
      cursor: pointer;
    }
    .xspec-when-inline-preview {
      border-bottom: 1px dashed var(--warning);
      padding: 0 2px;
    }
    xspec-constraint[hidden] { display: none; }
    .xspec-popover-surface {
      background: color-mix(in srgb, var(--foreground) 9%, var(--card));
      border: 1.5px solid color-mix(in srgb, var(--foreground) 26%, var(--border));
      box-shadow: 0 18px 40px rgba(0, 0, 0, 0.65), 0 4px 12px rgba(0, 0, 0, 0.35);
    }
    .xspec-popover-header {
      background: color-mix(in srgb, var(--foreground) 13%, var(--card));
      border-bottom: 1px solid color-mix(in srgb, var(--foreground) 18%, var(--border));
    }
    .xspec-option-row:hover { background: color-mix(in srgb, var(--foreground) 15%, var(--card)); }
    .xspec-option-selected { background: color-mix(in srgb, var(--success) 16%, var(--card)); }
    .xspec-option-conflict { background: color-mix(in srgb, var(--error) 18%, var(--card)); }
    .xspec-opt-sym-hover { display: none; }
    .xspec-option-toggleable:hover .xspec-opt-sym-default { display: none; }
    .xspec-option-toggleable:hover .xspec-opt-sym-hover { display: inline; }
    .xspec-opt-deselect-hint { color: var(--vscode-descriptionForeground, var(--muted-foreground)); opacity: 0.78; }
    .xspec-option-toggleable:hover .xspec-opt-deselect-hint { opacity: 1; color: var(--foreground); }
    .xspec-confidence-stars { display: inline-flex; align-items: center; gap: 1px; }
    .xspec-star-slot { position: relative; width: 11px; height: 11px; display: inline-block; flex-shrink: 0; }
    .xspec-star-bg { color: var(--border); display: block; }
    .xspec-star-fill { position: absolute; inset: 0; overflow: hidden; }
    .xspec-star-fg { color: var(--accent); display: block; }
    .xspec-backdrop { background: color-mix(in srgb, var(--background) 62%, transparent); backdrop-filter: blur(1.5px); }
  </style>`;
}
