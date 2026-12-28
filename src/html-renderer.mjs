/**
 * Self-contained interactive HTML explorer generator for `.mdo` and `.opt.md` documents.
 * Uses the `unified` / `remark` / `rehype` AST pipeline for initial HAST rendering and embeds
 * the bundled `MdoRuntime` browser script for live SAT resolution and offset-based persistence.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { parseMdoAst } from "./compiler.mjs";
import { MDO_ICONS } from "./host-theme.mjs";
import { renderMdastToHtml } from "./rehype-mdo.mjs";
import { renderViewerStylesheet, validateMarkdownPreviewConfig } from "./html-styles.mjs";

let cachedBrowserRuntime = null;
let cachedMcpAppRuntime = null;

/**
 * Loads the prebuilt sibling `mcp-app-runtime.bundle.js` (installed plugin mode) or builds it once
 * in memory via `esbuild` for `mcpAppMode` (`MdoMcpAppSdk` global).
 * @returns {string}
 */
function loadMcpAppRuntimeBundle() {
  if (cachedMcpAppRuntime !== null) {
    return cachedMcpAppRuntime;
  }

  const siblingBundleUrl = new URL("./mcp-app-runtime.bundle.js", import.meta.url);
  if (fs.existsSync(siblingBundleUrl)) {
    cachedMcpAppRuntime = fs.readFileSync(siblingBundleUrl, "utf8").replace(/<\/script/gi, "<\\/script");
    return cachedMcpAppRuntime;
  }

  const require = createRequire(import.meta.url);
  const esbuild = require("esbuild");
  const entryPath = fileURLToPath(new URL("./mcp-app-runtime-entry.mjs", import.meta.url));

  const built = esbuild.buildSync({
    entryPoints: [entryPath],
    bundle: true,
    write: false,
    format: "iife",
    globalName: "MdoMcpAppSdk",
    platform: "browser",
    target: ["es2020"],
    minify: true,
  });

  cachedMcpAppRuntime = built.outputFiles[0].text.replace(/<\/script/gi, "<\\/script");
  return cachedMcpAppRuntime;
}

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
    globalName: "MdoRuntime",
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
 * Extracts a compact display filename from a path.
 * @param {string} filePath
 * @returns {string}
 */
function getDisplayFileName(filePath) {
  if (typeof filePath !== "string" || !filePath.trim()) return "Untitled.mdo";
  const trimmed = filePath.trim();
  const slashIdx = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : trimmed;
}

/**
 * Validates `renderInteractiveHtml` options strictly.
 * @param {unknown} options
 * @returns {{
 *   highlightReactiveDefault: boolean,
 *   vscodeWebview: boolean,
 *   mcpAppMode: boolean,
 *   activeFile: string,
 *   markdownPreviewConfig: { fontFamily: string | null, fontSize: number | null, lineHeight: number | null },
 *   hostTheme?: Record<string, unknown>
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
      key !== "mcpAppMode" &&
      key !== "activeFile" &&
      key !== "markdownPreviewConfig" &&
      key !== "hostTheme" &&
      key !== "examples" &&
      key !== "repoUrl"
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
  if (options.mcpAppMode !== undefined && typeof options.mcpAppMode !== "boolean") {
    throw new TypeError("CRITICAL: options.mcpAppMode must be a boolean when provided.");
  }
  if (options.mcpAppMode === true && options.vscodeWebview === true) {
    throw new Error("CRITICAL: options.mcpAppMode cannot be combined with vscodeWebview.");
  }
  if (options.activeFile !== undefined && typeof options.activeFile !== "string") {
    throw new TypeError("CRITICAL: options.activeFile must be a string when provided.");
  }
  if (options.hostTheme !== undefined && !isPlainObject(options.hostTheme)) {
    throw new TypeError("CRITICAL: options.hostTheme must be a plain object when provided.");
  }
  /** @type {Array<{ fileName: string, title: string, rawSource: string }>} */
  const validatedExamples = [];
  if (options.examples !== undefined) {
    if (options.vscodeWebview === true || options.mcpAppMode === true) {
      throw new Error("CRITICAL: options.examples cannot be combined with vscodeWebview or mcpAppMode.");
    }
    if (!Array.isArray(options.examples)) {
      throw new TypeError("CRITICAL: options.examples must be an array when provided.");
    }
    for (let i = 0; i < options.examples.length; i += 1) {
      const entry = options.examples[i];
      if (!isPlainObject(entry)) {
        throw new TypeError(`CRITICAL: options.examples[${i}] must be a plain object.`);
      }
      if (typeof entry.fileName !== "string" || !entry.fileName.trim()) {
        throw new TypeError(`CRITICAL: options.examples[${i}].fileName must be a non-empty string.`);
      }
      const lowerName = entry.fileName.trim().toLowerCase();
      if (!lowerName.endsWith(".mdo") && !lowerName.endsWith(".opt.md")) {
        throw new TypeError(`CRITICAL: options.examples[${i}].fileName must end with .mdo or .opt.md.`);
      }
      if (typeof entry.rawSource !== "string" || !entry.rawSource.trim()) {
        throw new TypeError(`CRITICAL: options.examples[${i}].rawSource must be a non-empty string.`);
      }
      if (entry.title !== undefined && (typeof entry.title !== "string" || !entry.title.trim())) {
        throw new TypeError(`CRITICAL: options.examples[${i}].title must be a non-empty string when provided.`);
      }
      validatedExamples.push({
        fileName: entry.fileName.trim(),
        title: typeof entry.title === "string" && entry.title.trim() ? entry.title.trim() : getDisplayFileName(entry.fileName.trim()),
        rawSource: entry.rawSource,
      });
    }
  }
  let repoUrl = "";
  if (options.repoUrl !== undefined) {
    if (options.vscodeWebview === true || options.mcpAppMode === true) {
      throw new Error("CRITICAL: options.repoUrl cannot be combined with vscodeWebview or mcpAppMode.");
    }
    if (typeof options.repoUrl !== "string" || !/^https?:\/\//i.test(options.repoUrl.trim())) {
      throw new TypeError("CRITICAL: options.repoUrl must be an http(s) URL string when provided.");
    }
    repoUrl = options.repoUrl.trim();
  }
  const markdownPreviewConfig = validateMarkdownPreviewConfig(options.markdownPreviewConfig);
  return {
    highlightReactiveDefault: options.highlightReactiveDefault === true,
    vscodeWebview: options.vscodeWebview === true,
    mcpAppMode: options.mcpAppMode === true,
    activeFile: typeof options.activeFile === "string" ? options.activeFile : "",
    markdownPreviewConfig,
    hostTheme: options.hostTheme,
    examples: validatedExamples,
    repoUrl,
  };
}

/**
 * Renders the client-side interactive script powered by `MdoRuntime` and offset splicing.
 * Top-level declarations are intentionally global so `node:vm` viewer tests inspect helpers directly.
 * @param {Record<string, unknown>} initialPayload
 * @param {string} browserRuntimeBundle
 * @param {string} [mcpAppRuntimeBundle=""]
 * @returns {string}
 */
function renderClientScript(initialPayload, browserRuntimeBundle, mcpAppRuntimeBundle = "") {
  return `<script>
    ${browserRuntimeBundle}
    ${mcpAppRuntimeBundle}

    const INITIAL = ${safeJsonEmbed(initialPayload)};
    const {
      parseMdoAst,
      renderMdastToHtml,
      renderFormulaHtml,
      compileToMarkdown,
      spliceDecisionSelection,
      spliceDecisionStatus,
      spliceCommentsUpdate,
      spliceMaterializeDecisions,
      evaluateOptionCandidate,
      explicitSelectionsFromResolved,
      canLockDecision,
      formatConstraintExpr,
      computeConfidencePercentages,
      computePermutationConfidence,
      computeNumericConfidence,
      isNumericDecision,
      isPermutationDecision,
      isCyclicPermutation,
      getDefaultSuggestedPermutation,
      getNumericDomainInfo,
      getNumericValueAtIndex,
      isNumericDecisionValueValid,
      getAdjacentNumericValue
    } = MdoRuntime;

    const vscode = INITIAL.vscodeWebview && typeof acquireVsCodeApi === "function" ? acquireVsCodeApi() : null;
    const usesLocalUndo = Boolean(INITIAL.mcpAppMode);
    const MCP_PASSTHROUGH_SCHEMA = {
      "~standard": {
        version: 1,
        vendor: "mdo",
        validate: (value) => ({ value })
      }
    };
    let mcpApp = null;
    let mcpConnected = false;
    let mcpHostCapabilities = {};
    let mcpActiveDir = "";
    let mcpActivePath = "";
    let mcpHostResourceUri = "";
    let mcpLoadedResourceUri = "";
    /** @type {boolean | null} */
    let mcpCanWriteHostResource = null;
    let mcpPendingHostFile = null;
    let mcpPendingToolResult = null;
    let mcpHasDocument = !INITIAL.mcpAppMode || Boolean(INITIAL.activeFile);
    let mcpSavePromise = Promise.resolve();
    let mcpPollInFlight = false;
    const mcpImageCache = new Map();
    let mcpImageDocKey = "";
    let mcpImageInFlight = 0;
    const mcpImageQueue = [];
    const MCP_IMAGE_MAX_CONCURRENCY = 6;
    const MCP_IMAGE_MIME_BY_EXT = {
      ".png": "image/png",
      ".jpg": "image/jpeg",
      ".jpeg": "image/jpeg",
      ".gif": "image/gif",
      ".webp": "image/webp",
      ".svg": "image/svg+xml",
      ".avif": "image/avif",
      ".ico": "image/x-icon",
      ".bmp": "image/bmp"
    };
    let liveSource = INITIAL.rawSource;
    let parsedAst = parseMdoAst(liveSource);
    let localUndoStack = [];
    let localRedoStack = [];
    let pendingLocalSaves = 0;
    let pendingHostLoads = 0;
    let hostLoadSeq = 0;

    let state = {
      activeFile: INITIAL.activeFile || "",
      materializedSet: new Set(),
      collapsedPermutations: new Set(),
      highlightReactive: INITIAL.highlightReactiveDefault,
      activeTab: "interactive",
      showComments: Array.isArray(parsedAst.metadata.comments) && parsedAst.metadata.comments.length > 0,
      openMenuDecisionId: null,
      openMenuItemId: null,
      openTriggerEl: null,
      hoveredOptionId: null,
      hoveredWhenBranch: null,
      openInlineWhens: new Set(),
      findOpen: false,
      findQuery: "",
      findCaseSensitive: false,
      findMatches: [],
      findActiveIndex: -1,
      sourceError: null
    };

    function getDisplayFileName(filePath) {
      if (typeof filePath !== "string" || !filePath.trim()) return "Untitled.mdo";
      const trimmed = filePath.trim();
      const slashIdx = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf(String.fromCharCode(92)));
      return slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : trimmed;
    }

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
      if (textEl) textEl.textContent = String(message || "Failed to load document file.");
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

    function unescapeHtmlAttr(str) {
      return String(str)
        .replace(/&amp;/g, "&")
        .replace(/&quot;/g, '"')
        .replace(/&#x27;|&#39;/g, "'")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">");
    }

    function isRelativeLocalImageSrc(rawSrc) {
      if (typeof rawSrc !== "string") return false;
      const trimmed = rawSrc.trim();
      if (!trimmed) return false;
      if (
        trimmed.startsWith("#") ||
        trimmed.startsWith("//") ||
        trimmed.startsWith("/") ||
        trimmed.startsWith(String.fromCharCode(92)) ||
        /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)
      ) {
        return false;
      }
      return true;
    }

    function getMcpImageDocContextKey() {
      const primary = mcpActivePath || mcpHostResourceUri || state.activeFile || "";
      const dir = mcpActiveDir || "";
      return primary ? (primary + "|" + dir) : "";
    }

    function syncMcpImageCacheScope() {
      const nextKey = getMcpImageDocContextKey();
      if (nextKey !== mcpImageDocKey) {
        mcpImageCache.clear();
        mcpImageDocKey = nextKey;
      }
      return nextKey;
    }

    function inferImageMimeFromSrc(rawSrc) {
      const stripped = String(rawSrc || "").split(/[?#]/, 1)[0].toLowerCase();
      const dotIdx = stripped.lastIndexOf(".");
      if (dotIdx < 0) return "";
      return MCP_IMAGE_MIME_BY_EXT[stripped.slice(dotIdx)] || "";
    }

    function enqueueMcpImageTask(taskFn) {
      return new Promise((resolve, reject) => {
        const run = () => {
          mcpImageInFlight += 1;
          Promise.resolve()
            .then(taskFn)
            .then(resolve, reject)
            .finally(() => {
              mcpImageInFlight = Math.max(0, mcpImageInFlight - 1);
              const next = mcpImageQueue.shift();
              if (next) next();
            });
        };
        if (mcpImageInFlight < MCP_IMAGE_MAX_CONCURRENCY) {
          run();
        } else {
          mcpImageQueue.push(run);
        }
      });
    }

    async function fetchMcpLocalImageDataUri(rawSrc) {
      let lastError = "Failed to load local image: " + rawSrc;
      if (mcpApp && typeof mcpApp.callServerTool === "function") {
        try {
          const args = { src: rawSrc };
          if (mcpActivePath) args.docPath = mcpActivePath;
          if (state.activeFile) args.docFile = state.activeFile;
          if (mcpActiveDir) args.dir = mcpActiveDir;
          const res = await mcpApp.callServerTool({
            name: "mdo_read_image",
            arguments: args
          });
          if (res && !res.isError && res.structuredContent && typeof res.structuredContent.dataUri === "string" && res.structuredContent.dataUri.toLowerCase().startsWith("data:image/")) {
            return res.structuredContent.dataUri;
          }
          if (res && Array.isArray(res.content) && res.content[0] && typeof res.content[0].text === "string") {
            lastError = res.content[0].text;
          }
        } catch (err) {
          lastError = err instanceof Error ? err.message : String(err);
        }
      }
      if (mcpHostResourceUri && mcpApp && typeof mcpApp.readServerResource === "function") {
        try {
          const resolvedUri = new URL(rawSrc, mcpHostResourceUri).href;
          const res = await mcpApp.readServerResource({ uri: resolvedUri });
          const first = res && Array.isArray(res.contents) ? res.contents[0] : null;
          if (first && typeof first.blob === "string" && first.blob) {
            const mime = (typeof first.mimeType === "string" && first.mimeType.toLowerCase().startsWith("image/"))
              ? first.mimeType
              : inferImageMimeFromSrc(rawSrc);
            if (mime) {
              return "data:" + mime + ";base64," + first.blob;
            }
          }
        } catch {}
      }
      throw new Error(lastError);
    }

    function applyMcpImageEntryToDom(docKey, rawSrc, entry) {
      if (getMcpImageDocContextKey() !== docKey) return;
      const pane = document.getElementById("pane-interactive");
      if (!pane || typeof pane.querySelectorAll !== "function") return;
      const imgs = pane.querySelectorAll("img[data-mdo-orig-src]");
      imgs.forEach((img) => {
        if (!img || typeof img.getAttribute !== "function") return;
        if (img.getAttribute("data-mdo-orig-src") !== rawSrc) return;
        if (entry.status === "loaded") {
          if (typeof img.setAttribute === "function") img.setAttribute("src", entry.dataUri);
          if (typeof img.removeAttribute === "function") {
            img.removeAttribute("data-mdo-image-loading");
            img.removeAttribute("data-mdo-image-error");
          }
        } else if (entry.status === "error") {
          if (typeof img.removeAttribute === "function") img.removeAttribute("data-mdo-image-loading");
          if (typeof img.setAttribute === "function") {
            img.setAttribute("data-mdo-image-error", "true");
            if (!img.getAttribute("title") && entry.message) {
              img.setAttribute("title", entry.message);
            }
          }
        }
      });
    }

    function prepareMcpImageHtml(html) {
      if (!INITIAL.mcpAppMode || typeof html !== "string" || !html.includes("<img")) {
        return html;
      }
      const docKey = syncMcpImageCacheScope();
      return html.replace(/<img\\b([^>]*)>/gi, (fullMatch, attrs) => {
        const srcMatch = /\\bsrc="([^"]*)"/i.exec(attrs);
        if (!srcMatch) return fullMatch;
        const rawSrc = unescapeHtmlAttr(srcMatch[1]);
        if (!isRelativeLocalImageSrc(rawSrc)) return fullMatch;
        const cached = docKey ? mcpImageCache.get(docKey + "::" + rawSrc) : null;
        const origAttr = 'data-mdo-orig-src="' + escapeHtml(rawSrc) + '"';
        if (cached && cached.status === "loaded") {
          return "<img" + attrs.replace(/\\bsrc="[^"]*"/i, () => origAttr + ' src="' + escapeHtml(cached.dataUri) + '"') + ">";
        }
        if (cached && cached.status === "error") {
          return "<img" + attrs.replace(/\\bsrc="[^"]*"/i, () => origAttr + ' data-mdo-image-error="true"') + ">";
        }
        return "<img" + attrs.replace(/\\bsrc="[^"]*"/i, () => origAttr + ' data-mdo-image-loading="true"') + ">";
      });
    }

    function hydrateMcpLocalImages(pane) {
      if (!INITIAL.mcpAppMode || !mcpApp || !mcpConnected || !pane || typeof pane.querySelectorAll !== "function") {
        return;
      }
      const docKey = syncMcpImageCacheScope();
      if (!docKey) return;
      const imgs = pane.querySelectorAll("img");
      imgs.forEach((img) => {
        if (!img || typeof img.getAttribute !== "function") return;
        const origAttr = img.getAttribute("data-mdo-orig-src");
        const rawSrc = origAttr || img.getAttribute("src") || "";
        if (!isRelativeLocalImageSrc(rawSrc)) return;
        if (!origAttr && typeof img.setAttribute === "function") {
          img.setAttribute("data-mdo-orig-src", rawSrc);
        }
        const cacheKey = docKey + "::" + rawSrc;
        const cached = mcpImageCache.get(cacheKey);
        if (cached && cached.status === "loaded") {
          if (typeof img.setAttribute === "function") img.setAttribute("src", cached.dataUri);
          if (typeof img.removeAttribute === "function") {
            img.removeAttribute("data-mdo-image-loading");
            img.removeAttribute("data-mdo-image-error");
          }
          return;
        }
        if (cached && cached.status === "error") {
          if (typeof img.removeAttribute === "function") img.removeAttribute("data-mdo-image-loading");
          if (typeof img.setAttribute === "function") img.setAttribute("data-mdo-image-error", "true");
          return;
        }
        if (typeof img.removeAttribute === "function") img.removeAttribute("src");
        if (typeof img.setAttribute === "function") img.setAttribute("data-mdo-image-loading", "true");
        if (cached && cached.status === "loading") return;

        const loadingEntry = { status: "loading", promise: null };
        mcpImageCache.set(cacheKey, loadingEntry);
        loadingEntry.promise = enqueueMcpImageTask(() => fetchMcpLocalImageDataUri(rawSrc))
          .then((dataUri) => {
            const loaded = { status: "loaded", dataUri };
            if (getMcpImageDocContextKey() === docKey) {
              mcpImageCache.set(cacheKey, loaded);
              applyMcpImageEntryToDom(docKey, rawSrc, loaded);
            }
            return dataUri;
          })
          .catch((err) => {
            const failed = {
              status: "error",
              message: err instanceof Error ? err.message : String(err)
            };
            if (getMcpImageDocContextKey() === docKey) {
              mcpImageCache.set(cacheKey, failed);
              applyMcpImageEntryToDom(docKey, rawSrc, failed);
            }
            return null;
          });
      });
    }

    function applyLoadedViewerSource(fileName, rawText) {
      if (!isSupportedViewerFileName(fileName)) {
        showViewerFileError("Unsupported file '" + String(fileName || "") + "'. Expected a .mdo or .opt.md document.");
        return false;
      }
      try {
        const nextAst = parseMdoAst(rawText);
        INITIAL.rawSource = rawText;
        INITIAL.activeFile = fileName;
        liveSource = rawText;
        parsedAst = nextAst;
        state.activeFile = fileName;
        state.materializedSet = new Set();
        state.collapsedPermutations = new Set();
        state.hoveredWhenBranch = null;
        state.openInlineWhens = new Set();
        state.findMatches = [];
        state.findActiveIndex = -1;
        state.sourceError = null;
        state.showComments = Array.isArray(nextAst.metadata.comments) && nextAst.metadata.comments.length > 0;
        const viewerFileLabel = document.getElementById("viewer-file-label");
        const hasExamples = Array.isArray(INITIAL.examples) && INITIAL.examples.length > 0;
        const demoSelect = hasExamples ? document.getElementById("demo-example-select") : null;
        const matchedExample = hasExamples
          ? INITIAL.examples.find((ex) => ex.fileName === fileName)
          : null;
        if (demoSelect && typeof demoSelect.querySelector === "function") {
          const existingCustom = demoSelect.querySelector('option[value="__custom__"]');
          if (matchedExample) {
            if (existingCustom) existingCustom.remove();
            demoSelect.value = matchedExample.fileName;
            if (viewerFileLabel) viewerFileLabel.textContent = "Open File";
          } else {
            const customOpt = existingCustom || document.createElement("option");
            customOpt.value = "__custom__";
            customOpt.textContent = getDisplayFileName(fileName) + " (local)";
            if (!existingCustom) demoSelect.appendChild(customOpt);
            demoSelect.value = "__custom__";
            if (viewerFileLabel) viewerFileLabel.textContent = getDisplayFileName(fileName);
          }
        } else if (viewerFileLabel) {
          viewerFileLabel.textContent = getDisplayFileName(fileName);
        }
        const openFileBtn = document.getElementById("btn-open-file");
        if (openFileBtn) openFileBtn.title = matchedExample ? "Open local .mdo or .opt.md file" : fileName;
        document.title = nextAst.metadata.title + " — MDO";
        hideViewerFileError();
        clearActiveHalos();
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
        showViewerFileError("Unsupported file '" + file.name + "'. Expected a .mdo or .opt.md document.");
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
      ${initialPayload.mcpAppMode ? `if (INITIAL.mcpAppMode && state.activeFile && mcpApp) {
        const hostResourceUri = mcpHostResourceUri;
        if (hostResourceUri) {
          if (mcpCanWriteHostResource === false) {
            showViewerFileError("File is read-only; changes could not be saved.");
            return Promise.resolve();
          }
          if (typeof mcpApp.request !== "function") {
            showViewerFileError("Cannot save changes: MCP host does not support resource write requests.");
            return Promise.resolve();
          }
          const saveContent = resolved.content;
          pendingLocalSaves += 1;
          const runHostWrite = async () => {
            try {
              const res = await mcpApp.request(
                {
                  method: "com.google.antigravity/resources/write",
                  params: {
                    uri: hostResourceUri,
                    text: saveContent
                  }
                },
                MCP_PASSTHROUGH_SCHEMA
              );
              if (res && (res.isError || res.error)) {
                const errMsg = res.error && typeof res.error.message === "string" && res.error.message.trim()
                  ? res.error.message.trim()
                  : "Failed to write changes back to file.";
                showViewerFileError(errMsg);
              }
            } catch (err) {
              console.error("[mdo] host resource write failed:", err);
              showViewerFileError(err instanceof Error ? err.message : String(err));
            } finally {
              pendingLocalSaves = Math.max(0, pendingLocalSaves - 1);
            }
          };
          mcpSavePromise = mcpSavePromise.then(runHostWrite, runHostWrite);
          return mcpSavePromise;
        }
        if (typeof mcpApp.callServerTool === "function") {
          const targetPath = mcpActivePath || state.activeFile;
          const targetDir = mcpActiveDir || "";
          const saveContent = resolved.content;
          pendingLocalSaves += 1;
          const runSave = async () => {
            try {
              const res = await mcpApp.callServerTool({
                name: "mdo_save_file",
                arguments: {
                  path: targetPath,
                  content: saveContent,
                  ...(targetDir ? { dir: targetDir } : {})
                }
              });
              if (res && res.isError) {
                const errText = Array.isArray(res.content) && res.content[0] && typeof res.content[0].text === "string"
                  ? res.content[0].text
                  : "Failed to save document via MCP tool.";
                showViewerFileError(errText);
              }
            } catch (err) {
              console.error("[mdo] mcpApp save failed:", err);
              showViewerFileError(err instanceof Error ? err.message : String(err));
            } finally {
              pendingLocalSaves = Math.max(0, pendingLocalSaves - 1);
            }
          };
          mcpSavePromise = mcpSavePromise.then(runSave, runSave);
          return mcpSavePromise;
        }
      }` : ""}
      return Promise.resolve();
    }

    function positionElementNear(el, anchorRect, preferRight) {
      const margin = 8;
      const rect = el.getBoundingClientRect();
      const vw = (typeof window !== "undefined" && window.innerWidth) ? window.innerWidth : 1024;
      const vh = (typeof window !== "undefined" && window.innerHeight) ? window.innerHeight : 768;
      const w = rect && typeof rect.width === "number" ? rect.width : 260;
      const h = rect && typeof rect.height === "number" ? rect.height : 180;
      let left = preferRight ? anchorRect.right + 6 : anchorRect.left;
      let top = preferRight ? anchorRect.top : anchorRect.bottom + 5;
      if (preferRight) {
        const fitsRight = anchorRect.right + 6 + w <= vw - margin;
        const fitsLeft = anchorRect.left - w - 6 >= margin;
        if (!fitsRight && fitsLeft) {
          left = anchorRect.left - w - 6;
        } else if (!fitsRight && !fitsLeft) {
          left = Math.max(margin, Math.min(anchorRect.left, vw - w - margin));
          const menuBottom = typeof anchorRect.menuBottom === "number" ? anchorRect.menuBottom : anchorRect.bottom;
          const menuTop = typeof anchorRect.menuTop === "number" ? anchorRect.menuTop : anchorRect.top;
          top = menuBottom + 6 + h <= vh - margin || menuTop - h - 6 < margin
            ? menuBottom + 6
            : menuTop - h - 6;
        }
      } else if (left + w > vw - margin) {
        left = Math.max(margin, vw - w - margin);
      }
      if (!preferRight && top + h > vh - margin && anchorRect.top - h - 5 >= margin) {
        top = anchorRect.top - h - 5;
      }
      if (top + h > vh - margin) {
        top = Math.max(margin, vh - h - margin);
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

    function clearInlineWhenPreviews() {
      const pane = document.getElementById("pane-interactive");
      if (!pane || typeof pane.querySelectorAll !== "function") return;
      pane.querySelectorAll("mdo-when-inline-group").forEach((groupEl) => {
        const trigger = groupEl.querySelector ? groupEl.querySelector("[data-when-inline-group-trigger]") : null;
        if (trigger && trigger.classList) trigger.classList.remove("hidden");
        if (groupEl.querySelectorAll) {
          groupEl.querySelectorAll("[data-when-preview-option]").forEach((panel) => {
            if (panel.classList) {
              panel.classList.add("hidden");
              panel.classList.remove("mdo-when-preview-spotlight");
            }
          });
        }
      });
    }

    function previewInlineWhenBranches(decisionId, optionId) {
      const pane = document.getElementById("pane-interactive");
      if (!pane || typeof pane.querySelectorAll !== "function") return;
      pane.querySelectorAll('mdo-when-inline-group[data-decision-id="' + decisionId + '"]').forEach((groupEl) => {
        const trigger = groupEl.querySelector ? groupEl.querySelector("[data-when-inline-group-trigger]") : null;
        const panels = groupEl.querySelectorAll ? Array.from(groupEl.querySelectorAll("[data-when-preview-option]")) : [];
        const matchingPanel = panels.find((p) => p.getAttribute("data-when-preview-option") === optionId) || null;
        if (matchingPanel) {
          if (trigger && trigger.classList) trigger.classList.add("hidden");
          panels.forEach((p) => {
            if (p.classList) {
              const isMatch = p === matchingPanel;
              p.classList.toggle("hidden", !isMatch);
              p.classList.toggle("mdo-when-preview-spotlight", isMatch);
            }
          });
        } else {
          if (trigger && trigger.classList) trigger.classList.remove("hidden");
          panels.forEach((p) => {
            if (p.classList) {
              p.classList.add("hidden");
              p.classList.remove("mdo-when-preview-spotlight");
            }
          });
        }
      });
    }

    function clearDecisionPillPreviews() {
      document.querySelectorAll("[data-decision-trigger].mdo-decision-hover-preview").forEach((el) => {
        if (el.classList) {
          el.classList.remove(
            "mdo-decision-hover-preview",
            "mdo-decision-hover-preview-true",
            "mdo-decision-hover-preview-false"
          );
        }
        const labelEl = el.querySelector ? el.querySelector(".mdo-pill-title") : null;
        if (labelEl) {
          const orig = labelEl.getAttribute ? labelEl.getAttribute("data-orig-text") : null;
          if (orig !== null) {
            labelEl.textContent = orig;
            if (labelEl.removeAttribute) labelEl.removeAttribute("data-orig-text");
          }
        }
      });
    }

    function previewDecisionPillLabel(decisionId, optionId) {
      clearDecisionPillPreviews();
      if (!decisionId || !optionId) return;
      const dec = parsedAst && parsedAst.metadata && parsedAst.metadata.decisions
        ? parsedAst.metadata.decisions[decisionId]
        : null;
      if (!dec) return;
      let previewText = null;
      let booleanPreviewState = null;
      if (dec.type === "boolean") {
        if (optionId === "true" || optionId === "false") {
          previewText = dec.label || decisionId;
          booleanPreviewState = optionId;
        }
      } else if (dec.options && typeof dec.options === "object") {
        const opt = Array.isArray(dec.options)
          ? dec.options.find((o) => o.id === optionId)
          : dec.options[optionId];
        if (opt && opt.label) previewText = opt.label;
      }
      if (!previewText) return;
      document.querySelectorAll('[data-decision-trigger="' + decisionId + '"]').forEach((el) => {
        if (el.classList) {
          el.classList.add("mdo-decision-hover-preview");
          if (booleanPreviewState === "true") {
            el.classList.add("mdo-decision-hover-preview-true");
          } else if (booleanPreviewState === "false") {
            el.classList.add("mdo-decision-hover-preview-false");
          }
        }
        const labelEl = el.querySelector ? el.querySelector(".mdo-pill-title") : null;
        if (labelEl) {
          if (labelEl.getAttribute && labelEl.getAttribute("data-orig-text") === null && labelEl.setAttribute) {
            labelEl.setAttribute("data-orig-text", labelEl.textContent || "");
          }
          labelEl.textContent = previewText;
        }
      });
    }

    function closeDecisionMenu(restoreFocus) {
      const prevTrigger = state.openTriggerEl;
      if (prevTrigger && prevTrigger.classList) {
        prevTrigger.classList.remove("mdo-pill-active-trigger");
      }
      state.openMenuDecisionId = null;
      state.openMenuItemId = null;
      state.openTriggerEl = null;
      hideHoverCard();
      clearInlineWhenPreviews();
      clearDecisionPillPreviews();
      document.getElementById("menu-backdrop").classList.add("hidden");
      const menu = document.getElementById("decision-menu");
      menu.classList.add("hidden");
      menu.innerHTML = "";
      if (restoreFocus && prevTrigger && typeof prevTrigger.focus === "function") {
        prevTrigger.focus();
      }
    }

    const LOCK_ICON_SVG = ${JSON.stringify(MDO_ICONS.lock)};
    const UNLOCK_ICON_SVG = ${JSON.stringify(MDO_ICONS.unlock)};
    const CHECK_ICON_SVG = ${JSON.stringify(MDO_ICONS.check)};
    const CLOSE_ICON_SVG = ${JSON.stringify(MDO_ICONS.close)};
    const CONFLICT_ICON_SVG = ${JSON.stringify(MDO_ICONS.conflict)};
    const MINUS_ICON_SVG = ${JSON.stringify(MDO_ICONS.minus)};
    const PLUS_ICON_SVG = ${JSON.stringify(MDO_ICONS.plus)};
    const IMPLIED_ICON_SVG = '<span class="mdo-implied-icon mdo-opt-implied-sym" aria-hidden="true"><svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 10 20 15 15 20"></polyline><path d="M4 4v7a4 4 0 0 0 4 4h12"></path></svg></span>';

    function renderConfidencePillHtml(pct) {
      const tip = "Recommendation: " + pct + "%";
      return '<span class="mdo-confidence-pill" title="' + escapeHtml(tip) + '" aria-label="' + escapeHtml(tip) + '">' + pct + "%</span>";
    }

    function renderConstraintMessageHtml(msg) {
      const exprs = (parsedAst.constraintGraph && Array.isArray(parsedAst.constraintGraph.expressions))
        ? parsedAst.constraintGraph.expressions
        : (parsedAst.metadata.constraints || []);
      for (const expr of exprs) {
        if (formatConstraintExpr(expr, parsedAst.metadata.decisions, parsedAst.metadata.values) === msg) {
          return renderFormulaHtml(expr, parsedAst.metadata.decisions, parsedAst.metadata.values);
        }
      }
      return escapeHtml(msg);
    }

    function showOptionHoverCard(decisionId, optId, rowEl) {
      const d = parsedAst.metadata.decisions[decisionId];
      if (!d || !d.options || !Object.prototype.hasOwnProperty.call(d.options, optId)) return;
      const opt = d.options[optId];
      const confidencePctMap = computeConfidencePercentages(d);
      const optConfidencePct = confidencePctMap ? confidencePctMap[optId] : null;
      const resolved = parsedAst.constraintGraph.resolved;
      const candidateCheck = evaluateOptionCandidate(parsedAst.metadata, explicitSelectionsFromResolved(resolved), decisionId, optId);
      const optAttrs = opt.attributes && typeof opt.attributes === "object" ? opt.attributes : null;
      const attrEntries = optAttrs ? Object.entries(optAttrs) : [];
      const hasAttributes = attrEntries.length > 0;
      const atomRe = new RegExp("\\\\b" + decisionId + "\\\\s*[!=]=\\\\s*" + optId + "\\\\b");
      const decAttrRe = new RegExp("\\\\b" + decisionId + "\\\\s*\\\\.\\\\s*[a-z][a-z0-9_]*\\\\b");
      const exprAffectsOption = (expr) => {
        if (atomRe.test(expr) || decAttrRe.test(expr)) return true;
        if (!optAttrs) return false;
        const sumRe = new RegExp("\\\\bsum\\\\s*\\\\(\\\\s*([a-z][a-z0-9_]*)\\\\s*\\\\)", "g");
        let m;
        while ((m = sumRe.exec(expr)) !== null) {
          if (Object.prototype.hasOwnProperty.call(optAttrs, m[1])) return true;
        }
        return false;
      };
      const allExprs = (parsedAst.constraintGraph && Array.isArray(parsedAst.constraintGraph.expressions))
        ? parsedAst.constraintGraph.expressions
        : (parsedAst.metadata.constraints || []);
      const effectExprs = Array.from(new Set(allExprs.filter(exprAffectsOption)));
      const conflictReasons = candidateCheck.reasons || [];
      const detailsList = Array.isArray(opt.details) ? opt.details : [];
      const prosList = Array.isArray(opt.pros) ? opt.pros : [];
      const consList = Array.isArray(opt.cons) ? opt.cons : [];
      const hasSummary = Boolean(opt.summary);
      const hasConfidence = typeof optConfidencePct === "number";
      const hasBodySections =
        conflictReasons.length > 0 ||
        detailsList.length > 0 ||
        prosList.length > 0 ||
        consList.length > 0 ||
        effectExprs.length > 0;
      if (!hasSummary && !hasConfidence && !hasAttributes && !hasBodySections) {
        hideHoverCard();
        return;
      }
      state.hoveredOptionId = optId;
      const conflictingExprSet = new Set();
      const nonExprConflicts = [];
      for (const reason of conflictReasons) {
        const matchedExpr = allExprs.find(
          (expr) => formatConstraintExpr(expr, parsedAst.metadata.decisions, parsedAst.metadata.values) === reason
        );
        if (matchedExpr) {
          conflictingExprSet.add(matchedExpr);
          if (!effectExprs.includes(matchedExpr)) {
            effectExprs.push(matchedExpr);
          }
        } else {
          nonExprConflicts.push(reason);
        }
      }
      const bannerHtml = nonExprConflicts.length > 0
        ? '<div class="mdo-constraint-conflict-row">' +
            '<div class="mdo-hover-section-label" style="color:var(--error)">Conflict</div>' +
            '<div>' +
            nonExprConflicts.map((r) => "<div>" + escapeHtml(r) + "</div>").join("") +
            "</div></div>"
        : "";
      const headerDividerClass = hasBodySections ? " mdo-hover-header-divider" : "";
      const confidencePillHtml = hasConfidence ? renderConfidencePillHtml(optConfidencePct) : "";
      const attributesPillsHtml = hasAttributes
        ? '<div class="mdo-option-attributes">' +
          attrEntries.map(([attrKey, attrVal]) =>
            '<span class="mdo-attr-pill">' +
            '<span class="mdo-attr-key">' + escapeHtml(attrKey) + ":</span>" +
            '<span class="mdo-attr-val">' + escapeHtml(String(attrVal)) + "</span>" +
            "</span>"
          ).join("") +
          "</div>"
        : "";
      const detailsHtml = detailsList.length > 0
        ? '<div class="mdo-hover-section"><div class="mdo-hover-section-label">Details</div><ul class="mdo-hover-list">' +
          detailsList.map((item) => "<li>• " + escapeHtml(item) + "</li>").join("") + "</ul></div>"
        : "";
      const prosHtml = prosList.length > 0
        ? '<div class="mdo-hover-section"><div class="mdo-hover-section-label">Pros</div><ul class="mdo-hover-list">' +
          prosList.map((p) => "<li>+ " + escapeHtml(p) + "</li>").join("") + "</ul></div>"
        : "";
      const consHtml = consList.length > 0
        ? '<div class="mdo-hover-section"><div class="mdo-hover-section-label">Cons</div><ul class="mdo-hover-list">' +
          consList.map((c) => "<li>− " + escapeHtml(c) + "</li>").join("") + "</ul></div>"
        : "";
      const constraintsHtml = effectExprs.length > 0
        ? '<div class="mdo-hover-constraints">' +
          '<div class="font-medium">Constraints</div><div class="mdo-hover-section">' +
          effectExprs.map((expr) => {
            const isConflicting = conflictingExprSet.has(expr);
            return '<div class="' + (isConflicting ? "mdo-constraint-conflict-row rounded px-2 py-1.5" : "mdo-formula-row") + '">' +
              renderFormulaHtml(expr, parsedAst.metadata.decisions, parsedAst.metadata.values) + "</div>";
          }).join("") +
          "</div></div>"
        : "";
      const hoverTitle = d.type === "boolean" ? (optId === "false" ? "¬ " + d.label : d.label) : opt.label;
      const hoverCard = document.getElementById("option-hover-card");
      hoverCard.innerHTML =
        '<div class="mdo-hover-header' + headerDividerClass + '">' +
        '<div class="mdo-hover-title-row">' +
          '<div class="mdo-hover-title">' + escapeHtml(hoverTitle) + "</div>" +
          confidencePillHtml +
        "</div>" +
        attributesPillsHtml +
        (hasSummary ? '<div class="mdo-hover-summary">' + escapeHtml(opt.summary) + "</div>" : "") + "</div>" +
        bannerHtml + detailsHtml + prosHtml + consHtml + constraintsHtml;
      hoverCard.classList.remove("hidden");
      const menuRect = document.getElementById("decision-menu").getBoundingClientRect();
      const rowRect = rowEl.getBoundingClientRect();
      positionElementNear(hoverCard, {
        left: menuRect.left,
        right: menuRect.right,
        top: rowRect.top,
        bottom: rowRect.bottom,
        menuTop: menuRect.top,
        menuBottom: menuRect.bottom
      }, true);
    }

    function openDecisionMenu(decisionId, triggerEl) {
      const meta = parsedAst.metadata;
      const d = meta.decisions[decisionId];
      if (!d) return;
      if (state.openTriggerEl) state.openTriggerEl.classList.remove("mdo-pill-active-trigger");
      state.openMenuDecisionId = decisionId;
      state.openTriggerEl = triggerEl;
      triggerEl.classList.add("mdo-pill-active-trigger");
      hideHoverCard();

      const resolved = parsedAst.constraintGraph.resolved;
      const activeOptId = resolved.effectiveSelections[decisionId];
      const decConflicts = resolved.decisionConflicts[decisionId] || [];
      const hasConflict = decConflicts.length > 0;
      const isLocked = d.status === "locked";

      if (isPermutationDecision(d)) {
        const permItems = d.items || {};
        const isCyclic = isCyclicPermutation(d);
        const activeOrder = Array.isArray(activeOptId) ? activeOptId : null;
        const impliedOrder = resolved.impliedSelections && Array.isArray(resolved.impliedSelections[decisionId])
          ? resolved.impliedSelections[decisionId]
          : null;
        const isImpliedPerm =
          activeOrder !== null &&
          (impliedOrder !== null || (!resolved.impliedSelections && d.selected === null));
        const permBounds = resolved.permutationBounds && resolved.permutationBounds[decisionId]
          ? resolved.permutationBounds[decisionId]
          : null;
        const shownOrder = activeOrder || (permBounds ? permBounds.suggestedOrder : getDefaultSuggestedPermutation(d));
        const permPresets = computePermutationConfidence(d);
        const activeSig = activeOrder ? activeOrder.join(",") : "";
        const rationaleHtml = d.rationale && d.rationale.trim()
          ? '<div class="mdo-popover-rationale">' + escapeHtml(d.rationale.trim()) + "</div>"
          : "";
        const conflictHtml = hasConflict
          ? '<div class="mdo-popover-conflict-wrap"><div class="mdo-constraint-conflict-row">' +
              decConflicts.map((msg) => "<div>" + renderConstraintMessageHtml(msg) + "</div>").join("") +
            "</div></div>"
          : "";
        const clearBtnHtml = d.selected !== null && !isLocked
          ? '<button type="button" data-clear-decision="' + escapeHtml(decisionId) + '" class="mdo-popover-clear-btn">Reset</button>'
          : "";
        const statusLine = activeOrder === null
          ? '<div class="mdo-numeric-undecided">Undecided — drag rows or click Confirm</div>'
          : (isImpliedPerm ? '<div class="mdo-opt-implied-hint">Implied by constraints</div>' : "");
        const presetsHtml = permPresets && !isLocked
          ? '<div class="mdo-perm-popover-presets">' +
              '<div class="mdo-hover-section-label">Recommended orders</div>' +
              permPresets.map((preset) => {
                const sig = preset.order.join(",");
                const isCur = activeSig === sig;
                const seqOrder = isCyclic && preset.order.length > 0 ? preset.order.concat([preset.order[0]]) : preset.order;
                const seqLabel = seqOrder.map((id) => (permItems[id] ? permItems[id].label : id)).join(" → ");
                return '<button type="button" data-decision-id="' + escapeHtml(decisionId) + '" data-perm-preset="' + escapeHtml(sig) + '" class="mdo-perm-popover-preset-row' + (isCur ? " mdo-perm-popover-preset-active" : "") + '"><span class="mdo-perm-popover-preset-seq">' + escapeHtml(seqLabel) + '</span>' + renderConfidencePillHtml(preset.percentage) + "</button>";
              }).join("") +
            "</div>"
          : "";
        const confirmBtnHtml = activeOrder === null && !isLocked
          ? '<button type="button" data-decision-id="' + escapeHtml(decisionId) + '" data-perm-confirm="' + escapeHtml(decisionId) + '" data-perm-order="' + escapeHtml(shownOrder.join(",")) + '" class="mdo-btn mdo-btn-primary">Confirm</button>'
          : "";
        const lockTargetOrder = activeOrder || shownOrder;
        const lockCheck = isLocked
          ? { canLock: true, reason: null }
          : lockTargetOrder
            ? canLockDecision(meta, decisionId, lockTargetOrder)
            : { canLock: false, reason: "Confirm an order first." };
        const lockTitle = isLocked ? "Unlock order" : lockCheck.canLock ? "Lock order" : (lockCheck.reason || "Cannot lock this order.");
        const menu = document.getElementById("decision-menu");
        if (typeof menu.setAttribute === "function") {
          menu.setAttribute("aria-label", d.label);
        }
        const cyclicBadgeHtml = isCyclic
          ? '<span class="mdo-perm-cyclic-badge" title="Cyclic permutation (wraps last item back to #1)">↻ Cyclic</span>'
          : "";
        menu.innerHTML =
          '<div class="mdo-popover-header"><span class="mdo-popover-title">' + escapeHtml(d.label) + "</span>" + cyclicBadgeHtml + clearBtnHtml + "</div>" +
          rationaleHtml +
          conflictHtml +
          '<div class="mdo-numeric-body">' + statusLine + presetsHtml + "</div>" +
          '<div class="mdo-popover-footer">' +
            '<button type="button" data-lock="' + escapeHtml(decisionId) + '" aria-label="' + escapeHtml(lockTitle) + '" title="' + escapeHtml(lockTitle) + '" ' + (!isLocked && !lockCheck.canLock ? "disabled " : "") + 'class="mdo-btn mdo-btn-icon-sq">' + (isLocked ? UNLOCK_ICON_SVG : LOCK_ICON_SVG) + "</button>" +
            '<div class="mdo-popover-footer-actions">' + confirmBtnHtml + '<button type="button" data-comment-decision="' + escapeHtml(decisionId) + '" class="mdo-btn">Comment</button>' +
            (isLocked ? '<button type="button" data-materialize-one="' + escapeHtml(decisionId) + '" class="mdo-btn mdo-btn-primary">Materialize</button>' : "") +
            "</div></div>";
        document.getElementById("menu-backdrop").classList.remove("hidden");
        menu.classList.remove("hidden");
        positionElementNear(menu, triggerEl.getBoundingClientRect(), false);
        return;
      }

      if (isNumericDecision(d)) {
        const dom = getNumericDomainInfo(d);
        const activeNum = typeof activeOptId === "number" ? activeOptId : null;
        const impliedNum = resolved.impliedSelections && typeof resolved.impliedSelections[decisionId] === "number"
          ? resolved.impliedSelections[decisionId]
          : null;
        const isImpliedVal =
          activeNum !== null &&
          (impliedNum === activeNum || (!resolved.impliedSelections && d.selected === null));
        const bounds = resolved.numericBounds && resolved.numericBounds[decisionId]
          ? resolved.numericBounds[decisionId]
          : { min: dom.min, max: dom.max };
        const prevVal = isLocked ? null : getAdjacentNumericValue(d, activeNum, -1, bounds);
        const nextVal = isLocked ? null : getAdjacentNumericValue(d, activeNum, 1, bounds);
        const sliderMode = dom.scaledStep !== null ? "value" : "index";
        const sliderMin = sliderMode === "value" ? dom.min : 0;
        const sliderMax = sliderMode === "value" ? dom.max : (dom.values ? dom.values.length - 1 : 0);
        const sliderStep = sliderMode === "value" ? dom.step : 1;
        const sliderVal = sliderMode === "value"
          ? (activeNum !== null ? activeNum : bounds.min)
          : (dom.values ? Math.max(0, dom.values.indexOf(activeNum !== null ? activeNum : bounds.min)) : 0);

        const rationaleHtml = d.rationale && d.rationale.trim()
          ? '<div class="mdo-popover-rationale">' + escapeHtml(d.rationale.trim()) + "</div>"
          : "";
        const conflictHtml = hasConflict
          ? '<div class="mdo-popover-conflict-wrap"><div class="mdo-constraint-conflict-row">' +
              decConflicts.map((msg) => '<div>' + renderConstraintMessageHtml(msg) + "</div>").join("") +
            "</div></div>"
          : "";
        const valueReadout = activeNum !== null
          ? '<span class="mdo-numeric-readout-val">' + escapeHtml(String(activeNum)) + '</span>' +
            (isImpliedVal ? ' <span class="mdo-opt-implied-hint">(implied)</span>' : "")
          : '<span class="mdo-numeric-undecided">Undecided</span>';
        const clearBtnHtml = d.selected !== null && !isLocked
          ? '<button type="button" data-clear-decision="' + escapeHtml(decisionId) + '" class="mdo-popover-clear-btn">Clear</button>'
          : "";

        const numConfidence = computeNumericConfidence(d);
        const numConfByVal = numConfidence
          ? new Map(numConfidence.map((entry) => [entry.value, entry.percentage]))
          : null;
        const viableSet = Array.isArray(bounds.viableValues) ? new Set(bounds.viableValues) : null;
        const isNumValueFeasible = (val) => (viableSet ? viableSet.has(val) : (val >= bounds.min && val <= bounds.max));

        const isSmallDomain = dom.count <= 8 && Array.isArray(dom.values);
        let bodyHtml = "";
        if (isSmallDomain) {
          const chipsHtml = '<div class="mdo-numeric-chip-grid">' +
            dom.values.map((v) => {
              const isSel = activeNum === v;
              const isImp = isSel && isImpliedVal;
              const isExp = isSel && !isImp;
              const isFeasible = isNumValueFeasible(v);
              const chipCls = isExp
                ? "mdo-option-selected"
                : isImp
                  ? "mdo-option-implied"
                  : !isFeasible
                    ? "mdo-numeric-chip-infeasible"
                    : "";
              const pct = numConfByVal && numConfByVal.has(v) ? numConfByVal.get(v) : null;
              const pctPillHtml = typeof pct === "number" ? " " + renderConfidencePillHtml(pct) : "";
              return '<button type="button" data-pick-decision="' + escapeHtml(decisionId) + '" data-pick-number="' + escapeHtml(String(v)) + '" ' +
                (isLocked ? 'data-disabled-opt="true" ' : "") +
                'class="mdo-numeric-chip ' + chipCls + '">' +
                escapeHtml(String(v)) + pctPillHtml + (!isFeasible ? " " + CONFLICT_ICON_SVG : "") + "</button>";
            }).join("") +
            "</div>";
          bodyHtml = '<div class="mdo-numeric-body">' + chipsHtml + "</div>";
        } else {
          let feasibleStartPct = 0;
          let feasibleWidthPct = 100;
          if (sliderMode === "value") {
            const span = sliderMax - sliderMin;
            if (span > 0) {
              feasibleStartPct = Math.max(0, Math.min(100, ((bounds.min - sliderMin) / span) * 100));
              const feasibleEndPct = Math.max(feasibleStartPct, Math.min(100, ((bounds.max - sliderMin) / span) * 100));
              feasibleWidthPct = feasibleEndPct - feasibleStartPct;
            }
          } else if (Array.isArray(dom.values) && dom.values.length > 1) {
            const span = dom.values.length - 1;
            const loIdx = Math.max(0, dom.values.findIndex((v) => v >= bounds.min));
            let hiIdx = span;
            for (let i = dom.values.length - 1; i >= 0; i -= 1) {
              if (dom.values[i] <= bounds.max) { hiIdx = i; break; }
            }
            feasibleStartPct = Math.max(0, Math.min(100, (loIdx / span) * 100));
            const feasibleEndPct = Math.max(feasibleStartPct, Math.min(100, (hiIdx / span) * 100));
            feasibleWidthPct = feasibleEndPct - feasibleStartPct;
          }
          const getSliderPosPct = (val) => {
            if (sliderMode === "value") {
              const span = sliderMax - sliderMin;
              return span > 0 ? Math.max(0, Math.min(100, ((val - sliderMin) / span) * 100)) : 0;
            }
            if (Array.isArray(dom.values) && dom.values.length > 1) {
              const idx = dom.values.indexOf(val);
              return idx >= 0 ? Math.max(0, Math.min(100, (idx / (dom.values.length - 1)) * 100)) : 0;
            }
            return 0;
          };
          const sliderMarkersHtml = numConfidence
            ? numConfidence.map((entry) => {
                const posPct = getSliderPosPct(entry.value);
                const isFeasible = isNumValueFeasible(entry.value);
                const tip = "Recommended: " + entry.value + " (" + entry.percentage + "%)" + (!isFeasible ? " — infeasible" : "");
                return '<span class="mdo-numeric-slider-marker' + (!isFeasible ? " mdo-numeric-slider-marker-infeasible" : "") + '" data-numeric-marker="' + escapeHtml(String(entry.value)) + '" style="left:' + posPct.toFixed(2) + '%" title="' + escapeHtml(tip) + '" aria-hidden="true"></span>';
              }).join("")
            : "";
          const presetsHtml = numConfidence && numConfidence.length > 0
            ? '<div class="mdo-numeric-presets">' +
                '<div class="mdo-hover-section-label">Recommended values</div>' +
                '<div class="mdo-numeric-chip-grid">' +
                  numConfidence.map((entry) => {
                    const v = entry.value;
                    const isSel = activeNum === v;
                    const isImp = isSel && isImpliedVal;
                    const isExp = isSel && !isImp;
                    const isFeasible = isNumValueFeasible(v);
                    const chipCls = isExp
                      ? "mdo-option-selected"
                      : isImp
                        ? "mdo-option-implied"
                        : !isFeasible
                          ? "mdo-numeric-chip-infeasible"
                          : "";
                    return '<button type="button" data-pick-decision="' + escapeHtml(decisionId) + '" data-pick-number="' + escapeHtml(String(v)) + '" ' +
                      (isLocked ? 'data-disabled-opt="true" ' : "") +
                      'class="mdo-numeric-chip ' + chipCls + '">' +
                      escapeHtml(String(v)) + " " + renderConfidencePillHtml(entry.percentage) + (!isFeasible ? " " + CONFLICT_ICON_SVG : "") + "</button>";
                  }).join("") +
                "</div>" +
              "</div>"
            : "";
          const feasibleLabel = bounds.min === bounds.max
            ? String(bounds.min)
            : String(bounds.min) + "–" + String(bounds.max);
          bodyHtml =
            '<div class="mdo-numeric-body">' +
              '<div class="mdo-numeric-readout-row">' +
                '<span data-numeric-readout="' + escapeHtml(decisionId) + '">' + valueReadout + "</span>" +
                '<div class="mdo-numeric-steppers">' +
                  '<button type="button" data-numeric-step="dec" data-decision-id="' + escapeHtml(decisionId) + '" aria-label="Decrease ' + escapeHtml(d.label) + '" ' + (prevVal === null ? "disabled " : "") + 'class="mdo-btn mdo-btn-icon-sq">' + MINUS_ICON_SVG + "</button>" +
                  '<button type="button" data-numeric-step="inc" data-decision-id="' + escapeHtml(decisionId) + '" aria-label="Increase ' + escapeHtml(d.label) + '" ' + (nextVal === null ? "disabled " : "") + 'class="mdo-btn mdo-btn-icon-sq">' + PLUS_ICON_SVG + "</button>" +
                "</div>" +
              "</div>" +
              '<div class="mdo-numeric-slider-wrap">' +
                '<div class="mdo-numeric-slider-track">' +
                  '<div class="mdo-numeric-slider-feasible" style="left:' + feasibleStartPct.toFixed(2) + '%;width:' + feasibleWidthPct.toFixed(2) + '%"></div>' +
                  sliderMarkersHtml +
                "</div>" +
                '<input type="range" class="mdo-numeric-slider" data-numeric-slider="' + escapeHtml(decisionId) + '" data-slider-mode="' + sliderMode + '" min="' + escapeHtml(String(sliderMin)) + '" max="' + escapeHtml(String(sliderMax)) + '" step="' + escapeHtml(String(sliderStep)) + '" value="' + escapeHtml(String(sliderVal)) + '" aria-label="Slider for ' + escapeHtml(d.label) + '"' + (isLocked ? " disabled" : "") + " />" +
              "</div>" +
              '<div>' +
                '<span class="mdo-numeric-feasible-label">feasible ' + escapeHtml(feasibleLabel) + "</span>" +
              "</div>" +
              presetsHtml +
            "</div>";
        }

        const lockCheck = isLocked
          ? { canLock: true, reason: null }
          : activeNum !== null
            ? canLockDecision(meta, decisionId, activeNum)
            : { canLock: false, reason: "Select a value first." };
        const lockTitle = isLocked ? "Unlock choice" : lockCheck.canLock ? "Lock choice" : (lockCheck.reason || "Select a value first.");
        const menu = document.getElementById("decision-menu");
        if (typeof menu.setAttribute === "function") {
          menu.setAttribute("aria-label", d.label);
        }
        menu.innerHTML =
          '<div class="mdo-popover-header">' +
            '<span class="mdo-popover-title">' + escapeHtml(d.label) + "</span>" +
            clearBtnHtml +
          "</div>" +
          rationaleHtml +
          conflictHtml +
          bodyHtml +
          '<div class="mdo-popover-footer">' +
            '<button type="button" data-lock="' + escapeHtml(decisionId) + '" aria-label="' + escapeHtml(lockTitle) + '" title="' + escapeHtml(lockTitle) + '" ' + (!isLocked && !lockCheck.canLock ? "disabled " : "") + 'class="mdo-btn mdo-btn-icon-sq">' + (isLocked ? UNLOCK_ICON_SVG : LOCK_ICON_SVG) + "</button>" +
            '<div class="mdo-popover-footer-actions"><button type="button" data-comment-decision="' + escapeHtml(decisionId) + '" class="mdo-btn">Comment</button>' +
            (isLocked ? '<button type="button" data-materialize-one="' + escapeHtml(decisionId) + '" class="mdo-btn mdo-btn-primary">Materialize</button>' : "") +
            "</div></div>";
        document.getElementById("menu-backdrop").classList.remove("hidden");
        menu.classList.remove("hidden");
        positionElementNear(menu, triggerEl.getBoundingClientRect(), false);
        return;
      }

      const impliedTargets = new Set((resolved.impliedBy[decisionId] || []).map((i) => i.targetOptionId));
      const confidencePctMap = computeConfidencePercentages(d);
      const optionEntries = Object.entries(d.options);
      if (confidencePctMap) {
        optionEntries.sort(([aId], [bId]) => (confidencePctMap[bId] ?? 0) - (confidencePctMap[aId] ?? 0));
      }

      const impliedOptId = resolved.impliedSelections ? resolved.impliedSelections[decisionId] : null;
      const candidateBaseSelections = explicitSelectionsFromResolved(resolved);
      const rowsHtml = optionEntries.map(([optId, opt]) => {
        const isSelected = activeOptId === optId;
        const isImpliedOpt = isSelected && (impliedOptId === optId || d.selected === null);
        const isExplicitSelected = isSelected && !isImpliedOpt;
        const canDeselect = isExplicitSelected && !isLocked;
        const candidateCheck = evaluateOptionCandidate(meta, candidateBaseSelections, decisionId, optId);
        const rowBg = isSelected && hasConflict
          ? "mdo-option-conflict"
          : isExplicitSelected
            ? "mdo-option-selected"
            : isImpliedOpt
              ? "mdo-option-implied"
              : "";
        const sym = isSelected && hasConflict
          ? (canDeselect
              ? '<span class="mdo-opt-sym-default">' + CONFLICT_ICON_SVG + '</span><span class="mdo-opt-sym-hover">' + CLOSE_ICON_SVG + "</span>"
              : CONFLICT_ICON_SVG)
          : isExplicitSelected
            ? (isLocked
                ? LOCK_ICON_SVG
                : '<span class="mdo-opt-sym-default">' + CHECK_ICON_SVG + '</span><span class="mdo-opt-sym-hover">' + CLOSE_ICON_SVG + "</span>")
            : isImpliedOpt
              ? IMPLIED_ICON_SVG
              : (candidateCheck.wouldConflict ? '<span style="color:var(--error);display:inline-flex;">' + CONFLICT_ICON_SVG + "</span>" : "");
        const pct = confidencePctMap ? confidencePctMap[optId] : null;
        const pctPillHtml = typeof pct === "number" ? renderConfidencePillHtml(pct) : "";
        const statusHint = (isImpliedOpt || (impliedTargets.has(optId) && !isSelected))
          ? '<span class="mdo-opt-implied-hint">Implied</span>'
          : "";
        const rightHint = pctPillHtml || statusHint
          ? '<span class="mdo-option-right">' + statusHint + pctPillHtml + "</span>"
          : "";
        const rowLabel = d.type === "boolean" ? (optId === "false" ? "¬ " + d.label : d.label) : opt.label;
        return '<button type="button" data-pick-decision="' + escapeHtml(decisionId) + '" data-pick-option="' + escapeHtml(optId) + '" ' +
          (isExplicitSelected ? 'data-selected-opt="true" ' : "") +
          (isImpliedOpt ? 'data-implied-opt="true" ' : "") +
          (canDeselect ? 'title="Click again to leave undecided" ' : isImpliedOpt ? 'title="Implied by constraints (click to select explicitly)" ' : "") +
          (isLocked ? 'data-disabled-opt="true" ' : "") +
          'class="option-row mdo-option-row ' + (canDeselect ? "mdo-option-toggleable " : "") + rowBg + '">' +
          '<span class="mdo-option-row-left"><span class="mdo-option-sym">' + sym + '</span><span class="truncate">' + escapeHtml(rowLabel) + '</span></span>' +
          rightHint + "</button>";
      }).join("");

      const rationaleHtml = d.rationale && d.rationale.trim()
        ? '<div class="mdo-popover-rationale">' + escapeHtml(d.rationale.trim()) + "</div>"
        : "";
      const clearHeaderBtn = d.selected !== null && !isLocked
        ? '<button type="button" data-clear-decision="' + escapeHtml(decisionId) + '" class="mdo-popover-clear-btn">Clear</button>'
        : "";
      const lockCheck = isLocked ? { canLock: true, reason: null } : activeOptId ? canLockDecision(meta, decisionId, activeOptId) : { canLock: false, reason: "Select an option first." };
      const lockTitle = isLocked ? "Unlock choice" : lockCheck.canLock ? "Lock choice" : (lockCheck.reason || "Select an option first.");
      const menu = document.getElementById("decision-menu");
      if (typeof menu.setAttribute === "function") {
        menu.setAttribute("aria-label", d.label);
      }
      menu.innerHTML =
        '<div class="mdo-popover-header"><span class="mdo-popover-title">' + escapeHtml(d.label) + "</span>" + clearHeaderBtn + "</div>" +
        rationaleHtml +
        (hasConflict
          ? '<div class="mdo-popover-conflict-wrap"><div class="mdo-constraint-conflict-row">' +
              decConflicts.map((msg) => "<div>" + renderConstraintMessageHtml(msg) + "</div>").join("") +
            "</div></div>"
          : "") +
        '<div id="decision-options-list" class="mdo-options-list">' + rowsHtml + "</div>" +
        '<div class="mdo-popover-footer">' +
          '<button type="button" data-lock="' + escapeHtml(decisionId) + '" aria-label="' + escapeHtml(lockTitle) + '" title="' + escapeHtml(lockTitle) + '" ' + (!isLocked && !lockCheck.canLock ? "disabled " : "") + 'class="mdo-btn mdo-btn-icon-sq">' + (isLocked ? UNLOCK_ICON_SVG : LOCK_ICON_SVG) + "</button>" +
          '<div class="mdo-popover-footer-actions"><button type="button" data-comment-decision="' + escapeHtml(decisionId) + '" class="mdo-btn">Comment</button>' +
          (isLocked ? '<button type="button" data-materialize-one="' + escapeHtml(decisionId) + '" class="mdo-btn mdo-btn-primary">Materialize</button>' : "") +
          "</div></div>";
      document.getElementById("menu-backdrop").classList.remove("hidden");
      menu.classList.remove("hidden");
      positionElementNear(menu, triggerEl.getBoundingClientRect(), false);
      document.getElementById("decision-options-list").addEventListener("mouseleave", () => {
        hideHoverCard();
        clearInlineWhenPreviews();
        clearDecisionPillPreviews();
      });
      menu.querySelectorAll(".option-row").forEach((row) => {
        row.addEventListener("mouseenter", () => {
          const oId = row.getAttribute("data-pick-option");
          if (oId) {
            previewInlineWhenBranches(decisionId, oId);
            previewDecisionPillLabel(decisionId, oId);
            showOptionHoverCard(decisionId, oId, row);
          }
        });
      });
    }

    function renderCommentsPanel() {
      const comments = Array.isArray(parsedAst.metadata.comments) ? parsedAst.metadata.comments : [];
      const unresolvedCount = comments.filter((c) => !c.resolved).length;
      const countEl = document.getElementById("comments-count");
      if (countEl) {
        countEl.textContent = String(unresolvedCount);
        if (countEl.classList) countEl.classList.toggle("hidden", unresolvedCount === 0);
      }
      const commentsBtn = document.getElementById("btn-toggle-comments");
      if (commentsBtn) commentsBtn.title = "Comments (" + unresolvedCount + ")";
      document.getElementById("comments-panel").classList.toggle("hidden", !state.showComments);
      const selectEl = document.getElementById("comment-target");
      const prev = selectEl.value;
      selectEl.innerHTML = ['<option value="general">General Document</option>',
        ...Object.entries(parsedAst.metadata.decisions).map(([id, d]) => '<option value="' + escapeHtml(id) + '">' + escapeHtml(d.label) + "</option>")].join("");
      if (prev && (prev === "general" || Object.prototype.hasOwnProperty.call(parsedAst.metadata.decisions, prev))) selectEl.value = prev;
      const listEl = document.getElementById("comments-list");
      listEl.innerHTML = comments.length === 0
        ? '<div class="mdo-comments-empty">No review comments yet. Select a decision or add a general note below.</div>'
        : comments.map((c) =>
            '<div class="mdo-comment-card">' +
              '<div class="mdo-comment-body"><div class="mdo-comment-meta-row"><span class="mdo-comment-target-badge">' + escapeHtml(c.target) + "</span>" +
              (c.resolved ? '<span class="mdo-comment-resolved-tag">Resolved</span>' : "") + '</div><div class="mdo-comment-text">' + escapeHtml(c.text) + "</div></div>" +
              '<div class="mdo-comment-actions"><button type="button" data-toggle-comment="' + escapeHtml(c.id) + '" class="mdo-btn">' + (c.resolved ? "Reopen" : "Resolve") + '</button>' +
              '<button type="button" data-delete-comment="' + escapeHtml(c.id) + '" class="mdo-btn mdo-btn-danger">Delete</button></div>' +
            "</div>"
          ).join("");
    }

    function syncWhenPeekDom() {
      const pane = document.getElementById("pane-interactive");
      if (!pane || typeof pane.querySelectorAll !== "function") return;

      const hovered = state.hoveredWhenBranch;

      pane.querySelectorAll("mdo-when-group[data-group-id]").forEach((groupEl) => {
        const groupId = groupEl.getAttribute("data-group-id");
        const isGroupPreview = Boolean(hovered && groupId && hovered.groupId === groupId);
        if (groupEl.classList && typeof groupEl.classList.toggle === "function") {
          groupEl.classList.toggle("mdo-when-group-preview", isGroupPreview);
        }
      });

      pane.querySelectorAll("[data-when-branch]").forEach((btn) => {
        const groupId = btn.getAttribute("data-when-group");
        const branchId = btn.getAttribute("data-when-branch");
        const hoveredBranch = (hovered && groupId && hovered.groupId === groupId) ? hovered.branchId : null;
        const isPreview = Boolean(branchId && hoveredBranch === branchId);
        if (btn.classList) {
          if (typeof btn.classList.remove === "function") {
            btn.classList.remove("mdo-when-branch-btn-active");
          }
          if (typeof btn.classList.toggle === "function") {
            btn.classList.toggle("mdo-when-branch-btn-preview", isPreview);
          }
        }
        if (typeof btn.setAttribute === "function") {
          btn.setAttribute("aria-expanded", isPreview ? "true" : "false");
        }
      });

      pane.querySelectorAll("[data-when-branch-panel]").forEach((panel) => {
        const groupId = panel.getAttribute("data-when-group-panel");
        const branchId = panel.getAttribute("data-when-branch-panel");
        const hoveredBranch = (hovered && groupId && hovered.groupId === groupId) ? hovered.branchId : null;
        const isOpen = Boolean(branchId && hoveredBranch === branchId);
        if (panel.classList && typeof panel.classList.toggle === "function") {
          panel.classList.toggle("hidden", !isOpen);
          panel.classList.toggle("mdo-when-branch-panel-preview", isOpen);
        }
      });

      pane.querySelectorAll("[data-when-peek-toggle]").forEach((btn) => {
        const inlineId = btn.getAttribute("data-when-peek-toggle");
        const isOpen = Boolean(inlineId && state.openInlineWhens.has(inlineId));
        if (typeof btn.setAttribute === "function") {
          btn.setAttribute("aria-expanded", isOpen ? "true" : "false");
        }
      });

      pane.querySelectorAll("[data-when-peek-panel]").forEach((panel) => {
        const inlineId = panel.getAttribute("data-when-peek-panel");
        const isOpen = Boolean(inlineId && state.openInlineWhens.has(inlineId));
        if (panel.classList && typeof panel.classList.toggle === "function") {
          panel.classList.toggle("hidden", !isOpen);
        }
      });
    }

    function renderAll() {
      const allIds = Object.keys(parsedAst.metadata.decisions);
      const lockedCount = allIds.filter((id) => parsedAst.metadata.decisions[id].status === "locked" || state.materializedSet.has(id)).length;
      const reactiveBtn = document.getElementById("toggle-reactive");
      if (reactiveBtn) {
        if (reactiveBtn.classList) reactiveBtn.classList.toggle("mdo-toolbar-btn-active", state.highlightReactive);
        if (typeof reactiveBtn.setAttribute === "function") {
          reactiveBtn.setAttribute("aria-checked", state.highlightReactive ? "true" : "false");
        }
      }
      const maturityCountEl = document.getElementById("maturity-count");
      if (maturityCountEl) maturityCountEl.textContent = lockedCount + "/" + allIds.length;
      const maturityBadge = document.getElementById("maturity-badge");
      if (maturityBadge) {
        maturityBadge.title = lockedCount + "/" + allIds.length + " decisions locked";
        if (maturityBadge.classList) {
          maturityBadge.classList.toggle("mdo-maturity-complete", allIds.length > 0 && lockedCount === allIds.length);
        }
      }
      if (usesLocalUndo) {
        const undoBtn = document.getElementById("btn-undo");
        const redoBtn = document.getElementById("btn-redo");
        if (undoBtn) {
          undoBtn.disabled = localUndoStack.length === 0;
          if (undoBtn.classList) undoBtn.classList.toggle("mdo-icon-btn-disabled", localUndoStack.length === 0);
        }
        if (redoBtn) {
          redoBtn.disabled = localRedoStack.length === 0;
          if (redoBtn.classList) redoBtn.classList.toggle("mdo-icon-btn-disabled", localRedoStack.length === 0);
        }
      }
      const extLabel = getActiveSourceExtLabel();
      const sourceTabBtn = document.getElementById("tab-btn-source");
      if (sourceTabBtn) sourceTabBtn.textContent = extLabel;
      const sourceExtCode = document.getElementById("source-ext-label");
      if (sourceExtCode) sourceExtCode.textContent = extLabel;
      const copySourceBtn = document.getElementById("btn-copy-source");
      if (copySourceBtn && copySourceBtn.textContent !== "Copied!") copySourceBtn.textContent = "Copy " + extLabel;
      renderCommentsPanel();

      document.querySelectorAll(".tab-btn").forEach((btn) => {
        const isCurrent = btn.getAttribute("data-tab") === state.activeTab;
        btn.className = "tab-btn" + (isCurrent ? " tab-btn-active" : "");
      });
      const commentsBtn = document.getElementById("btn-toggle-comments");
      if (commentsBtn && commentsBtn.classList) {
        commentsBtn.classList.toggle("mdo-toolbar-btn-active", state.showComments);
      }
      document.getElementById("pane-interactive").classList.toggle("hidden", state.activeTab !== "interactive");
      document.getElementById("pane-markdown").classList.toggle("hidden", state.activeTab !== "markdown");
      document.getElementById("pane-source").classList.toggle("hidden", state.activeTab !== "source");

      if (state.activeTab === "interactive") {
        if (state.findOpen) {
          state.findOpen = false;
          const findBar = document.getElementById("mdo-find-bar");
          if (findBar && findBar.classList) findBar.classList.add("hidden");
        }
        const interactivePane = document.getElementById("pane-interactive");
        const renderedInteractiveHtml = renderMdastToHtml(parsedAst.tree, {
          metadata: parsedAst.metadata,
          resolved: parsedAst.constraintGraph.resolved,
          materializedSet: state.materializedSet,
          collapsedPermutations: state.collapsedPermutations,
          highlightReactive: state.highlightReactive
        });
        interactivePane.innerHTML = INITIAL.mcpAppMode
          ? prepareMcpImageHtml(renderedInteractiveHtml)
          : renderedInteractiveHtml;
        if (INITIAL.mcpAppMode) {
          hydrateMcpLocalImages(interactivePane);
        }
        state.hoveredWhenBranch = null;
        clearWhenHoverHalos();
        syncWhenPeekDom();
      } else if (state.activeTab === "markdown" || state.activeTab === "source") {
        if (state.activeTab === "source") {
          syncSourceEditorDom();
        }
        if (state.findOpen) {
          renderFindResults();
        } else if (state.activeTab === "markdown") {
          document.getElementById("md-output").textContent = compileToMarkdown(liveSource, { requireAllSelected: false });
        } else {
          const sourceOut = document.getElementById("source-output");
          if (sourceOut) sourceOut.textContent = computeLiveOutput();
        }
      }
    }

    function syncSourceEditorDom() {
      const sourceEditor = document.getElementById("source-editor");
      const sourceOutput = document.getElementById("source-output");
      const errorBox = document.getElementById("source-validation-error");
      if (errorBox) {
        if (state.sourceError) {
          errorBox.textContent = state.sourceError;
          if (errorBox.classList) errorBox.classList.remove("hidden");
        } else {
          errorBox.textContent = "";
          if (errorBox.classList) errorBox.classList.add("hidden");
        }
      }
      if (sourceEditor) {
        if (typeof sourceEditor.setAttribute === "function") {
          sourceEditor.setAttribute("aria-invalid", state.sourceError ? "true" : "false");
        }
        if (!state.sourceError) {
          const expected = computeLiveOutput();
          if (sourceEditor.value !== expected) {
            sourceEditor.value = expected;
          }
        }
        if (sourceEditor.classList) {
          sourceEditor.classList.toggle("hidden", state.findOpen);
        }
      }
      if (sourceOutput && sourceOutput.classList) {
        sourceOutput.classList.toggle("hidden", !state.findOpen);
      }
    }

    function getActiveSearchTarget() {
      if (state.activeTab === "markdown") return document.getElementById("md-output");
      if (state.activeTab === "source") return document.getElementById("source-output");
      return null;
    }

    function getActiveSearchText() {
      if (state.activeTab === "markdown") return compileToMarkdown(liveSource, { requireAllSelected: false });
      if (state.activeTab === "source") {
        if (state.sourceError) {
          const sourceEditor = document.getElementById("source-editor");
          if (sourceEditor && typeof sourceEditor.value === "string") return sourceEditor.value;
        }
        return computeLiveOutput();
      }
      return "";
    }

    function renderFindResults() {
      if (state.activeTab === "source") {
        syncSourceEditorDom();
      }
      const targetEl = getActiveSearchTarget();
      const findBar = document.getElementById("mdo-find-bar");
      const countEl = document.getElementById("mdo-find-count");
      const caseBtn = document.getElementById("mdo-find-case");
      if (caseBtn) {
        if (caseBtn.classList) caseBtn.classList.toggle("mdo-find-btn-active", state.findCaseSensitive);
        if (typeof caseBtn.setAttribute === "function") caseBtn.setAttribute("aria-pressed", state.findCaseSensitive ? "true" : "false");
      }
      if (!targetEl) {
        if (findBar && findBar.classList) findBar.classList.add("hidden");
        return;
      }
      const rawText = getActiveSearchText();
      if (!state.findOpen || !state.findQuery) {
        state.findMatches = [];
        state.findActiveIndex = -1;
        targetEl.textContent = rawText;
        if (countEl) {
          countEl.textContent = state.findOpen ? "0/0" : "";
          if (countEl.classList) countEl.classList.remove("mdo-find-no-results");
        }
        return;
      }
      const haystack = state.findCaseSensitive ? rawText : rawText.toLowerCase();
      const needle = state.findCaseSensitive ? state.findQuery : state.findQuery.toLowerCase();
      const matches = [];
      let pos = 0;
      const MAX_FIND_MATCHES = 5000;
      while (pos <= haystack.length - needle.length && matches.length < MAX_FIND_MATCHES) {
        const idx = haystack.indexOf(needle, pos);
        if (idx === -1) break;
        matches.push({ start: idx, end: idx + needle.length });
        pos = idx + needle.length;
      }
      state.findMatches = matches;
      if (matches.length === 0) {
        state.findActiveIndex = -1;
        targetEl.textContent = rawText;
        if (countEl) {
          countEl.textContent = "No results";
          if (countEl.classList) countEl.classList.add("mdo-find-no-results");
        }
        return;
      }
      if (countEl && countEl.classList) countEl.classList.remove("mdo-find-no-results");
      if (state.findActiveIndex < 0 || state.findActiveIndex >= matches.length) {
        state.findActiveIndex = 0;
      }
      const parts = [];
      let cursor = 0;
      for (let i = 0; i < matches.length; i += 1) {
        const m = matches[i];
        if (m.start > cursor) parts.push(escapeHtml(rawText.slice(cursor, m.start)));
        const cls = i === state.findActiveIndex ? "mdo-find-match mdo-find-match-active" : "mdo-find-match";
        parts.push('<mark class="' + cls + '" data-find-idx="' + i + '">' + escapeHtml(rawText.slice(m.start, m.end)) + "</mark>");
        cursor = m.end;
      }
      if (cursor < rawText.length) parts.push(escapeHtml(rawText.slice(cursor)));
      targetEl.innerHTML = parts.join("");
      if (countEl) countEl.textContent = (state.findActiveIndex + 1) + "/" + matches.length;
      if (typeof targetEl.querySelector === "function") {
        const activeMark = targetEl.querySelector(".mdo-find-match-active");
        if (activeMark && typeof activeMark.scrollIntoView === "function") {
          activeMark.scrollIntoView({ block: "nearest", inline: "nearest" });
        }
      }
    }

    function openFindBar() {
      if (state.activeTab !== "markdown" && state.activeTab !== "source") return false;
      state.findOpen = true;
      const findBar = document.getElementById("mdo-find-bar");
      const findInput = document.getElementById("mdo-find-input");
      if (findBar && findBar.classList) findBar.classList.remove("hidden");
      if (findInput) {
        findInput.value = state.findQuery;
      }
      renderFindResults();
      if (findInput) {
        if (typeof findInput.focus === "function") findInput.focus();
        if (typeof findInput.select === "function") findInput.select();
      }
      return true;
    }

    function closeFindBar() {
      if (!state.findOpen) return false;
      state.findOpen = false;
      const findBar = document.getElementById("mdo-find-bar");
      if (findBar && findBar.classList) findBar.classList.add("hidden");
      renderFindResults();
      return true;
    }

    function stepFindMatch(delta) {
      if (!state.findOpen || state.findMatches.length === 0) return false;
      const len = state.findMatches.length;
      state.findActiveIndex = ((state.findActiveIndex + delta) % len + len) % len;
      renderFindResults();
      return true;
    }

    function computeMinimalSourceEdit(baseText, nextText) {
      let start = 0;
      const minLen = Math.min(baseText.length, nextText.length);
      while (start < minLen && baseText.charCodeAt(start) === nextText.charCodeAt(start)) {
        start += 1;
      }
      let baseEnd = baseText.length;
      let nextEnd = nextText.length;
      while (baseEnd > start && nextEnd > start && baseText.charCodeAt(baseEnd - 1) === nextText.charCodeAt(nextEnd - 1)) {
        baseEnd -= 1;
        nextEnd -= 1;
      }
      return [{ startOffset: start, endOffset: baseEnd, newText: nextText.slice(start, nextEnd) }];
    }

    function handleSourceEditorInput(nextText) {
      if (typeof nextText !== "string") return false;
      try {
        const nextAst = parseMdoAst(nextText);
        const baseSource = computeLiveOutput();
        state.sourceError = null;
        if (nextText === baseSource) {
          syncSourceEditorDom();
          return true;
        }
        if (usesLocalUndo && nextText !== liveSource) {
          localUndoStack.push(liveSource);
          if (localUndoStack.length > 100) localUndoStack.shift();
          localRedoStack = [];
        }
        liveSource = nextText;
        parsedAst = nextAst;
        state.materializedSet = new Set();
        document.title = nextAst.metadata.title + " — MDO";
        const edits = computeMinimalSourceEdit(baseSource, nextText);
        renderAll();
        notifyHostSync(baseSource, edits);
        return true;
      } catch (err) {
        state.sourceError = err instanceof Error ? err.message : String(err);
        syncSourceEditorDom();
        return false;
      }
    }

    function applySourceMutation(mutated) {
      const baseSource = liveSource;
      if (usesLocalUndo && mutated.output !== baseSource) {
        localUndoStack.push(baseSource);
        if (localUndoStack.length > 100) localUndoStack.shift();
        localRedoStack = [];
      }
      liveSource = mutated.output;
      parsedAst = parseMdoAst(liveSource);
      state.sourceError = null;
      return { baseSource, edits: mutated.edits };
    }

    const MDO_HALO_CLASSES = [
      "mdo-halo-green",
      "mdo-halo-amber",
      "mdo-halo-error",
      "mdo-halo-gray",
      "mdo-halo-text"
    ];
    const MDO_HALO_DURATION_MS = 5000;
    let activeHaloTimer = null;
    let activeHaloCleanups = [];
    const activeWhenHoverHaloEls = new Map();

    function clearActiveHalos() {
      if (activeHaloTimer !== null) {
        clearTimeout(activeHaloTimer);
        activeHaloTimer = null;
      }
      const cleanups = activeHaloCleanups;
      activeHaloCleanups = [];
      for (let i = 0; i < cleanups.length; i += 1) {
        try { cleanups[i](); } catch {}
      }
    }

    function attachHaloClass(el, haloClass) {
      if (!el || !el.classList || !haloClass) return false;
      el.classList.remove("mdo-halo-continuous");
      for (let i = 0; i < MDO_HALO_CLASSES.length; i += 1) {
        el.classList.remove(MDO_HALO_CLASSES[i]);
      }
      el.classList.add(haloClass);
      const onAnimEnd = () => {
        cleanup();
      };
      const cleanup = () => {
        if (el.classList && !el.classList.contains("mdo-halo-continuous")) {
          el.classList.remove(haloClass);
        }
        if (typeof el.removeEventListener === "function") {
          el.removeEventListener("animationend", onAnimEnd);
        }
      };
      if (typeof el.addEventListener === "function") {
        el.addEventListener("animationend", onAnimEnd, { once: true });
      }
      activeHaloCleanups.push(cleanup);
      return true;
    }

    function captureDownstreamSnapshot() {
      const decisions = {};
      const metaDecisions = (parsedAst && parsedAst.metadata && parsedAst.metadata.decisions) || {};
      const resolved = (parsedAst && parsedAst.constraintGraph && parsedAst.constraintGraph.resolved) || {};
      const effMap = resolved.effectiveSelections || {};
      const impMap = resolved.impliedSelections || {};
      const impByMap = resolved.impliedBy || {};
      const conflictMap = resolved.decisionConflicts || {};
      const disabledMap = resolved.disabledOptions || {};
      const boundsMap = resolved.numericBounds || {};
      const permBoundsMap = resolved.permutationBounds || {};
      for (const id of Object.keys(metaDecisions)) {
        const d = metaDecisions[id];
        const rawEff = Object.prototype.hasOwnProperty.call(effMap, id)
          ? (effMap[id] ?? null)
          : (d.selected ?? null);
        const effective = Array.isArray(rawEff) ? rawEff.join(",") : rawEff;
        const impliedVal = Object.prototype.hasOwnProperty.call(impMap, id) ? impMap[id] : null;
        const isImplied = Boolean(
          (impliedVal !== null && impliedVal !== undefined) ||
          (impByMap[id] && impByMap[id].length > 0 && d.selected === null)
        );
        const hasConflict = Array.isArray(conflictMap[id]) && conflictMap[id].length > 0;
        const disabledObj = disabledMap[id];
        const disabledKey = disabledObj && typeof disabledObj === "object"
          ? Object.keys(disabledObj).sort().join(",")
          : "";
        const bounds = boundsMap[id];
        const permB = permBoundsMap[id];
        const boundsKey = bounds && typeof bounds === "object"
          ? String(bounds.min) + ":" + String(bounds.max) + ":" + (Array.isArray(bounds.viableValues) ? bounds.viableValues.join(",") : "")
          : permB && typeof permB === "object" && permB.viablePositions
            ? Object.entries(permB.viablePositions).map(([k, v]) => k + "=" + (Array.isArray(v) ? v.join(".") : "")).join("|")
            : "";
        decisions[id] = { effective, isImplied, hasConflict, disabledKey, boundsKey };
      }

      const values = {};
      const activeWhens = {};
      const pane = document.getElementById("pane-interactive");
      if (pane && typeof pane.querySelectorAll === "function") {
        const valCounts = {};
        pane.querySelectorAll("mdo-value[data-expression]").forEach((el) => {
          if (typeof el.closest === "function" && el.closest(".hidden")) return;
          const expr = typeof el.getAttribute === "function" ? (el.getAttribute("data-expression") || "") : "";
          const fmt = typeof el.getAttribute === "function" ? (el.getAttribute("data-format") || "") : "";
          const baseKey = expr + "|" + fmt;
          const idx = valCounts[baseKey] || 0;
          valCounts[baseKey] = idx + 1;
          const chip = typeof el.querySelector === "function" ? el.querySelector(".mdo-value-chip") : null;
          const text = chip ? (chip.textContent || "") : (el.textContent || "");
          const status = typeof el.getAttribute === "function" ? (el.getAttribute("data-status") || "") : "";
          const val = typeof el.getAttribute === "function" ? (el.getAttribute("data-value") || "") : "";
          const min = typeof el.getAttribute === "function" ? (el.getAttribute("data-min") || "") : "";
          const max = typeof el.getAttribute === "function" ? (el.getAttribute("data-max") || "") : "";
          values[baseKey + "#" + idx] = status + "|" + val + "|" + min + "|" + max + "|" + text;
        });

        const whenCounts = {};
        pane.querySelectorAll('mdo-when[data-active="true"]').forEach((el) => {
          if (typeof el.closest === "function" && el.closest(".hidden")) return;
          const expr = typeof el.getAttribute === "function" ? (el.getAttribute("data-expression") || "") : "";
          const layout = typeof el.getAttribute === "function" ? (el.getAttribute("data-layout") || "") : "";
          const baseKey = expr + "|" + layout;
          const idx = whenCounts[baseKey] || 0;
          whenCounts[baseKey] = idx + 1;
          activeWhens[baseKey + "#" + idx] = true;
        });
      }

      return { decisions, values, activeWhens };
    }

    function getDecisionHaloClass(decDef, nextInfo) {
      if (nextInfo.hasConflict) return "mdo-halo-error";
      if (decDef && decDef.status === "locked") return "mdo-halo-gray";
      if (nextInfo.effective === null || nextInfo.effective === undefined) return "mdo-halo-amber";
      if (decDef && decDef.type === "boolean" && nextInfo.effective === "false") return "mdo-halo-gray";
      return "mdo-halo-green";
    }

    function getCurrentDecisionHaloClass(decisionId) {
      const metaDecisions = (parsedAst && parsedAst.metadata && parsedAst.metadata.decisions) || {};
      const resolved = (parsedAst && parsedAst.constraintGraph && parsedAst.constraintGraph.resolved) || {};
      const decDef = metaDecisions[decisionId];
      if (!decDef) return "mdo-halo-amber";
      const effMap = resolved.effectiveSelections || {};
      const effective = Object.prototype.hasOwnProperty.call(effMap, decisionId)
        ? (effMap[decisionId] ?? null)
        : (decDef.selected ?? null);
      const conflictMap = resolved.decisionConflicts || {};
      const hasConflict = Array.isArray(conflictMap[decisionId]) && conflictMap[decisionId].length > 0;
      return getDecisionHaloClass(decDef, { effective, hasConflict });
    }

    function clearWhenHoverHalos() {
      activeWhenHoverHaloEls.forEach((haloClass, el) => {
        if (el && el.classList) {
          el.classList.remove(haloClass);
          el.classList.remove("mdo-halo-continuous");
        }
      });
      activeWhenHoverHaloEls.clear();
    }

    function setWhenHoverHalos(decisionIds) {
      const ids = Array.isArray(decisionIds) ? decisionIds.filter(Boolean) : [];
      const nextMap = new Map();
      for (let i = 0; i < ids.length; i += 1) {
        const id = ids[i];
        const haloClass = getCurrentDecisionHaloClass(id);
        document.querySelectorAll('[data-decision-trigger="' + id + '"]').forEach((el) => {
          nextMap.set(el, haloClass);
        });
      }
      activeWhenHoverHaloEls.forEach((oldClass, el) => {
        const nextClass = nextMap.get(el);
        if (!nextClass && el && el.classList) {
          el.classList.remove(oldClass);
          el.classList.remove("mdo-halo-continuous");
        } else if (nextClass !== oldClass && el && el.classList) {
          el.classList.remove(oldClass);
        }
      });
      nextMap.forEach((haloClass, el) => {
        if (el && el.classList) {
          if (!el.classList.contains(haloClass)) {
            for (let i = 0; i < MDO_HALO_CLASSES.length; i += 1) {
              el.classList.remove(MDO_HALO_CLASSES[i]);
            }
            el.classList.add(haloClass);
          }
          el.classList.add("mdo-halo-continuous");
        }
      });
      activeWhenHoverHaloEls.clear();
      nextMap.forEach((haloClass, el) => {
        activeWhenHoverHaloEls.set(el, haloClass);
      });
    }

    function applyDownstreamHaloPulse(prevSnapshot, triggerDecisionId) {
      clearActiveHalos();
      if (!prevSnapshot || state.activeTab !== "interactive") return 0;
      const pane = document.getElementById("pane-interactive");
      if (!pane || typeof pane.querySelectorAll !== "function") return 0;

      const nextSnapshot = captureDownstreamSnapshot();
      const metaDecisions = (parsedAst && parsedAst.metadata && parsedAst.metadata.decisions) || {};
      let pulsedCount = 0;

      for (const id of Object.keys(nextSnapshot.decisions)) {
        if (id === triggerDecisionId) continue;
        const prev = prevSnapshot.decisions[id];
        const next = nextSnapshot.decisions[id];
        const changed = !prev ||
          prev.effective !== next.effective ||
          prev.isImplied !== next.isImplied ||
          prev.hasConflict !== next.hasConflict ||
          prev.disabledKey !== next.disabledKey ||
          prev.boundsKey !== next.boundsKey;
        if (!changed) continue;
        const haloClass = getDecisionHaloClass(metaDecisions[id], next);
        pane.querySelectorAll('.mdo-decision-pill[data-decision-id="' + id + '"]').forEach((pillEl) => {
          if (attachHaloClass(pillEl, haloClass)) pulsedCount += 1;
        });
        pane.querySelectorAll('.mdo-perm-card[data-decision-id="' + id + '"], .mdo-perm-block-item[data-perm-row="' + id + '"]').forEach((cardEl) => {
          if (attachHaloClass(cardEl, haloClass)) pulsedCount += 1;
        });
      }

      const valCounts = {};
      pane.querySelectorAll("mdo-value[data-expression]").forEach((el) => {
        if (typeof el.closest === "function" && el.closest(".hidden")) return;
        const expr = typeof el.getAttribute === "function" ? (el.getAttribute("data-expression") || "") : "";
        const fmt = typeof el.getAttribute === "function" ? (el.getAttribute("data-format") || "") : "";
        const baseKey = expr + "|" + fmt;
        const idx = valCounts[baseKey] || 0;
        valCounts[baseKey] = idx + 1;
        const key = baseKey + "#" + idx;
        const chip = typeof el.querySelector === "function" ? el.querySelector(".mdo-value-chip") : null;
        const text = chip ? (chip.textContent || "") : (el.textContent || "");
        const status = typeof el.getAttribute === "function" ? (el.getAttribute("data-status") || "") : "";
        const val = typeof el.getAttribute === "function" ? (el.getAttribute("data-value") || "") : "";
        const min = typeof el.getAttribute === "function" ? (el.getAttribute("data-min") || "") : "";
        const max = typeof el.getAttribute === "function" ? (el.getAttribute("data-max") || "") : "";
        const sig = status + "|" + val + "|" + min + "|" + max + "|" + text;
        if (!Object.prototype.hasOwnProperty.call(prevSnapshot.values, key) || prevSnapshot.values[key] !== sig) {
          if (attachHaloClass(chip || el, "mdo-halo-gray")) pulsedCount += 1;
        }
      });

      const whenCounts = {};
      pane.querySelectorAll('mdo-when[data-active="true"]').forEach((el) => {
        if (typeof el.closest === "function" && el.closest(".hidden")) return;
        const expr = typeof el.getAttribute === "function" ? (el.getAttribute("data-expression") || "") : "";
        const layout = typeof el.getAttribute === "function" ? (el.getAttribute("data-layout") || "") : "";
        const baseKey = expr + "|" + layout;
        const idx = whenCounts[baseKey] || 0;
        whenCounts[baseKey] = idx + 1;
        const key = baseKey + "#" + idx;
        if (!prevSnapshot.activeWhens[key]) {
          if (attachHaloClass(el, "mdo-halo-text")) pulsedCount += 1;
        }
      });

      if (pulsedCount > 0) {
        activeHaloTimer = setTimeout(() => {
          clearActiveHalos();
        }, MDO_HALO_DURATION_MS);
        if (activeHaloTimer && typeof activeHaloTimer.unref === "function") {
          activeHaloTimer.unref();
        }
      }

      return pulsedCount;
    }

    function prefersReducedMotion() {
      return Boolean(
        typeof window !== "undefined" &&
        typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches
      );
    }

    function capturePermRowRects(decId, rootEl) {
      const scope = rootEl || document.getElementById("pane-interactive");
      if (!scope || typeof scope.querySelectorAll !== "function") return null;
      const tops = new Map();
      scope.querySelectorAll('[data-perm-row="' + decId + '"]').forEach((el) => {
        const itemId = typeof el.getAttribute === "function" ? el.getAttribute("data-perm-item") : null;
        if (itemId && typeof el.getBoundingClientRect === "function") {
          const rect = el.getBoundingClientRect();
          if (rect && typeof rect.top === "number") {
            tops.set(itemId, rect.top);
          }
        }
      });
      return tops.size > 0 ? tops : null;
    }

    function animatePermRowFlip(decId, prevTops, rootEl, excludeEl) {
      if (!prevTops || prevTops.size === 0 || prefersReducedMotion()) return;
      const scope = rootEl || document.getElementById("pane-interactive");
      if (!scope || typeof scope.querySelectorAll !== "function") return;
      const moved = [];
      scope.querySelectorAll('[data-perm-row="' + decId + '"]').forEach((el) => {
        if (excludeEl && el === excludeEl) return;
        if (!el.style || typeof el.getBoundingClientRect !== "function") return;
        const itemId = typeof el.getAttribute === "function" ? el.getAttribute("data-perm-item") : null;
        if (!itemId || !prevTops.has(itemId)) return;
        const nextRect = el.getBoundingClientRect();
        if (!nextRect || typeof nextRect.top !== "number") return;
        const dy = prevTops.get(itemId) - nextRect.top;
        if (Math.abs(dy) < 0.5) return;
        el.style.transition = "none";
        el.style.transform = "translateY(" + dy.toFixed(1) + "px)";
        moved.push(el);
      });
      if (moved.length === 0) return;
      void moved[0].offsetHeight;
      for (let i = 0; i < moved.length; i += 1) {
        const el = moved[i];
        el.style.transition = "transform 180ms cubic-bezier(0.2, 0.8, 0.2, 1)";
        el.style.transform = "translateY(0)";
        const clearInline = () => {
          if (el.style) {
            el.style.transition = "";
            el.style.transform = "";
          }
        };
        if (typeof el.addEventListener === "function") {
          el.addEventListener("transitionend", clearInline, { once: true });
        }
        const t = setTimeout(clearInline, 220);
        if (t && typeof t.unref === "function") t.unref();
      }
    }

    function applyDecisionSelectionChange(decId, nextValue, reopenMenu) {
      const prevSnapshot = captureDownstreamSnapshot();
      const prevPermTops = isPermutationDecision(parsedAst.metadata.decisions[decId])
        ? capturePermRowRects(decId)
        : null;
      const { baseSource, edits } = applySourceMutation(
        spliceDecisionSelection(liveSource, decId, nextValue, parsedAst)
      );
      closeDecisionMenu();
      renderAll();
      if (prevPermTops) {
        animatePermRowFlip(decId, prevPermTops);
      }
      applyDownstreamHaloPulse(prevSnapshot, decId);
      notifyHostSync(baseSource, edits);
      if (reopenMenu) {
        const freshTrigger = document.querySelector('[data-decision-trigger="' + decId + '"]');
        if (freshTrigger) openDecisionMenu(decId, freshTrigger);
      }
    }

    function performLocalUndo() {
      if (!usesLocalUndo || localUndoStack.length === 0) return false;
      const prev = localUndoStack.pop();
      localRedoStack.push(liveSource);
      liveSource = prev;
      parsedAst = parseMdoAst(liveSource);
      state.materializedSet = new Set();
      state.sourceError = null;
      clearActiveHalos();
      closeDecisionMenu();
      renderAll();
      notifyHostSync();
      return true;
    }

    function performLocalRedo() {
      if (!usesLocalUndo || localRedoStack.length === 0) return false;
      const next = localRedoStack.pop();
      localUndoStack.push(liveSource);
      liveSource = next;
      parsedAst = parseMdoAst(liveSource);
      state.materializedSet = new Set();
      state.sourceError = null;
      clearActiveHalos();
      closeDecisionMenu();
      renderAll();
      notifyHostSync();
      return true;
    }

    function resolveSliderNumericValue(targetEl) {
      const sliderEl = targetEl && typeof targetEl.closest === "function"
        ? targetEl.closest("[data-numeric-slider]")
        : (targetEl && typeof targetEl.getAttribute === "function" && targetEl.getAttribute("data-numeric-slider") ? targetEl : null);
      if (!sliderEl || sliderEl.disabled) return null;
      const decId = sliderEl.getAttribute("data-numeric-slider");
      const d = decId ? parsedAst.metadata.decisions[decId] : null;
      if (!d || d.status === "locked" || !isNumericDecision(d)) return null;
      const dom = getNumericDomainInfo(d);
      const rawNum = Number(sliderEl.value);
      if (!Number.isFinite(rawNum)) return null;
      const rawVal = sliderEl.getAttribute("data-slider-mode") === "index"
        ? getNumericValueAtIndex(dom, Math.max(0, Math.min(dom.count - 1, Math.round(rawNum))))
        : rawNum;
      const resolved = parsedAst.constraintGraph && parsedAst.constraintGraph.resolved;
      const bounds = resolved && resolved.numericBounds && resolved.numericBounds[decId]
        ? resolved.numericBounds[decId]
        : { min: dom.min, max: dom.max };
      let chosenVal = rawVal;
      if (Array.isArray(bounds.viableValues) && bounds.viableValues.length > 0) {
        let best = bounds.viableValues[0];
        let bestDist = Math.abs(best - rawVal);
        for (let i = 1; i < bounds.viableValues.length; i += 1) {
          const dist = Math.abs(bounds.viableValues[i] - rawVal);
          if (dist < bestDist) {
            best = bounds.viableValues[i];
            bestDist = dist;
          }
        }
        chosenVal = best;
      } else if (typeof bounds.min === "number" && typeof bounds.max === "number" && bounds.min <= bounds.max) {
        const clamped = Math.max(bounds.min, Math.min(bounds.max, rawVal));
        if (Array.isArray(dom.values) && dom.values.length > 0) {
          const inBounds = dom.values.filter((v) => v >= bounds.min && v <= bounds.max);
          if (inBounds.length > 0) {
            let best = inBounds[0];
            let bestDist = Math.abs(best - clamped);
            for (let i = 1; i < inBounds.length; i += 1) {
              const dist = Math.abs(inBounds[i] - clamped);
              if (dist < bestDist) {
                best = inBounds[i];
                bestDist = dist;
              }
            }
            chosenVal = best;
          }
        } else if (dom.scaledStep !== null && dom.step > 0) {
          const steps = Math.round((clamped - dom.min) / dom.step);
          const snapped = Number((dom.min + steps * dom.step).toFixed(9));
          chosenVal = Math.max(bounds.min, Math.min(bounds.max, snapped));
        } else {
          chosenVal = clamped;
        }
      }
      if (!isNumericDecisionValueValid(d, chosenVal)) return null;
      return { sliderEl, decId, d, dom, chosenVal };
    }

    function handleSliderPreview(targetEl) {
      const info = resolveSliderNumericValue(targetEl);
      if (!info) return false;
      const { sliderEl, decId, dom, chosenVal } = info;
      const menu = document.getElementById("decision-menu");
      const readoutEl = menu && typeof menu.querySelector === "function"
        ? menu.querySelector('[data-numeric-readout="' + decId + '"]')
        : null;
      if (readoutEl) {
        readoutEl.innerHTML = '<span class="mdo-numeric-readout-val">' + escapeHtml(String(chosenVal)) + "</span>";
      }
      if (sliderEl.getAttribute("data-slider-mode") === "index" && Array.isArray(dom.values)) {
        const idx = dom.values.indexOf(chosenVal);
        if (idx >= 0) sliderEl.value = String(idx);
      } else {
        sliderEl.value = String(chosenVal);
      }
      return true;
    }

    function handleSliderMutation(targetEl) {
      const info = resolveSliderNumericValue(targetEl);
      if (!info) return false;
      const { sliderEl, decId, dom, chosenVal } = info;
      if (sliderEl.getAttribute("data-slider-mode") === "index" && Array.isArray(dom.values)) {
        const idx = dom.values.indexOf(chosenVal);
        if (idx >= 0) sliderEl.value = String(idx);
      } else {
        sliderEl.value = String(chosenVal);
      }
      const wasOpen = state.openMenuDecisionId === decId;
      applyDecisionSelectionChange(decId, chosenVal, wasOpen);
      return true;
    }

    document.addEventListener("change", (e) => {
      handleSliderMutation(e.target);
    });

    document.addEventListener("input", (e) => {
      handleSliderPreview(e.target);
    });

    const WHEN_HOVER_SELECTOR = ".mdo-when-branch-btn[data-decision-ids], .mdo-when-branch-btn[data-decision-id], .mdo-when-group-title[data-decision-ids], .mdo-when-inline-group-trigger[data-decision-id], .mdo-when-inline-badge[data-decision-ids]";
    const HOVER_TARGET_SELECTOR = ".mdo-formula-atom[data-decision-id], .mdo-when-branch-btn[data-decision-ids], .mdo-when-branch-btn[data-decision-id], .mdo-when-group-title[data-decision-ids], .mdo-when-inline-group-trigger[data-decision-id], .mdo-when-inline-badge[data-decision-ids], [data-decision-trigger]";

    function getLinkedDecisionIds(el) {
      if (!el || typeof el.getAttribute !== "function") return [];
      const multi = el.getAttribute("data-decision-ids");
      if (multi) {
        return multi.split(",").map((s) => s.trim()).filter(Boolean);
      }
      const single = el.getAttribute("data-decision-id") || el.getAttribute("data-decision-trigger");
      return single ? [single] : [];
    }

    function setHighlightedDecisionTarget(decisionIds) {
      const ids = Array.isArray(decisionIds)
        ? decisionIds.filter((id) => typeof id === "string" && id)
        : (typeof decisionIds === "string" && decisionIds ? [decisionIds] : []);
      const targetSet = new Set(ids);
      document.querySelectorAll("[data-decision-trigger].mdo-decision-hover-target").forEach((el) => {
        if (!targetSet.has(el.getAttribute("data-decision-trigger")) && el.classList) {
          el.classList.remove("mdo-decision-hover-target");
        }
      });
      document.querySelectorAll("[data-when-inline-group-trigger].mdo-decision-hover-target").forEach((el) => {
        if (!targetSet.has(el.getAttribute("data-when-inline-group-trigger")) && el.classList) {
          el.classList.remove("mdo-decision-hover-target");
        }
      });
      targetSet.forEach((targetId) => {
        document.querySelectorAll('[data-decision-trigger="' + targetId + '"]').forEach((el) => {
          if (el.classList && !el.classList.contains("mdo-decision-hover-target")) {
            el.classList.add("mdo-decision-hover-target");
          }
        });
        document.querySelectorAll('[data-when-inline-group-trigger="' + targetId + '"]').forEach((el) => {
          if (el.classList && !el.classList.contains("mdo-decision-hover-target")) {
            el.classList.add("mdo-decision-hover-target");
          }
        });
      });
    }

    document.addEventListener("mouseover", (e) => {
      const pill = e.target && typeof e.target.closest === "function"
        ? e.target.closest(HOVER_TARGET_SELECTOR)
        : null;
      if (pill) {
        setHighlightedDecisionTarget(getLinkedDecisionIds(pill));
      }

      const whenHover = e.target && typeof e.target.closest === "function"
        ? e.target.closest(WHEN_HOVER_SELECTOR)
        : null;
      if (whenHover) {
        setWhenHoverHalos(getLinkedDecisionIds(whenHover));
      }

      const branchBtn = e.target && typeof e.target.closest === "function"
        ? e.target.closest(".mdo-when-branch-btn[data-when-branch]")
        : null;
      if (branchBtn) {
        const groupId = branchBtn.getAttribute("data-when-group");
        const branchId = branchBtn.getAttribute("data-when-branch");
        if (
          groupId &&
          branchId &&
          (!state.hoveredWhenBranch ||
            state.hoveredWhenBranch.groupId !== groupId ||
            state.hoveredWhenBranch.branchId !== branchId)
        ) {
          state.hoveredWhenBranch = { groupId, branchId };
          syncWhenPeekDom();
        }
      }
    });

    document.addEventListener("mouseout", (e) => {
      const pill = e.target && typeof e.target.closest === "function"
        ? e.target.closest(HOVER_TARGET_SELECTOR)
        : null;
      if (pill) {
        const related = e.relatedTarget && typeof e.relatedTarget.closest === "function"
          ? e.relatedTarget.closest(HOVER_TARGET_SELECTOR)
          : null;
        if (related !== pill) {
          setHighlightedDecisionTarget(related ? getLinkedDecisionIds(related) : []);
        }
      }

      const whenHover = e.target && typeof e.target.closest === "function"
        ? e.target.closest(WHEN_HOVER_SELECTOR)
        : null;
      if (whenHover) {
        const relatedWhen = e.relatedTarget && typeof e.relatedTarget.closest === "function"
          ? e.relatedTarget.closest(WHEN_HOVER_SELECTOR)
          : null;
        if (relatedWhen !== whenHover) {
          if (relatedWhen) {
            setWhenHoverHalos(getLinkedDecisionIds(relatedWhen));
          } else {
            clearWhenHoverHalos();
          }
        }
      }

      const branchBtn = e.target && typeof e.target.closest === "function"
        ? e.target.closest(".mdo-when-branch-btn[data-when-branch]")
        : null;
      if (branchBtn) {
        const relatedBtn = e.relatedTarget && typeof e.relatedTarget.closest === "function"
          ? e.relatedTarget.closest(".mdo-when-branch-btn[data-when-branch]")
          : null;
        if (relatedBtn !== branchBtn) {
          if (relatedBtn) {
            const groupId = relatedBtn.getAttribute("data-when-group");
            const branchId = relatedBtn.getAttribute("data-when-branch");
            state.hoveredWhenBranch = groupId && branchId ? { groupId, branchId } : null;
          } else {
            state.hoveredWhenBranch = null;
          }
          syncWhenPeekDom();
        }
      }
    });

    let dragPermState = null;

    function showPermItemHoverCard(decisionId, itemId, rowEl) {
      if (dragPermState || state.openMenuDecisionId !== null) return;
      const d = parsedAst.metadata.decisions[decisionId];
      if (!d || !isPermutationDecision(d) || !d.items || !Object.prototype.hasOwnProperty.call(d.items, itemId)) return;
      const item = d.items[itemId];
      const resolved = parsedAst.constraintGraph.resolved;
      const permBounds = resolved.permutationBounds ? resolved.permutationBounds[decisionId] : null;
      const viableSlots = permBounds && permBounds.viablePositions ? permBounds.viablePositions[itemId] : null;
      const pinnedSlot = permBounds && permBounds.pinnedPositions ? permBounds.pinnedPositions[itemId] : null;
      const itemAttrs = item.attributes && typeof item.attributes === "object" ? item.attributes : null;
      const attrEntries = itemAttrs ? Object.entries(itemAttrs) : [];
      const detailsList = Array.isArray(item.details) ? item.details : [];
      const prosList = Array.isArray(item.pros) ? item.pros : [];
      const consList = Array.isArray(item.cons) ? item.cons : [];
      const hasSummary = Boolean(item.summary);
      const hasBounds = Array.isArray(viableSlots) && viableSlots.length < Object.keys(d.items).length;
      const hasBodySections = detailsList.length > 0 || prosList.length > 0 || consList.length > 0;
      if (!hasSummary && attrEntries.length === 0 && !hasBounds && !hasBodySections) {
        hideHoverCard();
        return;
      }
      const boundsLabel = typeof pinnedSlot === "number"
        ? "pinned #" + pinnedSlot
        : hasBounds
          ? "#" + permBounds.minPos[itemId] + "–" + permBounds.maxPos[itemId]
          : "";
      const boundsPillHtml = boundsLabel
        ? '<span class="mdo-confidence-pill">' + escapeHtml(boundsLabel) + "</span>"
        : "";
      const attributesPillsHtml = attrEntries.length > 0
        ? '<div class="mdo-option-attributes">' +
          attrEntries.map(([k, v]) =>
            '<span class="mdo-attr-pill"><span class="mdo-attr-key">' + escapeHtml(k) + ':</span><span class="mdo-attr-val">' + escapeHtml(String(v)) + "</span></span>"
          ).join("") + "</div>"
        : "";
      const detailsHtml = detailsList.length > 0
        ? '<div class="mdo-hover-section"><div class="mdo-hover-section-label">Details</div><ul class="mdo-hover-list">' +
          detailsList.map((x) => "<li>• " + escapeHtml(x) + "</li>").join("") + "</ul></div>"
        : "";
      const prosHtml = prosList.length > 0
        ? '<div class="mdo-hover-section"><div class="mdo-hover-section-label">Pros</div><ul class="mdo-hover-list">' +
          prosList.map((x) => "<li>+ " + escapeHtml(x) + "</li>").join("") + "</ul></div>"
        : "";
      const consHtml = consList.length > 0
        ? '<div class="mdo-hover-section"><div class="mdo-hover-section-label">Cons</div><ul class="mdo-hover-list">' +
          consList.map((x) => "<li>− " + escapeHtml(x) + "</li>").join("") + "</ul></div>"
        : "";
      const headerDividerClass = hasBodySections ? " mdo-hover-header-divider" : "";
      const hoverCard = document.getElementById("option-hover-card");
      hoverCard.innerHTML =
        '<div class="mdo-hover-header' + headerDividerClass + '">' +
        '<div class="mdo-hover-title-row">' +
          '<div class="mdo-hover-title">' + escapeHtml(item.label) + "</div>" +
          boundsPillHtml +
        "</div>" +
        attributesPillsHtml +
        (hasSummary ? '<div class="mdo-hover-summary">' + escapeHtml(item.summary) + "</div>" : "") + "</div>" +
        detailsHtml + prosHtml + consHtml;
      hoverCard.classList.remove("hidden");
      const rowRect = rowEl.getBoundingClientRect();
      positionElementNear(hoverCard, {
        left: rowRect.left,
        right: rowRect.right,
        top: rowRect.top,
        bottom: rowRect.bottom,
        menuTop: rowRect.top,
        menuBottom: rowRect.bottom
      }, true);
    }

    document.addEventListener("mouseover", (e) => {
      if (dragPermState || state.openMenuDecisionId !== null) return;
      const rowEl = e.target && typeof e.target.closest === "function"
        ? e.target.closest("[data-perm-row]")
        : null;
      if (!rowEl) return;
      const isBlockRow = typeof rowEl.hasAttribute === "function" && rowEl.hasAttribute("data-perm-block-row");
      if (isBlockRow) {
        const inControls = e.target && typeof e.target.closest === "function"
          ? e.target.closest(".mdo-perm-block-controls")
          : null;
        if (!inControls) {
          hideHoverCard();
          return;
        }
      } else {
        const relatedRow = e.relatedTarget && typeof e.relatedTarget.closest === "function"
          ? e.relatedTarget.closest("[data-perm-row]")
          : null;
        if (relatedRow === rowEl) return;
      }
      const decId = rowEl.getAttribute("data-perm-row");
      const itemId = rowEl.getAttribute("data-perm-item");
      if (decId && itemId) {
        showPermItemHoverCard(decId, itemId, rowEl);
      }
    });

    document.addEventListener("mouseout", (e) => {
      if (state.openMenuDecisionId !== null) return;
      const rowEl = e.target && typeof e.target.closest === "function"
        ? e.target.closest("[data-perm-row]")
        : null;
      if (!rowEl) return;
      if (typeof rowEl.hasAttribute === "function" && rowEl.hasAttribute("data-perm-block-row")) {
        const relatedControls = e.relatedTarget && typeof e.relatedTarget.closest === "function"
          ? e.relatedTarget.closest(".mdo-perm-block-controls")
          : null;
        if (!relatedControls) {
          hideHoverCard();
        }
        return;
      }
      const relatedRow = e.relatedTarget && typeof e.relatedTarget.closest === "function"
        ? e.relatedTarget.closest("[data-perm-row]")
        : null;
      if (relatedRow !== rowEl) {
        hideHoverCard();
      }
    });

    function updateLivePermIndices(listEl) {
      if (!listEl || typeof listEl.querySelectorAll !== "function") return;
      const rows = Array.from(listEl.querySelectorAll("[data-perm-row]"));
      rows.forEach((r, idx) => {
        if (typeof r.setAttribute === "function") {
          r.setAttribute("data-perm-index", String(idx));
        }
        const idxEl = typeof r.querySelector === "function" ? r.querySelector(".mdo-perm-index") : null;
        if (idxEl) idxEl.textContent = (idx + 1) + ".";
        const posEl = typeof r.querySelector === "function" ? r.querySelector(".mdo-perm-block-pos") : null;
        if (posEl) posEl.textContent = "#" + (idx + 1);
        if (typeof r.querySelectorAll === "function") {
          r.querySelectorAll("[data-perm-index]").forEach((btn) => {
            if (typeof btn.setAttribute === "function") btn.setAttribute("data-perm-index", String(idx));
          });
        }
      });
    }

    function cleanupPermDragClasses() {
      document.querySelectorAll(".mdo-perm-list-dragging").forEach((el) => {
        if (el.classList) el.classList.remove("mdo-perm-list-dragging");
      });
      document.querySelectorAll(".mdo-perm-row-dragging").forEach((el) => {
        if (el.classList) el.classList.remove("mdo-perm-row-dragging");
      });
      document.querySelectorAll('[data-perm-block-row][draggable="true"]').forEach((el) => {
        if (typeof el.removeAttribute === "function") el.removeAttribute("draggable");
      });
    }

    document.addEventListener("mousedown", (e) => {
      const handle = e.target && typeof e.target.closest === "function"
        ? e.target.closest(".mdo-perm-block-handle")
        : null;
      if (!handle) return;
      const rowEl = typeof handle.closest === "function" ? handle.closest("[data-perm-block-row]") : null;
      if (!rowEl) return;
      if (rowEl.getAttribute("data-perm-pinned") === "true") return;
      const decId = rowEl.getAttribute("data-perm-block-row");
      const d = decId ? parsedAst.metadata.decisions[decId] : null;
      if (!d || d.status === "locked") return;
      if (typeof rowEl.setAttribute === "function") {
        rowEl.setAttribute("draggable", "true");
      }
    });

    document.addEventListener("mouseup", () => {
      if (!dragPermState) {
        document.querySelectorAll('[data-perm-block-row][draggable="true"]').forEach((el) => {
          if (typeof el.removeAttribute === "function") el.removeAttribute("draggable");
        });
      }
    });

    document.addEventListener("dragstart", (e) => {
      const rowEl = e.target && typeof e.target.closest === "function"
        ? e.target.closest("[data-perm-row]")
        : null;
      if (!rowEl) return;
      if (
        rowEl.getAttribute("data-perm-pinned") === "true" ||
        rowEl.getAttribute("draggable") === "false"
      ) {
        if (typeof e.preventDefault === "function") e.preventDefault();
        return;
      }
      if (
        typeof rowEl.hasAttribute === "function" &&
        rowEl.hasAttribute("data-perm-block-row") &&
        rowEl.getAttribute("draggable") !== "true"
      ) {
        return;
      }
      const decId = rowEl.getAttribute("data-perm-row");
      const itemId = rowEl.getAttribute("data-perm-item");
      const d = decId ? parsedAst.metadata.decisions[decId] : null;
      if (!d || d.status === "locked" || !itemId) return;
      const listEl = typeof rowEl.closest === "function" ? rowEl.closest('[data-perm-list="' + decId + '"]') : null;
      hideHoverCard();
      dragPermState = { decisionId: decId, itemId, draggedEl: rowEl, listEl, dropped: false };
      if (listEl && listEl.classList) listEl.classList.add("mdo-perm-list-dragging");
      if (rowEl.classList) rowEl.classList.add("mdo-perm-row-dragging");
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = "move";
        try { e.dataTransfer.setData("text/plain", itemId); } catch {}
      }
    });

    document.addEventListener("dragover", (e) => {
      if (!dragPermState) return;
      const listEl = dragPermState.listEl;
      const targetList = e.target && typeof e.target.closest === "function"
        ? e.target.closest('[data-perm-list="' + dragPermState.decisionId + '"]')
        : null;
      if (!targetList || (listEl && targetList !== listEl)) return;
      if (typeof e.preventDefault === "function") e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "move";

      const targetRow = e.target && typeof e.target.closest === "function"
        ? e.target.closest('[data-perm-row="' + dragPermState.decisionId + '"]')
        : null;
      const draggedEl = dragPermState.draggedEl;
      if (targetRow && draggedEl && targetRow !== draggedEl && targetRow.parentNode === targetList) {
        const rect = typeof targetRow.getBoundingClientRect === "function" ? targetRow.getBoundingClientRect() : null;
        const insertAfter = rect ? (e.clientY > rect.top + rect.height / 2) : false;
        const targetChildren = Array.from(targetList.children || []);
        const movableSlotMask = targetChildren.map((ch) =>
          typeof ch.getAttribute === "function" &&
          ch.getAttribute("data-perm-row") === dragPermState.decisionId &&
          ch.getAttribute("data-perm-pinned") !== "true"
        );
        const currentMovable = targetChildren.filter((_, idx) => movableSlotMask[idx]);
        const withoutDragged = currentMovable.filter((el) => el !== draggedEl);
        let insertIdx;
        if (targetRow.getAttribute("data-perm-pinned") === "true") {
          const targetChildIdx = targetChildren.indexOf(targetRow);
          const draggedChildIdx = targetChildren.indexOf(draggedEl);
          if (targetChildIdx === -1 || draggedChildIdx === -1) return;
          let movableBefore = 0;
          for (let i = 0; i < targetChildIdx; i += 1) {
            if (movableSlotMask[i] && targetChildren[i] !== draggedEl) {
              movableBefore += 1;
            }
          }
          if (draggedChildIdx < targetChildIdx) {
            insertIdx = insertAfter
              ? Math.min(withoutDragged.length, movableBefore + 1)
              : movableBefore;
          } else {
            insertIdx = insertAfter
              ? movableBefore
              : Math.max(0, movableBefore - 1);
          }
        } else {
          insertIdx = withoutDragged.indexOf(targetRow);
          if (insertIdx === -1) return;
          if (insertAfter) insertIdx += 1;
        }
        const nextMovable = withoutDragged.slice();
        nextMovable.splice(insertIdx, 0, draggedEl);
        const isSameOrder = nextMovable.length === currentMovable.length && nextMovable.every((el, idx) => el === currentMovable[idx]);
        if (!isSameOrder) {
          let rowCursor = 0;
          const desiredChildren = targetChildren.map((origChild, idx) =>
            movableSlotMask[idx] ? nextMovable[rowCursor++] : origChild
          );
          const prevTops = capturePermRowRects(dragPermState.decisionId, targetList);
          for (let i = 0; i < desiredChildren.length; i += 1) {
            const desired = desiredChildren[i];
            const currentAtIdx = targetList.children[i] || null;
            if (currentAtIdx !== desired) {
              targetList.insertBefore(desired, currentAtIdx);
            }
          }
          updateLivePermIndices(targetList);
          animatePermRowFlip(dragPermState.decisionId, prevTops, targetList, draggedEl);
        }
      }
    });

    document.addEventListener("dragend", () => {
      const prevDrag = dragPermState;
      dragPermState = null;
      cleanupPermDragClasses();
      if (prevDrag && !prevDrag.dropped) {
        renderAll();
      }
    });

    document.addEventListener("drop", (e) => {
      if (!dragPermState) return;
      const targetList = e.target && typeof e.target.closest === "function"
        ? e.target.closest('[data-perm-list="' + dragPermState.decisionId + '"]')
        : null;
      const activeDrag = dragPermState;
      activeDrag.dropped = true;
      dragPermState = null;
      cleanupPermDragClasses();
      if (!targetList) {
        renderAll();
        return;
      }
      if (typeof e.preventDefault === "function") e.preventDefault();
      if (typeof e.stopPropagation === "function") e.stopPropagation();
      const decId = activeDrag.decisionId;
      const d = parsedAst.metadata.decisions[decId];
      if (!d || d.status === "locked" || !isPermutationDecision(d)) return;
      const nextOrder = Array.from(targetList.querySelectorAll('[data-perm-row="' + decId + '"]'))
        .map((r) => r.getAttribute("data-perm-item"))
        .filter(Boolean);
      if (nextOrder.length === 0) return;
      if (Array.isArray(d.selected) && d.selected.join(",") === nextOrder.join(",")) return;
      applyDecisionSelectionChange(decId, nextOrder, false);
    });

    document.addEventListener("click", (e) => {
      const permMoveBtn = e.target.closest("[data-perm-move]");
      if (permMoveBtn) {
        if (permMoveBtn.disabled) return;
        const decId = permMoveBtn.getAttribute("data-decision-id");
        const idx = Number(permMoveBtn.getAttribute("data-perm-index"));
        const delta = permMoveBtn.getAttribute("data-perm-move") === "up" ? -1 : 1;
        const d = decId ? parsedAst.metadata.decisions[decId] : null;
        if (d && d.status !== "locked" && isPermutationDecision(d) && Number.isInteger(idx)) {
          const resolved = parsedAst.constraintGraph.resolved;
          const eff = resolved.effectiveSelections[decId];
          const permB = resolved.permutationBounds ? resolved.permutationBounds[decId] : null;
          const pinnedPositions = permB && permB.pinnedPositions ? permB.pinnedPositions : {};
          const currentOrder = Array.isArray(eff)
            ? eff.slice()
            : (permB && Array.isArray(permB.suggestedOrder) ? permB.suggestedOrder.slice() : getDefaultSuggestedPermutation(d));
          if (
            idx >= 0 &&
            idx < currentOrder.length &&
            pinnedPositions[currentOrder[idx]] !== idx + 1
          ) {
            let targetIdx = idx + delta;
            while (
              targetIdx >= 0 &&
              targetIdx < currentOrder.length &&
              pinnedPositions[currentOrder[targetIdx]] === targetIdx + 1
            ) {
              targetIdx += delta;
            }
            if (targetIdx >= 0 && targetIdx < currentOrder.length) {
              const tmp = currentOrder[idx];
              currentOrder[idx] = currentOrder[targetIdx];
              currentOrder[targetIdx] = tmp;
              applyDecisionSelectionChange(decId, currentOrder, false);
            }
          }
        }
        return;
      }

      const permConfirmBtn = e.target.closest("[data-perm-confirm]");
      if (permConfirmBtn) {
        const decId = permConfirmBtn.getAttribute("data-perm-confirm");
        const orderStr = permConfirmBtn.getAttribute("data-perm-order") || "";
        const order = orderStr.split(",").map((s) => s.trim()).filter(Boolean);
        const d = decId ? parsedAst.metadata.decisions[decId] : null;
        if (d && d.status !== "locked" && isPermutationDecision(d) && order.length > 0) {
          applyDecisionSelectionChange(decId, order, false);
        }
        return;
      }

      const permOutlineBtn = e.target.closest("[data-perm-outline-toggle]");
      if (permOutlineBtn) {
        const decId = permOutlineBtn.getAttribute("data-perm-outline-toggle");
        if (decId) {
          if (state.collapsedPermutations.has(decId)) {
            state.collapsedPermutations.delete(decId);
          } else {
            state.collapsedPermutations.add(decId);
          }
          closeDecisionMenu();
          renderAll();
        }
        return;
      }

      const permPresetBtn = e.target.closest("[data-perm-preset]");
      if (permPresetBtn) {
        const decId = permPresetBtn.getAttribute("data-decision-id");
        const orderStr = permPresetBtn.getAttribute("data-perm-preset") || "";
        const order = orderStr.split(",").map((s) => s.trim()).filter(Boolean);
        const d = decId ? parsedAst.metadata.decisions[decId] : null;
        if (d && d.status !== "locked" && isPermutationDecision(d) && order.length > 0) {
          const isSame = Array.isArray(d.selected) && d.selected.join(",") === order.join(",");
          applyDecisionSelectionChange(decId, isSame ? null : order, false);
        }
        return;
      }

      const stepBtn = e.target.closest("[data-numeric-step]");
      if (stepBtn) {
        if (stepBtn.disabled) return;
        const decId = stepBtn.getAttribute("data-decision-id");
        const dir = stepBtn.getAttribute("data-numeric-step") === "inc" ? 1 : -1;
        const d = decId ? parsedAst.metadata.decisions[decId] : null;
        if (d && d.status !== "locked" && isNumericDecision(d)) {
          const resolved = parsedAst.constraintGraph.resolved;
          const curEff = typeof resolved.effectiveSelections[decId] === "number"
            ? resolved.effectiveSelections[decId]
            : null;
          const bounds = resolved.numericBounds ? resolved.numericBounds[decId] : undefined;
          const nextVal = getAdjacentNumericValue(d, curEff, dir, bounds);
          if (nextVal !== null) {
            const wasMenuOpen = state.openMenuDecisionId === decId;
            applyDecisionSelectionChange(decId, nextVal, wasMenuOpen);
          }
        }
        return;
      }

      const pickNumBtn = e.target.closest("[data-pick-number]");
      if (pickNumBtn) {
        if (pickNumBtn.getAttribute("data-disabled-opt") === "true") return;
        const decId = pickNumBtn.getAttribute("data-pick-decision");
        const rawNum = Number(pickNumBtn.getAttribute("data-pick-number"));
        const d = decId ? parsedAst.metadata.decisions[decId] : null;
        if (d && d.status !== "locked" && isNumericDecision(d) && Number.isFinite(rawNum)) {
          const nextValue = d.selected === rawNum ? null : rawNum;
          applyDecisionSelectionChange(decId, nextValue, false);
        }
        return;
      }

      const clearBtn = e.target.closest("[data-clear-decision]");
      if (clearBtn) {
        const decId = clearBtn.getAttribute("data-clear-decision");
        const d = decId ? parsedAst.metadata.decisions[decId] : null;
        if (d && d.status !== "locked") {
          applyDecisionSelectionChange(decId, null, false);
        }
        return;
      }

      const boolMenuBtn = e.target.closest("[data-decision-menu-trigger]");
      if (boolMenuBtn) {
        const id = boolMenuBtn.getAttribute("data-decision-menu-trigger");
        const menuItemId = boolMenuBtn.getAttribute("data-perm-menu-item");
        if (id) {
          if (state.openMenuDecisionId === id && state.openTriggerEl === boolMenuBtn) {
            closeDecisionMenu();
            renderAll();
          } else {
            renderAll();
            state.openMenuItemId = menuItemId || null;
            const freshTarget = menuItemId
              ? document.querySelector('[data-decision-menu-trigger="' + id + '"][data-perm-menu-item="' + menuItemId + '"]')
              : document.querySelector('[data-decision-menu-trigger="' + id + '"]');
            openDecisionMenu(id, freshTarget || boolMenuBtn);
          }
        }
        return;
      }

      const triggerBtn = e.target.closest("[data-decision-trigger], [data-choice-id] button[data-decision-id]");
      if (triggerBtn) {
        const id = triggerBtn.getAttribute("data-decision-trigger") || triggerBtn.getAttribute("data-decision-id");
        if (id && triggerBtn.getAttribute("data-decision-type") === "boolean") {
          const d = parsedAst.metadata.decisions[id];
          if (d && d.status !== "locked") {
            const currentExplicit = d.selected;
            const nextValue = currentExplicit === null ? "true" : currentExplicit === "true" ? "false" : null;
            applyDecisionSelectionChange(id, nextValue, false);
            return;
          }
        }
        if (state.openMenuDecisionId === id && state.openTriggerEl === triggerBtn) {
          closeDecisionMenu();
          renderAll();
        } else {
          renderAll();
          const freshTarget = document.querySelector('[data-decision-trigger="' + id + '"]') || triggerBtn;
          openDecisionMenu(id, freshTarget);
        }
        return;
      }

      const pickBtn = e.target.closest("[data-pick-option]");
      if (pickBtn) {
        if (pickBtn.getAttribute("data-disabled-opt") === "true") return;
        const decId = pickBtn.getAttribute("data-pick-decision");
        const optId = pickBtn.getAttribute("data-pick-option");
        if (decId && optId) {
          const currentExplicit = parsedAst.metadata.decisions[decId] ? parsedAst.metadata.decisions[decId].selected : null;
          const nextValue = currentExplicit === optId ? null : optId;
          applyDecisionSelectionChange(decId, nextValue, false);
        }
        return;
      }

      const whenInlineBtn = e.target.closest("[data-when-peek-toggle]");
      if (whenInlineBtn) {
        const inlineId = whenInlineBtn.getAttribute("data-when-peek-toggle");
        if (inlineId) {
          if (state.openInlineWhens.has(inlineId)) {
            state.openInlineWhens.delete(inlineId);
          } else {
            state.openInlineWhens.add(inlineId);
          }
          syncWhenPeekDom();
        }
        return;
      }

      const btn = e.target.closest("button");
      if (btn) {
        if (btn.id === "toggle-reactive") {
          state.highlightReactive = !state.highlightReactive;
          closeDecisionMenu();
          renderAll();
          return;
        }
        if (btn.id === "btn-open-file") { const el = document.getElementById("viewer-file-input"); if (el) el.click(); return; }
        if (btn.id === "btn-dismiss-file-error") { hideViewerFileError(); return; }
        if (btn.id === "btn-toggle-comments") { state.showComments = !state.showComments; renderAll(); return; }
        if (btn.id === "btn-open-source") { if (vscode) vscode.postMessage({ type: "openSource" }); return; }
        if (btn.id === "btn-undo") {
          if (vscode) { closeDecisionMenu(); vscode.postMessage({ type: "undo" }); }
          else if (usesLocalUndo) { performLocalUndo(); }
          return;
        }
        if (btn.id === "btn-redo") {
          if (vscode) { closeDecisionMenu(); vscode.postMessage({ type: "redo" }); }
          else if (usesLocalUndo) { performLocalRedo(); }
          return;
        }
        if (btn.id === "btn-mcp-attach-context") { attachMcpModelContext(btn); return; }
        if (btn.id === "btn-mcp-ask-agent") { askMcpAgentAboutComments(btn); return; }
        if (btn.id === "btn-reset") {
          const baseSource = computeLiveOutput();
          liveSource = INITIAL.rawSource;
          parsedAst = parseMdoAst(liveSource);
          state.materializedSet = new Set();
          state.collapsedPermutations = new Set();
          state.hoveredWhenBranch = null;
          state.openInlineWhens = new Set();
          state.sourceError = null;
          clearWhenHoverHalos();
          clearActiveHalos();
          closeDecisionMenu();
          renderAll();
          notifyHostSync(baseSource, [{ startOffset: 0, endOffset: baseSource.length, newText: liveSource }]);
          return;
        }
        if (btn.id === "btn-find-md" || btn.id === "btn-find-source") { openFindBar(); return; }
        if (btn.id === "mdo-find-prev") { stepFindMatch(-1); return; }
        if (btn.id === "mdo-find-next") { stepFindMatch(1); return; }
        if (btn.id === "mdo-find-case") { state.findCaseSensitive = !state.findCaseSensitive; state.findActiveIndex = 0; renderFindResults(); return; }
        if (btn.id === "mdo-find-close") { closeFindBar(); return; }
        if (btn.id === "btn-copy-md") { navigator.clipboard.writeText(compileToMarkdown(liveSource, { requireAllSelected: false })); btn.textContent = "Copied!"; setTimeout(() => { btn.textContent = "Copy .md"; }, 1200); return; }
        if (btn.id === "btn-copy-source") {
          const sourceEditor = document.getElementById("source-editor");
          const copyText = state.sourceError && sourceEditor && typeof sourceEditor.value === "string"
            ? sourceEditor.value
            : computeLiveOutput();
          navigator.clipboard.writeText(copyText);
          btn.textContent = "Copied!";
          setTimeout(() => { btn.textContent = "Copy " + getActiveSourceExtLabel(); }, 1200);
          return;
        }
        const tab = btn.getAttribute("data-tab");
        if (tab) { state.activeTab = tab; clearActiveHalos(); closeDecisionMenu(); renderAll(); return; }

        const lockId = btn.getAttribute("data-lock");
        if (lockId) {
          const d = parsedAst.metadata.decisions[lockId];
          const nextStatus = d.status === "open" ? "locked" : "open";
          const resolved = parsedAst.constraintGraph.resolved;
          let eff = resolved.effectiveSelections[lockId];
          if (isPermutationDecision(d) && (eff === null || eff === undefined)) {
            const permB = resolved.permutationBounds ? resolved.permutationBounds[lockId] : null;
            eff = permB && Array.isArray(permB.suggestedOrder) ? permB.suggestedOrder : getDefaultSuggestedPermutation(d);
          }
          if (nextStatus === "locked" && (eff === null || eff === undefined || !canLockDecision(parsedAst.metadata, lockId, eff).canLock)) return;
          const { baseSource, edits } = applySourceMutation(
            spliceDecisionStatus(liveSource, lockId, nextStatus, {
              parsedAst,
              ...(nextStatus === "locked" && d.selected === null && eff !== null && eff !== undefined ? { selected: eff } : {})
            })
          );
          const savedMenuItemId = state.openMenuItemId;
          renderAll();
          notifyHostSync(baseSource, edits);
          state.openMenuItemId = savedMenuItemId;
          const freshTrigger = savedMenuItemId
            ? document.querySelector('[data-decision-menu-trigger="' + lockId + '"][data-perm-menu-item="' + savedMenuItemId + '"]')
            : document.querySelector('[data-decision-trigger="' + lockId + '"]');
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
          if (vscode || usesLocalUndo) {
            // Splice in place (keeping the YAML header even for the final decision) so the
            // on-disk .mdo file stays valid and the edit is undoable.
            const { baseSource, edits } = applySourceMutation(
              spliceMaterializeDecisions(liveSource, { parsedAst, decisionIds: [matOne], preserveFrontmatter: true })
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

      if (INITIAL.mcpAppMode && e && e.target && typeof e.target.closest === "function") {
        const externalLink = e.target.closest("a[href]");
        if (externalLink) {
          const rawHref = typeof externalLink.getAttribute === "function"
            ? String(externalLink.getAttribute("href") || "").trim()
            : "";
          if (/^(https?:\\/\\/|mailto:)/i.test(rawHref)) {
            if (typeof e.preventDefault === "function") e.preventDefault();
            openMcpExternalLink(rawHref);
            return;
          }
        }
      }

      if (!e.target.closest("#decision-menu") && state.openMenuDecisionId !== null) {
        closeDecisionMenu();
        renderAll();
      }
    });

    document.addEventListener("keydown", (e) => {
      const key = typeof e.key === "string" ? e.key.toLowerCase() : "";
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && key === "f") {
        if (state.activeTab === "markdown" || state.activeTab === "source") {
          if (typeof e.preventDefault === "function") e.preventDefault();
          openFindBar();
          return;
        }
      }
      if (key === "f3" && !e.ctrlKey && !e.metaKey && !e.altKey) {
        if (state.findOpen && (state.activeTab === "markdown" || state.activeTab === "source")) {
          if (typeof e.preventDefault === "function") e.preventDefault();
          stepFindMatch(e.shiftKey ? -1 : 1);
          return;
        }
      }
      if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Home" || e.key === "End") {
        const activeContainer = state.openMenuDecisionId !== null
          ? document.getElementById("decision-menu")
          : null;
        const itemSelector = ".option-row:not([data-disabled-opt='true'])";
        if (activeContainer && typeof activeContainer.querySelectorAll === "function") {
          const items = Array.from(activeContainer.querySelectorAll(itemSelector));
          if (items.length > 0) {
            if (typeof e.preventDefault === "function") e.preventDefault();
            const curIdx = items.indexOf(e.target);
            let nextIdx = 0;
            if (e.key === "Home") nextIdx = 0;
            else if (e.key === "End") nextIdx = items.length - 1;
            else if (e.key === "ArrowDown") nextIdx = curIdx < 0 ? 0 : (curIdx + 1) % items.length;
            else nextIdx = curIdx <= 0 ? items.length - 1 : curIdx - 1;
            const nextEl = items[nextIdx];
            if (nextEl && typeof nextEl.focus === "function") nextEl.focus();
            return;
          }
        }
      }
      if (e.key === "Escape") {
        if (state.openMenuDecisionId !== null) {
          if (typeof e.preventDefault === "function") e.preventDefault();
          const triggerId = state.openMenuDecisionId;
          closeDecisionMenu(false);
          renderAll();
          const fresh = typeof document.querySelector === "function"
            ? document.querySelector('[data-decision-trigger="' + triggerId + '"]')
            : null;
          if (fresh && typeof fresh.focus === "function") fresh.focus();
          return;
        }
        if (state.findOpen) {
          if (typeof e.preventDefault === "function") e.preventDefault();
          closeFindBar();
          return;
        }
      }
      if (!vscode && !usesLocalUndo) return;
      const inEditableField = e.target && typeof e.target.closest === "function"
        && Boolean(e.target.closest("input, textarea, select, [contenteditable='true']"));
      if (inEditableField) return;
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && key === "z") {
        if (typeof e.preventDefault === "function") e.preventDefault();
        closeDecisionMenu();
        if (vscode) vscode.postMessage({ type: "undo" });
        else performLocalUndo();
        return;
      }
      if (((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && key === "z") || (e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey && key === "y")) {
        if (typeof e.preventDefault === "function") e.preventDefault();
        closeDecisionMenu();
        if (vscode) vscode.postMessage({ type: "redo" });
        else performLocalRedo();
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

    function applyHostThemeUpdate(payload) {
      if (!payload || typeof payload !== "object") return false;
      const rootEl = typeof document !== "undefined" && document.documentElement ? document.documentElement : null;
      if (!rootEl) return false;
      const rawTheme = payload.theme ?? payload.themeType ?? payload.mode ?? (payload.params && payload.params.theme);
      if (rawTheme === "light" || rawTheme === "dark") {
        if (rootEl.dataset) rootEl.dataset.theme = rawTheme;
        if (typeof rootEl.setAttribute === "function") rootEl.setAttribute("data-theme", rawTheme);
        if (rootEl.classList && typeof rootEl.classList.toggle === "function") {
          rootEl.classList.toggle("light", rawTheme === "light");
          rootEl.classList.toggle("dark", rawTheme === "dark");
        }
        if (rootEl.style) rootEl.style.colorScheme = rawTheme;
      }
      if (payload.contrast === "high" || payload.contrast === "normal") {
        if (rootEl.dataset) rootEl.dataset.contrast = payload.contrast;
        if (typeof rootEl.setAttribute === "function") rootEl.setAttribute("data-contrast", payload.contrast);
      }
      const vars =
        payload.cssVariables ||
        payload.variables ||
        payload.vars ||
        (payload.styles && payload.styles.variables) ||
        (payload.params && payload.params.styles && payload.params.styles.variables);
      if (vars && typeof vars === "object" && rootEl.style && typeof rootEl.style.setProperty === "function") {
        for (const [key, val] of Object.entries(vars)) {
          if (typeof key === "string" && /^--[a-zA-Z0-9_-]+$/.test(key) && typeof val === "string") {
            rootEl.style.setProperty(key, val);
          }
        }
      }
      return true;
    }

    function syncVscodeBodyTheme() {
      if (typeof document === "undefined" || !document.body || !document.documentElement) return;
      const cls = typeof document.body.className === "string" ? document.body.className : "";
      if (!cls) return;
      const isLight = cls.includes("vscode-light") || cls.includes("vscode-high-contrast-light");
      const isDark = cls.includes("vscode-dark") || (cls.includes("vscode-high-contrast") && !cls.includes("vscode-high-contrast-light"));
      const isHigh = cls.includes("vscode-high-contrast");
      if (isLight || isDark) {
        applyHostThemeUpdate({
          theme: isLight ? "light" : "dark",
          contrast: isHigh ? "high" : "normal"
        });
      }
    }

    if (INITIAL.vscodeWebview) {
      syncVscodeBodyTheme();
      if (typeof MutationObserver === "function" && typeof document !== "undefined" && document.body) {
        const themeObserver = new MutationObserver(syncVscodeBodyTheme);
        themeObserver.observe(document.body, { attributes: true, attributeFilter: ["class"] });
      }
    }

    window.addEventListener("message", (event) => {
      const msg = event && event.data;
      if (!msg || typeof msg !== "object") return;
      if (
        msg.type === "theme-change" ||
        msg.type === "themeChange" ||
        msg.method === "ui/notifications/host-context-changed"
      ) {
        applyHostThemeUpdate(msg.payload && typeof msg.payload === "object" ? msg.payload : msg);
        return;
      }
      if (msg.type === "externalUpdate" && typeof msg.rawSource === "string") {
        if (msg.rawSource === liveSource && state.materializedSet.size === 0) {
          return;
        }
        const nextAst = parseMdoAst(msg.rawSource);
        liveSource = msg.rawSource;
        parsedAst = nextAst;
        state.materializedSet = new Set();
        state.sourceError = null;
        document.title = nextAst.metadata.title + " — MDO";
        if (Array.isArray(nextAst.metadata.comments) && nextAst.metadata.comments.some((c) => !c.resolved)) {
          state.showComments = true;
        }
        closeDecisionMenu();
        renderAll();
      }
    });

    const sourceEditorEl = document.getElementById("source-editor");
    if (sourceEditorEl && typeof sourceEditorEl.addEventListener === "function") {
      sourceEditorEl.addEventListener("input", (e) => {
        const nextVal = e && e.target && typeof e.target.value === "string" ? e.target.value : sourceEditorEl.value;
        handleSourceEditorInput(nextVal);
      });
    }

    function setMcpEmptyState(visible, titleText, descText, pathText) {
      const emptyEl = document.getElementById("mcp-empty-state");
      const docShell = document.getElementById("mdo-document-shell");
      if (emptyEl && emptyEl.classList) emptyEl.classList.toggle("hidden", !visible);
      if (docShell && docShell.classList) docShell.classList.toggle("hidden", visible);
      if (visible) {
        const titleEl = document.getElementById("mcp-empty-title");
        const descEl = document.getElementById("mcp-empty-desc");
        const pathEl = document.getElementById("mcp-empty-path");
        if (titleEl && typeof titleText === "string") titleEl.textContent = titleText;
        if (descEl && typeof descText === "string") descEl.textContent = descText;
        if (pathEl) {
          if (typeof pathText === "string" && pathText.trim()) {
            pathEl.textContent = pathText.trim();
            if (pathEl.classList) pathEl.classList.remove("hidden");
          } else {
            pathEl.textContent = "";
            if (pathEl.classList) pathEl.classList.add("hidden");
          }
        }
      }
    }

    function extractHostResourceWritePermission(source) {
      if (!source || typeof source !== "object") return null;
      const direct = source["com.google.antigravity/resources"];
      if (direct && typeof direct === "object" && typeof direct.write === "boolean") {
        return direct.write;
      }
      const ext = source.extensions && typeof source.extensions === "object"
        ? source.extensions["com.google.antigravity/resources"]
        : null;
      if (ext && typeof ext === "object" && typeof ext.write === "boolean") {
        return ext.write;
      }
      return null;
    }

    function applyMcpHostContext(ctx, sdk) {
      if (!ctx || typeof ctx !== "object") return;
      const writePerm = extractHostResourceWritePermission(ctx);
      if (typeof writePerm === "boolean") {
        mcpCanWriteHostResource = writePerm;
      }
      if (ctx.theme === "light" || ctx.theme === "dark") {
        if (sdk && typeof sdk.applyDocumentTheme === "function") {
          try { sdk.applyDocumentTheme(ctx.theme); } catch {}
        }
      }
      if (ctx.styles && ctx.styles.variables && typeof ctx.styles.variables === "object") {
        if (sdk && typeof sdk.applyHostStyleVariables === "function") {
          try { sdk.applyHostStyleVariables(ctx.styles.variables); } catch {}
        }
      }
      applyHostThemeUpdate(ctx);
    }

    function decodeBase64Utf8(b64) {
      if (typeof atob === "function" && typeof TextDecoder === "function") {
        const bin = atob(b64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i += 1) {
          bytes[i] = bin.charCodeAt(i);
        }
        return new TextDecoder("utf-8").decode(bytes);
      }
      if (typeof Buffer !== "undefined" && typeof Buffer.from === "function") {
        return Buffer.from(b64, "base64").toString("utf8");
      }
      throw new Error("Base64 UTF-8 decoder is unavailable.");
    }

    function extractHostFileFromToolInput(params) {
      if (!params || typeof params !== "object") return null;
      const args = params.arguments && typeof params.arguments === "object" ? params.arguments : params;
      const fileObj = args.file && typeof args.file === "object" ? args.file : args;
      const resourceUri =
        typeof fileObj.resourceUri === "string" && /^antigravity-file:/i.test(fileObj.resourceUri.trim())
          ? fileObj.resourceUri.trim()
          : "";
      if (!resourceUri) return null;
      let name = typeof fileObj.name === "string" && fileObj.name.trim() ? fileObj.name.trim() : "";
      if (!name) {
        const idx = resourceUri.lastIndexOf("/");
        name = idx >= 0 ? resourceUri.slice(idx + 1) : "document.mdo";
      }
      return { name, resourceUri };
    }

    async function loadMcpHostResource(fileName, resourceUri) {
      if (!mcpApp || typeof mcpApp.readServerResource !== "function" || !resourceUri) {
        return false;
      }
      if (mcpLoadedResourceUri === resourceUri && mcpHasDocument) {
        return true;
      }
      const requestSeq = ++hostLoadSeq;
      pendingHostLoads += 1;
      try {
        const res = await mcpApp.readServerResource({ uri: resourceUri });
        if (requestSeq !== hostLoadSeq) return false;
        const first = res && Array.isArray(res.contents) ? res.contents[0] : null;
        let rawText = null;
        if (first && typeof first.text === "string") {
          rawText = first.text;
        } else if (first && typeof first.blob === "string") {
          rawText = decodeBase64Utf8(first.blob);
        }
        if (typeof rawText !== "string") {
          throw new Error("Failed to read host file resource '" + fileName + "'.");
        }
        mcpHostResourceUri = resourceUri;
        mcpLoadedResourceUri = resourceUri;
        mcpActivePath = "";
        mcpActiveDir = "";
        const applied = applyLoadedViewerSource(fileName, rawText);
        if (!applied) return false;
        mcpHasDocument = true;
        setMcpEmptyState(false);
        localUndoStack = [];
        localRedoStack = [];
        return true;
      } catch (err) {
        if (requestSeq === hostLoadSeq) {
          showViewerFileError(err instanceof Error ? err.message : String(err));
        }
        return false;
      } finally {
        pendingHostLoads = Math.max(0, pendingHostLoads - 1);
      }
    }

    function syncMcpCapabilityButtons() {
      const attachBtn = document.getElementById("btn-mcp-attach-context");
      const askBtn = document.getElementById("btn-mcp-ask-agent");
      const canContext = Boolean(mcpHostCapabilities && mcpHostCapabilities.updateModelContext);
      const canMessage = Boolean(mcpHostCapabilities && mcpHostCapabilities.message);
      if (attachBtn && attachBtn.classList) attachBtn.classList.toggle("hidden", !canContext);
      if (askBtn && askBtn.classList) askBtn.classList.toggle("hidden", !canMessage);
    }

    function buildMcpStateSummaryText() {
      const meta = parsedAst && parsedAst.metadata ? parsedAst.metadata : {};
      const decisions = meta.decisions || {};
      const resolved = parsedAst && parsedAst.constraintGraph ? parsedAst.constraintGraph.resolved : {};
      const effective = (resolved && resolved.effectiveSelections) || {};
      const conflicts = Array.isArray(resolved && resolved.conflicts) ? resolved.conflicts : [];
      const comments = Array.isArray(meta.comments) ? meta.comments : [];
      const unresolved = comments.filter((c) => !c.resolved);
      const lines = [
        "MDO Document: " + (state.activeFile || meta.title || "Untitled.mdo"),
        "Title: " + (meta.title || "Untitled"),
        "Decisions:",
      ];
      for (const [id, dec] of Object.entries(decisions)) {
        const val = effective[id];
        lines.push("- " + id + " (" + dec.status + "): " + (val === null || val === undefined ? "undecided" : JSON.stringify(val)));
      }
      if (conflicts.length > 0) {
        lines.push("Conflicts (" + conflicts.length + "): " + conflicts.map((c) => (typeof c === "string" ? c : (c && (c.message || c.id)) || "conflict")).join("; "));
      }
      if (unresolved.length > 0) {
        lines.push("Unresolved Comments (" + unresolved.length + "):");
        for (const c of unresolved) {
          lines.push("- [" + (c.target || "general") + "] " + c.text);
        }
      }
      return lines.join("\\n");
    }

    async function attachMcpModelContext(btnEl) {
      if (!mcpApp || !mcpHostCapabilities || !mcpHostCapabilities.updateModelContext || typeof mcpApp.updateModelContext !== "function") {
        return false;
      }
      try {
        await mcpApp.updateModelContext({
          content: [{ type: "text", text: buildMcpStateSummaryText() }]
        });
        if (btnEl) {
          const prevTitle = btnEl.title;
          btnEl.title = "Context attached to next message";
          if (btnEl.classList) btnEl.classList.add("mdo-icon-btn-active");
          setTimeout(() => {
            btnEl.title = prevTitle;
            if (btnEl.classList) btnEl.classList.remove("mdo-icon-btn-active");
          }, 1500);
        }
        return true;
      } catch (err) {
        showViewerFileError(err instanceof Error ? err.message : String(err));
        return false;
      }
    }

    async function openMcpExternalLink(url) {
      if (!url || !mcpApp || !mcpConnected || typeof mcpApp.openLink !== "function") {
        return false;
      }
      try {
        const res = await mcpApp.openLink({ url });
        if (res && res.isError) {
          console.warn("[mdo] Host denied external link request:", url);
          return false;
        }
        return true;
      } catch (err) {
        console.warn("[mdo] Failed to open external link:", err);
        return false;
      }
    }

    async function askMcpAgentAboutComments(btnEl) {
      if (!mcpApp || !mcpHostCapabilities || !mcpHostCapabilities.message || typeof mcpApp.sendMessage !== "function") {
        return false;
      }
      const comments = Array.isArray(parsedAst && parsedAst.metadata && parsedAst.metadata.comments)
        ? parsedAst.metadata.comments.filter((c) => !c.resolved)
        : [];
      const targetDoc = state.activeFile || "the active .mdo document";
      const prompt = comments.length > 0
        ? "Please review and address the unresolved comments in " + targetDoc + ":\\n" +
          comments.map((c) => "- [" + (c.target || "general") + "] " + c.text).join("\\n")
        : "Please review the current open decisions and state of " + targetDoc + ":\\n" + buildMcpStateSummaryText();
      try {
        await mcpApp.sendMessage({
          role: "user",
          content: [{ type: "text", text: prompt }]
        });
        if (btnEl) {
          const prevText = btnEl.textContent;
          btnEl.textContent = "Sent";
          setTimeout(() => { btnEl.textContent = prevText; }, 1400);
        }
        return true;
      } catch (err) {
        showViewerFileError(err instanceof Error ? err.message : String(err));
        return false;
      }
    }

    async function loadMcpDocumentByPath(targetPath, targetDir) {
      if (!mcpApp || typeof mcpApp.callServerTool !== "function" || !targetPath) {
        return false;
      }
      const requestSeq = ++hostLoadSeq;
      pendingHostLoads += 1;
      try {
        const res = await mcpApp.callServerTool({
          name: "mdo_read_file",
          arguments: {
            path: targetPath,
            ...(targetDir ? { dir: targetDir } : (mcpActiveDir ? { dir: mcpActiveDir } : {}))
          }
        });
        if (requestSeq !== hostLoadSeq) return false;
        if (!res || res.isError) {
          const errText = res && Array.isArray(res.content) && res.content[0] && typeof res.content[0].text === "string"
            ? res.content[0].text
            : "Failed to load " + targetPath;
          throw new Error(errText);
        }
        const payload = res.structuredContent;
        if (!payload || typeof payload.rawSource !== "string") {
          throw new Error("Failed to load " + targetPath + ": invalid document payload.");
        }
        if (typeof payload.dir === "string" && payload.dir.trim()) {
          mcpActiveDir = payload.dir.trim();
        }
        mcpActivePath = typeof payload.path === "string" && payload.path.trim() ? payload.path.trim() : targetPath;
        const loadedFile = payload.file || targetPath;
        const applied = applyLoadedViewerSource(loadedFile, payload.rawSource);
        if (!applied) return false;
        mcpHasDocument = true;
        setMcpEmptyState(false);
        localUndoStack = [];
        localRedoStack = [];
        return true;
      } catch (err) {
        if (requestSeq === hostLoadSeq) {
          showViewerFileError(err instanceof Error ? err.message : String(err));
        }
        return false;
      } finally {
        pendingHostLoads = Math.max(0, pendingHostLoads - 1);
      }
    }

    async function handleMcpToolResult(result) {
      if (!result || typeof result !== "object") return;
      if (result.isError) {
        const errText = Array.isArray(result.content) && result.content[0] && typeof result.content[0].text === "string"
          ? result.content[0].text
          : "MCP tool returned an error.";
        showViewerFileError(errText);
        return;
      }
      const sc = result.structuredContent;
      if (!sc || typeof sc !== "object") return;
      if (
        sc.mode === "host_resource" ||
        (typeof sc.resourceUri === "string" && /^antigravity-file:/i.test(sc.resourceUri.trim()))
      ) {
        const resUri = String(sc.resourceUri || "").trim();
        const resName = typeof sc.file === "string" && sc.file.trim() ? sc.file.trim() : "document.mdo";
        await loadMcpHostResource(resName, resUri);
        return;
      }
      mcpHostResourceUri = "";
      mcpLoadedResourceUri = "";
      if (typeof sc.dir === "string" && sc.dir.trim()) {
        mcpActiveDir = sc.dir.trim();
      }
      if (sc.hasDocuments === false || (!sc.path && !sc.file)) {
        mcpHasDocument = false;
        mcpActivePath = "";
        setMcpEmptyState(
          true,
          "No .mdo or .opt.md documents found",
          "Create a .mdo or .opt.md document in this workspace or call open_mdo({ path }) to explore it here.",
          mcpActiveDir
        );
        return;
      }
      if (typeof sc.rawSource === "string") {
        mcpActivePath = typeof sc.path === "string" ? sc.path : (sc.file || "");
        const applied = applyLoadedViewerSource(sc.file || sc.path, sc.rawSource);
        if (applied) {
          mcpHasDocument = true;
          setMcpEmptyState(false);
          localUndoStack = [];
          localRedoStack = [];
        }
        return;
      }
      await loadMcpDocumentByPath(sc.path || sc.file, sc.dir);
    }

    async function initMcpAppMode() {
      const sdk =
        (typeof window !== "undefined" && window.__MDO_MCP_APP_SDK__) ||
        (typeof MdoMcpAppSdk !== "undefined" ? MdoMcpAppSdk : null);
      if (!sdk || typeof sdk.App !== "function") {
        showViewerFileError("MCP Apps SDK is unavailable.");
        return null;
      }
      const instance = new sdk.App({ name: "MDO Explorer", version: "1.0.0" }, {});
      mcpApp = instance;

      // Register handlers before connecting so no initial notification is missed.
      instance.ontoolinput = (params) => {
        const hostFile = extractHostFileFromToolInput(params);
        if (hostFile) {
          if (mcpConnected) {
            loadMcpHostResource(hostFile.name, hostFile.resourceUri);
          } else {
            mcpPendingHostFile = hostFile;
          }
          return;
        }
        if (!mcpHasDocument) {
          setMcpEmptyState(true, "Loading MDO document…", "Reading document metadata from MCP server…", "");
        }
      };
      instance.ontoolresult = (result) => {
        if (mcpConnected) {
          handleMcpToolResult(result);
        } else {
          mcpPendingToolResult = result;
        }
      };
      instance.ontoolcancelled = () => {
        if (!mcpHasDocument) {
          setMcpEmptyState(true, "Document load cancelled", "Open a .mdo or .opt.md file to view it here.", mcpActiveDir);
        }
      };
      instance.onhostcontextchanged = (ctx) => {
        applyMcpHostContext(ctx, sdk);
      };

      try {
        await instance.connect();
        mcpConnected = true;
        hydrateMcpLocalImages(document.getElementById("pane-interactive"));
        const initialCtx = typeof instance.getHostContext === "function" ? instance.getHostContext() : null;
        if (initialCtx) applyMcpHostContext(initialCtx, sdk);
        mcpHostCapabilities = typeof instance.getHostCapabilities === "function"
          ? (instance.getHostCapabilities() || {})
          : {};
        if (mcpCanWriteHostResource === null) {
          const capWritePerm = extractHostResourceWritePermission(mcpHostCapabilities);
          if (typeof capWritePerm === "boolean") {
            mcpCanWriteHostResource = capWritePerm;
          }
        }
        syncMcpCapabilityButtons();
        if (mcpPendingHostFile) {
          const pending = mcpPendingHostFile;
          mcpPendingHostFile = null;
          await loadMcpHostResource(pending.name, pending.resourceUri);
        }
        if (mcpPendingToolResult) {
          const pendingRes = mcpPendingToolResult;
          mcpPendingToolResult = null;
          await handleMcpToolResult(pendingRes);
        }
      } catch (err) {
        console.error("[mdo] MCP App connect failed:", err);
        showViewerFileError(err instanceof Error ? err.message : String(err));
      }

      if (typeof setInterval === "function") {
        const mcpPollTimer = setInterval(async () => {
          if (
            !mcpApp ||
            !mcpHasDocument ||
            mcpHostResourceUri ||
            !state.activeFile ||
            mcpPollInFlight ||
            pendingLocalSaves > 0 ||
            pendingHostLoads > 0 ||
            (typeof document !== "undefined" && document.hidden)
          ) {
            return;
          }
          mcpPollInFlight = true;
          try {
            const res = await mcpApp.callServerTool({
              name: "mdo_read_file",
              arguments: {
                path: mcpActivePath || state.activeFile,
                ...(mcpActiveDir ? { dir: mcpActiveDir } : {})
              }
            });
            if (!res || res.isError || pendingLocalSaves > 0 || pendingHostLoads > 0) return;
            const payload = res.structuredContent;
            if (!payload) return;
            if (
              typeof payload.rawSource === "string" &&
              payload.file === state.activeFile &&
              payload.rawSource !== liveSource &&
              state.materializedSet.size === 0
            ) {
              const nextAst = parseMdoAst(payload.rawSource);
              liveSource = payload.rawSource;
              parsedAst = nextAst;
              document.title = nextAst.metadata.title + " — MDO";
              if (Array.isArray(nextAst.metadata.comments) && nextAst.metadata.comments.some((c) => !c.resolved)) {
                state.showComments = true;
              }
              closeDecisionMenu();
              renderAll();
            }
          } catch {}
          finally {
            mcpPollInFlight = false;
          }
        }, 2500);
        if (mcpPollTimer && typeof mcpPollTimer.unref === "function") mcpPollTimer.unref();
      }

      return instance;
    }

    if (INITIAL.mcpAppMode) {
      initMcpAppMode();
    }

    if (!INITIAL.vscodeWebview && !INITIAL.mcpAppMode) {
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
      if (Array.isArray(INITIAL.examples) && INITIAL.examples.length > 0) {
        const demoSelect = document.getElementById("demo-example-select");
        const findExampleByKey = (key) => {
          const norm = String(key || "").trim().toLowerCase();
          if (!norm) return null;
          return INITIAL.examples.find((ex) => {
            const fn = ex.fileName.toLowerCase();
            const stem = fn.replace(/\.(opt\.md|mdo)$/, "");
            return fn === norm || stem === norm;
          }) || null;
        };
        if (demoSelect) {
          demoSelect.addEventListener("change", () => {
            const chosen = INITIAL.examples.find((ex) => ex.fileName === demoSelect.value);
            if (!chosen) return;
            if (applyLoadedViewerSource(chosen.fileName, chosen.rawSource)) {
              try {
                if (typeof window.scrollTo === "function") window.scrollTo(0, 0);
                if (window.history && typeof window.history.replaceState === "function" && window.location && window.location.protocol !== "file:") {
                  const url = new URL(window.location.href);
                  url.searchParams.set("example", chosen.fileName);
                  window.history.replaceState(null, "", url.toString());
                }
              } catch {}
            }
          });
        }
        try {
          if (window.location) {
            const params = new URLSearchParams(window.location.search || "");
            const requested = params.get("example") || (window.location.hash ? decodeURIComponent(window.location.hash.slice(1)) : "");
            const deepLinked = findExampleByKey(requested);
            if (deepLinked && deepLinked.fileName !== state.activeFile) {
              applyLoadedViewerSource(deepLinked.fileName, deepLinked.rawSource);
            }
          }
        } catch {}
      }
    }

    const findInputEl = document.getElementById("mdo-find-input");
    if (findInputEl) {
      findInputEl.addEventListener("input", () => {
        state.findQuery = findInputEl.value;
        state.findActiveIndex = 0;
        renderFindResults();
      });
      findInputEl.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          if (typeof e.preventDefault === "function") e.preventDefault();
          stepFindMatch(e.shiftKey ? -1 : 1);
          return;
        }
        if (e.key === "Escape") {
          if (typeof e.preventDefault === "function") e.preventDefault();
          closeFindBar();
        }
      });
    }

    renderAll();
  </script>`;
}

/**
 * Renders a validated `.mdo` or `.opt.md` document into a standalone interactive HTML explorer,
 * Antigravity 2.0 MCP App (SEP-1865) file viewer, or VS Code / Antigravity IDE Custom Editor webview.
 * @param {string} rawSource
 * @param {{
 *   highlightReactiveDefault?: boolean,
 *   vscodeWebview?: boolean,
 *   mcpAppMode?: boolean,
 *   activeFile?: string,
 *   markdownPreviewConfig?: { fontFamily?: string | null, fontSize?: number | null, lineHeight?: number | null },
 *   hostTheme?: { mode?: "light" | "dark", contrast?: "normal" | "high", cssVariables?: Record<string, string> },
 *   examples?: Array<{ fileName: string, title?: string, rawSource: string }>,
 *   repoUrl?: string
 * }} [options={}]
 * @returns {string}
 */
export function renderInteractiveHtml(rawSource, options = {}) {
  const opts = validateRendererOptions(options);
  const parsedAst = parseMdoAst(rawSource);
  const { metadata, tree, constraintGraph } = parsedAst;
  const embeddedHost = opts.vscodeWebview || opts.mcpAppMode;
  const initialSourceExt = opts.activeFile.trim().toLowerCase().endsWith(".opt.md") ? ".opt.md" : ".mdo";
  const initialInteractiveHtml = renderMdastToHtml(tree, {
    metadata,
    resolved: constraintGraph.resolved,
    highlightReactive: opts.highlightReactiveDefault,
  });
  const browserRuntimeBundle = loadBrowserRuntimeBundle();
  const mcpAppRuntimeBundle = opts.mcpAppMode ? loadMcpAppRuntimeBundle() : "";
  const startMcpWaiting = opts.mcpAppMode && !opts.activeFile;

  const rawHostMode = opts.hostTheme ? (opts.hostTheme.mode || opts.hostTheme.theme) : null;
  const htmlThemeMode =
    rawHostMode === "light" || rawHostMode === "dark"
      ? rawHostMode
      : null;
  const htmlContrast =
    opts.hostTheme && (opts.hostTheme.contrast === "high" || opts.hostTheme.contrast === "normal")
      ? opts.hostTheme.contrast
      : null;
  const htmlTagAttrs = [
    'lang="en"',
    htmlThemeMode ? `class="${htmlThemeMode}" data-theme="${htmlThemeMode}" style="color-scheme: ${htmlThemeMode};"` : "",
    htmlContrast ? `data-contrast="${htmlContrast}"` : "",
  ]
    .filter(Boolean)
    .join(" ");

  const rawClientScript = renderClientScript(
    {
      rawSource,
      highlightReactiveDefault: opts.highlightReactiveDefault,
      vscodeWebview: opts.vscodeWebview,
      mcpAppMode: opts.mcpAppMode,
      activeFile: opts.activeFile,
      ...(opts.examples.length > 0 ? { examples: opts.examples } : {}),
    },
    browserRuntimeBundle,
    mcpAppRuntimeBundle
  ).replace(/\r\n/g, "\n");
  const scriptInner = rawClientScript.slice("<script>".length, -"</script>".length);
  const scriptSha256 = crypto.createHash("sha256").update(scriptInner, "utf8").digest("base64");
  const cspContent = `default-src 'none'; script-src 'sha256-${scriptSha256}'; style-src 'unsafe-inline'; img-src data: https: http: blob: vscode-resource: vscode-webview-resource:; font-src data: https: vscode-resource: vscode-webview-resource:; object-src 'none'; base-uri 'none';`;

  return `<!DOCTYPE html>
<html ${htmlTagAttrs}>
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="${cspContent}" />
  <title>${escapeHtmlText(metadata.title)} — MDO</title>
  ${renderViewerStylesheet({
    vscodeWebview: opts.vscodeWebview,
    mcpAppMode: opts.mcpAppMode,
    markdownPreviewConfig: opts.markdownPreviewConfig,
    ...(opts.hostTheme ? { hostTheme: opts.hostTheme } : {}),
  })}
</head>
<body class="mdo-viewer-body">
  <header id="mdo-top-panel">
    <nav class="mdo-panel-tabs" role="tablist">
      <button data-tab="interactive" type="button" class="tab-btn tab-btn-active">Preview</button>
      <button data-tab="markdown" type="button" class="tab-btn">.md</button>
      <button id="tab-btn-source" data-tab="source" type="button" class="tab-btn">${initialSourceExt}</button>
    </nav>
    <div class="mdo-toolbar-center">
      ${!embeddedHost && opts.examples.length > 0
        ? `<select id="demo-example-select" class="mdo-example-select" aria-label="Choose example MDO document">${opts.examples.map((ex) => `<option value="${escapeHtmlText(ex.fileName)}"${ex.fileName === opts.activeFile ? " selected" : ""}>${escapeHtmlText(ex.title)}</option>`).join("")}</select>`
        : ""}
      ${!embeddedHost
        ? `<input id="viewer-file-input" type="file" accept=".mdo,.opt.md" class="hidden" /><button id="btn-open-file" type="button" class="mdo-file-pill" title="${escapeHtmlText(opts.examples.length > 0 ? "Open local .mdo or .opt.md file" : (opts.activeFile || "Open .mdo or .opt.md file"))}">${MDO_ICONS.file}<span id="viewer-file-label" class="mdo-file-pill-label">${escapeHtmlText(opts.examples.length > 0 ? "Open File" : (opts.activeFile ? getDisplayFileName(opts.activeFile) : "Open File"))}</span></button>`
        : ""}
      <span id="maturity-badge" title="0/0 decisions locked">${MDO_ICONS.lockSm}<span id="maturity-count">0/0</span></span>
    </div>
    <div class="mdo-toolbar-actions">
      <button id="toggle-reactive" type="button" role="switch" aria-checked="false" title="Toggle reactive bounds" aria-label="Toggle reactive bounds" class="mdo-icon-btn">
        ${MDO_ICONS.layers}
      </button>
      <button id="btn-toggle-comments" type="button" title="Comments (0)" aria-label="Comments" class="mdo-icon-btn">
        ${MDO_ICONS.comment}
        <span id="comments-count" class="mdo-icon-badge hidden">0</span>
      </button>
      ${opts.mcpAppMode ? `<button id="btn-mcp-attach-context" type="button" title="Attach active state &amp; comments to next message" aria-label="Attach active state and comments to next message" class="mdo-icon-btn hidden">${MDO_ICONS.plus}</button>` : ""}
      <span class="mdo-toolbar-sep" aria-hidden="true"></span>
      ${embeddedHost
        ? `<button id="btn-undo" type="button" title="Undo (Ctrl+Z)" aria-label="Undo" class="mdo-icon-btn">${MDO_ICONS.undo}</button><button id="btn-redo" type="button" title="Redo (Ctrl+Y / Ctrl+Shift+Z)" aria-label="Redo" class="mdo-icon-btn">${MDO_ICONS.redo}</button>${opts.vscodeWebview ? `<button id="btn-open-source" type="button" title="Raw Source" aria-label="Raw Source" class="mdo-icon-btn">${MDO_ICONS.code}</button>` : ""}`
        : `<button id="btn-reset" type="button" title="Reset" aria-label="Reset" class="mdo-icon-btn">${MDO_ICONS.reset}</button>${opts.repoUrl ? `<a id="btn-repo-link" href="${escapeHtmlText(opts.repoUrl)}" target="_blank" rel="noopener noreferrer" title="View MDO on GitHub" aria-label="View MDO on GitHub" class="mdo-icon-btn mdo-repo-link"><svg width="15" height="15" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8z"/></svg></a>` : ""}`}
    </div>
  </header>
  <section id="comments-panel" class="hidden">
    <div class="mdo-comments-header">
      <span class="mdo-comments-title">Review Comments</span>
      <span class="mdo-comments-meta">Saved in <code>comments:</code> frontmatter</span>
      ${opts.mcpAppMode ? `<span class="mdo-comments-header-actions"><button id="btn-mcp-ask-agent" type="button" class="mdo-btn hidden" title="Ask the conversation agent to address unresolved comments">Ask agent to address comments</button></span>` : ""}
    </div>
    <div id="comments-list"></div>
    <form id="comment-form" class="mdo-comment-form">
      <select id="comment-target" class="mdo-select" aria-label="Comment target"></select>
      <input id="comment-input" type="text" placeholder="Add a review comment or question…" class="mdo-input mdo-comment-input" />
      <button type="submit" class="mdo-btn mdo-btn-primary">Add Comment</button>
    </form>
  </section>
  <div id="viewer-file-error" role="alert" class="hidden mdo-banner-error">
    <span class="mdo-banner-msg">${MDO_ICONS.conflict}<span id="viewer-file-error-text"></span></span>
    <button id="btn-dismiss-file-error" type="button" class="mdo-toolbar-btn">Dismiss</button>
  </div>
  <div id="mdo-find-bar" class="hidden" role="search" aria-label="Find in document">
    <input id="mdo-find-input" class="mdo-find-input" type="text" placeholder="Find..." aria-label="Find text" />
    <span id="mdo-find-count" class="mdo-find-count">0/0</span>
    <button id="mdo-find-case" type="button" class="mdo-find-btn" title="Match Case" aria-pressed="false">Aa</button>
    <button id="mdo-find-prev" type="button" class="mdo-find-btn" title="Previous Match (Shift+Enter)" aria-label="Previous Match">${MDO_ICONS.findPrev}</button>
    <button id="mdo-find-next" type="button" class="mdo-find-btn" title="Next Match (Enter)" aria-label="Next Match">${MDO_ICONS.findNext}</button>
    <button id="mdo-find-close" type="button" class="mdo-find-btn" title="Close (Escape)" aria-label="Close">${MDO_ICONS.close}</button>
  </div>
  ${opts.mcpAppMode ? `<section id="mcp-empty-state" class="mdo-mcp-state${startMcpWaiting ? "" : " hidden"}" role="status" aria-live="polite"><h3 id="mcp-empty-title" class="mdo-mcp-state-title">Loading MDO document…</h3><p id="mcp-empty-desc" class="mdo-mcp-state-desc">Connecting to the MDO MCP server…</p><div id="mcp-empty-path" class="mdo-mcp-state-path hidden"></div></section>` : ""}
  <div id="mdo-document-shell"${startMcpWaiting ? ' class="hidden"' : ""}>
    <main id="pane-interactive">${initialInteractiveHtml}</main>
    <section id="pane-markdown" class="hidden">
      <div class="mdo-subpane-bar">
        <span class="mdo-subpane-label">Compiled Markdown + Decision Records</span>
        <div class="mdo-subpane-actions">
          <button id="btn-find-md" type="button" title="Find (Ctrl+F)" class="mdo-btn">Find</button>
          <button id="btn-copy-md" type="button" class="mdo-btn">Copy .md</button>
        </div>
      </div>
      <pre id="md-output"></pre>
    </section>
    <section id="pane-source" class="hidden">
      <div class="mdo-subpane-bar">
        <span class="mdo-subpane-label">Live <code id="source-ext-label">${initialSourceExt}</code> source</span>
        <div class="mdo-subpane-actions">
          <button id="btn-find-source" type="button" title="Find (Ctrl+F)" class="mdo-btn">Find</button>
          <button id="btn-copy-source" type="button" class="mdo-btn">Copy ${initialSourceExt}</button>
        </div>
      </div>
      <div id="source-validation-error" role="alert" class="hidden mdo-banner-error"></div>
      <textarea id="source-editor" spellcheck="false" aria-label="Edit ${initialSourceExt} source"></textarea>
      <pre id="source-output" class="hidden"></pre>
    </section>
  </div>
  ${!embeddedHost ? `<div id="viewer-drop-overlay" class="hidden mdo-drop-overlay"><div class="mdo-drop-card">${MDO_ICONS.file}<div class="mdo-drop-title">Drop a .mdo or .opt.md document to open</div><div class="mdo-drop-desc">Supports primary .mdo and Markdown-compatible .opt.md files</div></div></div>` : ""}
  <div id="menu-backdrop" class="hidden mdo-backdrop"></div>
  <div id="decision-menu" role="dialog" aria-modal="false" class="hidden mdo-popover-surface"></div>
  <div id="option-hover-card" class="hidden mdo-popover-surface"></div>
  ${rawClientScript}
</body>
</html>`;
}
