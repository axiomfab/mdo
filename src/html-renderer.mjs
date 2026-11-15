/**
 * Self-contained interactive HTML explorer generator for .mdo and .opt.md specifications.
 * Renders <Decision id="..." /> inline inside prose sentences as compact dropdown pills;
 * clicking opens the options menu, and hovering an option reveals its Pros, Cons, and implications.
 */

import fs from "node:fs";
import { parseXspecDocument } from "./frontmatter.mjs";
import { validateXspecMetadata } from "./schema.mjs";
import { validateXspecBody } from "./compiler.mjs";

/**
 * Strips ES module import/export syntax so core modules can be embedded in the single-file viewer.
 * @param {string} source
 * @returns {string}
 */
function stripModuleSyntax(source) {
  return source
    .replace(/^import\s+[^;]+?\s+from\s+["'][^"']+["'];?[ \t]*$/gm, "")
    .replace(/^export\s+(function|const|let|class)\b/gm, "$1")
    .replace(/<\/script>/gi, "<\\/script>");
}

/**
 * Reads a sibling `.mjs` module and strips ES module syntax for inline browser embedding.
 * @param {string} relativePath
 * @returns {string}
 */
function loadInlineModule(relativePath) {
  return stripModuleSyntax(fs.readFileSync(new URL(relativePath, import.meta.url), "utf8"));
}

const SAT_SOLVER_SOURCE = loadInlineModule("./sat-solver.mjs");
const FRONTMATTER_SOURCE = loadInlineModule("./frontmatter.mjs");
const SCHEMA_SOURCE = loadInlineModule("./schema.mjs");
const COMPILER_SOURCE = loadInlineModule("./compiler.mjs");

/**
 * Checks whether a value is a non-null plain object.
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Escapes HTML text for safe embedding inside `<title>`.
 * @param {string} str
 * @returns {string}
 */
function escapeHtmlText(str) {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Safely serializes JSON payload for embedding in an inline `<script>` block.
 * @param {unknown} payload
 * @returns {string}
 */
function safeJsonEmbed(payload) {
  return JSON.stringify(payload)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026");
}

/**
 * Renders a validated `.mdo` or `.opt.md` document into a standalone interactive HTML prototype.
 * @param {string} rawSource
 * @param {{
 *   highlightReactiveDefault?: boolean,
 *   vscodeWebview?: boolean,
 *   sidecarMode?: boolean,
 *   activeFile?: string,
 *   sidecarFiles?: string[]
 * }} [options={}]
 * @returns {string}
 */
export function renderInteractiveHtml(rawSource, options = {}) {
  if (!isPlainObject(options)) {
    throw new TypeError("CRITICAL: options must be a plain object.");
  }
  if (
    options.highlightReactiveDefault !== undefined &&
    typeof options.highlightReactiveDefault !== "boolean"
  ) {
    throw new TypeError(
      "CRITICAL: options.highlightReactiveDefault must be a boolean when provided."
    );
  }
  if (options.vscodeWebview !== undefined && typeof options.vscodeWebview !== "boolean") {
    throw new TypeError("CRITICAL: options.vscodeWebview must be a boolean when provided.");
  }
  if (options.sidecarMode !== undefined && typeof options.sidecarMode !== "boolean") {
    throw new TypeError("CRITICAL: options.sidecarMode must be a boolean when provided.");
  }
  if (options.activeFile !== undefined && typeof options.activeFile !== "string") {
    throw new TypeError("CRITICAL: options.activeFile must be a string when provided.");
  }
  if (options.sidecarFiles !== undefined && !Array.isArray(options.sidecarFiles)) {
    throw new TypeError("CRITICAL: options.sidecarFiles must be an array of strings when provided.");
  }

  const { metadata: rawMeta, body } = parseXspecDocument(rawSource);
  const metadata = validateXspecMetadata(rawMeta);
  const ast = validateXspecBody(body, metadata);
  const vscodeWebview = options.vscodeWebview === true;
  const sidecarMode = options.sidecarMode === true;
  const activeFile = typeof options.activeFile === "string" ? options.activeFile : "";
  const sidecarFiles = Array.isArray(options.sidecarFiles) ? options.sidecarFiles : [];
  const initialSourceExt = activeFile.trim().toLowerCase().endsWith(".opt.md")
    ? ".opt.md"
    : ".mdo";

  const initialPayload = {
    metadata,
    ast,
    highlightReactiveDefault:
      options.highlightReactiveDefault !== undefined
        ? options.highlightReactiveDefault
        : false,
    vscodeWebview,
    sidecarMode,
    activeFile,
  };

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtmlText(metadata.title)} — xspec</title>
  ${sidecarMode ? '<script src="/preload.js"></script>' : ""}
  <script src="https://www.gstatic.com/antigravity/web/dev/tailwindcss.min.js"></script>
  <style>
    ${vscodeWebview || sidecarMode ? `
    body {
      --background: var(--vscode-editor-background, #0d1117);
      --foreground: var(--vscode-editor-foreground, #e6edf3);
      --card: var(--vscode-editorWidget-background, #161b22);
      --border: var(--vscode-widget-border, #30363d);
      --card-border: var(--vscode-editorGroup-border, #262c36);
      --muted-foreground: var(--vscode-descriptionForeground, #8b949e);
      --primary: var(--vscode-button-background, #2563eb);
      --primary-foreground: var(--vscode-button-foreground, #ffffff);
      --accent: var(--vscode-textLink-foreground, #38bdf8);
      --success: var(--vscode-testing-iconPassed, #22c55e);
      --warning: var(--vscode-editorWarning-foreground, #eab308);
      --error: var(--vscode-errorForeground, #ef4444);
      --code-foreground: var(--vscode-textPreformat-foreground, #93c5fd);
    }
    ` : ""}
    .xspec-pill-open {
      background: color-mix(in srgb, var(--success) 20%, var(--card));
      border: 1.5px solid var(--success);
      color: color-mix(in srgb, var(--success) 65%, var(--foreground));
      box-shadow: 0 1px 6px color-mix(in srgb, var(--success) 18%, transparent);
    }
    .xspec-pill-open:hover {
      background: color-mix(in srgb, var(--success) 28%, var(--card));
    }
    .xspec-pill-undecided {
      background: color-mix(in srgb, var(--warning) 20%, var(--card));
      border: 1.5px dashed var(--warning);
      color: color-mix(in srgb, var(--warning) 70%, var(--foreground));
    }
    .xspec-pill-locked {
      background: color-mix(in srgb, var(--foreground) 10%, var(--card));
      border: 1.5px solid color-mix(in srgb, var(--foreground) 38%, var(--border));
      color: var(--foreground);
    }
    .xspec-pill-locked:hover {
      background: color-mix(in srgb, var(--foreground) 15%, var(--card));
    }
    .xspec-pill-conflict {
      background: color-mix(in srgb, var(--error) 22%, var(--card));
      border: 1.5px solid var(--error);
      color: color-mix(in srgb, var(--error) 75%, var(--foreground));
      box-shadow: 0 1px 6px color-mix(in srgb, var(--error) 22%, transparent);
    }
    .xspec-pill-conflict:hover {
      background: color-mix(in srgb, var(--error) 30%, var(--card));
    }
    .xspec-pill-active-trigger {
      position: relative;
      z-index: 45;
    }
    .xspec-popover-surface {
      background: color-mix(in srgb, var(--foreground) 9%, var(--card));
      border: 1.5px solid color-mix(in srgb, var(--foreground) 26%, var(--border));
      box-shadow: 0 18px 40px rgba(0, 0, 0, 0.65), 0 4px 12px rgba(0, 0, 0, 0.35);
    }
    .xspec-popover-header {
      background: color-mix(in srgb, var(--foreground) 13%, var(--card));
      border-bottom: 1px solid color-mix(in srgb, var(--foreground) 18%, var(--border));
    }
    .xspec-option-row:hover {
      background: color-mix(in srgb, var(--foreground) 15%, var(--card));
    }
    .xspec-option-selected {
      background: color-mix(in srgb, var(--success) 16%, var(--card));
    }
    .xspec-option-conflict {
      background: color-mix(in srgb, var(--error) 18%, var(--card));
    }
    .xspec-menu-conflict-banner {
      background: color-mix(in srgb, var(--error) 16%, var(--card));
      border-bottom: 1px solid color-mix(in srgb, var(--error) 45%, var(--border));
      color: color-mix(in srgb, var(--error) 75%, var(--foreground));
    }
    .xspec-backdrop {
      background: color-mix(in srgb, var(--background) 62%, transparent);
      backdrop-filter: blur(1.5px);
    }
  </style>
</head>
<body class="bg-[var(--background)] text-[var(--foreground)] antialiased min-h-screen">
  <div class="max-w-4xl mx-auto px-5 py-5 space-y-4">
    <!-- Minimal Document Toolbar -->
    <header class="sticky top-0 z-20 bg-[var(--card)] border border-[var(--border)] rounded-md px-3.5 py-2 flex flex-wrap items-center justify-between gap-3 shadow-sm text-xs">
      <div class="flex items-center gap-2.5">
        <nav class="flex items-center gap-1 bg-[var(--background)] p-0.5 rounded border border-[var(--border)]" role="tablist">
          <button data-tab="interactive" type="button" class="tab-btn px-2.5 py-1 rounded font-medium">
            Specification
          </button>
          <button data-tab="markdown" type="button" class="tab-btn px-2.5 py-1 rounded font-medium">
            .md Preview
          </button>
          <button id="tab-btn-source" data-tab="source" type="button" class="tab-btn px-2.5 py-1 rounded font-medium">
            ${initialSourceExt}
          </button>
        </nav>
        ${sidecarMode && sidecarFiles.length > 0
          ? `<select id="sidecar-file-select" class="px-2 py-1 rounded border border-[var(--border)] bg-[var(--background)] text-[var(--foreground)] max-w-[200px] truncate">${sidecarFiles.map((f) => `<option value="${escapeHtmlText(f)}"${f === activeFile ? " selected" : ""}>${escapeHtmlText(f)}</option>`).join("")}</select>`
          : ""}
        <span id="maturity-badge" class="text-[var(--muted-foreground)] font-mono"></span>
      </div>

      <div class="flex items-center gap-2">
        <label class="flex items-center gap-1.5 text-[var(--muted-foreground)] cursor-pointer select-none hover:text-[var(--foreground)]">
          <input id="toggle-reactive" type="checkbox" class="accent-[var(--primary)]" />
          Show reactive bounds
        </label>
        ${!vscodeWebview ? '<input id="viewer-file-input" type="file" accept=".mdo,.opt.md" class="hidden" /><button id="btn-open-file" type="button" class="px-2 py-1 rounded border border-[var(--border)] bg-[var(--background)] text-[var(--muted-foreground)] hover:text-[var(--foreground)] transition">Open File</button>' : ""}
        <button id="btn-toggle-comments" type="button" class="px-2 py-1 rounded border border-[var(--border)] bg-[var(--background)] text-[var(--muted-foreground)] hover:text-[var(--foreground)] transition">
          Comments (<span id="comments-count">0</span>)
        </button>
        ${vscodeWebview ? '<button id="btn-open-source" type="button" class="px-2 py-1 rounded border border-[var(--border)] bg-[var(--background)] text-[var(--muted-foreground)] hover:text-[var(--foreground)] transition">Raw Source</button>' : ""}
        <button id="btn-reset" type="button" class="px-2 py-1 rounded border border-[var(--border)] bg-[var(--background)] text-[var(--muted-foreground)] hover:text-[var(--foreground)] transition">
          Reset
        </button>
      </div>
    </header>

    <!-- Viewer File Load Error Banner -->
    <div id="viewer-file-error" role="alert" class="hidden rounded-md border border-[var(--error)] bg-[var(--card)] px-4 py-2.5 text-xs text-[var(--error)] flex items-center justify-between gap-3">
      <span id="viewer-file-error-text" class="break-words"></span>
      <button id="btn-dismiss-file-error" type="button" class="px-2 py-0.5 rounded border border-[var(--border)] text-[var(--muted-foreground)] hover:text-[var(--foreground)] shrink-0">Dismiss</button>
    </div>

    <!-- Clean Document Surface -->
    <main id="pane-interactive" class="bg-[var(--card)] border border-[var(--border)] rounded-lg px-7 py-6 space-y-3.5 leading-relaxed"></main>

    <!-- Inline Comments Panel -->
    <section id="comments-panel" class="hidden bg-[var(--card)] border border-[var(--border)] rounded-lg p-5 space-y-3 text-xs">
      <div class="flex items-center justify-between pb-2 border-b border-[var(--card-border)]">
        <span class="font-semibold text-[var(--foreground)]">Spec Review Comments</span>
        <span class="text-[var(--muted-foreground)]">Saved in <code class="text-[var(--code-foreground)]">comments:</code> frontmatter</span>
      </div>
      <div id="comments-list" class="space-y-2"></div>
      <form id="comment-form" class="flex flex-wrap items-center gap-2 pt-2 border-t border-[var(--card-border)]">
        <select id="comment-target" class="px-2 py-1.5 rounded border border-[var(--border)] bg-[var(--background)] text-[var(--foreground)]"></select>
        <input id="comment-input" type="text" placeholder="Add a review comment or question…" class="flex-1 min-w-[200px] px-2.5 py-1.5 rounded border border-[var(--border)] bg-[var(--background)] text-[var(--foreground)]" />
        <button type="submit" class="px-3 py-1.5 rounded bg-[var(--primary)] text-[var(--primary-foreground)] font-medium">Add Comment</button>
      </form>
    </section>

    <!-- Compiled Plain Markdown Pane -->
    <section id="pane-markdown" class="hidden bg-[var(--card)] border border-[var(--border)] rounded-lg p-5 space-y-3">
      <div class="flex items-center justify-between pb-2.5 border-b border-[var(--card-border)] text-xs">
        <span class="text-[var(--muted-foreground)]">Compiled <code class="text-[var(--code-foreground)]">SPEC.md</code> + Architecture Decision Records</span>
        <button id="btn-copy-md" type="button" class="px-2.5 py-1 rounded font-medium border border-[var(--border)] bg-[var(--background)] text-[var(--foreground)]">
          Copy .md
        </button>
      </div>
      <pre id="md-output" class="text-xs font-mono whitespace-pre-wrap leading-relaxed bg-[var(--background)] border border-[var(--border)] rounded p-4 overflow-x-auto text-[var(--code-foreground)]"></pre>
    </section>

    <!-- Live .mdo / .opt.md Source Pane -->
    <section id="pane-source" class="hidden bg-[var(--card)] border border-[var(--border)] rounded-lg p-5 space-y-3">
      <div class="flex items-center justify-between pb-2.5 border-b border-[var(--card-border)] text-xs">
        <span class="text-[var(--muted-foreground)]">Live <code id="source-ext-label" class="text-[var(--code-foreground)]">${initialSourceExt}</code> source</span>
        <button id="btn-copy-xspec" type="button" class="px-2.5 py-1 rounded font-medium border border-[var(--border)] bg-[var(--background)] text-[var(--foreground)]">
          Copy ${initialSourceExt}
        </button>
      </div>
      <pre id="xspec-output" class="text-xs font-mono whitespace-pre-wrap leading-relaxed bg-[var(--background)] border border-[var(--border)] rounded p-4 overflow-x-auto text-[var(--code-foreground)]"></pre>
    </section>
  </div>

  ${!vscodeWebview ? `
  <!-- Drag-and-Drop Overlay for Standalone Viewer -->
  <div id="viewer-drop-overlay" class="hidden fixed inset-0 z-50 flex items-center justify-center bg-[var(--background)]/85 backdrop-blur-sm pointer-events-none">
    <div class="rounded-lg border-2 border-dashed border-[var(--primary)] bg-[var(--card)] px-8 py-6 text-center shadow-lg">
      <div class="text-sm font-semibold text-[var(--foreground)]">Drop a .mdo or .opt.md specification to open</div>
      <div class="text-xs text-[var(--muted-foreground)] mt-1">Supports primary .mdo and Markdown-compatible .opt.md files</div>
    </div>
  </div>
  ` : ""}

  <!-- Backdrop Scrim to Separate Open Menu from Background Prose -->
  <div id="menu-backdrop" class="hidden fixed inset-0 z-40 xspec-backdrop"></div>

  <!-- Floating Inline Dropdown Menu Portal -->
  <div id="decision-menu" class="hidden fixed z-50 w-64 rounded-lg xspec-popover-surface overflow-hidden text-xs"></div>

  <!-- Floating Option Hover Pros/Cons Card Portal -->
  <div id="option-hover-card" class="hidden fixed z-50 w-80 rounded-lg xspec-popover-surface p-3.5 space-y-2.5 text-xs pointer-events-none"></div>

  <script>
    const INITIAL = ${safeJsonEmbed(initialPayload)};

${SAT_SOLVER_SOURCE}

    const { parseXspecDocument, serializeXspecDocument } = (function() {
${FRONTMATTER_SOURCE}
      return { parseXspecDocument, serializeXspecDocument };
    })();

    const { validateXspecMetadata, resolveDecisionState } = (function() {
${SCHEMA_SOURCE}
      return { validateXspecMetadata, resolveDecisionState };
    })();

    const { validateXspecBody } = (function() {
${COMPILER_SOURCE}
      return { validateXspecBody };
    })();

    function deepClone(v) {
      return JSON.parse(JSON.stringify(v));
    }

    const vscode = INITIAL.vscodeWebview && typeof acquireVsCodeApi === "function" ? acquireVsCodeApi() : null;
    let currentAst = deepClone(INITIAL.ast);

    let state = {
      metadata: deepClone(INITIAL.metadata),
      activeFile: INITIAL.activeFile || "",
      materializedSet: new Set(),
      highlightReactive: INITIAL.highlightReactiveDefault,
      activeTab: "interactive",
      showComments: Array.isArray(INITIAL.metadata.comments) && INITIAL.metadata.comments.length > 0,
      openMenuDecisionId: null,
      openTriggerEl: null,
      hoveredOptionId: null
    };

    function getActiveSourceExtLabel() {
      const name = typeof state.activeFile === "string" ? state.activeFile.trim().toLowerCase() : "";
      return name.endsWith(".opt.md") ? ".opt.md" : ".mdo";
    }

    function isSupportedViewerFileName(fileName) {
      if (typeof fileName !== "string") return false;
      const trimmed = fileName.trim();
      if (!trimmed) return false;
      const slashIdx = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf(String.fromCharCode(92)));
      const base = (slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : trimmed).toLowerCase();
      if (base.endsWith(".opt.md") && base.length > 7) return true;
      if (base.endsWith(".mdo") && base.length > 4) return true;
      return false;
    }

    function showViewerFileError(message) {
      const box = document.getElementById("viewer-file-error");
      const textEl = document.getElementById("viewer-file-error-text");
      if (textEl) textEl.textContent = String(message || "Failed to load specification file.");
      if (box) box.classList.remove("hidden");
    }

    function hideViewerFileError() {
      const box = document.getElementById("viewer-file-error");
      const textEl = document.getElementById("viewer-file-error-text");
      if (textEl) textEl.textContent = "";
      if (box) box.classList.add("hidden");
    }

    function applyLoadedViewerSource(fileName, rawText) {
      if (!isSupportedViewerFileName(fileName)) {
        showViewerFileError(
          "Unsupported file '" + String(fileName || "") + "'. Expected a .mdo or .opt.md specification."
        );
        return false;
      }
      try {
        const parsed = parseXspecDocument(rawText);
        const validatedMeta = validateXspecMetadata(parsed.metadata);
        const validatedAst = validateXspecBody(parsed.body, validatedMeta);
        INITIAL.metadata = deepClone(validatedMeta);
        INITIAL.ast = deepClone(validatedAst);
        INITIAL.activeFile = fileName;
        state.metadata = deepClone(validatedMeta);
        currentAst = deepClone(validatedAst);
        state.activeFile = fileName;
        state.materializedSet = new Set();
        state.showComments = Array.isArray(validatedMeta.comments) && validatedMeta.comments.length > 0;
        document.title = validatedMeta.title + " — xspec";
        hideViewerFileError();
        closeDecisionMenu();
        renderAll();
        return true;
      } catch (err) {
        showViewerFileError(err instanceof Error ? err.message : String(err));
        return false;
      }
    }

    async function readAndOpenViewerFile(file) {
      if (!file || typeof file.name !== "string") {
        showViewerFileError("CRITICAL: Selected or dropped item is not a readable file.");
        return false;
      }
      if (!isSupportedViewerFileName(file.name)) {
        showViewerFileError(
          "Unsupported file '" + file.name + "'. Expected a .mdo or .opt.md specification."
        );
        return false;
      }
      try {
        const text = await file.text();
        return applyLoadedViewerSource(file.name, text);
      } catch (err) {
        showViewerFileError(err instanceof Error ? err.message : String(err));
        return false;
      }
    }

    function escapeHtml(str) {
      return String(str)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
    }

    function resolveState() {
      const sat = resolveXspecSatState(state.metadata);
      return {
        effective: sat.effectiveSelections,
        impliedBy: sat.impliedBy,
        disabledOptions: sat.disabledOptions,
        conflicts: sat.conflicts,
        decisionConflicts: sat.decisionConflicts,
        isSatisfiable: sat.isSatisfiable,
        validCompletion: sat.validCompletion
      };
    }

    function matchesWhen(node, selectedOpt) {
      if (!selectedOpt) return false;
      if (node.operator === "is") return selectedOpt === node.values[0];
      if (node.operator === "in") return node.values.includes(selectedOpt);
      return !node.values.includes(selectedOpt);
    }

    function resolveChoice(decision, selectedOpt, field) {
      if (!selectedOpt) return "[TBD: " + decision.label + "]";
      const opt = decision.options[selectedOpt];
      if (field === "label") return opt.label;
      if (field === "summary") return opt.summary;
      return opt.tokens[field];
    }

    const LOCK_SVG_HTML = '<svg class="w-3 h-3 text-[var(--foreground)] opacity-75 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-label="Locked"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>';

    function buildInlineDecisionTrigger(id, resolved) {
      const d = state.metadata.decisions[id];
      const activeOptId = resolved.effective[id];

      if (state.materializedSet.has(id) && activeOptId) {
        return (
          '<span class="inline-flex items-baseline gap-1 font-semibold text-[var(--foreground)] border-b border-dotted border-[var(--success)]" title="Materialized to Markdown (click to re-open)">' +
            '<button type="button" data-unmaterialize="' + escapeHtml(id) + '" class="inline font-semibold text-[var(--foreground)] hover:text-[var(--primary)]">' +
              escapeHtml(d.options[activeOptId].label) +
            '</button>' +
          '</span>'
        );
      }

      const isLocked = d.status === "locked";
      const isImplied = d.selected === null && activeOptId !== null;
      const isOpenMenu = state.openMenuDecisionId === id;
      const decConflicts = resolved.decisionConflicts[id] || [];
      const hasConflict = decConflicts.length > 0;
      const labelText = activeOptId ? d.options[activeOptId].label : "Select " + d.label + "…";

      let pillStyle = "xspec-pill-open font-semibold";
      if (hasConflict) {
        pillStyle = "xspec-pill-conflict font-semibold";
      } else if (!activeOptId) {
        pillStyle = "xspec-pill-undecided font-semibold";
      } else if (isLocked) {
        pillStyle = "xspec-pill-locked font-medium";
      }
      if (isOpenMenu) {
        pillStyle += " xspec-pill-active-trigger";
      }

      const conflictIcon = hasConflict
        ? '<span class="text-[var(--error)] leading-none" title="' + escapeHtml(decConflicts.join(" ")) + '">⚠</span>'
        : "";
      const lockIcon = !hasConflict && isLocked ? LOCK_SVG_HTML : "";
      const impliedDot = !hasConflict && isImplied
        ? '<span class="w-1.5 h-1.5 rounded-full bg-[var(--accent)]" title="Implied by upstream decision"></span>'
        : "";

      return (
        '<button type="button" data-decision-trigger="' + escapeHtml(id) + '" aria-haspopup="listbox" aria-expanded="' + (isOpenMenu ? "true" : "false") + '" ' +
          (hasConflict ? 'title="' + escapeHtml(decConflicts.join(" ")) + '" ' : "") +
          (isLocked && !hasConflict ? 'title="Locked decision" ' : "") +
          'class="inline-flex items-center gap-1.5 px-2.5 py-0.5 mx-0.5 rounded-md text-xs align-baseline cursor-pointer transition ' + pillStyle + '">' +
          conflictIcon +
          lockIcon +
          impliedDot +
          '<span>' + escapeHtml(labelText) + '</span>' +
          '<span class="opacity-80 text-xs leading-none">▾</span>' +
        '</button>'
      );
    }

    function buildInlineChoiceSpan(node, resolved) {
      const d = state.metadata.decisions[node.id];
      const val = resolveChoice(d, resolved.effective[node.id], node.field);
      const monoClass = node.field !== "label" && node.field !== "summary"
        ? "px-1.5 py-0.5 rounded bg-[var(--background)] border border-[var(--border)] font-mono text-xs text-[var(--code-foreground)]"
        : "font-medium text-[var(--foreground)] border-b border-dotted border-[var(--muted-foreground)]";
      if (state.materializedSet.has(node.id)) {
        return '<span class="' + monoClass + '">' + escapeHtml(val) + "</span>";
      }
      return (
        '<span class="' + monoClass + '" title="Bound to ' + escapeHtml(d.label) + '">' +
          escapeHtml(val) +
        "</span>"
      );
    }

    function injectPlaceholders(escapedHtml, placeholders) {
      return escapedHtml.replace(/@@XSPEC_TOKEN_(\\d+)@@/g, (_, idxStr) => {
        const replacement = placeholders[Number(idxStr)];
        return replacement !== undefined ? replacement : "";
      });
    }

    function renderInlineMarkdown(text, placeholders) {
      let escaped = escapeHtml(text);
      escaped = escaped.replace(/\`([^\`]+)\`/g, (_, codeContent) => {
        return '<code class="px-1.5 py-0.5 rounded bg-[var(--background)] border border-[var(--border)] font-mono text-xs text-[var(--code-foreground)]">' + codeContent + '</code>';
      });
      escaped = escaped.replace(/\\*\\*([^*]+)\\*\\*/g, '<strong class="font-semibold text-[var(--foreground)]">$1</strong>');
      escaped = escaped.replace(/\\*([^*]+)\\*/g, '<em>$1</em>');
      return injectPlaceholders(escaped, placeholders);
    }

    function renderMarkdownChunkToHtml(md, placeholders) {
      const lines = md.split("\\n");
      const html = [];
      let inCode = false;
      let codeLang = "";
      let codeBuf = [];
      let listBuf = [];
      let paraBuf = [];

      const flushPara = () => {
        if (paraBuf.length > 0) {
          html.push('<p class="text-sm leading-7 text-[var(--foreground)]">' + renderInlineMarkdown(paraBuf.join(" "), placeholders) + "</p>");
          paraBuf = [];
        }
      };

      const flushList = () => {
        if (listBuf.length > 0) {
          html.push('<ul class="list-disc pl-5 space-y-1.5 text-sm leading-7">' + listBuf.join("") + "</ul>");
          listBuf = [];
        }
      };

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (line.trim().startsWith("\`\`\`")) {
          flushPara();
          flushList();
          if (!inCode) {
            inCode = true;
            codeLang = line.trim().slice(3).trim();
            codeBuf = [];
          } else {
            inCode = false;
            const langBadge = codeLang ? '<div class="text-xs font-mono text-[var(--muted-foreground)] pb-1.5 mb-2 border-b border-[var(--card-border)]">' + escapeHtml(codeLang) + "</div>" : "";
            const codeHtml = injectPlaceholders(escapeHtml(codeBuf.join("\\n")), placeholders);
            html.push('<div class="bg-[var(--background)] border border-[var(--border)] rounded-md p-3.5 my-2.5 overflow-x-auto">' + langBadge + '<pre class="text-xs font-mono leading-relaxed text-[var(--code-foreground)]">' + codeHtml + "</pre></div>");
          }
          continue;
        }
        if (inCode) {
          codeBuf.push(line);
          continue;
        }
        const trimmed = line.trim();
        if (!trimmed) {
          flushPara();
          flushList();
          continue;
        }
        if (trimmed === "---") {
          flushPara();
          flushList();
          html.push('<hr class="border-[var(--card-border)] my-4" />');
          continue;
        }
        if (trimmed.startsWith("# ")) {
          flushPara();
          flushList();
          html.push('<h1 class="text-xl font-bold tracking-tight pb-1 text-[var(--foreground)]">' + renderInlineMarkdown(trimmed.slice(2), placeholders) + "</h1>");
          continue;
        }
        if (trimmed.startsWith("## ")) {
          flushPara();
          flushList();
          html.push('<h2 class="text-base font-semibold pt-3 pb-1 border-b border-[var(--card-border)] text-[var(--foreground)]">' + renderInlineMarkdown(trimmed.slice(3), placeholders) + "</h2>");
          continue;
        }
        if (trimmed.startsWith("### ")) {
          flushPara();
          flushList();
          html.push('<h3 class="text-sm font-semibold pt-2 text-[var(--foreground)]">' + renderInlineMarkdown(trimmed.slice(4), placeholders) + "</h3>");
          continue;
        }
        if (trimmed.startsWith("> ")) {
          flushPara();
          flushList();
          html.push('<blockquote class="border-l-2 border-[var(--primary)] pl-3 py-1 my-2 text-xs text-[var(--muted-foreground)] bg-[var(--background)] rounded-r">' + renderInlineMarkdown(trimmed.slice(2), placeholders) + "</blockquote>");
          continue;
        }
        if (trimmed.startsWith("- ")) {
          flushPara();
          listBuf.push("<li>" + renderInlineMarkdown(trimmed.slice(2), placeholders) + "</li>");
          continue;
        }
        flushList();
        paraBuf.push(trimmed);
      }
      flushPara();
      flushList();
      return html.join("\\n");
    }

    function renderAstInteractive(nodes, resolved, placeholders) {
      let mdBuffer = "";
      const out = [];

      const flushMd = () => {
        if (mdBuffer.trim().length > 0) {
          out.push(renderMarkdownChunkToHtml(mdBuffer, placeholders));
        }
        mdBuffer = "";
      };

      nodes.forEach((node) => {
        if (node.type === "text") {
          mdBuffer += node.value;
          return;
        }
        if (node.type === "decision") {
          const idx = placeholders.length;
          placeholders.push(buildInlineDecisionTrigger(node.id, resolved));
          mdBuffer += "@@XSPEC_TOKEN_" + idx + "@@";
          return;
        }
        if (node.type === "choice") {
          const idx = placeholders.length;
          placeholders.push(buildInlineChoiceSpan(node, resolved));
          mdBuffer += "@@XSPEC_TOKEN_" + idx + "@@";
          return;
        }
        if (node.type === "when") {
          flushMd();
          const activeOpt = resolved.effective[node.decision];
          if (matchesWhen(node, activeOpt)) {
            const innerHtml = renderAstInteractive(node.children, resolved, placeholders);
            if (state.highlightReactive && !state.materializedSet.has(node.decision)) {
              const d = state.metadata.decisions[node.decision];
              const optLabel = activeOpt ? d.options[activeOpt].label : "";
              out.push(
                '<div class="border-l-2 border-[var(--accent)] pl-3.5 my-2 space-y-2">' +
                  '<div class="text-xs font-mono text-[var(--muted-foreground)]">Reactive · ' + escapeHtml(d.label + " = " + optLabel) + "</div>" +
                  innerHtml +
                "</div>"
              );
            } else {
              out.push(innerHtml);
            }
          }
        }
      });

      flushMd();
      return out.join("\\n");
    }

    function positionElementNear(el, anchorRect, preferRight) {
      const margin = 8;
      const rect = el.getBoundingClientRect();
      let left = preferRight ? anchorRect.right + 6 : anchorRect.left;
      let top = preferRight ? anchorRect.top : anchorRect.bottom + 5;

      if (preferRight) {
        if (left + rect.width > window.innerWidth - margin) {
          if (anchorRect.left - rect.width - 6 >= margin) {
            left = anchorRect.left - rect.width - 6;
          } else {
            left = Math.max(margin, window.innerWidth - rect.width - margin);
            top = anchorRect.bottom + 6;
          }
        }
      } else {
        if (left + rect.width > window.innerWidth - margin) {
          left = Math.max(margin, window.innerWidth - rect.width - margin);
        }
        if (top + rect.height > window.innerHeight - margin && anchorRect.top - rect.height - 5 >= margin) {
          top = anchorRect.top - rect.height - 5;
        }
      }

      if (top + rect.height > window.innerHeight - margin) {
        top = Math.max(margin, window.innerHeight - rect.height - margin);
      }

      el.style.left = Math.round(left) + "px";
      el.style.top = Math.round(top) + "px";
    }

    function hideHoverCard() {
      state.hoveredOptionId = null;
      const hoverCard = document.getElementById("option-hover-card");
      hoverCard.classList.add("hidden");
      hoverCard.innerHTML = "";
    }

    function closeDecisionMenu() {
      if (state.openTriggerEl) {
        state.openTriggerEl.classList.remove("xspec-pill-active-trigger");
      }
      state.openMenuDecisionId = null;
      state.openTriggerEl = null;
      hideHoverCard();
      document.getElementById("menu-backdrop").classList.add("hidden");
      const menu = document.getElementById("decision-menu");
      menu.classList.add("hidden");
      menu.innerHTML = "";
    }

    function showOptionHoverCard(decisionId, optId, rowEl) {
      const d = state.metadata.decisions[decisionId];
      if (!d || !d.options[optId]) return;
      state.hoveredOptionId = optId;

      const opt = d.options[optId];
      const resolved = resolveState();
      const candidateCheck = evaluateOptionCandidate(state.metadata, resolved.effective, decisionId, optId);

      const atomRe = new RegExp("\\b" + decisionId + "\\s*[!=]=\\s*" + optId + "\\b");
      const effects = (state.metadata.constraints || [])
        .filter((expr) => atomRe.test(expr))
        .map((expr) => formatConstraintExpr(expr, state.metadata.decisions));

      const conflictReasons = candidateCheck.reasons || [];

      const blockerBanner = conflictReasons.length > 0
        ? '<div class="rounded border border-[var(--error)] bg-[var(--background)] px-2 py-1 text-[var(--error)] space-y-0.5">' +
            conflictReasons.map((r) => "<div>⚠ " + escapeHtml(r) + "</div>").join("") +
          "</div>"
        : "";

      const hoverCard = document.getElementById("option-hover-card");
      hoverCard.innerHTML =
        '<div class="space-y-0.5 pb-2 border-b border-[var(--card-border)]">' +
          '<div class="font-semibold text-[var(--foreground)]">' + escapeHtml(opt.label) + "</div>" +
          (opt.summary ? '<div class="text-[var(--muted-foreground)] leading-snug">' + escapeHtml(opt.summary) + "</div>" : "") +
        "</div>" +
        blockerBanner +
        '<div class="space-y-1">' +
          '<div class="font-semibold text-[var(--success)]">Pros</div>' +
          '<ul class="space-y-1 text-[var(--foreground)]">' +
            opt.pros.map((p) => '<li class="flex gap-1.5 leading-snug"><span class="text-[var(--success)] font-bold">+</span><span>' + escapeHtml(p) + "</span></li>").join("") +
          "</ul>" +
        "</div>" +
        '<div class="space-y-1">' +
          '<div class="font-semibold text-[var(--warning)]">Cons</div>' +
          '<ul class="space-y-1 text-[var(--foreground)]">' +
            opt.cons.map((c) => '<li class="flex gap-1.5 leading-snug"><span class="text-[var(--warning)] font-bold">−</span><span>' + escapeHtml(c) + "</span></li>").join("") +
          "</ul>" +
        "</div>" +
        (effects.length > 0
          ? '<div class="pt-1.5 border-t border-[var(--card-border)] text-[var(--muted-foreground)]">' +
              '<span class="font-medium text-[var(--foreground)]">Constraints:</span> ' + escapeHtml(effects.join(" · ")) +
            "</div>"
          : "");

      hoverCard.classList.remove("hidden");
      const menuEl = document.getElementById("decision-menu");
      const menuRect = menuEl.getBoundingClientRect();
      const rowRect = rowEl.getBoundingClientRect();
      positionElementNear(hoverCard, {
        left: menuRect.left,
        right: menuRect.right,
        top: rowRect.top,
        bottom: menuRect.bottom
      }, true);
    }

    function openDecisionMenu(decisionId, triggerEl) {
      const d = state.metadata.decisions[decisionId];
      if (!d) return;
      if (state.openTriggerEl) {
        state.openTriggerEl.classList.remove("xspec-pill-active-trigger");
      }
      state.openMenuDecisionId = decisionId;
      state.openTriggerEl = triggerEl;
      triggerEl.classList.add("xspec-pill-active-trigger");
      hideHoverCard();

      const resolved = resolveState();
      const activeOptId = resolved.effective[decisionId];
      const decConflicts = resolved.decisionConflicts[decisionId] || [];
      const hasConflict = decConflicts.length > 0;
      const impliedTargets = new Set((resolved.impliedBy[decisionId] || []).map((i) => i.targetOptionId));
      const isLocked = d.status === "locked";

      const rowsHtml = Object.entries(d.options).map(([optId, opt]) => {
        const isSelected = activeOptId === optId;
        const candidateCheck = evaluateOptionCandidate(state.metadata, resolved.effective, decisionId, optId);
        const wouldConflict = candidateCheck.wouldConflict;
        const isExpectedByImplication = impliedTargets.has(optId);
        const isRowConflict = isSelected && hasConflict;
        const isDisabledClick = isLocked;
        const conflictTooltip = (candidateCheck.reasons || []).join("; ");
        const rowBgClass = isRowConflict
          ? "xspec-option-conflict font-semibold text-[var(--error)] "
          : isSelected
            ? "xspec-option-selected font-semibold text-[var(--foreground)] "
            : "text-[var(--foreground)] ";
        const leftSymbol = isRowConflict
          ? '<span class="text-[var(--error)] font-bold" title="Conflicts with active constraints">⚠</span>'
          : isSelected
            ? (isLocked ? LOCK_SVG_HTML : '<span class="text-[var(--success)] font-bold">✓</span>')
            : wouldConflict
              ? '<span class="inline-flex items-center justify-center w-4 h-4 rounded-full bg-[var(--warning)]/20 text-[var(--warning)] font-bold text-[11px]" title="' + escapeHtml(conflictTooltip) + '">!</span>'
              : "";
        return (
          '<button type="button" data-pick-decision="' + escapeHtml(decisionId) + '" data-pick-option="' + escapeHtml(optId) + '" ' +
            (isDisabledClick ? 'data-disabled-opt="true" ' : "") +
            (conflictTooltip ? 'title="' + escapeHtml(conflictTooltip) + '" ' : "") +
            'class="option-row xspec-option-row w-full text-left px-3 py-2.5 flex items-center justify-between gap-2 transition ' +
            rowBgClass + '">' +
            '<span class="flex items-center gap-2 min-w-0">' +
              '<span class="inline-flex items-center justify-center w-4 shrink-0">' + leftSymbol + "</span>" +
              '<span class="truncate">' + escapeHtml(opt.label) + "</span>" +
            "</span>" +
            '<span class="flex items-center gap-1.5 shrink-0">' +
              (isExpectedByImplication && !isSelected ? '<span class="px-1.5 py-0.5 rounded bg-[var(--background)] border border-[var(--border)] text-[10px] text-[var(--accent)]">Implied</span>' : "") +
              '<span class="text-[var(--muted-foreground)] opacity-75">›</span>' +
            "</span>" +
          "</button>"
        );
      }).join("");

      const conflictNoticeHtml = hasConflict
        ? '<div class="px-3 py-2 xspec-menu-conflict-banner space-y-1 leading-snug">' +
            decConflicts.map((msg) => '<div>⚠ ' + escapeHtml(msg) + "</div>").join("") +
          "</div>"
        : "";

      const clearRowHtml = !isLocked && activeOptId !== null
        ? '<button type="button" data-clear-decision="' + escapeHtml(decisionId) + '" class="xspec-option-row w-full text-left px-3 py-2 text-[var(--muted-foreground)] hover:text-[var(--foreground)] border-t border-[var(--border)]">Leave undecided</button>'
        : "";

      const lockCheck = isLocked
        ? { canLock: true, reason: null }
        : activeOptId
          ? canLockDecision(state.metadata, decisionId, activeOptId)
          : { canLock: false, reason: "Select an option before locking." };
      const lockDisabled = !isLocked && !lockCheck.canLock;

      const footerActions =
        '<div class="px-3 py-2 xspec-popover-header border-t border-[var(--border)] border-b-0 flex items-center justify-between gap-2">' +
          '<button type="button" data-lock="' + escapeHtml(decisionId) + '" ' +
            (lockDisabled ? 'disabled title="' + escapeHtml(lockCheck.reason || "Cannot lock") + '" ' : "") +
            'class="px-2.5 py-1 rounded border border-[var(--border)] bg-[var(--card)] font-medium text-[var(--foreground)] disabled:opacity-40 disabled:cursor-not-allowed hover:border-[var(--success)]">' +
            (isLocked ? "Unlock choice" : "Lock choice") +
          "</button>" +
          '<div class="flex items-center gap-1.5">' +
            '<button type="button" data-comment-decision="' + escapeHtml(decisionId) + '" class="px-2 py-1 rounded border border-[var(--border)] bg-[var(--card)] text-[var(--muted-foreground)] hover:text-[var(--foreground)]" title="Comment on this decision">Comment</button>' +
            (isLocked
              ? '<button type="button" data-materialize-one="' + escapeHtml(decisionId) + '" class="px-2.5 py-1 rounded bg-[var(--primary)] text-[var(--primary-foreground)] font-medium">Materialize → .md</button>'
              : "") +
          "</div>" +
        "</div>";

      const menu = document.getElementById("decision-menu");
      menu.innerHTML =
        '<div class="px-3 py-2 xspec-popover-header flex items-center justify-between">' +
          '<span class="font-semibold text-[var(--foreground)] truncate">' + escapeHtml(d.label) + "</span>" +
          (hasConflict
            ? '<span class="text-[var(--error)] font-mono">Conflict</span>'
            : isLocked
              ? '<span class="text-[var(--muted-foreground)] font-mono">Locked</span>'
              : '<span class="text-[var(--success)] font-mono">Open</span>') +
        "</div>" +
        conflictNoticeHtml +
        '<div id="decision-options-list" class="divide-y divide-[var(--border)]">' +
          rowsHtml +
        "</div>" +
        clearRowHtml +
        footerActions;

      document.getElementById("menu-backdrop").classList.remove("hidden");
      menu.classList.remove("hidden");
      positionElementNear(menu, triggerEl.getBoundingClientRect(), false);

      const listEl = document.getElementById("decision-options-list");
      listEl.addEventListener("mouseleave", () => {
        hideHoverCard();
      });
      menu.querySelectorAll(".option-row").forEach((row) => {
        row.addEventListener("mouseenter", () => {
          const optId = row.getAttribute("data-pick-option");
          if (optId) showOptionHoverCard(decisionId, optId, row);
        });
      });
    }

    function buildAdrMarkdown(ids, resolved) {
      const blocks = [];
      ids.forEach((id) => {
        const d = state.metadata.decisions[id];
        const sel = resolved.effective[id];
        if (!sel) return;
        const chosen = d.options[sel];
        const rejected = Object.entries(d.options)
          .filter(([k]) => k !== sel)
          .map(([, o]) => "  - **" + o.label + "**: Pros: " + o.pros.join("; ") + " | Cons: " + o.cons.join("; "));
        const lines = [
          "### ADR — " + d.label + ": " + chosen.label,
          "- **Status:** " + (state.materializedSet.has(id) ? "Materialized" : d.status === "locked" ? "Locked" : "Tentative"),
          ...(d.rationale && d.rationale.trim() ? ["- **Rationale:** " + d.rationale.trim()] : []),
          "- **Accepted Pros:** " + chosen.pros.join("; "),
          "- **Accepted Trade-offs:** " + chosen.cons.join("; "),
          ...(rejected.length > 0 ? ["- **Rejected Alternatives:**", ...rejected] : [])
        ];
        blocks.push(lines.join("\\n"));
      });
      return blocks.join("\\n\\n");
    }

    function renderAstPlain(nodes, targetSet, resolved) {
      const parts = [];
      nodes.forEach((node) => {
        if (node.type === "text") {
          parts.push(node.value);
          return;
        }
        if (node.type === "decision") {
          if (!targetSet.has(node.id)) {
            parts.push(node.raw);
            return;
          }
          const d = state.metadata.decisions[node.id];
          const sel = resolved.effective[node.id];
          parts.push(sel ? "**" + d.options[sel].label + "**" : "**[OPEN: " + d.label + "]**");
          return;
        }
        if (node.type === "choice") {
          if (!targetSet.has(node.id)) {
            parts.push(node.raw);
            return;
          }
          parts.push(resolveChoice(state.metadata.decisions[node.id], resolved.effective[node.id], node.field));
          return;
        }
        if (node.type === "when") {
          if (!targetSet.has(node.decision)) {
            parts.push(node.openRaw + renderAstPlain(node.children, targetSet, resolved) + "</When>");
            return;
          }
          if (matchesWhen(node, resolved.effective[node.decision])) {
            parts.push(renderAstPlain(node.children, targetSet, resolved).replace(/^\\n/, "").replace(/\\n$/, ""));
          }
        }
      });
      return parts.join("").replace(/\\n{3,}/g, "\\n\\n");
    }

    function serializeSimpleYaml(obj, indent) {
      const pad = " ".repeat(indent);
      const lines = [];
      Object.entries(obj).forEach(([k, v]) => {
        if (v === undefined) return;
        if (v === null) lines.push(pad + k + ": null");
        else if (typeof v === "boolean" || typeof v === "number") lines.push(pad + k + ": " + String(v));
        else if (typeof v === "string") lines.push(pad + k + ": " + JSON.stringify(v));
        else if (Array.isArray(v)) {
          if (v.length === 0) lines.push(pad + k + ": []");
          else {
            lines.push(pad + k + ":");
            v.forEach((item) => lines.push(pad + "  - " + JSON.stringify(item)));
          }
        } else if (typeof v === "object") {
          const keys = Object.keys(v);
          if (keys.length === 0) lines.push(pad + k + ": {}");
          else {
            lines.push(pad + k + ":");
            lines.push(...serializeSimpleYaml(v, indent + 2));
          }
        }
      });
      return lines;
    }

    function generateCompiledMarkdown(resolved) {
      const allIds = Object.keys(state.metadata.decisions);
      let body = renderAstPlain(currentAst, new Set(allIds), resolved).trim();
      const adr = buildAdrMarkdown(allIds, resolved);
      if (adr) {
        body += "\\n\\n---\\n\\n## Architecture Decision Records\\n\\n" + adr;
      }
      return body + "\\n";
    }

    function generateLiveXspec(resolved) {
      const matIds = Array.from(state.materializedSet);
      let body = renderAstPlain(currentAst, state.materializedSet, resolved).trim();
      if (matIds.length > 0) {
        const adr = buildAdrMarkdown(matIds, resolved);
        if (adr) body += "\\n\\n---\\n\\n## Architecture Decision Records\\n\\n" + adr;
      }
      const remaining = {};
      Object.entries(state.metadata.decisions).forEach(([id, d]) => {
        if (state.materializedSet.has(id)) return;
        const cleanOpts = {};
        Object.entries(d.options).forEach(([oId, o]) => {
          cleanOpts[oId] = {
            label: o.label,
            ...(o.summary ? { summary: o.summary } : {}),
            pros: o.pros,
            cons: o.cons,
            ...(Object.keys(o.tokens || {}).length ? { tokens: o.tokens } : {})
          };
        });
        remaining[id] = {
          label: d.label,
          category: d.category,
          status: d.status,
          selected: d.selected !== null ? d.selected : resolved.effective[id],
          rationale: d.rationale || "",
          options: cleanOpts
        };
      });

      if (Object.keys(remaining).length === 0) {
        return body + "\\n";
      }
      const remainingConstraints = (state.metadata.constraints || []).filter(
        (expr) => !matIds.some((id) => new RegExp("\\\\b" + id + "\\\\s*[!=]=").test(expr))
      );
      const comments = Array.isArray(state.metadata.comments) ? state.metadata.comments : [];
      const yaml = serializeSimpleYaml({
        title: state.metadata.title,
        version: state.metadata.version,
        decisions: remaining,
        ...(remainingConstraints.length > 0 ? { constraints: remainingConstraints } : {}),
        ...(comments.length > 0 ? { comments } : {})
      }, 0).join("\\n");
      return "---\\n" + yaml + "\\n---\\n\\n" + body + "\\n";
    }

    async function getSidecarWorkspaceUri() {
      const search = new URLSearchParams(window.location.search);
      const fromUrl = search.get("workspaceUri");
      if (fromUrl) return fromUrl;
      if (window.sidecar && typeof window.sidecar.getWorkspaceUris === "function") {
        try {
          const uris = await window.sidecar.getWorkspaceUris();
          if (uris && uris.length > 0) return uris[0];
        } catch {}
      }
      return "";
    }

    async function notifyHostSync() {
      const resolved = resolveState();
      const content = generateLiveXspec(resolved);
      if (vscode) {
        vscode.postMessage({ type: "syncDocument", content });
      } else if (INITIAL.sidecarMode && INITIAL.activeFile) {
        const search = new URLSearchParams(window.location.search);
        const wsUri = await getSidecarWorkspaceUri();
        const token = search.get("token") || "";
        const saveParams = new URLSearchParams();
        if (wsUri) saveParams.set("workspaceUri", wsUri);
        if (token) saveParams.set("token", token);
        const saveUrl = "/api/save" + (saveParams.toString() ? "?" + saveParams.toString() : "");
        const fetchFn = window.sidecar && typeof window.sidecar.fetch === "function"
          ? window.sidecar.fetch.bind(window.sidecar)
          : fetch;
        fetchFn(saveUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ file: INITIAL.activeFile, content, workspaceUri: wsUri || undefined })
        }).catch((err) => console.error("[xspec] save failed:", err));
      }
    }

    function renderCommentsPanel() {
      const comments = Array.isArray(state.metadata.comments) ? state.metadata.comments : [];
      const openCount = comments.filter((c) => !c.resolved).length;
      document.getElementById("comments-count").textContent = String(openCount);
      const panel = document.getElementById("comments-panel");
      panel.classList.toggle("hidden", !state.showComments);

      const selectEl = document.getElementById("comment-target");
      const prevTarget = selectEl.value;
      const targets = [
        '<option value="general">General Spec</option>',
        ...Object.entries(state.metadata.decisions).map(
          ([id, d]) => '<option value="' + escapeHtml(id) + '">' + escapeHtml(d.label) + "</option>"
        )
      ];
      selectEl.innerHTML = targets.join("");
      if (prevTarget && (prevTarget === "general" || state.metadata.decisions[prevTarget])) {
        selectEl.value = prevTarget;
      }

      const listEl = document.getElementById("comments-list");
      if (comments.length === 0) {
        listEl.innerHTML = '<div class="text-[var(--muted-foreground)]">No comments yet. Click "Comment" in any decision menu or add one below.</div>';
        return;
      }
      listEl.innerHTML = comments.map((c) => {
        const targetLabel = c.target === "general"
          ? "General Spec"
          : (state.metadata.decisions[c.target] ? state.metadata.decisions[c.target].label : c.target);
        return (
          '<div class="rounded border border-[var(--border)] bg-[var(--background)] px-3 py-2 flex items-start justify-between gap-3 ' + (c.resolved ? "opacity-60" : "") + '">' +
            '<div class="space-y-1 min-w-0">' +
              '<div class="flex items-center gap-2 text-[var(--muted-foreground)]">' +
                '<span class="px-1.5 py-0.5 rounded bg-[var(--card)] border border-[var(--border)] text-[var(--foreground)] font-medium">' + escapeHtml(targetLabel) + "</span>" +
                (c.resolved ? '<span class="text-[var(--success)]">Resolved</span>' : "") +
              "</div>" +
              '<div class="text-[var(--foreground)] break-words">' + escapeHtml(c.text) + "</div>" +
            "</div>" +
            '<div class="flex items-center gap-1.5 shrink-0">' +
              '<button type="button" data-toggle-comment="' + escapeHtml(c.id) + '" class="px-2 py-0.5 rounded border border-[var(--border)] text-[var(--muted-foreground)] hover:text-[var(--foreground)]">' +
                (c.resolved ? "Reopen" : "Resolve") +
              "</button>" +
              '<button type="button" data-delete-comment="' + escapeHtml(c.id) + '" class="px-2 py-0.5 rounded border border-[var(--border)] text-[var(--error)] hover:bg-[var(--card)]">Delete</button>' +
            "</div>" +
          "</div>"
        );
      }).join("");
    }

    function renderAll() {
      const resolved = resolveState();
      const allIds = Object.keys(state.metadata.decisions);
      const lockedCount = allIds.filter((id) => state.metadata.decisions[id].status === "locked" || state.materializedSet.has(id)).length;

      document.getElementById("toggle-reactive").checked = state.highlightReactive;
      document.getElementById("maturity-badge").textContent = lockedCount + "/" + allIds.length + " locked";
      const extLabel = getActiveSourceExtLabel();
      const sourceTabBtn = document.getElementById("tab-btn-source");
      if (sourceTabBtn) sourceTabBtn.textContent = extLabel;
      const sourceExtCode = document.getElementById("source-ext-label");
      if (sourceExtCode) sourceExtCode.textContent = extLabel;
      const copySourceBtn = document.getElementById("btn-copy-xspec");
      if (copySourceBtn && copySourceBtn.textContent !== "Copied!") {
        copySourceBtn.textContent = "Copy " + extLabel;
      }
      renderCommentsPanel();

      document.querySelectorAll(".tab-btn").forEach((btn) => {
        const isCurrent = btn.getAttribute("data-tab") === state.activeTab;
        btn.className = "tab-btn px-2.5 py-1 rounded font-medium transition " +
          (isCurrent ? "bg-[var(--primary)] text-[var(--primary-foreground)]" : "text-[var(--muted-foreground)] hover:text-[var(--foreground)]");
      });

      document.getElementById("pane-interactive").classList.toggle("hidden", state.activeTab !== "interactive");
      document.getElementById("pane-markdown").classList.toggle("hidden", state.activeTab !== "markdown");
      document.getElementById("pane-source").classList.toggle("hidden", state.activeTab !== "source");

      if (state.activeTab === "interactive") {
        const placeholders = [];
        let html = renderAstInteractive(currentAst, resolved, placeholders);
        if (state.materializedSet.size > 0) {
          const adrPlaceholders = [];
          const adrMd = "## Architecture Decision Records\\n\\n" + buildAdrMarkdown(Array.from(state.materializedSet), resolved);
          html += '<hr class="border-[var(--card-border)] my-5" />' + renderMarkdownChunkToHtml(adrMd, adrPlaceholders);
        }
        document.getElementById("pane-interactive").innerHTML = html;
      } else if (state.activeTab === "markdown") {
        document.getElementById("md-output").textContent = generateCompiledMarkdown(resolved);
      } else {
        document.getElementById("xspec-output").textContent = generateLiveXspec(resolved);
      }
    }

    document.addEventListener("change", (e) => {
      if (e.target.id === "toggle-reactive") {
        state.highlightReactive = e.target.checked;
        closeDecisionMenu();
        renderAll();
      }
    });

    document.addEventListener("click", (e) => {
      const triggerBtn = e.target.closest("[data-decision-trigger]");
      if (triggerBtn) {
        const id = triggerBtn.getAttribute("data-decision-trigger");
        if (state.openMenuDecisionId === id) {
          closeDecisionMenu();
          renderAll();
        } else {
          renderAll();
          const freshTrigger = document.querySelector('[data-decision-trigger="' + id + '"]') || triggerBtn;
          openDecisionMenu(id, freshTrigger);
        }
        return;
      }

      const pickBtn = e.target.closest("[data-pick-option]");
      if (pickBtn) {
        if (pickBtn.getAttribute("data-disabled-opt") === "true") {
          return;
        }
        const decId = pickBtn.getAttribute("data-pick-decision");
        const optId = pickBtn.getAttribute("data-pick-option");
        if (decId && optId) {
          state.metadata.decisions[decId].selected = optId;
          closeDecisionMenu();
          renderAll();
          notifyHostSync();
        }
        return;
      }

      const clearBtn = e.target.closest("[data-clear-decision]");
      if (clearBtn) {
        const decId = clearBtn.getAttribute("data-clear-decision");
        if (decId) {
          state.metadata.decisions[decId].selected = null;
          closeDecisionMenu();
          renderAll();
          notifyHostSync();
        }
        return;
      }

      const btn = e.target.closest("button");
      if (btn) {
        if (btn.id === "btn-open-file") {
          const inputEl = document.getElementById("viewer-file-input");
          if (inputEl) inputEl.click();
          return;
        }
        if (btn.id === "btn-dismiss-file-error") {
          hideViewerFileError();
          return;
        }
        if (btn.id === "btn-toggle-comments") {
          state.showComments = !state.showComments;
          renderAll();
          return;
        }
        if (btn.id === "btn-open-source") {
          if (vscode) vscode.postMessage({ type: "openSource" });
          return;
        }
        if (btn.id === "btn-reset") {
          state.metadata = deepClone(INITIAL.metadata);
          currentAst = deepClone(INITIAL.ast);
          state.materializedSet = new Set();
          closeDecisionMenu();
          renderAll();
          notifyHostSync();
          return;
        }
        if (btn.id === "btn-copy-md") {
          navigator.clipboard.writeText(document.getElementById("md-output").textContent || "");
          btn.textContent = "Copied!";
          setTimeout(() => { btn.textContent = "Copy .md"; }, 1200);
          return;
        }
        if (btn.id === "btn-copy-xspec") {
          navigator.clipboard.writeText(document.getElementById("xspec-output").textContent || "");
          btn.textContent = "Copied!";
          setTimeout(() => { btn.textContent = "Copy " + getActiveSourceExtLabel(); }, 1200);
          return;
        }
        const tab = btn.getAttribute("data-tab");
        if (tab) {
          state.activeTab = tab;
          closeDecisionMenu();
          renderAll();
          return;
        }
        const lockId = btn.getAttribute("data-lock");
        if (lockId) {
          const d = state.metadata.decisions[lockId];
          const resolved = resolveState();
          if (d.status === "open") {
            const eff = resolved.effective[lockId];
            if (eff && canLockDecision(state.metadata, lockId, eff).canLock) {
              d.selected = eff;
              d.status = "locked";
            }
          } else {
            d.status = "open";
          }
          renderAll();
          notifyHostSync();
          const freshTrigger = document.querySelector('[data-decision-trigger="' + lockId + '"]');
          if (freshTrigger) openDecisionMenu(lockId, freshTrigger);
          return;
        }
        const commentDec = btn.getAttribute("data-comment-decision");
        if (commentDec) {
          state.showComments = true;
          closeDecisionMenu();
          renderAll();
          const targetEl = document.getElementById("comment-target");
          if (targetEl) targetEl.value = commentDec;
          const inputEl = document.getElementById("comment-input");
          if (inputEl) inputEl.focus();
          return;
        }
        const toggleCommentId = btn.getAttribute("data-toggle-comment");
        if (toggleCommentId) {
          const list = Array.isArray(state.metadata.comments) ? state.metadata.comments : [];
          const found = list.find((c) => c.id === toggleCommentId);
          if (found) found.resolved = !found.resolved;
          renderAll();
          notifyHostSync();
          return;
        }
        const deleteCommentId = btn.getAttribute("data-delete-comment");
        if (deleteCommentId) {
          const list = Array.isArray(state.metadata.comments) ? state.metadata.comments : [];
          state.metadata.comments = list.filter((c) => c.id !== deleteCommentId);
          renderAll();
          notifyHostSync();
          return;
        }
        const matOne = btn.getAttribute("data-materialize-one");
        if (matOne) {
          state.materializedSet.add(matOne);
          closeDecisionMenu();
          renderAll();
          notifyHostSync();
          return;
        }
        const unmat = btn.getAttribute("data-unmaterialize");
        if (unmat) {
          state.materializedSet.delete(unmat);
          closeDecisionMenu();
          renderAll();
          notifyHostSync();
          return;
        }
      }

      if (!e.target.closest("#decision-menu")) {
        if (state.openMenuDecisionId !== null) {
          closeDecisionMenu();
          renderAll();
        }
      }
    });

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && state.openMenuDecisionId !== null) {
        closeDecisionMenu();
        renderAll();
      }
    });

    window.addEventListener("scroll", () => {
      if (state.openMenuDecisionId && state.openTriggerEl) {
        const menu = document.getElementById("decision-menu");
        if (!menu.classList.contains("hidden")) {
          positionElementNear(menu, state.openTriggerEl.getBoundingClientRect(), false);
        }
        hideHoverCard();
      }
    }, { passive: true });

    document.getElementById("comment-form").addEventListener("submit", (e) => {
      e.preventDefault();
      const inputEl = document.getElementById("comment-input");
      const targetEl = document.getElementById("comment-target");
      const text = inputEl.value.trim();
      if (!text) return;
      if (!Array.isArray(state.metadata.comments)) state.metadata.comments = [];
      state.metadata.comments.push({
        id: "c" + Date.now().toString(36),
        target: targetEl.value || "general",
        text,
        resolved: false,
        created_at: new Date().toISOString()
      });
      inputEl.value = "";
      state.showComments = true;
      renderAll();
      notifyHostSync();
    });

    window.addEventListener("message", (event) => {
      const msg = event.data;
      if (msg && msg.type === "externalUpdate" && msg.metadata && msg.ast) {
        state.metadata = msg.metadata;
        currentAst = msg.ast;
        closeDecisionMenu();
        renderAll();
      }
    });

    if (INITIAL.sidecarMode) {
      const fileSel = document.getElementById("sidecar-file-select");
      if (fileSel) {
        fileSel.addEventListener("change", async () => {
          const params = new URLSearchParams(window.location.search);
          const wsUri = await getSidecarWorkspaceUri();
          if (wsUri) params.set("workspaceUri", wsUri);
          params.set("file", fileSel.value);
          const fetchFn = window.sidecar && typeof window.sidecar.fetch === "function"
            ? window.sidecar.fetch.bind(window.sidecar)
            : fetch;
          const res = await fetchFn("/api/render?" + params.toString());
          const html = await res.text();
          document.open();
          document.write(html);
          document.close();
        });
      }
    }

    if (!INITIAL.vscodeWebview) {
      const viewerFileInput = document.getElementById("viewer-file-input");
      if (viewerFileInput) {
        viewerFileInput.addEventListener("change", () => {
          const file = viewerFileInput.files && viewerFileInput.files[0];
          if (file) {
            readAndOpenViewerFile(file);
          }
          viewerFileInput.value = "";
        });
      }

      let dragDepth = 0;
      const dropOverlay = document.getElementById("viewer-drop-overlay");
      const setDropVisible = (visible) => {
        if (dropOverlay) dropOverlay.classList.toggle("hidden", !visible);
      };
      const hasFilePayload = (e) =>
        Boolean(e.dataTransfer && Array.from(e.dataTransfer.types || []).includes("Files"));

      window.addEventListener("dragenter", (e) => {
        if (!hasFilePayload(e)) return;
        e.preventDefault();
        dragDepth += 1;
        setDropVisible(true);
      });
      window.addEventListener("dragover", (e) => {
        if (!hasFilePayload(e)) return;
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
      });
      window.addEventListener("dragleave", (e) => {
        if (!hasFilePayload(e)) return;
        e.preventDefault();
        dragDepth = Math.max(0, dragDepth - 1);
        if (dragDepth === 0) setDropVisible(false);
      });
      window.addEventListener("drop", (e) => {
        e.preventDefault();
        dragDepth = 0;
        setDropVisible(false);
        const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
        if (file) {
          readAndOpenViewerFile(file);
        }
      });
    }

    renderAll();
  </script>
</body>
</html>`;
}
