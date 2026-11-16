/**
 * Self-contained interactive HTML explorer generator for `.mdo` and `.opt.md` specifications.
 * Uses the `unified` / `remark` / `rehype` AST pipeline for initial HAST rendering and embeds
 * the bundled `XspecRuntime` browser script for live SAT resolution and offset-based persistence.
 */

import fs from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { parseXspecAst } from "./compiler.mjs";
import { renderMdastToHtml } from "./rehype-xspec.mjs";

let cachedBrowserRuntime = null;

/**
 * Loads the prebuilt sibling `browser-runtime.bundle.js` (VSIX bundle mode) or builds it once
 * in memory via `esbuild` with pure-JS `decode-named-character-reference` resolution.
 * @returns {string}
 */
function loadBrowserRuntimeBundle() {
  if (cachedBrowserRuntime !== null) {
    return cachedBrowserRuntime;
  }

  const siblingBundleUrl = new URL("./browser-runtime.bundle.js", import.meta.url);
  if (fs.existsSync(siblingBundleUrl)) {
    cachedBrowserRuntime = fs.readFileSync(siblingBundleUrl, "utf8").replace(/<\/script/gi, "<\\/script");
    return cachedBrowserRuntime;
  }

  const require = createRequire(import.meta.url);
  const esbuild = require("esbuild");
  const entryPath = fileURLToPath(new URL("./browser-runtime-entry.mjs", import.meta.url));
  const decodePath = fileURLToPath(import.meta.resolve("decode-named-character-reference"));

  const built = esbuild.buildSync({
    entryPoints: [entryPath],
    bundle: true,
    write: false,
    format: "iife",
    globalName: "XspecRuntime",
    platform: "browser",
    target: ["es2020"],
    minify: true,
    alias: {
      "decode-named-character-reference": decodePath,
    },
  });

  cachedBrowserRuntime = built.outputFiles[0].text.replace(/<\/script/gi, "<\\/script");
  return cachedBrowserRuntime;
}

/**
 * Checks whether a value is a non-null plain object.
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Escapes HTML special characters for safe attribute/title interpolation.
 * @param {string} str
 * @returns {string}
 */
function escapeHtmlText(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Safely serializes JSON payloads for inline `<script>` embedding.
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
 * Validates `renderInteractiveHtml` options strictly.
 * @param {unknown} options
 * @returns {{
 *   highlightReactiveDefault: boolean,
 *   vscodeWebview: boolean,
 *   sidecarMode: boolean,
 *   activeFile: string,
 *   sidecarFiles: string[]
 * }}
 */
function validateRendererOptions(options) {
  if (!isPlainObject(options)) {
    throw new TypeError("CRITICAL: options must be a plain object.");
  }
  for (const key of Object.keys(options)) {
    if (
      key !== "highlightReactiveDefault" &&
      key !== "vscodeWebview" &&
      key !== "sidecarMode" &&
      key !== "activeFile" &&
      key !== "sidecarFiles"
    ) {
      throw new TypeError(`CRITICAL: Unknown option '${key}' in renderInteractiveHtml.`);
    }
  }
  if (
    options.highlightReactiveDefault !== undefined &&
    typeof options.highlightReactiveDefault !== "boolean"
  ) {
    throw new TypeError("CRITICAL: options.highlightReactiveDefault must be a boolean when provided.");
  }
  if (options.vscodeWebview !== undefined && typeof options.vscodeWebview !== "boolean") {
    throw new TypeError("CRITICAL: options.vscodeWebview must be a boolean when provided.");
  }
  if (options.sidecarMode !== undefined && typeof options.sidecarMode !== "boolean") {
    throw new TypeError("CRITICAL: options.sidecarMode must be a boolean when provided.");
  }
  if (options.vscodeWebview === true && options.sidecarMode === true) {
    throw new Error("CRITICAL: options.vscodeWebview and options.sidecarMode cannot both be true.");
  }
  if (options.activeFile !== undefined && typeof options.activeFile !== "string") {
    throw new TypeError("CRITICAL: options.activeFile must be a string when provided.");
  }
  /** @type {string[]} */
  let sidecarFiles = [];
  if (options.sidecarFiles !== undefined) {
    if (!Array.isArray(options.sidecarFiles)) {
      throw new TypeError("CRITICAL: options.sidecarFiles must be an array of file paths when provided.");
    }
    sidecarFiles = options.sidecarFiles.map((entry, idx) => {
      if (typeof entry !== "string" || !entry.trim()) {
        throw new TypeError(`CRITICAL: options.sidecarFiles[${idx}] must be a non-empty string.`);
      }
      return entry.trim();
    });
  }
  return {
    highlightReactiveDefault: options.highlightReactiveDefault === true,
    vscodeWebview: options.vscodeWebview === true,
    sidecarMode: options.sidecarMode === true,
    activeFile: typeof options.activeFile === "string" ? options.activeFile : "",
    sidecarFiles,
  };
}

/**
 * Renders the CSS block for xspec pills, HAST typography elements, and reactive callouts.
 * @param {boolean} embeddedHost
 * @returns {string}
 */
function renderStylesheet(embeddedHost) {
  return `<style>
    ${embeddedHost ? `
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
    }` : ""}
    .xspec-pill-open {
      background: color-mix(in srgb, var(--success) 20%, var(--card));
      border: 1.5px solid var(--success);
      color: color-mix(in srgb, var(--success) 65%, var(--foreground));
      box-shadow: 0 1px 6px color-mix(in srgb, var(--success) 18%, transparent);
    }
    .xspec-pill-open:hover { background: color-mix(in srgb, var(--success) 28%, var(--card)); }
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
    .xspec-pill-locked:hover { background: color-mix(in srgb, var(--foreground) 15%, var(--card)); }
    .xspec-pill-conflict {
      background: color-mix(in srgb, var(--error) 22%, var(--card));
      border: 1.5px solid var(--error);
      color: color-mix(in srgb, var(--error) 75%, var(--foreground));
      box-shadow: 0 1px 6px color-mix(in srgb, var(--error) 22%, transparent);
    }
    .xspec-pill-conflict:hover { background: color-mix(in srgb, var(--error) 30%, var(--card)); }
    .xspec-pill-active-trigger { position: relative; z-index: 45; }
    .xspec-decision-pill {
      display: inline-flex; align-items: center; gap: 0.35rem; padding: 0.1rem 0.6rem;
      margin: 0 0.15rem; border-radius: 0.375rem; font-size: 0.78rem; font-weight: 600;
      cursor: pointer; transition: background 120ms ease, border-color 120ms ease; vertical-align: baseline;
    }
    .xspec-materialized-value {
      font-weight: 600; color: var(--foreground); border-bottom: 1px dotted var(--success); cursor: pointer;
    }
    .xspec-choice-chip {
      padding: 0.05rem 0.4rem; border-radius: 0.25rem; font-family: ui-monospace, monospace;
      font-size: 0.78rem; background: var(--background); border: 1px solid var(--border);
      color: var(--code-foreground); cursor: pointer;
    }
    .xspec-choice-pending { border-style: dashed; color: var(--warning); }
    .xspec-reactive-highlight { border-color: var(--accent); }
    xspec-when { display: inline; }
    xspec-when[data-layout="block"] { display: block; margin: 0.5rem 0; }
    .xspec-when-reactive[data-layout="block"] {
      border-left: 2px solid var(--accent); padding-left: 0.875rem; margin: 0.65rem 0;
    }
    .xspec-when-reactive[data-layout="block"]::before {
      content: attr(data-reactive-label); display: block; font-family: ui-monospace, monospace;
      font-size: 0.72rem; color: var(--muted-foreground); margin-bottom: 0.25rem;
    }
    xspec-constraint[hidden] { display: none; }
    .xspec-h1 { font-size: 1.35rem; font-weight: 700; letter-spacing: -0.015em; margin: 0.4rem 0 0.75rem; }
    .xspec-h2 { font-size: 1.05rem; font-weight: 600; padding-bottom: 0.25rem; margin: 1.1rem 0 0.5rem; border-bottom: 1px solid var(--card-border); }
    .xspec-h3 { font-size: 0.92rem; font-weight: 600; margin: 0.75rem 0 0.35rem; }
    .xspec-prose-p { font-size: 0.88rem; line-height: 1.75; margin: 0.45rem 0; }
    .xspec-list { list-style: disc; padding-left: 1.25rem; font-size: 0.88rem; line-height: 1.7; margin: 0.4rem 0; }
    .xspec-code-block { background: var(--background); border: 1px solid var(--border); border-radius: 0.375rem; padding: 0.85rem; margin: 0.65rem 0; overflow-x: auto; }
    .xspec-code-pre, .xspec-inline-code { font-family: ui-monospace, monospace; font-size: 0.78rem; color: var(--code-foreground); }
    .xspec-inline-code { background: var(--background); border: 1px solid var(--border); padding: 0.1rem 0.35rem; border-radius: 0.25rem; }
    .xspec-blockquote { border-left: 2px solid var(--primary); padding: 0.35rem 0.75rem; margin: 0.5rem 0; background: var(--background); color: var(--muted-foreground); font-size: 0.84rem; }
    .xspec-table { width: 100%; border-collapse: collapse; margin: 0.75rem 0; font-size: 0.84rem; }
    .xspec-table th, .xspec-table td { border: 1px solid var(--border); padding: 0.4rem 0.6rem; text-align: left; }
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
    .xspec-menu-conflict-banner {
      background: color-mix(in srgb, var(--error) 16%, var(--card));
      border-bottom: 1px solid color-mix(in srgb, var(--error) 45%, var(--border));
      color: color-mix(in srgb, var(--error) 75%, var(--foreground));
    }
    .xspec-backdrop { background: color-mix(in srgb, var(--background) 62%, transparent); backdrop-filter: blur(1.5px); }
  </style>`;
}

/**
 * Renders the client-side interactive script powered by `XspecRuntime` and offset splicing.
 * Top-level declarations are intentionally global so `node:vm` viewer tests inspect helpers directly.
 * @param {Record<string, unknown>} initialPayload
 * @param {string} browserRuntimeBundle
 * @returns {string}
 */
function renderClientScript(initialPayload, browserRuntimeBundle) {
  return `<script>
    ${browserRuntimeBundle}

    const INITIAL = ${safeJsonEmbed(initialPayload)};
    const {
      parseXspecAst,
      renderMdastToHtml,
      compileToMarkdown,
      spliceDecisionSelection,
      spliceDecisionStatus,
      spliceCommentsUpdate,
      spliceMaterializeDecisions,
      resolveXspecSatState,
      evaluateOptionCandidate,
      canLockDecision,
      formatConstraintExpr
    } = XspecRuntime;

    const vscode = INITIAL.vscodeWebview && typeof acquireVsCodeApi === "function" ? acquireVsCodeApi() : null;
    let liveSource = INITIAL.rawSource;
    let parsedAst = parseXspecAst(liveSource);
    let sidecarUndoStack = [];
    let sidecarRedoStack = [];
    let pendingSidecarSaves = 0;

    let state = {
      activeFile: INITIAL.activeFile || "",
      materializedSet: new Set(),
      highlightReactive: INITIAL.highlightReactiveDefault,
      activeTab: "interactive",
      showComments: Array.isArray(parsedAst.metadata.comments) && parsedAst.metadata.comments.length > 0,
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
      return (base.endsWith(".opt.md") && base.length > 7) || (base.endsWith(".mdo") && base.length > 4);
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

    function escapeHtml(str) {
      return String(str)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
    }

    function applyLoadedViewerSource(fileName, rawText) {
      if (!isSupportedViewerFileName(fileName)) {
        showViewerFileError("Unsupported file '" + String(fileName || "") + "'. Expected a .mdo or .opt.md specification.");
        return false;
      }
      try {
        const nextAst = parseXspecAst(rawText);
        INITIAL.rawSource = rawText;
        INITIAL.activeFile = fileName;
        liveSource = rawText;
        parsedAst = nextAst;
        state.activeFile = fileName;
        state.materializedSet = new Set();
        state.showComments = Array.isArray(nextAst.metadata.comments) && nextAst.metadata.comments.length > 0;
        document.title = nextAst.metadata.title + " — xspec";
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
        showViewerFileError("Unsupported file '" + file.name + "'. Expected a .mdo or .opt.md specification.");
        return false;
      }
      try {
        return applyLoadedViewerSource(file.name, await file.text());
      } catch (err) {
        showViewerFileError(err instanceof Error ? err.message : String(err));
        return false;
      }
    }

    function computeLiveOutputWithEdits() {
      if (state.materializedSet.size === 0) {
        return { content: liveSource, baseSource: null, edits: null };
      }
      const res = spliceMaterializeDecisions(liveSource, {
        parsedAst,
        decisionIds: Array.from(state.materializedSet)
      });
      return { content: res.output, baseSource: liveSource, edits: res.edits };
    }

    function computeLiveOutput() {
      return computeLiveOutputWithEdits().content;
    }

    function getSidecarFetch() {
      if (typeof window !== "undefined" && window.sidecar && typeof window.sidecar.fetch === "function") {
        return window.sidecar.fetch.bind(window.sidecar);
      }
      return typeof fetch === "function" ? fetch : null;
    }

    async function getSidecarWorkspaceUri() {
      const searchStr = typeof window !== "undefined" && window.location && typeof window.location.search === "string"
        ? window.location.search
        : "";
      const search = new URLSearchParams(searchStr);
      const fromUrl = search.get("workspaceUri");
      if (fromUrl) return fromUrl;
      if (typeof window !== "undefined" && window.sidecar && typeof window.sidecar.getWorkspaceUris === "function") {
        try {
          const uris = await window.sidecar.getWorkspaceUris();
          if (uris && uris.length > 0) return uris[0];
        } catch {}
      }
      return "";
    }

    function notifyHostSync(baseSource, edits) {
      const resolved = state.materializedSet.size === 0
        ? { content: liveSource, baseSource, edits }
        : computeLiveOutputWithEdits();
      if (vscode) {
        const canSendEdits = typeof resolved.baseSource === "string" && Array.isArray(resolved.edits);
        vscode.postMessage({
          type: "syncDocument",
          content: resolved.content,
          ...(canSendEdits ? { baseSource: resolved.baseSource, edits: resolved.edits } : {})
        });
        return Promise.resolve();
      }
      ${initialPayload.sidecarMode ? `if (INITIAL.sidecarMode && state.activeFile) {
        const fetchFn = getSidecarFetch();
        if (!fetchFn) return Promise.resolve();
        pendingSidecarSaves += 1;
        return (async () => {
          try {
            const searchStr = typeof window !== "undefined" && window.location && typeof window.location.search === "string"
              ? window.location.search
              : "";
            const search = new URLSearchParams(searchStr);
            const wsUri = await getSidecarWorkspaceUri();
            const token = search.get("token") || "";
            const saveParams = new URLSearchParams();
            if (wsUri) saveParams.set("workspaceUri", wsUri);
            if (token) saveParams.set("token", token);
            const saveUrl = "/api/save" + (saveParams.toString() ? "?" + saveParams.toString() : "");
            await fetchFn(saveUrl, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                file: state.activeFile,
                content: resolved.content,
                ...(wsUri ? { workspaceUri: wsUri } : {})
              })
            });
          } catch (err) {
            console.error("[xspec] sidecar save failed:", err);
          } finally {
            pendingSidecarSaves = Math.max(0, pendingSidecarSaves - 1);
          }
        })();
      }` : ""}
      return Promise.resolve();
    }

    function positionElementNear(el, anchorRect, preferRight) {
      const margin = 8;
      const rect = el.getBoundingClientRect();
      let left = preferRight ? anchorRect.right + 6 : anchorRect.left;
      let top = preferRight ? anchorRect.top : anchorRect.bottom + 5;
      if (preferRight && left + rect.width > window.innerWidth - margin) {
        left = anchorRect.left - rect.width - 6 >= margin
          ? anchorRect.left - rect.width - 6
          : Math.max(margin, window.innerWidth - rect.width - margin);
      } else if (!preferRight && left + rect.width > window.innerWidth - margin) {
        left = Math.max(margin, window.innerWidth - rect.width - margin);
      }
      if (!preferRight && top + rect.height > window.innerHeight - margin && anchorRect.top - rect.height - 5 >= margin) {
        top = anchorRect.top - rect.height - 5;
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

    const LOCK_ICON_SVG = '<svg class="w-3 h-3 text-[var(--foreground)] opacity-75 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-label="Locked"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>';

    function showOptionHoverCard(decisionId, optId, rowEl) {
      const d = parsedAst.metadata.decisions[decisionId];
      if (!d || !d.options[optId]) return;
      state.hoveredOptionId = optId;
      const opt = d.options[optId];
      const resolved = parsedAst.constraintGraph.resolved;
      const candidateCheck = evaluateOptionCandidate(parsedAst.metadata, resolved.effectiveSelections, decisionId, optId);
      const atomRe = new RegExp("\\\\b" + decisionId + "\\\\s*[!=]=\\\\s*" + optId + "\\\\b");
      const effects = (parsedAst.metadata.constraints || [])
        .filter((expr) => atomRe.test(expr))
        .map((expr) => formatConstraintExpr(expr, parsedAst.metadata.decisions));
      const conflictReasons = candidateCheck.reasons || [];
      const bannerHtml = conflictReasons.length > 0
        ? '<div class="rounded border border-[var(--error)] bg-[var(--background)] px-2 py-1 text-[var(--error)]">' +
            conflictReasons.map((r) => "<div>! " + escapeHtml(r) + "</div>").join("") + "</div>"
        : "";
      const hoverCard = document.getElementById("option-hover-card");
      hoverCard.innerHTML =
        '<div class="space-y-0.5 pb-2 border-b border-[var(--card-border)]"><div class="font-semibold">' + escapeHtml(opt.label) + "</div>" +
        (opt.summary ? '<div class="text-[var(--muted-foreground)]">' + escapeHtml(opt.summary) + "</div>" : "") + "</div>" + bannerHtml +
        '<div><div class="font-semibold text-[var(--success)]">Pros</div><ul class="space-y-1">' +
        opt.pros.map((p) => "<li>+ " + escapeHtml(p) + "</li>").join("") + "</ul></div>" +
        '<div><div class="font-semibold text-[var(--warning)]">Cons</div><ul class="space-y-1">' +
        opt.cons.map((c) => "<li>- " + escapeHtml(c) + "</li>").join("") + "</ul></div>" +
        (effects.length > 0 ? '<div class="pt-1 border-t border-[var(--card-border)] text-[var(--muted-foreground)]">Constraints: ' + escapeHtml(effects.join(" | ")) + "</div>" : "");
      hoverCard.classList.remove("hidden");
      positionElementNear(hoverCard, {
        left: document.getElementById("decision-menu").getBoundingClientRect().left,
        right: document.getElementById("decision-menu").getBoundingClientRect().right,
        top: rowEl.getBoundingClientRect().top,
        bottom: rowEl.getBoundingClientRect().bottom
      }, true);
    }

    function openDecisionMenu(decisionId, triggerEl) {
      const meta = parsedAst.metadata;
      const d = meta.decisions[decisionId];
      if (!d) return;
      if (state.openTriggerEl) state.openTriggerEl.classList.remove("xspec-pill-active-trigger");
      state.openMenuDecisionId = decisionId;
      state.openTriggerEl = triggerEl;
      triggerEl.classList.add("xspec-pill-active-trigger");
      hideHoverCard();

      const resolved = parsedAst.constraintGraph.resolved;
      const activeOptId = resolved.effectiveSelections[decisionId];
      const decConflicts = resolved.decisionConflicts[decisionId] || [];
      const hasConflict = decConflicts.length > 0;
      const impliedTargets = new Set((resolved.impliedBy[decisionId] || []).map((i) => i.targetOptionId));
      const isLocked = d.status === "locked";

      const rowsHtml = Object.entries(d.options).map(([optId, opt]) => {
        const isSelected = activeOptId === optId;
        const candidateCheck = evaluateOptionCandidate(meta, resolved.effectiveSelections, decisionId, optId);
        const rowBg = isSelected && hasConflict ? "xspec-option-conflict font-semibold text-[var(--error)]" : isSelected ? "xspec-option-selected font-semibold" : "";
        const sym = isSelected && hasConflict ? "!" : isSelected ? (isLocked ? LOCK_ICON_SVG : "✓") : candidateCheck.wouldConflict ? "!" : "";
        return '<button type="button" data-pick-decision="' + escapeHtml(decisionId) + '" data-pick-option="' + escapeHtml(optId) + '" ' +
          (isLocked ? 'data-disabled-opt="true" ' : "") +
          'class="option-row xspec-option-row w-full text-left px-3 py-2 flex items-center justify-between gap-2 ' + rowBg + '">' +
          '<span class="flex items-center gap-2 min-w-0"><span class="w-4 shrink-0">' + sym + '</span><span class="truncate">' + escapeHtml(opt.label) + '</span></span>' +
          (impliedTargets.has(optId) && !isSelected ? '<span class="text-[10px] text-[var(--accent)]">Implied</span>' : "") + "</button>";
      }).join("");

      const lockCheck = isLocked ? { canLock: true, reason: null } : activeOptId ? canLockDecision(meta, decisionId, activeOptId) : { canLock: false, reason: "Select an option first." };
      const menu = document.getElementById("decision-menu");
      menu.innerHTML =
        '<div class="px-3 py-2 xspec-popover-header flex items-center justify-between"><span class="font-semibold truncate">' + escapeHtml(d.label) + "</span>" +
        '<span class="font-mono">' + (hasConflict ? "Conflict" : isLocked ? "Locked" : "Open") + "</span></div>" +
        (hasConflict ? '<div class="px-3 py-2 xspec-menu-conflict-banner">' + decConflicts.map((m) => "<div>" + escapeHtml(m) + "</div>").join("") + "</div>" : "") +
        '<div id="decision-options-list" class="divide-y divide-[var(--border)]">' + rowsHtml + "</div>" +
        (!isLocked && activeOptId !== null ? '<button type="button" data-clear-decision="' + escapeHtml(decisionId) + '" class="xspec-option-row w-full text-left px-3 py-2 text-[var(--muted-foreground)] border-t border-[var(--border)]">Leave undecided</button>' : "") +
        '<div class="px-3 py-2 xspec-popover-header border-t border-[var(--border)] border-b-0 flex items-center justify-between gap-2">' +
          '<button type="button" data-lock="' + escapeHtml(decisionId) + '" ' + (!isLocked && !lockCheck.canLock ? 'disabled title="' + escapeHtml(lockCheck.reason || "") + '" ' : "") + 'class="px-2 py-1 rounded border border-[var(--border)] bg-[var(--card)]">' + (isLocked ? "Unlock choice" : "Lock choice") + "</button>" +
          '<div class="flex gap-1.5"><button type="button" data-comment-decision="' + escapeHtml(decisionId) + '" class="px-2 py-1 rounded border border-[var(--border)] bg-[var(--card)]">Comment</button>' +
          (isLocked ? '<button type="button" data-materialize-one="' + escapeHtml(decisionId) + '" class="px-2 py-1 rounded bg-[var(--primary)] text-[var(--primary-foreground)]">Materialize</button>' : "") +
          "</div></div>";
      document.getElementById("menu-backdrop").classList.remove("hidden");
      menu.classList.remove("hidden");
      positionElementNear(menu, triggerEl.getBoundingClientRect(), false);
      document.getElementById("decision-options-list").addEventListener("mouseleave", hideHoverCard);
      menu.querySelectorAll(".option-row").forEach((row) => {
        row.addEventListener("mouseenter", () => {
          const oId = row.getAttribute("data-pick-option");
          if (oId) showOptionHoverCard(decisionId, oId, row);
        });
      });
    }

    function renderCommentsPanel() {
      const comments = Array.isArray(parsedAst.metadata.comments) ? parsedAst.metadata.comments : [];
      document.getElementById("comments-count").textContent = String(comments.filter((c) => !c.resolved).length);
      document.getElementById("comments-panel").classList.toggle("hidden", !state.showComments);
      const selectEl = document.getElementById("comment-target");
      const prev = selectEl.value;
      selectEl.innerHTML = ['<option value="general">General Spec</option>',
        ...Object.entries(parsedAst.metadata.decisions).map(([id, d]) => '<option value="' + escapeHtml(id) + '">' + escapeHtml(d.label) + "</option>")].join("");
      if (prev && (prev === "general" || parsedAst.metadata.decisions[prev])) selectEl.value = prev;
      const listEl = document.getElementById("comments-list");
      listEl.innerHTML = comments.length === 0
        ? '<div class="text-[var(--muted-foreground)]">No comments yet.</div>'
        : comments.map((c) =>
            '<div class="rounded border border-[var(--border)] bg-[var(--background)] px-3 py-2 flex items-start justify-between gap-3">' +
              '<div><span class="px-1.5 py-0.5 rounded bg-[var(--card)] border border-[var(--border)]">' + escapeHtml(c.target) + "</span> " +
              (c.resolved ? '<span class="text-[var(--success)]">Resolved</span>' : "") + "<div>" + escapeHtml(c.text) + "</div></div>" +
              '<div class="flex gap-1.5 shrink-0"><button type="button" data-toggle-comment="' + escapeHtml(c.id) + '" class="px-2 py-0.5 rounded border border-[var(--border)]">' + (c.resolved ? "Reopen" : "Resolve") + '</button>' +
              '<button type="button" data-delete-comment="' + escapeHtml(c.id) + '" class="px-2 py-0.5 rounded border border-[var(--border)] text-[var(--error)]">Delete</button></div>' +
            "</div>"
          ).join("");
    }

    function renderAll() {
      const allIds = Object.keys(parsedAst.metadata.decisions);
      const lockedCount = allIds.filter((id) => parsedAst.metadata.decisions[id].status === "locked" || state.materializedSet.has(id)).length;
      document.getElementById("toggle-reactive").checked = state.highlightReactive;
      document.getElementById("maturity-badge").textContent = lockedCount + "/" + allIds.length + " locked";
      const extLabel = getActiveSourceExtLabel();
      const sourceTabBtn = document.getElementById("tab-btn-source");
      if (sourceTabBtn) sourceTabBtn.textContent = extLabel;
      const sourceExtCode = document.getElementById("source-ext-label");
      if (sourceExtCode) sourceExtCode.textContent = extLabel;
      const copySourceBtn = document.getElementById("btn-copy-xspec");
      if (copySourceBtn && copySourceBtn.textContent !== "Copied!") copySourceBtn.textContent = "Copy " + extLabel;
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
        document.getElementById("pane-interactive").innerHTML = renderMdastToHtml(parsedAst.tree, {
          metadata: parsedAst.metadata,
          resolved: parsedAst.constraintGraph.resolved,
          materializedSet: state.materializedSet,
          highlightReactive: state.highlightReactive
        });
      } else if (state.activeTab === "markdown") {
        document.getElementById("md-output").textContent = compileToMarkdown(liveSource, { requireAllSelected: false });
      } else {
        document.getElementById("xspec-output").textContent = computeLiveOutput();
      }
    }

    function applySourceMutation(mutated) {
      const baseSource = liveSource;
      if (INITIAL.sidecarMode && mutated.output !== baseSource) {
        sidecarUndoStack.push(baseSource);
        if (sidecarUndoStack.length > 100) sidecarUndoStack.shift();
        sidecarRedoStack = [];
      }
      liveSource = mutated.output;
      parsedAst = parseXspecAst(liveSource);
      return { baseSource, edits: mutated.edits };
    }

    function performSidecarUndo() {
      if (!INITIAL.sidecarMode || sidecarUndoStack.length === 0) return false;
      const prev = sidecarUndoStack.pop();
      sidecarRedoStack.push(liveSource);
      liveSource = prev;
      parsedAst = parseXspecAst(liveSource);
      state.materializedSet = new Set();
      closeDecisionMenu();
      renderAll();
      notifyHostSync();
      return true;
    }

    function performSidecarRedo() {
      if (!INITIAL.sidecarMode || sidecarRedoStack.length === 0) return false;
      const next = sidecarRedoStack.pop();
      sidecarUndoStack.push(liveSource);
      liveSource = next;
      parsedAst = parseXspecAst(liveSource);
      state.materializedSet = new Set();
      closeDecisionMenu();
      renderAll();
      notifyHostSync();
      return true;
    }

    document.addEventListener("change", (e) => {
      if (e.target.id === "toggle-reactive") {
        state.highlightReactive = e.target.checked;
        closeDecisionMenu();
        renderAll();
      }
    });

    document.addEventListener("click", (e) => {
      const triggerBtn = e.target.closest("[data-decision-trigger], [data-choice-id] button[data-decision-id]");
      if (triggerBtn) {
        const id = triggerBtn.getAttribute("data-decision-trigger") || triggerBtn.getAttribute("data-decision-id");
        if (state.openMenuDecisionId === id) {
          closeDecisionMenu();
          renderAll();
        } else {
          renderAll();
          openDecisionMenu(id, document.querySelector('[data-decision-trigger="' + id + '"]') || triggerBtn);
        }
        return;
      }

      const pickBtn = e.target.closest("[data-pick-option]");
      if (pickBtn) {
        if (pickBtn.getAttribute("data-disabled-opt") === "true") return;
        const decId = pickBtn.getAttribute("data-pick-decision");
        const optId = pickBtn.getAttribute("data-pick-option");
        if (decId && optId) {
          const { baseSource, edits } = applySourceMutation(spliceDecisionSelection(liveSource, decId, optId, parsedAst));
          closeDecisionMenu();
          renderAll();
          notifyHostSync(baseSource, edits);
        }
        return;
      }

      const clearBtn = e.target.closest("[data-clear-decision]");
      if (clearBtn) {
        const decId = clearBtn.getAttribute("data-clear-decision");
        if (decId) {
          const { baseSource, edits } = applySourceMutation(spliceDecisionSelection(liveSource, decId, null, parsedAst));
          closeDecisionMenu();
          renderAll();
          notifyHostSync(baseSource, edits);
        }
        return;
      }

      const btn = e.target.closest("button");
      if (btn) {
        if (btn.id === "btn-open-file") { const el = document.getElementById("viewer-file-input"); if (el) el.click(); return; }
        if (btn.id === "btn-dismiss-file-error") { hideViewerFileError(); return; }
        if (btn.id === "btn-toggle-comments") { state.showComments = !state.showComments; renderAll(); return; }
        if (btn.id === "btn-open-source") { if (vscode) vscode.postMessage({ type: "openSource" }); return; }
        if (btn.id === "btn-undo") {
          if (vscode) { closeDecisionMenu(); vscode.postMessage({ type: "undo" }); }
          else if (INITIAL.sidecarMode) { performSidecarUndo(); }
          return;
        }
        if (btn.id === "btn-redo") {
          if (vscode) { closeDecisionMenu(); vscode.postMessage({ type: "redo" }); }
          else if (INITIAL.sidecarMode) { performSidecarRedo(); }
          return;
        }
        if (btn.id === "btn-reset") {
          const baseSource = computeLiveOutput();
          liveSource = INITIAL.rawSource;
          parsedAst = parseXspecAst(liveSource);
          state.materializedSet = new Set();
          closeDecisionMenu();
          renderAll();
          notifyHostSync(baseSource, [{ startOffset: 0, endOffset: baseSource.length, newText: liveSource }]);
          return;
        }
        if (btn.id === "btn-copy-md") { navigator.clipboard.writeText(document.getElementById("md-output").textContent || ""); btn.textContent = "Copied!"; setTimeout(() => { btn.textContent = "Copy .md"; }, 1200); return; }
        if (btn.id === "btn-copy-xspec") { navigator.clipboard.writeText(document.getElementById("xspec-output").textContent || ""); btn.textContent = "Copied!"; setTimeout(() => { btn.textContent = "Copy " + getActiveSourceExtLabel(); }, 1200); return; }
        const tab = btn.getAttribute("data-tab");
        if (tab) { state.activeTab = tab; closeDecisionMenu(); renderAll(); return; }

        const lockId = btn.getAttribute("data-lock");
        if (lockId) {
          const d = parsedAst.metadata.decisions[lockId];
          const nextStatus = d.status === "open" ? "locked" : "open";
          const eff = parsedAst.constraintGraph.resolved.effectiveSelections[lockId];
          if (nextStatus === "locked" && (!eff || !canLockDecision(parsedAst.metadata, lockId, eff).canLock)) return;
          const { baseSource, edits } = applySourceMutation(
            spliceDecisionStatus(liveSource, lockId, nextStatus, {
              parsedAst,
              ...(nextStatus === "locked" && d.selected === null && eff ? { selected: eff } : {})
            })
          );
          renderAll();
          notifyHostSync(baseSource, edits);
          const freshTrigger = document.querySelector('[data-decision-trigger="' + lockId + '"]');
          if (freshTrigger) openDecisionMenu(lockId, freshTrigger);
          return;
        }

        const commentDec = btn.getAttribute("data-comment-decision");
        if (commentDec) { state.showComments = true; closeDecisionMenu(); renderAll(); document.getElementById("comment-target").value = commentDec; document.getElementById("comment-input").focus(); return; }

        const toggleCommentId = btn.getAttribute("data-toggle-comment");
        if (toggleCommentId) {
          const next = (parsedAst.metadata.comments || []).map((c) => c.id === toggleCommentId ? { ...c, resolved: !c.resolved } : c);
          const { baseSource, edits } = applySourceMutation(spliceCommentsUpdate(liveSource, next, parsedAst));
          renderAll(); notifyHostSync(baseSource, edits); return;
        }
        const deleteCommentId = btn.getAttribute("data-delete-comment");
        if (deleteCommentId) {
          const next = (parsedAst.metadata.comments || []).filter((c) => c.id !== deleteCommentId);
          const { baseSource, edits } = applySourceMutation(spliceCommentsUpdate(liveSource, next, parsedAst));
          renderAll(); notifyHostSync(baseSource, edits); return;
        }
        const matOne = btn.getAttribute("data-materialize-one");
        if (matOne) {
          if ((vscode || INITIAL.sidecarMode) && Object.keys(parsedAst.metadata.decisions).length > 1) {
            const { baseSource, edits } = applySourceMutation(
              spliceMaterializeDecisions(liveSource, { parsedAst, decisionIds: [matOne] })
            );
            closeDecisionMenu();
            renderAll();
            notifyHostSync(baseSource, edits);
            return;
          }
          state.materializedSet.add(matOne);
          closeDecisionMenu();
          renderAll();
          notifyHostSync();
          return;
        }
        const unmat = btn.getAttribute("data-unmaterialize");
        if (unmat) { state.materializedSet.delete(unmat); closeDecisionMenu(); renderAll(); notifyHostSync(); return; }
      }

      if (!e.target.closest("#decision-menu") && state.openMenuDecisionId !== null) {
        closeDecisionMenu();
        renderAll();
      }
    });

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && state.openMenuDecisionId !== null) {
        closeDecisionMenu();
        renderAll();
        return;
      }
      if (!vscode && !INITIAL.sidecarMode) return;
      const inEditableField = e.target && typeof e.target.closest === "function"
        && Boolean(e.target.closest("input, textarea, select, [contenteditable='true']"));
      if (inEditableField) return;
      const key = typeof e.key === "string" ? e.key.toLowerCase() : "";
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && key === "z") {
        if (typeof e.preventDefault === "function") e.preventDefault();
        closeDecisionMenu();
        if (vscode) vscode.postMessage({ type: "undo" });
        else performSidecarUndo();
        return;
      }
      if (((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && key === "z") || (e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey && key === "y")) {
        if (typeof e.preventDefault === "function") e.preventDefault();
        closeDecisionMenu();
        if (vscode) vscode.postMessage({ type: "redo" });
        else performSidecarRedo();
      }
    });

    window.addEventListener("scroll", () => {
      if (state.openMenuDecisionId && state.openTriggerEl) {
        const menu = document.getElementById("decision-menu");
        if (!menu.classList.contains("hidden")) positionElementNear(menu, state.openTriggerEl.getBoundingClientRect(), false);
        hideHoverCard();
      }
    }, { passive: true });

    document.getElementById("comment-form").addEventListener("submit", (e) => {
      e.preventDefault();
      const inputEl = document.getElementById("comment-input");
      const targetEl = document.getElementById("comment-target");
      const text = inputEl.value.trim();
      if (!text) return;
      const next = [...(parsedAst.metadata.comments || []), {
        id: "c" + Date.now().toString(36),
        target: targetEl.value || "general",
        text,
        resolved: false,
        created_at: new Date().toISOString()
      }];
      inputEl.value = "";
      state.showComments = true;
      const { baseSource, edits } = applySourceMutation(spliceCommentsUpdate(liveSource, next, parsedAst));
      renderAll();
      notifyHostSync(baseSource, edits);
    });

    window.addEventListener("message", (event) => {
      const msg = event.data;
      if (msg && msg.type === "externalUpdate" && typeof msg.rawSource === "string") {
        if (msg.rawSource === liveSource && state.materializedSet.size === 0) {
          return;
        }
        const nextAst = parseXspecAst(msg.rawSource);
        liveSource = msg.rawSource;
        parsedAst = nextAst;
        state.materializedSet = new Set();
        document.title = nextAst.metadata.title + " — xspec";
        if (Array.isArray(nextAst.metadata.comments) && nextAst.metadata.comments.some((c) => !c.resolved)) {
          state.showComments = true;
        }
        closeDecisionMenu();
        renderAll();
      }
    });

    function syncSidecarFileOptions(filePaths) {
      if (!Array.isArray(filePaths)) return;
      const sel = document.getElementById("sidecar-file-select");
      if (!sel) return;
      const currentOptions = Array.from(sel.querySelectorAll ? sel.querySelectorAll("option") : []).map((o) => o.value);
      const changed = currentOptions.length !== filePaths.length || currentOptions.some((v, idx) => v !== filePaths[idx]);
      if (changed) {
        sel.innerHTML = filePaths.map((f) =>
          '<option value="' + escapeHtml(f) + '"' + (f === state.activeFile ? " selected" : "") + ">" + escapeHtml(f) + "</option>"
        ).join("");
      }
      sel.value = state.activeFile;
    }

    if (INITIAL.sidecarMode) {
      const fileSel = document.getElementById("sidecar-file-select");
      if (fileSel) {
        fileSel.addEventListener("change", async () => {
          const nextFile = fileSel.value;
          if (!nextFile || nextFile === state.activeFile) return;
          const fetchFn = getSidecarFetch();
          if (!fetchFn) return;
          try {
            const params = new URLSearchParams();
            const wsUri = await getSidecarWorkspaceUri();
            if (wsUri) params.set("workspaceUri", wsUri);
            params.set("file", nextFile);
            const res = await fetchFn("/api/spec?" + params.toString());
            if (!res || !res.ok) throw new Error("Failed to load " + nextFile);
            const payload = await res.json();
            if (payload && typeof payload.rawSource === "string") {
              sidecarUndoStack = [];
              sidecarRedoStack = [];
              applyLoadedViewerSource(payload.file || nextFile, payload.rawSource);
              if (Array.isArray(payload.files)) syncSidecarFileOptions(payload.files);
            }
          } catch (err) {
            showViewerFileError(err instanceof Error ? err.message : String(err));
          }
        });
      }

      if (typeof window !== "undefined" && window.sidecar && typeof setInterval === "function") {
        const pollTimer = setInterval(async () => {
          if (pendingSidecarSaves > 0 || (typeof document !== "undefined" && document.hidden)) return;
          const fetchFn = getSidecarFetch();
          if (!fetchFn) return;
          try {
            const params = new URLSearchParams();
            const wsUri = await getSidecarWorkspaceUri();
            if (wsUri) params.set("workspaceUri", wsUri);
            if (state.activeFile) params.set("file", state.activeFile);
            const res = await fetchFn("/api/poll?" + params.toString());
            if (!res || !res.ok) return;
            const payload = await res.json();
            if (!payload || pendingSidecarSaves > 0) return;
            if (Array.isArray(payload.files)) syncSidecarFileOptions(payload.files);
            if (
              typeof payload.rawSource === "string" &&
              payload.file === state.activeFile &&
              payload.rawSource !== liveSource &&
              state.materializedSet.size === 0
            ) {
              const nextAst = parseXspecAst(payload.rawSource);
              liveSource = payload.rawSource;
              parsedAst = nextAst;
              document.title = nextAst.metadata.title + " — xspec";
              if (Array.isArray(nextAst.metadata.comments) && nextAst.metadata.comments.some((c) => !c.resolved)) {
                state.showComments = true;
              }
              closeDecisionMenu();
              renderAll();
            }
          } catch {}
        }, 1500);
        if (pollTimer && typeof pollTimer.unref === "function") pollTimer.unref();
      }
    }

    if (!INITIAL.vscodeWebview && !INITIAL.sidecarMode) {
      const viewerFileInput = document.getElementById("viewer-file-input");
      if (viewerFileInput) {
        viewerFileInput.addEventListener("change", () => {
          const file = viewerFileInput.files && viewerFileInput.files[0];
          if (file) readAndOpenViewerFile(file);
          viewerFileInput.value = "";
        });
      }
      let dragDepth = 0;
      const dropOverlay = document.getElementById("viewer-drop-overlay");
      const setDropVisible = (visible) => { if (dropOverlay) dropOverlay.classList.toggle("hidden", !visible); };
      const hasFilePayload = (e) => Boolean(e.dataTransfer && Array.from(e.dataTransfer.types || []).includes("Files"));
      window.addEventListener("dragenter", (e) => { if (!hasFilePayload(e)) return; e.preventDefault(); dragDepth += 1; setDropVisible(true); });
      window.addEventListener("dragover", (e) => { if (!hasFilePayload(e)) return; e.preventDefault(); if (e.dataTransfer) e.dataTransfer.dropEffect = "copy"; });
      window.addEventListener("dragleave", (e) => { if (!hasFilePayload(e)) return; e.preventDefault(); dragDepth = Math.max(0, dragDepth - 1); if (dragDepth === 0) setDropVisible(false); });
      window.addEventListener("drop", (e) => {
        e.preventDefault(); dragDepth = 0; setDropVisible(false);
        const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
        if (file) readAndOpenViewerFile(file);
      });
    }

    renderAll();
  </script>`;
}

/**
 * Renders a validated `.mdo` or `.opt.md` document into a standalone interactive HTML explorer,
 * Antigravity 2.0 auxiliary-pane sidecar UI, or VS Code / Antigravity IDE Custom Editor webview.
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
  const opts = validateRendererOptions(options);
  const parsedAst = parseXspecAst(rawSource);
  const { metadata, tree, constraintGraph } = parsedAst;
  const embeddedHost = opts.vscodeWebview || opts.sidecarMode;
  const initialSourceExt = opts.activeFile.trim().toLowerCase().endsWith(".opt.md") ? ".opt.md" : ".mdo";
  const initialInteractiveHtml = renderMdastToHtml(tree, {
    metadata,
    resolved: constraintGraph.resolved,
    highlightReactive: opts.highlightReactiveDefault,
  });
  const browserRuntimeBundle = loadBrowserRuntimeBundle();
  const sidecarSelectFiles =
    opts.sidecarMode && opts.sidecarFiles.length > 0
      ? opts.sidecarFiles
      : opts.sidecarMode && opts.activeFile
        ? [opts.activeFile]
        : [];

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtmlText(metadata.title)} — xspec</title>
  ${opts.sidecarMode ? '<script src="/preload.js"></script>' : ""}
  <script src="https://www.gstatic.com/antigravity/web/dev/tailwindcss.min.js"></script>
  ${renderStylesheet(embeddedHost)}
</head>
<body class="bg-[var(--background)] text-[var(--foreground)] antialiased min-h-screen">
  <div class="max-w-4xl mx-auto px-5 py-5 space-y-4">
    <header class="sticky top-0 z-20 bg-[var(--card)] border border-[var(--border)] rounded-md px-3.5 py-2 flex flex-wrap items-center justify-between gap-3 shadow-sm text-xs">
      <div class="flex items-center gap-2.5 flex-wrap">
        <nav class="flex items-center gap-1 bg-[var(--background)] p-0.5 rounded border border-[var(--border)]" role="tablist">
          <button data-tab="interactive" type="button" class="tab-btn px-2.5 py-1 rounded font-medium">Specification</button>
          <button data-tab="markdown" type="button" class="tab-btn px-2.5 py-1 rounded font-medium">.md Preview</button>
          <button id="tab-btn-source" data-tab="source" type="button" class="tab-btn px-2.5 py-1 rounded font-medium">${initialSourceExt}</button>
        </nav>
        ${opts.sidecarMode
          ? `<select id="sidecar-file-select" aria-label="Active workspace specification" class="px-2 py-1 rounded border border-[var(--border)] bg-[var(--background)] text-[var(--foreground)] max-w-[220px] truncate">${sidecarSelectFiles.map((f) => `<option value="${escapeHtmlText(f)}"${f === opts.activeFile ? " selected" : ""}>${escapeHtmlText(f)}</option>`).join("")}</select>`
          : ""}
        <span id="maturity-badge" class="text-[var(--muted-foreground)] font-mono"></span>
      </div>
      <div class="flex items-center gap-2 flex-wrap">
        <label class="flex items-center gap-1.5 text-[var(--muted-foreground)] cursor-pointer select-none hover:text-[var(--foreground)]">
          <input id="toggle-reactive" type="checkbox" class="accent-[var(--primary)]" /> Show reactive bounds
        </label>
        ${!embeddedHost ? '<input id="viewer-file-input" type="file" accept=".mdo,.opt.md" class="hidden" /><button id="btn-open-file" type="button" class="px-2 py-1 rounded border border-[var(--border)] bg-[var(--background)] text-[var(--muted-foreground)] hover:text-[var(--foreground)] transition">Open File</button>' : ""}
        <button id="btn-toggle-comments" type="button" class="px-2 py-1 rounded border border-[var(--border)] bg-[var(--background)] text-[var(--muted-foreground)] hover:text-[var(--foreground)] transition">Comments (<span id="comments-count">0</span>)</button>
        ${embeddedHost
          ? `<button id="btn-undo" type="button" title="Undo (Ctrl+Z)" class="px-2 py-1 rounded border border-[var(--border)] bg-[var(--background)] text-[var(--muted-foreground)] hover:text-[var(--foreground)] transition">Undo</button><button id="btn-redo" type="button" title="Redo (Ctrl+Y / Ctrl+Shift+Z)" class="px-2 py-1 rounded border border-[var(--border)] bg-[var(--background)] text-[var(--muted-foreground)] hover:text-[var(--foreground)] transition">Redo</button>${opts.vscodeWebview ? '<button id="btn-open-source" type="button" class="px-2 py-1 rounded border border-[var(--border)] bg-[var(--background)] text-[var(--muted-foreground)] hover:text-[var(--foreground)] transition">Raw Source</button>' : ""}`
          : '<button id="btn-reset" type="button" class="px-2 py-1 rounded border border-[var(--border)] bg-[var(--background)] text-[var(--muted-foreground)] hover:text-[var(--foreground)] transition">Reset</button>'}
      </div>
    </header>
    <div id="viewer-file-error" role="alert" class="hidden rounded-md border border-[var(--error)] bg-[var(--card)] px-4 py-2.5 text-xs text-[var(--error)] flex items-center justify-between gap-3">
      <span id="viewer-file-error-text" class="break-words"></span>
      <button id="btn-dismiss-file-error" type="button" class="px-2 py-0.5 rounded border border-[var(--border)] text-[var(--muted-foreground)] hover:text-[var(--foreground)] shrink-0">Dismiss</button>
    </div>
    <main id="pane-interactive" class="bg-[var(--card)] border border-[var(--border)] rounded-lg px-7 py-6 space-y-3.5 leading-relaxed">${initialInteractiveHtml}</main>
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
    <section id="pane-markdown" class="hidden bg-[var(--card)] border border-[var(--border)] rounded-lg p-5 space-y-3">
      <div class="flex items-center justify-between pb-2.5 border-b border-[var(--card-border)] text-xs">
        <span class="text-[var(--muted-foreground)]">Compiled <code class="text-[var(--code-foreground)]">SPEC.md</code> + Architecture Decision Records</span>
        <button id="btn-copy-md" type="button" class="px-2.5 py-1 rounded font-medium border border-[var(--border)] bg-[var(--background)] text-[var(--foreground)]">Copy .md</button>
      </div>
      <pre id="md-output" class="text-xs font-mono whitespace-pre-wrap leading-relaxed bg-[var(--background)] border border-[var(--border)] rounded p-4 overflow-x-auto text-[var(--code-foreground)]"></pre>
    </section>
    <section id="pane-source" class="hidden bg-[var(--card)] border border-[var(--border)] rounded-lg p-5 space-y-3">
      <div class="flex items-center justify-between pb-2.5 border-b border-[var(--card-border)] text-xs">
        <span class="text-[var(--muted-foreground)]">Live <code id="source-ext-label" class="text-[var(--code-foreground)]">${initialSourceExt}</code> source</span>
        <button id="btn-copy-xspec" type="button" class="px-2.5 py-1 rounded font-medium border border-[var(--border)] bg-[var(--background)] text-[var(--foreground)]">Copy ${initialSourceExt}</button>
      </div>
      <pre id="xspec-output" class="text-xs font-mono whitespace-pre-wrap leading-relaxed bg-[var(--background)] border border-[var(--border)] rounded p-4 overflow-x-auto text-[var(--code-foreground)]"></pre>
    </section>
  </div>
  ${!embeddedHost ? `<div id="viewer-drop-overlay" class="hidden fixed inset-0 z-50 flex items-center justify-center bg-[var(--background)]/85 backdrop-blur-sm pointer-events-none"><div class="rounded-lg border-2 border-dashed border-[var(--primary)] bg-[var(--card)] px-8 py-6 text-center shadow-lg"><div class="text-sm font-semibold text-[var(--foreground)]">Drop a .mdo or .opt.md specification to open</div><div class="text-xs text-[var(--muted-foreground)] mt-1">Supports primary .mdo and Markdown-compatible .opt.md files</div></div></div>` : ""}
  <div id="menu-backdrop" class="hidden fixed inset-0 z-40 xspec-backdrop"></div>
  <div id="decision-menu" class="hidden fixed z-50 w-64 rounded-lg xspec-popover-surface overflow-hidden text-xs"></div>
  <div id="option-hover-card" class="hidden fixed z-50 w-80 rounded-lg xspec-popover-surface p-3.5 space-y-2.5 text-xs pointer-events-none"></div>
  ${renderClientScript({ rawSource, highlightReactiveDefault: opts.highlightReactiveDefault, vscodeWebview: opts.vscodeWebview, sidecarMode: opts.sidecarMode, activeFile: opts.activeFile }, browserRuntimeBundle)}
</body>
</html>`;
}
