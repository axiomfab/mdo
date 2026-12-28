import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import {
  buildVsixPackage,
  syncExtensionSources,
  installVsixToIdes,
  buildCmdExeCommandLine,
  quotePowerShellLiteral,
  LEGACY_EXTENSION_IDS,
} from "../scripts/build-extension.mjs";
import { parseMdoAst } from "../src/compiler.mjs";
import { renderInteractiveHtml } from "../src/html-renderer.mjs";

const require = createRequire(import.meta.url);
const {
  activate,
  escapeGlobPattern,
  readMarkdownPreviewConfig,
  renderErrorHtml,
  MdoCustomEditorProvider,
} = require("../extension/extension.js");

const EDITOR_SAMPLE_MDO = `---
title: "Extension Custom Editor Document"
version: "0.1.0"
# Top YAML comment preserved across edits and undo
decisions:
  lang:
    label: "Programming Language"
    category: "Core"
    status: "open"
    selected: "cpp"
    options:
      python:
        label: "Python 3.12"
        pros: ["Fast iteration"]
        cons: ["Interpreter overhead"]
      cpp:
        label: "C++20"
        pros: ["Deterministic latency"]
        cons: ["Build complexity"]
---

# Architecture

Using <Decision id="lang" /> in core pipeline.
`;

/**
 * Creates an in-memory VS Code Extension Host harness with real line/offset mapping,
 * undo/redo stack, live disk snapshot, and `FileSystemWatcher` notifications.
 * @param {string} filePath
 * @param {string} initialContent
 */
function createMockVscodeHarness(filePath, initialContent) {
  let docText = initialContent;
  let diskText = initialContent;
  let isDirty = false;
  let saveCalls = 0;
  let openWithCalls = [];
  /** @type {string[]} */
  const undoStack = [];
  /** @type {string[]} */
  const redoStack = [];

  /** @type {Array<(e: unknown) => void>} */
  const docChangeListeners = [];
  /** @type {Array<(uri: unknown) => void>} */
  const diskChangeListeners = [];
  /** @type {Array<(msg: unknown) => Promise<void> | void>} */
  const webviewMsgListeners = [];
  /** @type {Array<() => void>} */
  const disposeListeners = [];
  /** @type {Array<unknown>} */
  const postedToWebview = [];

  const uri = {
    scheme: "file",
    fsPath: filePath,
    toString: () => `file://${filePath.replace(/\\/g, "/")}`,
  };

  function positionAt(offset) {
    const clamped = Math.max(0, Math.min(offset, docText.length));
    const slice = docText.slice(0, clamped);
    const lines = slice.split("\n");
    return { line: lines.length - 1, character: lines[lines.length - 1].length };
  }

  function offsetAt(pos) {
    const lines = docText.split("\n");
    let offset = 0;
    for (let i = 0; i < pos.line && i < lines.length; i += 1) {
      offset += lines[i].length + 1;
    }
    return offset + pos.character;
  }

  const document = {
    uri,
    isUntitled: false,
    get isDirty() {
      return isDirty;
    },
    getText: () => docText,
    positionAt,
    async save() {
      saveCalls += 1;
      diskText = docText;
      isDirty = false;
      return true;
    },
  };

  class MockRange {
    constructor(start, end) {
      this.start = start;
      this.end = end;
    }
  }

  class MockWorkspaceEdit {
    constructor() {
      /** @type {Array<{ range: MockRange, newText: string }>} */
      this.replacements = [];
    }
    replace(_uri, range, newText) {
      this.replacements.push({ range, newText });
    }
  }

  class MockRelativePattern {
    constructor(base, pattern) {
      this.base = base;
      this.pattern = pattern;
    }
  }

  /** @type {Array<unknown>} */
  const appliedEditsHistory = [];

  const vscodeApi = {
    Range: MockRange,
    WorkspaceEdit: MockWorkspaceEdit,
    RelativePattern: MockRelativePattern,
    TextDocumentChangeReason: { Undo: 1, Redo: 2 },
    workspace: {
      async applyEdit(edit) {
        appliedEditsHistory.push(edit.replacements);
        undoStack.push(docText);
        redoStack.length = 0;
        const sorted = edit.replacements
          .map((r) => ({
            start: offsetAt(r.range.start),
            end: offsetAt(r.range.end),
            newText: r.newText,
          }))
          .sort((a, b) => b.start - a.start || b.end - a.end);
        let next = docText;
        for (const item of sorted) {
          next = next.slice(0, item.start) + item.newText + next.slice(item.end);
        }
        docText = next;
        isDirty = true;
        for (const fn of docChangeListeners) {
          fn({ document, reason: undefined, contentChanges: [{ text: "edit" }] });
        }
        return true;
      },
      onDidChangeTextDocument(fn) {
        docChangeListeners.push(fn);
        return { dispose() {} };
      },
      createFileSystemWatcher() {
        return {
          onDidChange(fn) {
            diskChangeListeners.push(fn);
            return { dispose() {} };
          },
          onDidCreate() {
            return { dispose() {} };
          },
          dispose() {},
        };
      },
    },
    commands: {
      async executeCommand(cmd, ...args) {
        if (cmd === "vscode.openWith") {
          openWithCalls.push(args);
          return;
        }
        if (cmd === "undo") {
          if (undoStack.length === 0) return false;
          redoStack.push(docText);
          docText = /** @type {string} */ (undoStack.pop());
          isDirty = true;
          for (const fn of docChangeListeners) {
            fn({ document, reason: 1, contentChanges: [{ text: "undo" }] });
          }
          return true;
        }
        if (cmd === "redo") {
          if (redoStack.length === 0) return false;
          undoStack.push(docText);
          docText = /** @type {string} */ (redoStack.pop());
          isDirty = true;
          for (const fn of docChangeListeners) {
            fn({ document, reason: 2, contentChanges: [{ text: "redo" }] });
          }
          return true;
        }
        if (cmd === "rawEdit") {
          undoStack.push(docText);
          redoStack.length = 0;
          docText = String(args[0]);
          isDirty = true;
          for (const fn of docChangeListeners) {
            fn({ document, reason: undefined, contentChanges: [{ text: "raw" }] });
          }
        }
      },
      registerCommand() {
        return { dispose() {} };
      },
    },
    window: {
      registerCustomEditorProvider() {
        return { dispose() {} };
      },
    },
  };

  let html = "";
  const webviewPanel = {
    active: true,
    webview: {
      options: {},
      get html() {
        return html;
      },
      set html(value) {
        html = value;
      },
      onDidReceiveMessage(fn) {
        webviewMsgListeners.push(fn);
        return { dispose() {} };
      },
      async postMessage(msg) {
        postedToWebview.push(msg);
        return true;
      },
    },
    onDidDispose(fn) {
      disposeListeners.push(fn);
      return { dispose() {} };
    },
  };

  return {
    vscodeApi,
    document,
    webviewPanel,
    getDocText: () => docText,
    getDiskText: () => diskText,
    setDiskText: (text) => {
      diskText = text;
    },
    setDirty: (dirty) => {
      isDirty = dirty;
    },
    getSaveCalls: () => saveCalls,
    getOpenWithCalls: () => openWithCalls,
    getAppliedEditsHistory: () => appliedEditsHistory,
    getPostedToWebview: () => postedToWebview,
    async sendFromWebview(msg) {
      for (const fn of webviewMsgListeners) {
        await fn(msg);
      }
    },
    async triggerDiskWatchChange(newDiskText) {
      diskText = newDiskText;
      for (const fn of diskChangeListeners) {
        await fn(uri);
      }
    },
    disposePanel() {
      for (const fn of disposeListeners) {
        fn();
      }
    },
  };
}

/**
 * Mounts rendered webview HTML inside `node:vm` wired directly to the host harness.
 * @param {string} html
 * @param {(msg: unknown) => Promise<void> | void} onPostToHost
 */
function mountWebviewVm(html, onPostToHost) {
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch);

  /** @type {Record<string, Array<(event: unknown) => void>>} */
  const documentListeners = {};
  /** @type {Record<string, Array<(event: unknown) => void>>} */
  const windowListeners = {};
  const elements = new Map();
  const makeClassList = (initial = []) => {
    const set = new Set(initial);
    return {
      add: (...names) => names.forEach((n) => set.add(n)),
      remove: (...names) => names.forEach((n) => set.delete(n)),
      toggle: (name, force) => {
        if (force === undefined) {
          if (set.has(name)) {
            set.delete(name);
            return false;
          }
          set.add(name);
          return true;
        }
        if (force) set.add(name);
        else set.delete(name);
        return Boolean(force);
      },
      contains: (name) => set.has(name),
    };
  };
  const getEl = (id) => {
    if (!elements.has(id)) {
      elements.set(id, {
        id,
        textContent: "",
        innerHTML: "",
        value: "",
        checked: false,
        style: {},
        listeners: {},
        classList: makeClassList(["hidden"]),
        addEventListener(type, fn) {
          this.listeners[type] = this.listeners[type] || [];
          this.listeners[type].push(fn);
        },
        focus() {},
        getAttribute: () => null,
        querySelectorAll: () => [],
        getBoundingClientRect: () => ({ left: 0, right: 100, top: 0, bottom: 20 }),
      });
    }
    return elements.get(id);
  };

  /** @type {Array<Promise<void>>} */
  const inflight = [];

  const ctx = vm.createContext({
    URLSearchParams,
    acquireVsCodeApi: () => ({
      postMessage(msg) {
        const maybePromise = onPostToHost(msg);
        if (maybePromise && typeof maybePromise.then === "function") {
          inflight.push(maybePromise);
        }
      },
    }),
    navigator: { clipboard: { writeText: async () => {} } },
    setTimeout,
    console,
    document: {
      title: "",
      getElementById: getEl,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener(type, fn) {
        documentListeners[type] = documentListeners[type] || [];
        documentListeners[type].push(fn);
      },
    },
    window: {
      innerWidth: 1024,
      innerHeight: 768,
      location: { search: "" },
      addEventListener(type, fn) {
        windowListeners[type] = windowListeners[type] || [];
        windowListeners[type].push(fn);
      },
    },
  });

  vm.runInContext(scriptMatch[1], ctx);

  return {
    ctx,
    getEl,
    documentListeners,
    windowListeners,
    evalExpr(expr) {
      return vm.runInContext(expr, ctx);
    },
    async flush() {
      while (inflight.length > 0) {
        const next = inflight.shift();
        await next;
      }
    },
    dispatchWindowMessage(msg) {
      for (const fn of windowListeners.message || []) {
        fn({ data: msg });
      }
    },
  };
}

test("extension manifest defines mdo.editor, mdo language, and editor/title openSource menu", () => {
  const pkg = JSON.parse(fs.readFileSync(path.resolve("extension/package.json"), "utf8"));
  assert.equal(pkg.name, "mdo-editor");
  assert.equal(pkg.displayName, "MDO Editor");
  assert.equal(pkg.publisher, "axiomfab");
  assert.ok(pkg.activationEvents.includes("onCustomEditor:mdo.editor"));
  assert.ok(pkg.activationEvents.includes("onLanguage:mdo"));

  const lang = pkg.contributes.languages[0];
  assert.equal(lang.id, "mdo");
  assert.deepEqual(lang.extensions, [".mdo", ".opt.md"]);

  const grammar = pkg.contributes.grammars[0];
  assert.equal(grammar.language, "mdo");
  assert.equal(grammar.scopeName, "text.html.markdown.mdo");
  const grammarJson = JSON.parse(
    fs.readFileSync(path.resolve("extension", grammar.path), "utf8")
  );
  assert.equal(grammarJson.scopeName, "text.html.markdown.mdo");
  assert.ok(grammarJson.patterns.some((p) => p.include === "text.html.markdown"));

  assert.equal(pkg.contributes.customEditors[0].viewType, "mdo.editor");
  assert.deepEqual(
    pkg.contributes.customEditors[0].selector.map((s) => s.filenamePattern),
    ["*.mdo", "*.opt.md"]
  );

  const editorTitleMenu = pkg.contributes.menus["editor/title"];
  assert.ok(Array.isArray(editorTitleMenu));
  assert.ok(
    editorTitleMenu.some(
      (item) =>
        item.command === "mdo.openSource" &&
        item.when === "activeCustomEditorId == mdo.editor"
    )
  );
});

test("buildVsixPackage syncs core src modules and produces non-empty dist/mdo-editor.vsix", () => {
  syncExtensionSources();
  assert.ok(fs.existsSync(path.resolve("extension/src/html-renderer.mjs")));
  assert.ok(fs.existsSync(path.resolve("extension/src/sat-solver.mjs")));
  assert.ok(fs.existsSync(path.resolve("extension/src/browser-runtime.bundle.js")));

  const { vsixPath, version } = buildVsixPackage();
  assert.equal(version, "1.0.0");
  assert.equal(path.basename(vsixPath), "mdo-editor.vsix");
  assert.ok(fs.existsSync(vsixPath));
  assert.ok(fs.statSync(vsixPath).size > 1024);
});

test("synced extension/src executes standalone without node_modules", async () => {
  syncExtensionSources();
  const sample = fs.readFileSync(path.resolve("examples/telemetry-engine.mdo"), "utf8");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mdo-ext-isolated-"));
  try {
    const isolatedSrc = path.join(tmpDir, "src");
    fs.cpSync(path.resolve("extension/src"), isolatedSrc, { recursive: true });
    assert.equal(fs.existsSync(path.join(tmpDir, "node_modules")), false);

    const compilerMod = await import(pathToFileURL(path.join(isolatedSrc, "compiler.mjs")).href);
    const rendererMod = await import(pathToFileURL(path.join(isolatedSrc, "html-renderer.mjs")).href);

    const parsed = compilerMod.parseMdoAst(sample);
    assert.equal(parsed.tree.type, "root");
    const html = rendererMod.renderInteractiveHtml(sample, { vscodeWebview: true });
    assert.match(html, /window\.MdoRuntime|MdoRuntime/);
    assert.match(html, /Edge Telemetry &amp; Anomaly Engine|Edge Telemetry/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("MdoCustomEditorProvider — happy path supports direct edit, live disk sync, Ctrl+Z/Ctrl+Y undo/redo, and FileSystemWatcher updates", async () => {
  const harness = createMockVscodeHarness(path.resolve("examples/demo.mdo"), EDITOR_SAMPLE_MDO);
  const provider = new MdoCustomEditorProvider(
    { extensionPath: path.resolve("extension") },
    {
      vscodeApi: harness.vscodeApi,
      moduleLoader: async () => ({ parseMdoAst, renderInteractiveHtml }),
      readDiskFile: async () => harness.getDiskText(),
      undoSaveDelayMs: 10,
    }
  );

  await provider.resolveCustomTextEditor(harness.document, harness.webviewPanel);

  // Direct editor tab: no file-picker dropdown, native undo/redo + raw source buttons present
  assert.doesNotMatch(harness.webviewPanel.webview.html, /id="sidecar-file-pill"/);
  assert.doesNotMatch(harness.webviewPanel.webview.html, /id="btn-open-file"/);
  assert.match(harness.webviewPanel.webview.html, /id="btn-undo"/);
  assert.match(harness.webviewPanel.webview.html, /id="btn-redo"/);
  assert.match(harness.webviewPanel.webview.html, /id="btn-open-source"/);

  const vmClient = mountWebviewVm(harness.webviewPanel.webview.html, (msg) =>
    harness.sendFromWebview(msg)
  );

  // 1. User selects Python option -> surgical WorkspaceEdit + live auto-save to disk
  const pickPython = {
    getAttribute(attr) {
      if (attr === "data-pick-decision") return "lang";
      if (attr === "data-pick-option") return "python";
      return null;
    },
  };
  for (const handler of vmClient.documentListeners.click || []) {
    handler({
      target: {
        closest: (sel) => (sel === "[data-pick-option]" ? pickPython : null),
      },
    });
  }
  await vmClient.flush();

  assert.equal(harness.getSaveCalls(), 1);
  assert.match(harness.getDocText(), /selected:\s*python/);
  assert.match(harness.getDiskText(), /selected:\s*python/);
  assert.match(harness.getDocText(), /# Top YAML comment preserved/);
  assert.equal(harness.getAppliedEditsHistory().length, 1);
  assert.equal(harness.getAppliedEditsHistory()[0].length, 1);
  assert.ok(harness.getAppliedEditsHistory()[0][0].range.start.line > 5);
  assert.equal(harness.getPostedToWebview().length, 0);

  // Echo from own save on FileSystemWatcher must NOT trigger redundant externalUpdate
  await harness.triggerDiskWatchChange(harness.getDiskText());
  assert.equal(harness.getPostedToWebview().length, 0);

  // 2. Native Ctrl+Z inside webview -> invokes VS Code undo -> externalUpdate -> live disk save
  for (const handler of vmClient.documentListeners.keydown || []) {
    handler({
      key: "z",
      ctrlKey: true,
      metaKey: false,
      shiftKey: false,
      altKey: false,
      target: { closest: () => null },
      preventDefault() {},
    });
  }
  await vmClient.flush();

  assert.match(harness.getDocText(), /selected:\s*"cpp"/);
  assert.equal(harness.getPostedToWebview().length, 1);
  assert.equal(harness.getPostedToWebview()[0].type, "externalUpdate");
  vmClient.dispatchWindowMessage(harness.getPostedToWebview()[0]);
  assert.match(vmClient.evalExpr("liveSource"), /selected:\s*"cpp"/);

  await new Promise((r) => setTimeout(r, 35));
  assert.equal(harness.getSaveCalls(), 2);
  assert.match(harness.getDiskText(), /selected:\s*"cpp"/);

  // 3. Native Ctrl+Y redo restores python + syncs to disk
  for (const handler of vmClient.documentListeners.keydown || []) {
    handler({
      key: "y",
      ctrlKey: true,
      metaKey: false,
      shiftKey: false,
      altKey: false,
      target: { closest: () => null },
      preventDefault() {},
    });
  }
  await vmClient.flush();
  assert.match(harness.getDocText(), /selected:\s*python/);
  assert.equal(harness.getPostedToWebview().length, 2);
  vmClient.dispatchWindowMessage(harness.getPostedToWebview()[1]);
  assert.match(vmClient.evalExpr("liveSource"), /selected:\s*python/);
  await new Promise((r) => setTimeout(r, 35));
  assert.equal(harness.getSaveCalls(), 3);

  // 4. External disk modification by agent -> FileSystemWatcher pushes live externalUpdate
  const agentUpdated = harness.getDiskText().replace(
    "\n---\n",
    '\ncomments:\n  - id: "c_agent"\n    target: "lang"\n    text: "Agent verified python choice"\n    resolved: false\n---\n'
  );
  await harness.triggerDiskWatchChange(agentUpdated);
  assert.equal(harness.getPostedToWebview().length, 3);
  vmClient.dispatchWindowMessage(harness.getPostedToWebview()[2]);
  assert.equal(vmClient.evalExpr("state.showComments"), true);
  assert.match(vmClient.getEl("comments-list").innerHTML, /Agent verified python choice/);

  harness.disposePanel();
});

test("MdoCustomEditorProvider — failure paths reject invalid arguments and recover cleanly from invalid edits", async () => {
  const harness = createMockVscodeHarness(path.resolve("examples/broken.mdo"), "not valid frontmatter");

  // Failure path 1: strict input validation
  // @ts-expect-error testing runtime check
  assert.throws(() => new MdoCustomEditorProvider(null), {
    name: "TypeError",
    message: /requires a context with a non-empty extensionPath/,
  });
  assert.throws(
    () =>
      new MdoCustomEditorProvider(
        { extensionPath: path.resolve("extension") },
        // @ts-expect-error testing runtime check
        { vscodeApi: harness.vscodeApi, bogusOption: true }
      ),
    {
      name: "TypeError",
      message: /Unknown option 'bogusOption'/,
    }
  );
  // @ts-expect-error testing runtime check
  assert.throws(() => renderErrorHtml(42), {
    name: "TypeError",
    message: /renderErrorHtml requires a string message/,
  });
  // @ts-expect-error testing runtime check
  assert.throws(() => activate({}), {
    name: "TypeError",
    message: /activate requires a valid VS Code ExtensionContext/,
  });

  // Failure path 2: renders error fallback HTML with Ctrl+Z support and recovers when document becomes valid
  const provider = new MdoCustomEditorProvider(
    { extensionPath: path.resolve("extension") },
    {
      vscodeApi: harness.vscodeApi,
      moduleLoader: async () => ({ parseMdoAst, renderInteractiveHtml }),
      undoSaveDelayMs: 10,
    }
  );
  await provider.resolveCustomTextEditor(harness.document, harness.webviewPanel);
  assert.match(harness.webviewPanel.webview.html, /Invalid \.mdo \/ \.opt\.md Document/);
  assert.match(harness.webviewPanel.webview.html, /type:\s*"undo"/);

  await harness.vscodeApi.commands.executeCommand("rawEdit", EDITOR_SAMPLE_MDO);
  assert.match(harness.webviewPanel.webview.html, /Extension Custom Editor Document/);
  assert.match(harness.webviewPanel.webview.html, /id="btn-undo"/);
  harness.disposePanel();
});

test("installVsixToIdes — happy path runs Windows/POSIX IDE commands, uninstalls legacy IDs, and failure paths validate inputs", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mdo-ide-install-"));
  try {
    const fakeVsix = path.join(tmpDir, "mdo-editor.vsix");
    fs.writeFileSync(fakeVsix, "fake-vsix", "utf8");
    assert.deepEqual(LEGACY_EXTENSION_IDS, ["axiomfab.xspec-editor"]);

    // Happy path: explicit candidates via injectable execCommand install VSIX & uninstall legacy extension IDs
    /** @type {Array<{ bin: string, args: string[], opts?: Record<string, unknown> }>} */
    const recorded = [];
    const installed = installVsixToIdes(fakeVsix, {
      candidates: [
        { name: "Antigravity IDE", bin: "C:\\Programs\\Antigravity IDE\\bin\\antigravity-ide.cmd", shell: true },
        { name: "VS Code", bin: "code" },
      ],
      execCommand(bin, args, opts) {
        recorded.push({ bin, args, opts });
        if (args.some((a) => a.includes("--uninstall-extension"))) {
          throw new Error("not installed");
        }
      },
    });
    assert.deepEqual(installed, ["Antigravity IDE", "VS Code"]);
    assert.equal(recorded.length, 4);
    assert.equal(recorded[0].bin, "cmd.exe");
    assert.deepEqual(recorded[0].args, [
      "/d",
      "/s",
      "/c",
      `""C:\\Programs\\Antigravity IDE\\bin\\antigravity-ide.cmd" "--install-extension" "${path.resolve(fakeVsix)}" "--force""`,
    ]);
    assert.equal(recorded[0].opts?.windowsVerbatimArguments, true);
    assert.equal(recorded[1].bin, "cmd.exe");
    assert.deepEqual(recorded[1].args, [
      "/d",
      "/s",
      "/c",
      '""C:\\Programs\\Antigravity IDE\\bin\\antigravity-ide.cmd" "--uninstall-extension" "axiomfab.xspec-editor""',
    ]);
    assert.equal(recorded[2].bin, "code");
    assert.deepEqual(recorded[2].args, ["--install-extension", path.resolve(fakeVsix), "--force"]);
    assert.equal(recorded[3].bin, "code");
    assert.deepEqual(recorded[3].args, ["--uninstall-extension", "axiomfab.xspec-editor"]);

    // Happy path 2: explicit empty legacyExtensionIds skips uninstall step
    /** @type {Array<{ bin: string, args: string[] }>} */
    const noLegacyCalls = [];
    installVsixToIdes(fakeVsix, {
      candidates: [{ name: "VS Code", bin: "code" }],
      legacyExtensionIds: [],
      execCommand(bin, args) {
        noLegacyCalls.push({ bin, args });
      },
    });
    assert.equal(noLegacyCalls.length, 1);

    // Failure path 1: empty vsixPath, unknown option key, or invalid legacyExtensionIds
    assert.throws(() => installVsixToIdes(""), {
      name: "TypeError",
      message: /vsixPath must be a non-empty string/,
    });
    // @ts-expect-error testing runtime check
    assert.throws(() => installVsixToIdes(fakeVsix, { unknownKey: true }), {
      name: "TypeError",
      message: /Unknown option 'unknownKey'/,
    });
    // @ts-expect-error testing runtime check
    assert.throws(() => installVsixToIdes(fakeVsix, { legacyExtensionIds: "axiomfab.xspec-editor" }), {
      name: "TypeError",
      message: /legacyExtensionIds must be an array of non-empty extension ID strings/,
    });
    assert.throws(() => installVsixToIdes(fakeVsix, { legacyExtensionIds: ["  "] }), {
      name: "TypeError",
      message: /legacyExtensionIds must be an array of non-empty extension ID strings/,
    });

    // Failure path 2: missing .vsix file on disk
    assert.throws(() => installVsixToIdes(path.join(tmpDir, "missing.vsix")), {
      message: /VSIX package does not exist/,
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("readMarkdownPreviewConfig & MdoCustomEditorProvider live config updates — happy path & failure paths", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mdo-ext-cfg-"));
  try {
    const filePath = path.join(tmpDir, "cfg-test.mdo");
    fs.writeFileSync(filePath, EDITOR_SAMPLE_MDO, "utf8");
    const harness = createMockVscodeHarness(filePath, EDITOR_SAMPLE_MDO);

    let fontSize = 16;
    let lineHeight = 1.75;
    let fontFamily = "'Inter', sans-serif";
    /** @type {Array<(e: { affectsConfiguration: (section: string) => boolean }) => void>} */
    const configListeners = [];
    let configDisposed = false;

    harness.vscodeApi.workspace.getConfiguration = (section) => {
      if (section !== "markdown.preview") {
        return { get: () => undefined };
      }
      return {
        get(key) {
          if (key === "fontFamily") return fontFamily;
          if (key === "fontSize") return fontSize;
          if (key === "lineHeight") return lineHeight;
          return undefined;
        },
      };
    };
    harness.vscodeApi.workspace.onDidChangeConfiguration = (fn) => {
      configListeners.push(fn);
      return {
        dispose() {
          configDisposed = true;
        },
      };
    };

    // Happy path: forwards markdown.preview config and re-renders on matching config change
    assert.deepEqual(readMarkdownPreviewConfig(harness.vscodeApi, harness.document.uri), {
      fontFamily: "'Inter', sans-serif",
      fontSize: 16,
      lineHeight: 1.75,
    });

    const provider = new MdoCustomEditorProvider(
      { extensionPath: path.resolve("extension") },
      {
        vscodeApi: harness.vscodeApi,
        moduleLoader: async () => ({ parseMdoAst, renderInteractiveHtml }),
      }
    );
    await provider.resolveCustomTextEditor(harness.document, harness.webviewPanel);
    assert.match(harness.webviewPanel.webview.html, /--markdown-font-size:\s*16px;/);
    assert.match(harness.webviewPanel.webview.html, /--markdown-line-height:\s*1\.75;/);

    // Unrelated config change should NOT replace custom fontSize
    fontSize = 20;
    for (const listener of configListeners) {
      listener({ affectsConfiguration: (s) => s === "editor.fontSize" });
    }
    assert.match(harness.webviewPanel.webview.html, /--markdown-font-size:\s*16px;/);

    // Matching markdown.preview change re-renders immediately
    for (const listener of configListeners) {
      listener({ affectsConfiguration: (s) => s === "markdown.preview" });
    }
    assert.match(harness.webviewPanel.webview.html, /--markdown-font-size:\s*20px;/);

    // Failure path 1: missing getConfiguration returns undefined gracefully
    assert.equal(readMarkdownPreviewConfig({ workspace: {} }, harness.document.uri), undefined);

    // Failure path 2: invalid/non-positive fontSize & lineHeight values are safely ignored
    const invalidVscode = {
      workspace: {
        getConfiguration() {
          return {
            get(key) {
              if (key === "fontFamily") return "   ";
              if (key === "fontSize") return -5;
              if (key === "lineHeight") return Number.NaN;
              return undefined;
            },
          };
        },
      },
    };
    assert.equal(readMarkdownPreviewConfig(invalidVscode, harness.document.uri), undefined);

    harness.disposePanel();
    assert.equal(configDisposed, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("renderErrorHtml — binds to VS Code theme tokens, monochrome SVGs, and live theme-change messages", () => {
  const errHtml = renderErrorHtml('CRITICAL: Invalid <Decision id="db" />');
  assert.match(errHtml, /var\(--vscode-editor-background/);
  assert.match(errHtml, /var\(--vscode-button-background/);
  assert.match(errHtml, /var\(--vscode-errorForeground/);
  assert.doesNotMatch(errHtml, /#161b22|#30363d|#2563eb|#0d1117/i);
  assert.match(errHtml, /CRITICAL: Invalid &lt;Decision id="db" \/&gt;/);
  assert.match(errHtml, /<svg[^>]*viewBox="0 0 16 16"/);
  assert.match(errHtml, /theme-change/);
});

test("MED-02: Windows shell quoting keeps paths with spaces, ampersands, and quotes literal", () => {
  assert.equal(
    buildCmdExeCommandLine(["C:\\Users\\Jane & Co\\code.cmd", "--install-extension", "C:\\a (b)\\x.vsix"]),
    '""C:\\Users\\Jane & Co\\code.cmd" "--install-extension" "C:\\a (b)\\x.vsix""'
  );
  assert.throws(() => buildCmdExeCommandLine(['bad"arg']), /quotes or newlines/);
  assert.equal(quotePowerShellLiteral("C:\\Users\\O'Brien\\stage"), "'C:\\Users\\O''Brien\\stage'");
});

test("MED-09: openSource falls back to active tab, watcher globs are escaped, and save failures are surfaced", async () => {
  // 1. Command Palette invocation while the custom editor is focused (no activeTextEditor)
  const commands = new Map();
  const openWithCalls = [];
  const tabUri = { scheme: "file", fsPath: "/tmp/doc.mdo", toString: () => "file:///tmp/doc.mdo" };
  const fakeVscode = {
    window: {
      registerCustomEditorProvider: () => ({ dispose() {} }),
      activeTextEditor: undefined,
      tabGroups: { activeTabGroup: { activeTab: { input: { uri: tabUri, viewType: "mdo.editor" } } } },
    },
    commands: {
      registerCommand: (name, fn) => {
        commands.set(name, fn);
        return { dispose() {} };
      },
      executeCommand: async (...args) => {
        openWithCalls.push(args);
      },
    },
    workspace: {},
  };
  activate({ subscriptions: [], extensionPath: path.resolve("extension") }, fakeVscode);
  await commands.get("mdo.openSource")(undefined);
  assert.deepEqual(openWithCalls, [["vscode.openWith", tabUri, "default"]]);

  // 2. Glob metacharacters in file names are matched literally
  assert.equal(escapeGlobPattern("rfc-[draft].mdo"), "rfc-[[]draft[]].mdo");
  assert.equal(escapeGlobPattern("plan-{v2}*?.mdo"), "plan-[{]v2[}][*][?].mdo");
  assert.equal(escapeGlobPattern("plain.mdo"), "plain.mdo");

  const harness = createMockVscodeHarness(path.resolve("examples/rfc-[draft].mdo"), EDITOR_SAMPLE_MDO);
  const errors = [];
  harness.vscodeApi.window.showErrorMessage = async (msg) => {
    errors.push(msg);
  };
  let patternSeen = null;
  const origWatcher = harness.vscodeApi.workspace.createFileSystemWatcher;
  harness.vscodeApi.workspace.createFileSystemWatcher = (pattern) => {
    patternSeen = pattern;
    return origWatcher(pattern);
  };
  harness.document.save = async () => {
    throw new Error("EACCES: permission denied");
  };
  const provider = new MdoCustomEditorProvider(
    { extensionPath: path.resolve("extension") },
    {
      vscodeApi: harness.vscodeApi,
      moduleLoader: async () => ({ parseMdoAst, renderInteractiveHtml }),
      readDiskFile: async () => harness.getDiskText(),
      undoSaveDelayMs: 10,
    }
  );
  await provider.resolveCustomTextEditor(harness.document, harness.webviewPanel);
  assert.equal(patternSeen.pattern, "rfc-[[]draft[]].mdo");

  // 3. document.save() failure is reported to the user; the edit stays applied in the buffer
  const edited = EDITOR_SAMPLE_MDO.replace('selected: "cpp"', 'selected: "python"');
  await harness.sendFromWebview({ type: "syncDocument", content: edited });
  assert.equal(harness.getDocText(), edited);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /Failed to save rfc-\[draft\]\.mdo to disk: EACCES: permission denied/);
});
