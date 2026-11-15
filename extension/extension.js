const path = require("node:path");
const { pathToFileURL } = require("node:url");
const vscode = require("vscode");

/**
 * Dynamically loads the bundled ESM xspec core modules from `./src`.
 * @param {string} extensionPath
 * @returns {Promise<{
 *   parseXspecDocument: Function,
 *   validateXspecMetadata: Function,
 *   validateXspecBody: Function,
 *   renderInteractiveHtml: Function
 * }>}
 */
async function loadXspecModules(extensionPath) {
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
  const escaped = String(message)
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
  </script>
</body>
</html>`;
}

/**
 * Custom text editor provider for `*.mdo` and `*.opt.md` files.
 */
class XspecCustomEditorProvider {
  /**
   * @param {vscode.ExtensionContext} context
   */
  constructor(context) {
    this.context = context;
  }

  /**
   * @param {vscode.TextDocument} document
   * @param {vscode.WebviewPanel} webviewPanel
   */
  async resolveCustomTextEditor(document, webviewPanel) {
    webviewPanel.webview.options = { enableScripts: true };
    const mods = await loadXspecModules(this.context.extensionPath);

    let isApplyingEdit = false;
    let inErrorState = false;

    const renderFull = () => {
      try {
        const text = document.getText();
        mods.parseXspecAst(text);
        webviewPanel.webview.html = mods.renderInteractiveHtml(text, {
          vscodeWebview: true,
          activeFile: path.basename(document.uri.fsPath),
        });
        inErrorState = false;
      } catch (err) {
        inErrorState = true;
        webviewPanel.webview.html = renderErrorHtml(err instanceof Error ? err.message : String(err));
      }
    };

    renderFull();

    const msgSub = webviewPanel.webview.onDidReceiveMessage(async (msg) => {
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "openSource") {
        await vscode.commands.executeCommand("vscode.openWith", document.uri, "default");
        return;
      }
      if (msg.type === "syncDocument" && typeof msg.content === "string") {
        const currentText = document.getText();
        if (msg.content === currentText) return;
        isApplyingEdit = true;
        try {
          const edit = new vscode.WorkspaceEdit();
          const hasValidIncrementalEdits =
            typeof msg.baseSource === "string" &&
            msg.baseSource === currentText &&
            Array.isArray(msg.edits) &&
            msg.edits.length > 0 &&
            msg.edits.every(
              (item) =>
                item &&
                typeof item.startOffset === "number" &&
                typeof item.endOffset === "number" &&
                item.startOffset >= 0 &&
                item.endOffset >= item.startOffset &&
                item.endOffset <= currentText.length &&
                typeof item.newText === "string"
            );

          if (hasValidIncrementalEdits) {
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
          await vscode.workspace.applyEdit(edit);
        } finally {
          isApplyingEdit = false;
        }
      }
    });

    const docSub = vscode.workspace.onDidChangeTextDocument((e) => {
      if (e.document.uri.toString() !== document.uri.toString() || isApplyingEdit) {
        return;
      }
      try {
        const rawSource = document.getText();
        mods.parseXspecAst(rawSource);
        if (inErrorState) {
          renderFull();
        } else {
          webviewPanel.webview.postMessage({ type: "externalUpdate", rawSource });
        }
      } catch (err) {
        inErrorState = true;
        webviewPanel.webview.html = renderErrorHtml(err instanceof Error ? err.message : String(err));
      }
    });

    webviewPanel.onDidDispose(() => {
      msgSub.dispose();
      docSub.dispose();
    });
  }
}

/**
 * @param {vscode.ExtensionContext} context
 */
function activate(context) {
  const provider = new XspecCustomEditorProvider(context);
  context.subscriptions.push(
    vscode.window.registerCustomEditorProvider("xspec.mdoEditor", provider, {
      webviewOptions: { retainContextWhenHidden: true }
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

function deactivate() {}

module.exports = { activate, deactivate };
