import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { parseMdoAst } from "../src/compiler.mjs";
import { renderInteractiveHtml } from "../src/html-renderer.mjs";
import { spliceDecisionSelection } from "../src/persistence.mjs";
import {
  MDO_APP_MIME_TYPE,
  MDO_APP_RESOURCE_URI,
  createMdoMcpServer,
  parseMcpServerArgs,
  readPersistedState,
} from "../src/mcp-server.mjs";
import { installAntigravityPlugin, validatePluginBundle } from "../scripts/install-plugin.mjs";

/**
 * Creates a lightweight fake DOM environment for running `renderInteractiveHtml` scripts in `node:vm`.
 * @param {string} html
 * @param {Record<string, unknown>} [extraWindow={}]
 */
function mountMcpAppVm(html, extraWindow = {}) {
  const scriptMatches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.ok(scriptMatches.length >= 1, "Expected inline <script> block in rendered HTML");
  const scriptBody = scriptMatches[scriptMatches.length - 1][1];

  /** @type {Map<string, any>} */
  const elements = new Map();
  /** @type {Map<string, Array<(e: any) => void>>} */
  const docListeners = new Map();
  /** @type {Map<string, Array<(e: any) => void>>} */
  const winListeners = new Map();

  function makeClassList(initialClasses = []) {
    const set = new Set(initialClasses);
    return {
      add: (...cls) => cls.forEach((c) => set.add(c)),
      remove: (...cls) => cls.forEach((c) => set.delete(c)),
      toggle: (c, force) => {
        if (force === undefined) {
          if (set.has(c)) { set.delete(c); return false; }
          set.add(c); return true;
        }
        if (force) set.add(c); else set.delete(c);
        return Boolean(force);
      },
      contains: (c) => set.has(c),
      toArray: () => Array.from(set),
    };
  }

  function makeElement(id, tag = "div", initialClasses = []) {
    const attrs = new Map();
    const listeners = new Map();
    const styleProps = new Map();
    const el = {
      id,
      tagName: tag.toUpperCase(),
      className: initialClasses.join(" "),
      classList: makeClassList(initialClasses),
      dataset: {},
      style: {
        colorScheme: "",
        setProperty: (k, v) => styleProps.set(k, v),
        getPropertyValue: (k) => styleProps.get(k) || "",
      },
      innerHTML: "",
      textContent: "",
      value: "",
      title: "",
      disabled: false,
      files: [],
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
      removeAttribute: (k) => attrs.delete(k),
      addEventListener: (type, fn) => {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatchEvent: (type, evt = {}) => {
        for (const fn of listeners.get(type) || []) fn(evt);
      },
      querySelector: () => null,
      querySelectorAll: () => [],
      closest: () => null,
      focus: () => {},
      click: () => {},
      getBoundingClientRect: () => ({ left: 10, top: 10, right: 100, bottom: 30, width: 90, height: 20 }),
    };
    if (id) elements.set(id, el);
    return el;
  }

  for (const [id, tag, classes] of [
    ["pane-interactive", "main", []],
    ["pane-markdown", "section", ["hidden"]],
    ["pane-source", "section", ["hidden"]],
    ["md-output", "pre", []],
    ["source-editor", "textarea", []],
    ["source-output", "pre", ["hidden"]],
    ["source-validation-error", "div", ["hidden"]],
    ["maturity-badge", "span", []],
    ["maturity-count", "span", []],
    ["toggle-reactive", "button", []],
    ["btn-toggle-comments", "button", []],
    ["comments-count", "span", ["hidden"]],
    ["comments-panel", "section", ["hidden"]],
    ["comments-list", "div", []],
    ["comment-form", "form", []],
    ["comment-target", "select", []],
    ["comment-input", "input", []],
    ["btn-undo", "button", []],
    ["btn-redo", "button", []],
    ["btn-mcp-attach-context", "button", ["hidden"]],
    ["btn-mcp-ask-agent", "button", ["hidden"]],
    ["mcp-empty-state", "section", []],
    ["mcp-empty-title", "h3", []],
    ["mcp-empty-desc", "p", []],
    ["mcp-empty-path", "div", ["hidden"]],
    ["mdo-document-shell", "div", ["hidden"]],
    ["sidecar-file-picker", "div", []],
    ["sidecar-file-pill", "button", []],
    ["sidecar-file-label", "span", []],
    ["sidecar-file-menu", "div", ["hidden"]],
    ["viewer-file-error", "div", ["hidden"]],
    ["viewer-file-error-text", "span", []],
    ["tab-btn-source", "button", []],
    ["source-ext-label", "code", []],
    ["btn-copy-source", "button", []],
    ["decision-menu", "div", ["hidden"]],
    ["menu-backdrop", "div", ["hidden"]],
    ["option-hover-card", "div", ["hidden"]],
    ["mdo-find-bar", "div", ["hidden"]],
    ["mdo-find-input", "input", []],
    ["mdo-find-count", "span", []],
    ["mdo-find-case", "button", []],
  ]) {
    makeElement(id, tag, classes);
  }

  const documentElement = makeElement("__html__", "html", []);
  const body = makeElement("__body__", "body", ["mdo-viewer-body"]);

  const document = {
    title: "",
    hidden: false,
    documentElement,
    body,
    getElementById: (id) => elements.get(id) || null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
  };

  const windowObj = {
    innerWidth: 1024,
    innerHeight: 768,
    location: { search: "" },
    addEventListener: (type, fn) => {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    ...extraWindow,
  };

  const ctx = vm.createContext({
    window: windowObj,
    document,
    console,
    URL,
    URLSearchParams,
    atob,
    TextDecoder,
    navigator: { clipboard: { writeText: async () => {} } },
    setTimeout,
    clearTimeout,
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {},
  });

  vm.runInContext(scriptBody, ctx);

  return {
    ctx,
    elements,
    documentElement,
    dispatchDocClick: (btnEl) => {
      const target = {
        closest: (sel) => (sel === "button" ? btnEl : null),
        getAttribute: () => null,
      };
      for (const fn of docListeners.get("click") || []) {
        fn({ target, preventDefault: () => {} });
      }
    },
  };
}

test("MCP server — registers ui://mdo/app.html resource, open_mdo entrypoints (aux_pane, global, file), and app-only tools", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mdo-mcp-server-"));
  const wsDir = path.join(tmpDir, "workspace");
  const dataDir = path.join(tmpDir, "plugin-data");
  const emptyDir = path.join(tmpDir, "empty");
  fs.mkdirSync(path.join(wsDir, "docs"), { recursive: true });
  fs.mkdirSync(emptyDir, { recursive: true });

  const sampleMdo = fs.readFileSync(path.resolve("examples/telemetry-engine.mdo"), "utf8");
  const sampleOpt = fs.readFileSync(path.resolve("examples/starter-template.opt.md"), "utf8");
  const mdoPath = path.join(wsDir, "docs", "telemetry-engine.mdo");
  const optPath = path.join(wsDir, "starter-template.opt.md");
  fs.writeFileSync(mdoPath, sampleMdo, "utf8");
  fs.writeFileSync(optPath, sampleOpt, "utf8");
  fs.writeFileSync(path.join(wsDir, "README.md"), "# Ignored\n", "utf8");

  const { server } = createMdoMcpServer({ dataDir, defaultDir: wsDir });
  const client = new Client({ name: "mdo-test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  try {
    // 1. Resource registration and self-contained HTML under default CSP
    const resources = await client.listResources();
    const appRes = resources.resources.find((r) => r.uri === MDO_APP_RESOURCE_URI);
    assert.ok(appRes, "ui://mdo/app.html resource must be registered");
    assert.equal(appRes.mimeType, MDO_APP_MIME_TYPE);

    const readRes = await client.readResource({ uri: MDO_APP_RESOURCE_URI });
    assert.equal(readRes.contents.length, 1);
    const htmlContent = readRes.contents[0];
    assert.equal(htmlContent.mimeType, "text/html;profile=mcp-app");
    assert.equal(htmlContent._meta?.ui?.prefersBorder, false);
    assert.equal(typeof htmlContent.text, "string");
    assert.ok(htmlContent.text.length > 1000);
    assert.ok(Buffer.byteLength(htmlContent.text, "utf8") < 10 * 1024 * 1024);
    assert.match(htmlContent.text, /<!DOCTYPE html>/);
    assert.doesNotMatch(htmlContent.text, /<script[^>]+src=/i, "Must not load external scripts under default CSP");
    assert.doesNotMatch(htmlContent.text, /<link[^>]+href=/i, "Must not load external stylesheets under default CSP");
    assert.match(htmlContent.text, /MdoMcpAppSdk/);

    // 2. Tool metadata: open_mdo (aux_pane, model-visible) vs view_mdo_file (file entrypoint) & app-only tools
    const toolsList = await client.listTools();
    const byName = new Map(toolsList.tools.map((t) => [t.name, t]));

    const openMdoTool = byName.get("open_mdo");
    assert.ok(openMdoTool);
    assert.equal(openMdoTool._meta?.ui?.resourceUri, MDO_APP_RESOURCE_URI);
    const entrypoints = openMdoTool._meta?.["com.google.antigravity/ui"]?.entrypoints;
    assert.ok(Array.isArray(entrypoints));
    assert.ok(entrypoints.some((e) => e.type === "aux_pane" && e.title === "MDO Explorer (MCP)"));
    assert.equal(
      entrypoints.some((e) => e.type === "global"),
      false,
      "open_mdo must not declare global sidebar entrypoint"
    );
    assert.equal(
      entrypoints.some((e) => e.type === "file"),
      false,
      "open_mdo must not declare file entrypoint so it stays visible to the model"
    );

    const viewFileTool = byName.get("view_mdo_file");
    assert.ok(viewFileTool, "view_mdo_file must be registered for custom file viewer entrypoint");
    assert.equal(viewFileTool._meta?.ui?.resourceUri, MDO_APP_RESOURCE_URI);
    const fileEntrypoints = viewFileTool._meta?.["com.google.antigravity/ui"]?.entrypoints;
    assert.ok(Array.isArray(fileEntrypoints));
    const fileEntry = fileEntrypoints.find((e) => e.type === "file");
    assert.ok(fileEntry, "view_mdo_file must declare file entrypoint for Antigravity v2.34.0+");
    assert.deepEqual(fileEntry.extensions, [".mdo", ".opt.md"]);

    // Verify view_mdo_file handles opaque antigravity-file:// resourceUri without touching local fs
    const opaqueViewRes = await client.callTool({
      name: "view_mdo_file",
      arguments: {
        file: {
          name: "telemetry-engine.mdo",
          resourceUri: "antigravity-file://uuid-abc-123/telemetry-engine.mdo",
        },
      },
    });
    assert.equal(opaqueViewRes.isError, undefined);
    assert.equal(opaqueViewRes.structuredContent.mode, "host_resource");
    assert.equal(opaqueViewRes.structuredContent.file, "telemetry-engine.mdo");
    assert.equal(
      opaqueViewRes.structuredContent.resourceUri,
      "antigravity-file://uuid-abc-123/telemetry-engine.mdo"
    );
    assert.equal(opaqueViewRes.structuredContent.singleFileMode, true);

    for (const appToolName of ["mdo_list_files", "mdo_read_file", "mdo_save_file"]) {
      const t = byName.get(appToolName);
      assert.ok(t, `Expected app-only tool ${appToolName}`);
      assert.deepEqual(t._meta?.ui?.visibility, ["app"]);
    }

    // 3. open_mdo({}) on entrypoint launch discovers workspace & persists state under dataDir
    const emptyLaunch = await client.callTool({ name: "open_mdo", arguments: {} });
    assert.equal(emptyLaunch.isError, undefined);
    assert.equal(emptyLaunch.structuredContent.hasDocuments, true);
    assert.equal(emptyLaunch.structuredContent.files.length, 2);
    assert.equal(emptyLaunch.structuredContent.rawSource, undefined, "open_mdo keeps trajectory lean without rawSource");

    // 4. open_mdo with file:// URI and Antigravity file entrypoint object payload ({ file: { uri } })
    const uriLaunch = await client.callTool({
      name: "open_mdo",
      arguments: { uri: pathToFileURL(mdoPath).href },
    });
    assert.equal(uriLaunch.isError, undefined);
    assert.equal(uriLaunch.structuredContent.file, "docs/telemetry-engine.mdo");
    assert.equal(uriLaunch.structuredContent.title, "Edge Telemetry & Anomaly Engine");

    const fileObjLaunch = await client.callTool({
      name: "open_mdo",
      arguments: { file: { uri: pathToFileURL(mdoPath).href, name: "telemetry-engine.mdo" } },
    });
    assert.equal(fileObjLaunch.isError, undefined);
    assert.equal(fileObjLaunch.structuredContent.file, "docs/telemetry-engine.mdo");
    assert.equal(fileObjLaunch.structuredContent.title, "Edge Telemetry & Anomaly Engine");

    const persisted = readPersistedState(dataDir);
    assert.equal(persisted.lastDir, path.resolve(wsDir));
    assert.equal(persisted.lastFile, "docs/telemetry-engine.mdo");

    // 5. Empty directory returns hasDocuments: false cleanly
    const emptyRes = await client.callTool({ name: "open_mdo", arguments: { dir: emptyDir } });
    assert.equal(emptyRes.isError, undefined);
    assert.equal(emptyRes.structuredContent.hasDocuments, false);
    assert.deepEqual(emptyRes.structuredContent.files, []);

    // 6. mdo_list_files, mdo_read_file, and mdo_save_file happy paths
    const listed = await client.callTool({ name: "mdo_list_files", arguments: { dir: wsDir } });
    assert.equal(listed.isError, undefined);
    assert.equal(listed.structuredContent.relPaths.length, 2);

    const readOut = await client.callTool({
      name: "mdo_read_file",
      arguments: { path: "docs/telemetry-engine.mdo", dir: wsDir },
    });
    assert.equal(readOut.isError, undefined);
    assert.equal(readOut.structuredContent.file, "docs/telemetry-engine.mdo");
    assert.equal(readOut.structuredContent.rawSource, sampleMdo);

    const parsedMdo = parseMdoAst(sampleMdo);
    const nextStore = parsedMdo.metadata.decisions.state_store.selected === "rocksdb" ? "sqlite_wal" : "rocksdb";
    const updatedMdo = spliceDecisionSelection(sampleMdo, "state_store", nextStore, parsedMdo).output;
    const saved = await client.callTool({
      name: "mdo_save_file",
      arguments: { path: "docs/telemetry-engine.mdo", dir: wsDir, content: updatedMdo },
    });
    assert.equal(saved.isError, undefined);
    assert.equal(saved.structuredContent.ok, true);
    assert.match(fs.readFileSync(mdoPath, "utf8"), new RegExp(`selected:\\s*"?${nextStore}"?`));

    // 7. Failure paths: path traversal, plain .md, missing file, and invalid AST content
    const escapeSave = await client.callTool({
      name: "mdo_save_file",
      arguments: { path: "../escape.mdo", dir: wsDir, content: updatedMdo },
    });
    assert.equal(escapeSave.isError, true);
    assert.match(escapeSave.content[0].text, /outside workspace directory/i);

    const plainMdRead = await client.callTool({
      name: "mdo_read_file",
      arguments: { path: "README.md", dir: wsDir },
    });
    assert.equal(plainMdRead.isError, true);
    assert.match(plainMdRead.content[0].text, /Unsupported document file extension/i);

    const badAstSave = await client.callTool({
      name: "mdo_save_file",
      arguments: { path: "docs/telemetry-engine.mdo", dir: wsDir, content: "invalid mdo content" },
    });
    assert.equal(badAstSave.isError, true);
    assert.match(badAstSave.content[0].text, /YAML frontmatter fence/i);
    // Original file on disk must remain intact
    assert.match(fs.readFileSync(mdoPath, "utf8"), new RegExp(`selected:\\s*"?${nextStore}"?`));
  } finally {
    await client.close();
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("mcpAppMode VM — registers handlers before connect, loads/saves/switches via callServerTool, updates live theme, and gates capability buttons", async () => {
  const sampleMdo = fs.readFileSync(path.resolve("examples/telemetry-engine.mdo"), "utf8");
  const sampleOpt = fs.readFileSync(path.resolve("examples/starter-template.opt.md"), "utf8");

  const html = renderInteractiveHtml(sampleMdo, { mcpAppMode: true });
  assert.doesNotMatch(html, /<script src="\/preload\.js"><\/script>/);

  /** @type {string[]} */
  const lifecycleEvents = [];
  /** @type {Array<{ name: string, arguments: Record<string, unknown> }>} */
  const toolCalls = [];
  /** @type {Array<unknown>} */
  const contextUpdates = [];
  /** @type {Array<unknown>} */
  const sentMessages = [];
  /** @type {string[]} */
  const appliedThemes = [];
  /** @type {Array<Record<string, string>>} */
  const appliedStyleVars = [];

  /** @type {any} */
  let appInstance = null;
  let hostCapabilities = { serverTools: {}, message: {}, updateModelContext: {} };

  const mockSdk = {
    App: class MockApp {
      constructor() {
        appInstance = this;
        this.ontoolinput = null;
        this.ontoolresult = null;
        this.ontoolcancelled = null;
        this.onhostcontextchanged = null;
      }
      async connect() {
        assert.equal(typeof this.ontoolinput, "function", "ontoolinput must be registered before connect()");
        assert.equal(typeof this.ontoolresult, "function", "ontoolresult must be registered before connect()");
        assert.equal(typeof this.onhostcontextchanged, "function", "onhostcontextchanged must be registered before connect()");
        lifecycleEvents.push("connect");
      }
      getHostContext() {
        return {
          theme: "dark",
          styles: { variables: { "--color-background-primary": "#0b0b0e" } },
        };
      }
      getHostCapabilities() {
        return hostCapabilities;
      }
      async callServerTool(req) {
        toolCalls.push(req);
        if (req.name === "mdo_read_file") {
          if (req.arguments.path === "starter-template.opt.md") {
            return {
              structuredContent: {
                dir: "/ws",
                file: "starter-template.opt.md",
                path: "/ws/starter-template.opt.md",
                rawSource: sampleOpt,
                files: ["telemetry-engine.mdo", "starter-template.opt.md"],
              },
            };
          }
          if (req.arguments.path === "missing.mdo") {
            return {
              isError: true,
              content: [{ type: "text", text: "Target document file does not exist: missing.mdo" }],
            };
          }
          return {
            structuredContent: {
              dir: "/ws",
              file: "telemetry-engine.mdo",
              path: "/ws/telemetry-engine.mdo",
              rawSource: sampleMdo,
              files: ["telemetry-engine.mdo", "starter-template.opt.md"],
            },
          };
        }
        if (req.name === "mdo_save_file") {
          return {
            structuredContent: { ok: true, file: req.arguments.path, path: req.arguments.path, mtime: Date.now() },
          };
        }
        return { isError: true, content: [{ type: "text", text: "Unknown tool" }] };
      }
      async updateModelContext(payload) {
        contextUpdates.push(payload);
      }
      async sendMessage(payload) {
        sentMessages.push(payload);
      }
    },
    applyDocumentTheme: (theme) => appliedThemes.push(theme),
    applyHostStyleVariables: (vars) => appliedStyleVars.push(vars),
  };

  const vmEnv = mountMcpAppVm(html, { __MDO_MCP_APP_SDK__: mockSdk });
  // Wait for async connect() microtask
  await new Promise((r) => setImmediate(r));

  assert.deepEqual(lifecycleEvents, ["connect"]);
  assert.deepEqual(appliedThemes, ["dark"]);
  assert.equal(appliedStyleVars.length, 1);
  assert.equal(vmEnv.elements.get("btn-mcp-attach-context").classList.contains("hidden"), false);
  assert.equal(vmEnv.elements.get("btn-mcp-ask-agent").classList.contains("hidden"), false);

  // 1. Deliver open_mdo tool result -> triggers mdo_read_file and shows document shell
  await vmEnv.ctx.handleMcpToolResult({
    structuredContent: {
      dir: "/ws",
      file: "telemetry-engine.mdo",
      path: "/ws/telemetry-engine.mdo",
      files: ["telemetry-engine.mdo", "starter-template.opt.md"],
      hasDocuments: true,
    },
  });
  assert.equal(toolCalls.length, 1);
  assert.equal(toolCalls[0].name, "mdo_read_file");
  assert.equal(vmEnv.elements.get("mcp-empty-state").classList.contains("hidden"), true);
  assert.equal(vmEnv.elements.get("mdo-document-shell").classList.contains("hidden"), false);

  // 2. Decision edit -> eager mdo_save_file + Undo/Redo over MCP tool
  const parsed = parseMdoAst(sampleMdo);
  const nextStore = parsed.metadata.decisions.state_store.selected === "rocksdb" ? "sqlite_wal" : "rocksdb";
  vmEnv.ctx.applySourceMutation(
    spliceDecisionSelection(vmEnv.ctx.computeLiveOutput(), "state_store", nextStore, parsed)
  );
  await vmEnv.ctx.notifyHostSync();
  const saveCall = toolCalls.find((c) => c.name === "mdo_save_file");
  assert.ok(saveCall, "Expected eager mdo_save_file call on edit");
  assert.match(String(saveCall.arguments.content), new RegExp(`selected:\\s*"?${nextStore}"?`));

  assert.equal(vmEnv.ctx.performSidecarUndo(), true);
  await new Promise((r) => setImmediate(r));
  assert.equal(vmEnv.ctx.performSidecarRedo(), true);
  await new Promise((r) => setImmediate(r));
  const saveCallsCount = toolCalls.filter((c) => c.name === "mdo_save_file").length;
  assert.equal(saveCallsCount, 3, "Edit, Undo, and Redo must each persist eagerly via mdo_save_file");

  // 3. File switching via callServerTool("mdo_read_file") + failure revert
  await vmEnv.ctx.switchSidecarFile("starter-template.opt.md");
  assert.equal(vm.runInContext("state.activeFile", vmEnv.ctx), "starter-template.opt.md");
  await vmEnv.ctx.switchSidecarFile("missing.mdo");
  assert.equal(vm.runInContext("state.activeFile", vmEnv.ctx), "starter-template.opt.md");
  assert.equal(vmEnv.elements.get("viewer-file-error").classList.contains("hidden"), false);

  // 4. Live host theme switching (light -> dark)
  appInstance.onhostcontextchanged({
    theme: "light",
    styles: { variables: { "--color-background-primary": "#ffffff", "--color-text-primary": "#111111" } },
  });
  assert.equal(appliedThemes[appliedThemes.length - 1], "light");
  assert.equal(vmEnv.documentElement.dataset.theme, "light");
  assert.equal(vmEnv.documentElement.classList.contains("light"), true);

  // 5. Capability-gated actions (updateModelContext & sendMessage)
  vmEnv.dispatchDocClick(vmEnv.elements.get("btn-mcp-attach-context"));
  await new Promise((r) => setImmediate(r));
  assert.equal(contextUpdates.length, 1);

  vmEnv.dispatchDocClick(vmEnv.elements.get("btn-mcp-ask-agent"));
  await new Promise((r) => setImmediate(r));
  assert.equal(sentMessages.length, 1);

  // 6. Global view (no message / updateModelContext capability) hides both buttons
  hostCapabilities = { serverTools: {} };
  const globalVm = mountMcpAppVm(html, { __MDO_MCP_APP_SDK__: mockSdk });
  await new Promise((r) => setImmediate(r));
  assert.equal(globalVm.elements.get("btn-mcp-attach-context").classList.contains("hidden"), true);
  assert.equal(globalVm.elements.get("btn-mcp-ask-agent").classList.contains("hidden"), true);
});

test("mcpAppMode VM — antigravity-file:// custom file viewer reads base64 blob via resources/read and writes via com.google.antigravity/resources/write", async () => {
  const sampleMdo = fs.readFileSync(path.resolve("examples/telemetry-engine.mdo"), "utf8");
  const base64Blob = Buffer.from(sampleMdo, "utf8").toString("base64");
  const html = renderInteractiveHtml(sampleMdo, { mcpAppMode: true });

  /** @type {string[]} */
  const readUris = [];
  /** @type {Array<{ method: string, params: Record<string, unknown> }>} */
  const rawRequests = [];
  /** @type {any} */
  let appInstance = null;
  let writeAllowed = true;

  const mockSdk = {
    App: class MockHostFileApp {
      constructor() {
        appInstance = this;
        this.ontoolinput = null;
        this.ontoolresult = null;
        this.ontoolcancelled = null;
        this.onhostcontextchanged = null;
      }
      async connect() {
        // Simulate host firing ontoolinput right before connect resolves (handshake race test)
        this.ontoolinput({
          arguments: {
            file: {
              name: "telemetry-engine.mdo",
              resourceUri: "antigravity-file://uuid-999/telemetry-engine.mdo",
            },
          },
        });
      }
      getHostContext() {
        return {
          theme: "dark",
          "com.google.antigravity/resources": { write: writeAllowed },
        };
      }
      getHostCapabilities() {
        return { serverTools: {} };
      }
      async readServerResource({ uri }) {
        readUris.push(uri);
        return {
          contents: [
            {
              uri,
              mimeType: "application/octet-stream",
              blob: base64Blob,
            },
          ],
        };
      }
      async request(req, schema) {
        assert.ok(schema && schema["~standard"], "Extension RPC must pass StandardSchema v1");
        rawRequests.push(req);
        return {};
      }
    },
    applyDocumentTheme: () => {},
    applyHostStyleVariables: () => {},
  };

  const vmEnv = mountMcpAppVm(html, { __MDO_MCP_APP_SDK__: mockSdk });
  await new Promise((r) => setTimeout(r, 20));

  // 1. Loaded base64 blob from antigravity-file:// and hid redundant file picker
  assert.deepEqual(readUris, ["antigravity-file://uuid-999/telemetry-engine.mdo"]);
  assert.equal(vm.runInContext("state.activeFile", vmEnv.ctx), "telemetry-engine.mdo");
  assert.equal(vmEnv.elements.get("mcp-empty-state").classList.contains("hidden"), true);
  assert.equal(vmEnv.elements.get("mdo-document-shell").classList.contains("hidden"), false);
  assert.equal(vmEnv.elements.get("sidecar-file-picker").classList.contains("hidden"), true);

  // Subsequent ontoolresult for same resourceUri does not double-read
  await vmEnv.ctx.handleMcpToolResult({
    structuredContent: {
      mode: "host_resource",
      file: "telemetry-engine.mdo",
      resourceUri: "antigravity-file://uuid-999/telemetry-engine.mdo",
      singleFileMode: true,
    },
  });
  assert.equal(readUris.length, 1);

  // 2. Edit writes UTF-8 text back via com.google.antigravity/resources/write when write === true
  const parsed = parseMdoAst(sampleMdo);
  const nextStore = parsed.metadata.decisions.state_store.selected === "rocksdb" ? "sqlite_wal" : "rocksdb";
  vmEnv.ctx.applySourceMutation(
    spliceDecisionSelection(vmEnv.ctx.computeLiveOutput(), "state_store", nextStore, parsed)
  );
  await vmEnv.ctx.notifyHostSync();
  assert.equal(rawRequests.length, 1);
  assert.equal(rawRequests[0].method, "com.google.antigravity/resources/write");
  assert.equal(rawRequests[0].params.uri, "antigravity-file://uuid-999/telemetry-engine.mdo");
  assert.match(String(rawRequests[0].params.text), new RegExp(`selected:\\s*"?${nextStore}"?`));

  // 3. When hostContext["com.google.antigravity/resources"].write turns false, save-back is suppressed
  appInstance.onhostcontextchanged({
    theme: "dark",
    "com.google.antigravity/resources": { write: false },
  });
  vmEnv.ctx.performSidecarUndo();
  await new Promise((r) => setImmediate(r));
  assert.equal(rawRequests.length, 1, "Must not send resources/write when write permission is false");
});

test("installed plugin MCP server bundle runs standalone with zero node_modules", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mdo-mcp-bundle-"));
  try {
    const installedDir = installAntigravityPlugin({ targetDir: path.join(tmpDir, "mdo-plugin") });
    const validated = validatePluginBundle(installedDir);
    assert.ok(validated.mcpConfig.mcpServers.mdo);

    const bundledServerPath = path.join(installedDir, "mcp", "server.mjs");
    assert.equal(fs.existsSync(bundledServerPath), true);
    assert.equal(fs.existsSync(path.join(installedDir, "mcp", "browser-runtime.bundle.js")), true);
    assert.equal(fs.existsSync(path.join(installedDir, "mcp", "mcp-app-runtime.bundle.js")), true);

    const mod = await import(pathToFileURL(bundledServerPath).href);
    const html = mod.buildMdoMcpAppHtml({ forceRebuild: true });
    assert.match(html, /<!DOCTYPE html>/);
    assert.match(html, /MdoMcpAppSdk/);

    assert.deepEqual(parseMcpServerArgs(["--data-dir", "/tmp/d", "--default-dir=/tmp/w"]), {
      dataDir: "/tmp/d",
      defaultDir: "/tmp/w",
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
