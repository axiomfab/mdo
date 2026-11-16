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
 * `XspecCustomEditorProvider` without requiring the Extension Host runtime.
 * @returns {typeof import("vscode")}
 */
function getHostVscode() {
  return require("vscode");
}

/**
 * Dynamically loads the bundled ESM xspec core modules from `./src`.
 * @param {string} extensionPath
 * @returns {Promise<{
 *   parseXspecAst: Function,
 *   renderInteractiveHtml: Function
 * }>}
 */
async function loadXspecModules(extensionPath) {
  if (typeof extensionPath !== "string" || !extensionPath.trim()) {
    throw new TypeError("CRITICAL: loadXspecModules requires a non-empty extensionPath string.");
  }
  const srcDir = path.join(extensionPath, "src");
  const [compiler, htmlRenderer] = await Promise.all([
    import(pathToFileURL(path.join(srcDir, "compiler.mjs")).href),
    import(pathToFileURL(path.join(srcDir, "html-renderer.mjs")).href),
  ]);

  return {
    parseXspecAst: compiler.parseXspecAst,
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
  return `<!DOCTYPE html>
<html lang="en">
<body style="font-family: system-ui, sans-serif; padding: 24px; color: var(--vscode-editor-foreground, #e6edf3); background: var(--vscode-editor-background, #0d1117);">
  <h2 style="margin-top:0; color: var(--vscode-errorForeground, #ef4444);">Invalid .mdo / .opt.md Document</h2>
  <pre style="white-space: pre-wrap; padding: 12px; border-radius: 6px; border: 1px solid #30363d; background: #161b22;">${escaped}</pre>
  <button id="open-raw" style="margin-top: 12px; padding: 6px 12px; border-radius: 6px; border: 1px solid #30363d; background: #2563eb; color: #fff; cursor: pointer;">Open Raw Source</button>
  <script>
    const vscode = acquireVsCodeApi();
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
  </script>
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
  if (typeof fontFamily === "string" && fontFamily.trim() && !/[\r\n{};<>]/.test(fontFamily)) {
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
class XspecCustomEditorProvider {
  /**
   * @param {{ extensionPath: string }} context
   * @param {{
   *   vscodeApi?: typeof import("vscode"),
   *   moduleLoader?: (extensionPath: string) => Promise<{ parseXspecAst: Function, renderInteractiveHtml: Function }>,
   *   readDiskFile?: (fsPath: string) => Promise<string>,
   *   undoSaveDelayMs?: number
   * }} [options={}]
   */
  constructor(context, options = {}) {
    if (!isPlainObject(context) || typeof context.extensionPath !== "string" || !context.extensionPath.trim()) {
      throw new TypeError("CRITICAL: XspecCustomEditorProvider requires a context with a non-empty extensionPath.");
    }
    if (!isPlainObject(options)) {
      throw new TypeError("CRITICAL: XspecCustomEditorProvider options must be a plain object.");
    }
    for (const key of Object.keys(options)) {
      if (
        key !== "vscodeApi" &&
        key !== "moduleLoader" &&
        key !== "readDiskFile" &&
        key !== "undoSaveDelayMs"
      ) {
        throw new TypeError(`CRITICAL: Unknown option '${key}' in XspecCustomEditorProvider.`);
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
    this.moduleLoader = options.moduleLoader ?? loadXspecModules;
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

    const activeFileName = path.basename(document.uri.fsPath || "spec.mdo");

    const enqueueOperation = (fn) => {
      const run = editQueue.then(fn, fn);
      editQueue = run.catch((err) => {
        console.error("[xspec] custom editor operation failed:", err);
      });
      return run;
    };

    const persistDocumentToDisk = async () => {
      if (disposed || document.isUntitled || !document.isDirty || typeof document.save !== "function") {
        return;
      }
      await document.save();
    };

    const scheduleDiskSave = () => {
      if (saveTimer !== null) {
        clearTimeout(saveTimer);
      }
      saveTimer = setTimeout(() => {
        saveTimer = null;
        void persistDocumentToDisk().catch((err) => {
          console.error("[xspec] disk save after undo/redo failed:", err);
        });
      }, this.undoSaveDelayMs);
    };

    const renderSource = (rawSource) => {
      mods.parseXspecAst(rawSource);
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
        mods.parseXspecAst(rawSource);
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
            const applied = await vscode.workspace.applyEdit(edit);
            if (applied === false) {
              lastWebviewSource = prevSource;
              throw new Error("CRITICAL: VS Code rejected WorkspaceEdit for xspec document sync.");
            }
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
      const pattern = new vscode.RelativePattern(path.dirname(fsPath), path.basename(fsPath));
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
          console.error("[xspec] failed reading external disk update:", err);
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
 * Activates the xspec Custom Editor VS Code / Antigravity IDE extension.
 * @param {import("vscode").ExtensionContext} context
 * @param {typeof import("vscode")} [vscodeOverride]
 * @returns {void}
 */
function activate(context, vscodeOverride) {
  if (!isPlainObject(context) || !Array.isArray(context.subscriptions)) {
    throw new TypeError("CRITICAL: activate requires a valid VS Code ExtensionContext.");
  }
  const vscode = vscodeOverride ?? getHostVscode();
  const provider = new XspecCustomEditorProvider(context, { vscodeApi: vscode });
  context.subscriptions.push(
    vscode.window.registerCustomEditorProvider("xspec.mdoEditor", provider, {
      webviewOptions: { retainContextWhenHidden: true },
    })
  );
  context.subscriptions.push(
    vscode.commands.registerCommand("xspec.openSource", async (uri) => {
      const target = uri || vscode.window.activeTextEditor?.document.uri;
      if (target) {
        await vscode.commands.executeCommand("vscode.openWith", target, "default");
      }
    })
  );
}

/**
 * Deactivates the xspec extension.
 * @returns {void}
 */
function deactivate() {}

module.exports = {
  activate,
  deactivate,
  loadXspecModules,
  readMarkdownPreviewConfig,
  renderErrorHtml,
  XspecCustomEditorProvider,
};
