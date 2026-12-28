const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

/**
 * Checks whether a value is a non-null plain object.
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Lazily resolves the VS Code Extension Host API so Node tests can import and verify
 * `MdoCustomEditorProvider` without requiring the Extension Host runtime.
 * @returns {typeof import("vscode")}
 */
function getHostVscode() {
  return require("vscode");
}

/**
 * Dynamically loads the bundled ESM MDO core modules from `./src`.
 * @param {string} extensionPath
 * @returns {Promise<{
 *   parseMdoAst: Function,
 *   renderInteractiveHtml: Function
 * }>}
 */
async function loadMdoModules(extensionPath) {
  if (typeof extensionPath !== "string" || !extensionPath.trim()) {
    throw new TypeError("CRITICAL: loadMdoModules requires a non-empty extensionPath string.");
  }
  const srcDir = path.join(extensionPath, "src");
  const [compiler, htmlRenderer] = await Promise.all([
    import(pathToFileURL(path.join(srcDir, "compiler.mjs")).href),
    import(pathToFileURL(path.join(srcDir, "html-renderer.mjs")).href),
  ]);

  return {
    parseMdoAst: compiler.parseMdoAst,
    renderInteractiveHtml: htmlRenderer.renderInteractiveHtml,
  };
}

/**
 * Renders a fallback error page when a `.mdo` or `.opt.md` document fails validation while editing.
 * @param {string} message
 * @returns {string}
 */
function renderErrorHtml(message) {
  if (typeof message !== "string") {
    throw new TypeError("CRITICAL: renderErrorHtml requires a string message.");
  }
  const escaped = message
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
  const errorScriptInner = `
    const vscode = acquireVsCodeApi();
    function syncBodyTheme() {
      if (!document.body || !document.documentElement) return;
      const cls = document.body.className || "";
      const isLight = cls.includes("vscode-light") || cls.includes("vscode-high-contrast-light");
      const isHigh = cls.includes("vscode-high-contrast");
      document.documentElement.dataset.theme = isLight ? "light" : "dark";
      document.documentElement.dataset.contrast = isHigh ? "high" : "normal";
    }
    syncBodyTheme();
    if (typeof MutationObserver !== "undefined" && document.body) {
      new MutationObserver(syncBodyTheme).observe(document.body, { attributes: true, attributeFilter: ["class"] });
    }
    window.addEventListener("message", (event) => {
      const msg = event && event.data;
      if (msg && (msg.type === "theme-change" || msg.type === "themeChange")) {
        const mode = (msg.payload && msg.payload.theme) || msg.theme || msg.mode;
        if (mode === "light" || mode === "dark") document.documentElement.dataset.theme = mode;
      }
    });
    document.getElementById("open-raw").addEventListener("click", () => vscode.postMessage({ type: "openSource" }));
    document.addEventListener("keydown", (e) => {
      const key = typeof e.key === "string" ? e.key.toLowerCase() : "";
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && key === "z") {
        e.preventDefault();
        vscode.postMessage({ type: "undo" });
        return;
      }
      if (((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && key === "z") || (e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey && key === "y")) {
        e.preventDefault();
        vscode.postMessage({ type: "redo" });
      }
    });
  `.replace(/\r\n/g, "\n");
  const errorScriptSha256 = crypto.createHash("sha256").update(errorScriptInner, "utf8").digest("base64");
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-${errorScriptSha256}'; style-src 'unsafe-inline';" />
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 28px 24px;
      font-family: var(--vscode-font-family, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
      font-size: 13px;
      line-height: 1.5;
      color: var(--vscode-editor-foreground, #e4e4e7);
      background: var(--vscode-editor-background, #18181b);
    }
    .mdo-state-page {
      max-width: 520px;
      margin: 12px auto 0;
      display: flex;
      flex-direction: column;
      align-items: flex-start;
      gap: 10px;
    }
    .mdo-state-icon {
      color: var(--vscode-errorForeground, #f85149);
      display: inline-flex;
    }
    .mdo-state-title {
      margin: 0;
      font-size: 16px;
      font-weight: 600;
      color: var(--vscode-errorForeground, #f85149);
    }
    .mdo-state-pre {
      width: 100%;
      margin: 0;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      padding: 10px 12px;
      border-radius: 6px;
      border: 1px solid color-mix(in srgb, var(--vscode-errorForeground, #f85149) 42%, var(--vscode-panel-border, rgba(128, 128, 128, 0.25)));
      background: var(--vscode-textCodeBlock-background, var(--vscode-editorWidget-background, rgba(128, 128, 128, 0.1)));
      font-family: var(--monaco-monospace-font, var(--vscode-editor-font-family, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace));
      font-size: 12px;
      color: var(--vscode-editor-foreground, inherit);
    }
    .mdo-state-actions {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 10px;
      margin-top: 2px;
    }
    .mdo-btn-primary {
      height: 28px;
      padding: 0 12px;
      border-radius: 5px;
      border: 1px solid var(--vscode-button-background, #007acc);
      background: var(--vscode-button-background, #007acc);
      color: var(--vscode-button-foreground, #ffffff);
      font-family: inherit;
      font-size: 12px;
      font-weight: 500;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      cursor: pointer;
    }
    .mdo-btn-primary:hover {
      background: var(--vscode-button-hoverBackground, var(--vscode-button-background, #007acc));
    }
    .mdo-btn-primary:focus-visible {
      outline: 2px solid var(--vscode-focusBorder, #007acc);
      outline-offset: 2px;
    }
    .mdo-state-hint {
      font-size: 12px;
      color: var(--vscode-descriptionForeground, rgba(128, 128, 128, 0.9));
    }
  </style>
</head>
<body>
  <div class="mdo-state-page" role="alert">
    <span class="mdo-state-icon" aria-hidden="true"><svg width="20" height="20" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="8" r="6"/><path d="M8 5v3.5"/><circle cx="8" cy="11.2" r="0.6" fill="currentColor"/></svg></span>
    <h2 class="mdo-state-title">Invalid .mdo / .opt.md Document</h2>
    <pre class="mdo-state-pre">${escaped}</pre>
    <div class="mdo-state-actions">
      <button id="open-raw" type="button" class="mdo-btn-primary"><svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5.5 5-3 3 3 3"/><path d="m10.5 5 3 3-3 3"/><path d="m9 3.5-2 9"/></svg>Open Raw Source</button>
      <span class="mdo-state-hint">Press Ctrl+Z to undo the last edit.</span>
    </div>
  </div>
  <script>${errorScriptInner}</script>
</body>
</html>`;
}

/**
 * Validates that incremental edits against `currentText` are well-formed and non-overlapping.
 * @param {unknown} msg
 * @param {string} currentText
 * @returns {boolean}
 */
function hasValidIncrementalEdits(msg, currentText) {
  if (!isPlainObject(msg) || typeof msg.baseSource !== "string" || msg.baseSource !== currentText) {
    return false;
  }
  if (!Array.isArray(msg.edits) || msg.edits.length === 0) {
    return false;
  }
  const normalized = [];
  for (const item of msg.edits) {
    if (
      !item ||
      typeof item.startOffset !== "number" ||
      !Number.isInteger(item.startOffset) ||
      typeof item.endOffset !== "number" ||
      !Number.isInteger(item.endOffset) ||
      item.startOffset < 0 ||
      item.endOffset < item.startOffset ||
      item.endOffset > currentText.length ||
      typeof item.newText !== "string"
    ) {
      return false;
    }
    normalized.push(item);
  }
  normalized.sort((a, b) => a.startOffset - b.startOffset || a.endOffset - b.endOffset);
  for (let i = 1; i < normalized.length; i += 1) {
    const prev = normalized[i - 1];
    const curr = normalized[i];
    if (curr.startOffset < prev.endOffset) {
      return false;
    }
    if (
      prev.startOffset === prev.endOffset &&
      curr.startOffset === curr.endOffset &&
      prev.startOffset === curr.startOffset
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Reads user `markdown.preview` typography settings (`fontFamily`, `fontSize`, `lineHeight`)
 * from VS Code / Antigravity IDE workspace configuration when available.
 * @param {typeof import("vscode")} vscode
 * @param {import("vscode").Uri | undefined} resourceUri
 * @returns {{ fontFamily?: string, fontSize?: number, lineHeight?: number } | undefined}
 */
function readMarkdownPreviewConfig(vscode, resourceUri) {
  if (!vscode || !vscode.workspace || typeof vscode.workspace.getConfiguration !== "function") {
    return undefined;
  }
  const cfg = vscode.workspace.getConfiguration("markdown.preview", resourceUri);
  if (!cfg || typeof cfg.get !== "function") {
    return undefined;
  }
  /** @type {{ fontFamily?: string, fontSize?: number, lineHeight?: number }} */
  const out = {};
  const fontFamily = cfg.get("fontFamily");
  if (
    typeof fontFamily === "string" &&
    fontFamily.trim() &&
    !/[\r\n{};<>\\]/.test(fontFamily) &&
    !/\/\*|\*\//.test(fontFamily)
  ) {
    out.fontFamily = fontFamily.trim();
  }
  const fontSize = cfg.get("fontSize");
  if (typeof fontSize === "number" && Number.isFinite(fontSize) && fontSize > 0) {
    out.fontSize = fontSize;
  }
  const lineHeight = cfg.get("lineHeight");
  if (typeof lineHeight === "number" && Number.isFinite(lineHeight) && lineHeight > 0) {
    out.lineHeight = lineHeight;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Custom text editor provider for `*.mdo` and `*.opt.md` files with native undo/redo and live disk sync.
 */
class MdoCustomEditorProvider {
  /**
   * @param {{ extensionPath: string }} context
   * @param {{
   *   vscodeApi?: typeof import("vscode"),
   *   moduleLoader?: (extensionPath: string) => Promise<{ parseMdoAst: Function, renderInteractiveHtml: Function }>,
   *   readDiskFile?: (fsPath: string) => Promise<string>,
   *   undoSaveDelayMs?: number
   * }} [options={}]
   */
  constructor(context, options = {}) {
    if (!isPlainObject(context) || typeof context.extensionPath !== "string" || !context.extensionPath.trim()) {
      throw new TypeError("CRITICAL: MdoCustomEditorProvider requires a context with a non-empty extensionPath.");
    }
    if (!isPlainObject(options)) {
      throw new TypeError("CRITICAL: MdoCustomEditorProvider options must be a plain object.");
    }
    for (const key of Object.keys(options)) {
      if (
        key !== "vscodeApi" &&
        key !== "moduleLoader" &&
        key !== "readDiskFile" &&
        key !== "undoSaveDelayMs"
      ) {
        throw new TypeError(`CRITICAL: Unknown option '${key}' in MdoCustomEditorProvider.`);
      }
    }
    if (options.vscodeApi !== undefined && !isPlainObject(options.vscodeApi)) {
      throw new TypeError("CRITICAL: options.vscodeApi must be an object when provided.");
    }
    if (options.moduleLoader !== undefined && typeof options.moduleLoader !== "function") {
      throw new TypeError("CRITICAL: options.moduleLoader must be a function when provided.");
    }
    if (options.readDiskFile !== undefined && typeof options.readDiskFile !== "function") {
      throw new TypeError("CRITICAL: options.readDiskFile must be a function when provided.");
    }
    if (
      options.undoSaveDelayMs !== undefined &&
      (typeof options.undoSaveDelayMs !== "number" ||
        !Number.isFinite(options.undoSaveDelayMs) ||
        options.undoSaveDelayMs < 0)
    ) {
      throw new TypeError("CRITICAL: options.undoSaveDelayMs must be a non-negative finite number.");
    }

    this.context = context;
    this.vscode = options.vscodeApi ?? getHostVscode();
    this.moduleLoader = options.moduleLoader ?? loadMdoModules;
    this.readDiskFile = options.readDiskFile ?? ((fsPath) => fs.promises.readFile(fsPath, "utf8"));
    this.undoSaveDelayMs = options.undoSaveDelayMs ?? 60;
  }

  /**
   * Resolves a custom editor session bound directly to a `TextDocument`.
   * @param {import("vscode").TextDocument} document
   * @param {import("vscode").WebviewPanel} webviewPanel
   * @returns {Promise<void>}
   */
  async resolveCustomTextEditor(document, webviewPanel) {
    if (
      !document ||
      typeof document.getText !== "function" ||
      typeof document.positionAt !== "function" ||
      !document.uri
    ) {
      throw new TypeError("CRITICAL: resolveCustomTextEditor requires a valid VS Code TextDocument.");
    }
    if (
      !webviewPanel ||
      !webviewPanel.webview ||
      typeof webviewPanel.webview.onDidReceiveMessage !== "function" ||
      typeof webviewPanel.webview.postMessage !== "function"
    ) {
      throw new TypeError("CRITICAL: resolveCustomTextEditor requires a valid VS Code WebviewPanel.");
    }

    const vscode = this.vscode;
    webviewPanel.webview.options = { enableScripts: true };
    const mods = await this.moduleLoader(this.context.extensionPath);

    let pendingApplyCount = 0;
    let inErrorState = false;
    let disposed = false;
    let lastWebviewSource = "";
    /** @type {ReturnType<typeof setTimeout> | null} */
    let saveTimer = null;
    /** @type {Promise<void>} */
    let editQueue = Promise.resolve();

    const activeFileName = path.basename(document.uri.fsPath || "document.mdo");

    const enqueueOperation = (fn) => {
      const run = editQueue.then(fn, fn);
      editQueue = run.catch((err) => {
        console.error("[mdo] custom editor operation failed:", err);
      });
      return run;
    };

    const persistDocumentToDisk = async () => {
      if (disposed || document.isUntitled || !document.isDirty || typeof document.save !== "function") {
        return;
      }
      let saved;
      try {
        saved = await document.save();
      } catch (err) {
        reportSaveFailure(err);
        return;
      }
      if (saved === false) {
        reportSaveFailure(null);
      }
    };

    /**
     * Surfaces `document.save()` failures to the user instead of only logging them.
     * The in-memory document keeps the edit (marked dirty), so the user can retry with Ctrl+S.
     * @param {unknown} err
     * @returns {void}
     */
    const reportSaveFailure = (err) => {
      console.error("[mdo] failed to save document to disk:", err);
      const detail = err instanceof Error && err.message ? `: ${err.message}` : ".";
      if (typeof vscode.window?.showErrorMessage === "function") {
        void Promise.resolve(
          vscode.window.showErrorMessage(`MDO: Failed to save ${activeFileName || "document"} to disk${detail}`)
        ).catch(() => {});
      }
    };

    const scheduleDiskSave = () => {
      if (saveTimer !== null) {
        clearTimeout(saveTimer);
      }
      saveTimer = setTimeout(() => {
        saveTimer = null;
        void persistDocumentToDisk().catch((err) => {
          console.error("[mdo] disk save after undo/redo failed:", err);
        });
      }, this.undoSaveDelayMs);
    };

    const renderSource = (rawSource) => {
      mods.parseMdoAst(rawSource);
      lastWebviewSource = rawSource;
      const mdPreviewCfg = readMarkdownPreviewConfig(vscode, document.uri);
      webviewPanel.webview.html = mods.renderInteractiveHtml(rawSource, {
        vscodeWebview: true,
        activeFile: activeFileName,
        ...(mdPreviewCfg ? { markdownPreviewConfig: mdPreviewCfg } : {}),
      });
      inErrorState = false;
    };

    const renderFull = () => {
      if (disposed) return;
      try {
        renderSource(document.getText());
      } catch (err) {
        inErrorState = true;
        webviewPanel.webview.html = renderErrorHtml(err instanceof Error ? err.message : String(err));
      }
    };

    const syncExternalSourceToWebview = (rawSource) => {
      if (disposed || typeof rawSource !== "string") return;
      if (!inErrorState && rawSource === lastWebviewSource) {
        return;
      }
      try {
        mods.parseMdoAst(rawSource);
        if (inErrorState) {
          renderSource(rawSource);
        } else {
          lastWebviewSource = rawSource;
          webviewPanel.webview.postMessage({ type: "externalUpdate", rawSource });
        }
      } catch (err) {
        inErrorState = true;
        webviewPanel.webview.html = renderErrorHtml(err instanceof Error ? err.message : String(err));
      }
    };

    renderFull();

    const msgSub = webviewPanel.webview.onDidReceiveMessage(async (msg) => {
      if (!msg || typeof msg !== "object" || disposed) return;
      if (msg.type === "openSource") {
        await vscode.commands.executeCommand("vscode.openWith", document.uri, "default");
        return;
      }
      if (msg.type === "undo" || msg.type === "redo") {
        const commandName = msg.type;
        await enqueueOperation(async () => {
          if (disposed) return;
          await vscode.commands.executeCommand(commandName);
        });
        return;
      }
      if (msg.type === "syncDocument" && typeof msg.content === "string") {
        await enqueueOperation(async () => {
          if (disposed) return;
          const currentText = document.getText();
          if (msg.content === currentText) {
            lastWebviewSource = currentText;
            await persistDocumentToDisk();
            return;
          }

          const edit = new vscode.WorkspaceEdit();
          if (hasValidIncrementalEdits(msg, currentText)) {
            for (const item of msg.edits) {
              const range = new vscode.Range(
                document.positionAt(item.startOffset),
                document.positionAt(item.endOffset)
              );
              edit.replace(document.uri, range, item.newText);
            }
          } else {
            const fullRange = new vscode.Range(
              document.positionAt(0),
              document.positionAt(currentText.length)
            );
            edit.replace(document.uri, fullRange, msg.content);
          }

          const prevSource = lastWebviewSource;
          pendingApplyCount += 1;
          try {
            lastWebviewSource = msg.content;
            let applied;
            try {
              applied = await vscode.workspace.applyEdit(edit);
            } catch (err) {
              lastWebviewSource = prevSource;
              throw err;
            }
            if (applied === false) {
              lastWebviewSource = prevSource;
              throw new Error("CRITICAL: VS Code rejected WorkspaceEdit for MDO document sync.");
            }
            // Keep the echo-suppression baseline equal to what the document actually holds.
            lastWebviewSource = document.getText();
            await persistDocumentToDisk();
          } finally {
            pendingApplyCount -= 1;
          }
        });
      }
    });

    const undoReason = vscode.TextDocumentChangeReason?.Undo ?? 1;
    const redoReason = vscode.TextDocumentChangeReason?.Redo ?? 2;

    const docSub = vscode.workspace.onDidChangeTextDocument((e) => {
      if (
        disposed ||
        !e ||
        !e.document ||
        e.document.uri.toString() !== document.uri.toString() ||
        pendingApplyCount > 0
      ) {
        return;
      }
      if (Array.isArray(e.contentChanges) && e.contentChanges.length === 0 && !inErrorState) {
        return;
      }
      syncExternalSourceToWebview(document.getText());
      if ((e.reason === undoReason || e.reason === redoReason) && webviewPanel.active !== false) {
        scheduleDiskSave();
      }
    });

    /** @type {import("vscode").FileSystemWatcher | null} */
    let fileWatcher = null;
    /** @type {import("vscode").Disposable | null} */
    let watcherChangeSub = null;
    /** @type {import("vscode").Disposable | null} */
    let watcherCreateSub = null;
    const fsPath = document.uri?.fsPath;
    if (
      document.uri?.scheme === "file" &&
      typeof fsPath === "string" &&
      fsPath.length > 0 &&
      typeof vscode.workspace.createFileSystemWatcher === "function" &&
      typeof vscode.RelativePattern === "function"
    ) {
      const pattern = new vscode.RelativePattern(path.dirname(fsPath), escapeGlobPattern(path.basename(fsPath)));
      fileWatcher = vscode.workspace.createFileSystemWatcher(pattern);
      const handleDiskChange = async () => {
        if (disposed || pendingApplyCount > 0 || document.isDirty) {
          return;
        }
        try {
          const diskText = await this.readDiskFile(fsPath);
          if (typeof diskText === "string") {
            syncExternalSourceToWebview(diskText);
          }
        } catch (err) {
          console.error("[mdo] failed reading external disk update:", err);
        }
      };
      watcherChangeSub = fileWatcher.onDidChange(handleDiskChange);
      watcherCreateSub = fileWatcher.onDidCreate(handleDiskChange);
    }

    /** @type {import("vscode").Disposable | null} */
    let configSub = null;
    if (typeof vscode.workspace.onDidChangeConfiguration === "function") {
      configSub = vscode.workspace.onDidChangeConfiguration((e) => {
        if (!disposed && e && typeof e.affectsConfiguration === "function" && e.affectsConfiguration("markdown.preview")) {
          renderFull();
        }
      });
    }

    webviewPanel.onDidDispose(() => {
      disposed = true;
      if (saveTimer !== null) {
        clearTimeout(saveTimer);
        saveTimer = null;
      }
      msgSub.dispose();
      docSub.dispose();
      if (configSub) configSub.dispose();
      if (watcherChangeSub) watcherChangeSub.dispose();
      if (watcherCreateSub) watcherCreateSub.dispose();
      if (fileWatcher) fileWatcher.dispose();
    });
  }
}

/**
 * Escapes glob metacharacters so a literal file name can be used as a `RelativePattern` glob
 * (e.g. `rfc-[draft].mdo` or `plan-{v2}.mdo`).
 * @param {string} name
 * @returns {string}
 */
function escapeGlobPattern(name) {
  return String(name).replace(/[*?[\]{}]/g, (ch) => `[${ch}]`);
}

/**
 * Activates the MDO Custom Editor VS Code / Antigravity IDE extension.
 * @param {import("vscode").ExtensionContext} context
 * @param {typeof import("vscode")} [vscodeOverride]
 * @returns {void}
 */
function activate(context, vscodeOverride) {
  if (!isPlainObject(context) || !Array.isArray(context.subscriptions)) {
    throw new TypeError("CRITICAL: activate requires a valid VS Code ExtensionContext.");
  }
  const vscode = vscodeOverride ?? getHostVscode();
  const provider = new MdoCustomEditorProvider(context, { vscodeApi: vscode });
  context.subscriptions.push(
    vscode.window.registerCustomEditorProvider("mdo.editor", provider, {
      webviewOptions: { retainContextWhenHidden: true },
    })
  );
  context.subscriptions.push(
    vscode.commands.registerCommand("mdo.openSource", async (uri) => {
      // Custom editors never populate `activeTextEditor`; fall back to the active tab's input URI
      // so the Command Palette invocation works while the MDO editor is focused.
      const target =
        uri ||
        vscode.window.activeTextEditor?.document.uri ||
        vscode.window.tabGroups?.activeTabGroup?.activeTab?.input?.uri;
      if (target) {
        await vscode.commands.executeCommand("vscode.openWith", target, "default");
      }
    })
  );
}

/**
 * Deactivates the MDO Editor extension.
 * @returns {void}
 */
function deactivate() {}

module.exports = {
  activate,
  deactivate,
  escapeGlobPattern,
  loadMdoModules,
  readMarkdownPreviewConfig,
  renderErrorHtml,
  MdoCustomEditorProvider,
};
