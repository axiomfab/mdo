import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { parseMdoAst } from "../src/compiler.mjs";
import { renderInteractiveHtml } from "../src/html-renderer.mjs";
import { spliceDecisionSelection } from "../src/persistence.mjs";
import {
  MDO_APP_MIME_TYPE,
  MDO_APP_RESOURCE_URI,
  createMdoMcpServer,
  parseMcpServerArgs,
  readPersistedState,
  writePersistedState,
  buildMdoMcpAppHtml,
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
    dispatchLinkClick: (linkEl) => {
      let prevented = false;
      const target = {
        closest: (sel) => (sel === "a[href]" ? linkEl : null),
        getAttribute: () => null,
      };
      for (const fn of docListeners.get("click") || []) {
        fn({
          target,
          preventDefault: () => {
            prevented = true;
          },
        });
      }
      return { prevented };
    },
  };
}

test("MCP server — registers ui://mdo/app.html resource, open_mdo entrypoints (aux_pane, global, file), and app-only tools", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mdo-mcp-server-"));
  const wsDir = path.join(tmpDir, "workspace");
  const dataDir = path.join(tmpDir, "plugin-data");
  const emptyDir = path.join(wsDir, "empty");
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

    // 2. Tool metadata: open_mdo (model-callable, no aux_pane/global/file entrypoints) vs view_mdo_file (file entrypoint) & app-only tools
    const toolsList = await client.listTools();
    const byName = new Map(toolsList.tools.map((t) => [t.name, t]));

    const openMdoTool = byName.get("open_mdo");
    assert.ok(openMdoTool);
    assert.equal(openMdoTool._meta?.ui?.resourceUri, MDO_APP_RESOURCE_URI);
    assert.equal(
      openMdoTool._meta?.["com.google.antigravity/ui"],
      undefined,
      "open_mdo must not declare aux_pane, global, or file entrypoints"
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

    assert.equal(byName.has("mdo_list_files"), false, "mdo_list_files should be retired");
    for (const appToolName of ["mdo_read_file", "mdo_save_file", "mdo_read_image"]) {
      const t = byName.get(appToolName);
      assert.ok(t, `Expected app-only tool ${appToolName}`);
      assert.deepEqual(t._meta?.ui?.visibility, ["app"]);
    }

    // 3. open_mdo({}) discovers workspace & persists state under dataDir
    const emptyLaunch = await client.callTool({ name: "open_mdo", arguments: {} });
    assert.equal(emptyLaunch.isError, undefined);
    assert.equal(emptyLaunch.structuredContent.hasDocuments, true);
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

    // 6. mdo_read_file and mdo_save_file happy paths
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
  assert.doesNotMatch(html, /id="sidecar-file-picker"/);
  assert.doesNotMatch(html, /id="sidecar-file-menu"/);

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
          if (String(req.arguments.path || "").endsWith("starter-template.opt.md")) {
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

  assert.equal(vmEnv.ctx.performLocalUndo(), true);
  await new Promise((r) => setImmediate(r));
  assert.equal(vmEnv.ctx.performLocalRedo(), true);
  await new Promise((r) => setImmediate(r));
  const saveCallsCount = toolCalls.filter((c) => c.name === "mdo_save_file").length;
  assert.equal(saveCallsCount, 3, "Edit, Undo, and Redo must each persist eagerly via mdo_save_file");

  // 3. Loading another document via open_mdo tool result + error handling for missing file
  await vmEnv.ctx.handleMcpToolResult({
    structuredContent: {
      dir: "/ws",
      file: "starter-template.opt.md",
      path: "/ws/starter-template.opt.md",
      hasDocuments: true,
    },
  });
  assert.equal(vm.runInContext("state.activeFile", vmEnv.ctx), "starter-template.opt.md");
  await vmEnv.ctx.loadMcpDocumentByPath("missing.mdo", "/ws");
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

  // 1. Loaded base64 blob from antigravity-file:// with no file picker dropdown
  assert.deepEqual(readUris, ["antigravity-file://uuid-999/telemetry-engine.mdo"]);
  assert.equal(vm.runInContext("state.activeFile", vmEnv.ctx), "telemetry-engine.mdo");
  assert.equal(vmEnv.elements.get("mcp-empty-state").classList.contains("hidden"), true);
  assert.equal(vmEnv.elements.get("mdo-document-shell").classList.contains("hidden"), false);
  assert.doesNotMatch(html, /id="sidecar-file-picker"/);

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

  // 3. When hostContext["com.google.antigravity/resources"].write turns false, save-back is suppressed and error banner is shown
  appInstance.onhostcontextchanged({
    theme: "dark",
    "com.google.antigravity/resources": { write: false },
  });
  vmEnv.ctx.performLocalUndo();
  await new Promise((r) => setImmediate(r));
  assert.equal(rawRequests.length, 1, "Must not send resources/write when write permission is false");
  assert.equal(vmEnv.elements.get("viewer-file-error").classList.contains("hidden"), false);
  assert.match(vmEnv.elements.get("viewer-file-error-text").textContent, /read-only/i);
});

test("mcpAppMode VM — antigravity-file:// saves edits and comments when hostContext omits com.google.antigravity/resources and surfaces write errors (issue #92)", async () => {
  const sampleMdo = fs.readFileSync(path.resolve("examples/telemetry-engine.mdo"), "utf8");
  const base64Blob = Buffer.from(sampleMdo, "utf8").toString("base64");
  const html = renderInteractiveHtml(sampleMdo, { mcpAppMode: true });

  /** @type {Array<{ method: string, params: Record<string, unknown> }>} */
  const rawRequests = [];
  let failNextWrite = false;

  const mockSdk = {
    App: class MockHostFileNoPermApp {
      constructor() {
        this.ontoolinput = null;
        this.ontoolresult = null;
        this.ontoolcancelled = null;
        this.onhostcontextchanged = null;
      }
      async connect() {
        this.ontoolinput({
          arguments: {
            file: {
              name: "telemetry-engine.mdo",
              resourceUri: "antigravity-file://uuid-issue-92/telemetry-engine.mdo",
            },
          },
        });
      }
      getHostContext() {
        return { theme: "dark" };
      }
      getHostCapabilities() {
        return { serverTools: {} };
      }
      async readServerResource({ uri }) {
        return {
          contents: [{ uri, mimeType: "application/octet-stream", blob: base64Blob }],
        };
      }
      async request(req, schema) {
        assert.ok(schema && schema["~standard"], "Extension RPC must pass StandardSchema v1");
        rawRequests.push(req);
        if (failNextWrite) {
          return { error: { message: "Disk full" } };
        }
        return {};
      }
    },
    applyDocumentTheme: () => {},
    applyHostStyleVariables: () => {},
  };

  const vmEnv = mountMcpAppVm(html, { __MDO_MCP_APP_SDK__: mockSdk });
  await new Promise((r) => setTimeout(r, 20));

  // 1. Decision edit saves even when hostContext omits com.google.antigravity/resources
  const parsed = parseMdoAst(sampleMdo);
  const nextStore = parsed.metadata.decisions.state_store.selected === "rocksdb" ? "sqlite_wal" : "rocksdb";
  vmEnv.ctx.applySourceMutation(
    spliceDecisionSelection(vmEnv.ctx.computeLiveOutput(), "state_store", nextStore, parsed)
  );
  await vmEnv.ctx.notifyHostSync();
  assert.equal(rawRequests.length, 1);
  assert.equal(rawRequests[0].method, "com.google.antigravity/resources/write");
  assert.equal(rawRequests[0].params.uri, "antigravity-file://uuid-issue-92/telemetry-engine.mdo");
  assert.match(String(rawRequests[0].params.text), new RegExp(`selected:\\s*"?${nextStore}"?`));

  // 2. Adding a comment also saves back via com.google.antigravity/resources/write
  const commentInput = vmEnv.elements.get("comment-input");
  const commentTarget = vmEnv.elements.get("comment-target");
  const commentForm = vmEnv.elements.get("comment-form");
  commentInput.value = "Verify retention window";
  commentTarget.value = "general";
  commentForm.dispatchEvent("submit", { preventDefault: () => {} });
  await vm.runInContext("mcpSavePromise", vmEnv.ctx);
  assert.equal(rawRequests.length, 2);
  assert.match(String(rawRequests[1].params.text), /Verify retention window/);

  // 3. Host write error is surfaced in #viewer-file-error instead of failing silently
  failNextWrite = true;
  vmEnv.ctx.performLocalUndo();
  await vm.runInContext("mcpSavePromise", vmEnv.ctx);
  assert.equal(rawRequests.length, 3);
  assert.equal(vmEnv.elements.get("viewer-file-error").classList.contains("hidden"), false);
  assert.match(vmEnv.elements.get("viewer-file-error-text").textContent, /Disk full/);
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

test("MCP server — mdo_read_image resolves relative local images safely in docPath and host_resource modes", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mdo-mcp-images-"));
  const wsDir = path.join(tmpDir, "workspace");
  const docsDir = path.join(wsDir, "docs");
  const assetsDir = path.join(wsDir, "assets");
  fs.mkdirSync(docsDir, { recursive: true });
  fs.mkdirSync(assetsDir, { recursive: true });

  const sampleMdo = fs.readFileSync(path.resolve("examples/telemetry-engine.mdo"), "utf8");
  const docPath = path.join(docsDir, "telemetry-engine.mdo");
  fs.writeFileSync(docPath, sampleMdo, "utf8");

  // 1x1 PNG bytes, SVG, and WebP test fixtures
  const pngBytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64"
  );
  const svgText = '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"></svg>';
  const webpBytes = Buffer.from("RIFF\x1a\x00\x00\x00WEBPVP8 ", "binary");
  fs.writeFileSync(path.join(docsDir, "diagram.png"), pngBytes);
  fs.writeFileSync(path.join(docsDir, "my chart.webp"), webpBytes);
  fs.writeFileSync(path.join(assetsDir, "logo.svg"), svgText, "utf8");
  fs.writeFileSync(path.join(wsDir, "README.md"), "# Not an image\n", "utf8");
  fs.writeFileSync(path.join(tmpDir, "outside.png"), pngBytes);

  const { server } = createMdoMcpServer({ defaultDir: wsDir });
  const client = new Client({ name: "mdo-img-test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  try {
    // 1. Sibling relative PNG via docPath
    const pngRes = await client.callTool({
      name: "mdo_read_image",
      arguments: { src: "./diagram.png", docPath, dir: wsDir },
    });
    assert.equal(pngRes.isError, undefined);
    assert.equal(pngRes.structuredContent.mimeType, "image/png");
    assert.equal(pngRes.structuredContent.bytes, pngBytes.length);
    assert.equal(
      pngRes.structuredContent.dataUri,
      `data:image/png;base64,${pngBytes.toString("base64")}`
    );

    // 2. Parent-relative SVG inside workspace root
    const svgRes = await client.callTool({
      name: "mdo_read_image",
      arguments: { src: "../assets/logo.svg", docPath, dir: wsDir },
    });
    assert.equal(svgRes.isError, undefined);
    assert.equal(svgRes.structuredContent.mimeType, "image/svg+xml");
    assert.equal(
      svgRes.structuredContent.dataUri,
      `data:image/svg+xml;base64,${Buffer.from(svgText, "utf8").toString("base64")}`
    );

    // 3. URL-encoded spaces + query/hash fragment
    const webpRes = await client.callTool({
      name: "mdo_read_image",
      arguments: { src: "./my%20chart.webp?v=2#light", docPath, dir: wsDir },
    });
    assert.equal(webpRes.isError, undefined);
    assert.equal(webpRes.structuredContent.mimeType, "image/webp");
    assert.equal(
      webpRes.structuredContent.dataUri,
      `data:image/webp;base64,${webpBytes.toString("base64")}`
    );

    // 4. host_resource mode (no docPath, only docFile basename) resolves relative to discovered doc dir
    const hostModeRes = await client.callTool({
      name: "mdo_read_image",
      arguments: { src: "./diagram.png", docFile: "telemetry-engine.mdo", dir: wsDir },
    });
    assert.equal(hostModeRes.isError, undefined);
    assert.equal(
      hostModeRes.structuredContent.dataUri,
      `data:image/png;base64,${pngBytes.toString("base64")}`
    );

    // 5. Security & failure paths
    const escapeRes = await client.callTool({
      name: "mdo_read_image",
      arguments: { src: "../../outside.png", docPath, dir: wsDir },
    });
    assert.equal(escapeRes.isError, true);
    assert.match(escapeRes.content[0].text, /outside workspace directory/i);

    const nonImgRes = await client.callTool({
      name: "mdo_read_image",
      arguments: { src: "../README.md", docPath, dir: wsDir },
    });
    assert.equal(nonImgRes.isError, true);
    assert.match(nonImgRes.content[0].text, /Unsupported image file extension/i);

    const remoteRes = await client.callTool({
      name: "mdo_read_image",
      arguments: { src: "https://example.com/a.png", docPath, dir: wsDir },
    });
    assert.equal(remoteRes.isError, true);
    assert.match(remoteRes.content[0].text, /Only relative local image paths/i);

    const missingRes = await client.callTool({
      name: "mdo_read_image",
      arguments: { src: "./missing.png", docPath, dir: wsDir },
    });
    assert.equal(missingRes.isError, true);
    assert.match(missingRes.content[0].text, /does not exist/i);
  } finally {
    await client.close();
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("mcpAppMode VM — hydrates relative local images via mdo_read_image, caches across re-renders, and leaves remote/data URIs untouched", async () => {
  const mdoWithImages = `---
title: "Image Demo"
decisions:
  theme:
    label: "Theme"
    status: open
    selected: dark
    options:
      dark:
        label: "Dark"
      light:
        label: "Light"
---

# Image Demo

Choose <Decision id="theme" />.

![Local Diagram](./images/diagram.png)
![Remote](https://example.com/remote.png)
![Inline](data:image/png;base64,AAAA)
`;

  const fakeDataUri = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const html = renderInteractiveHtml(mdoWithImages, { mcpAppMode: true });

  /** @type {Array<{ name: string, arguments: Record<string, unknown> }>} */
  const toolCalls = [];
  const mockSdk = {
    App: class MockImageApp {
      constructor() {
        this.ontoolinput = null;
        this.ontoolresult = null;
        this.ontoolcancelled = null;
        this.onhostcontextchanged = null;
      }
      async connect() {}
      getHostContext() {
        return { theme: "dark" };
      }
      getHostCapabilities() {
        return { serverTools: {} };
      }
      async callServerTool(req) {
        toolCalls.push(req);
        if (req.name === "mdo_read_file") {
          return {
            structuredContent: {
              dir: "/ws",
              file: "docs/image-demo.mdo",
              path: "/ws/docs/image-demo.mdo",
              rawSource: mdoWithImages,
            },
          };
        }
        if (req.name === "mdo_read_image") {
          assert.equal(req.arguments.src, "./images/diagram.png");
          assert.equal(req.arguments.docPath, "/ws/docs/image-demo.mdo");
          assert.equal(req.arguments.dir, "/ws");
          return {
            structuredContent: {
              src: req.arguments.src,
              mimeType: "image/png",
              bytes: 68,
              dataUri: fakeDataUri,
            },
          };
        }
        return { isError: true, content: [{ type: "text", text: "Unknown tool" }] };
      }
    },
    applyDocumentTheme: () => {},
    applyHostStyleVariables: () => {},
  };

  const vmEnv = mountMcpAppVm(html, { __MDO_MCP_APP_SDK__: mockSdk });
  // Enhance pane-interactive with lightweight <img> parser so hydrateMcpLocalImages can query and mutate DOM <img> nodes
  const pane = vmEnv.elements.get("pane-interactive");
  /** @type {Array<{ attrs: Map<string, string>, getAttribute: (k: string) => string | null, setAttribute: (k: string, v: string) => void, removeAttribute: (k: string) => void }>} */
  let parsedImgs = [];
  let rawInnerHtml = "";
  Object.defineProperty(pane, "innerHTML", {
    get: () => rawInnerHtml,
    set: (val) => {
      rawInnerHtml = String(val);
      parsedImgs = [];
      for (const m of rawInnerHtml.matchAll(/<img\b([^>]*)>/gi)) {
        const attrs = new Map();
        for (const a of m[1].matchAll(/([a-zA-Z0-9_-]+)="([^"]*)"/g)) {
          attrs.set(a[1], a[2]);
        }
        parsedImgs.push({
          attrs,
          getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
          setAttribute: (k, v) => attrs.set(k, String(v)),
          removeAttribute: (k) => attrs.delete(k),
        });
      }
    },
  });
  pane.querySelectorAll = (sel) => {
    if (sel === "img") return parsedImgs;
    if (sel === "img[data-mdo-orig-src]") {
      return parsedImgs.filter((el) => el.attrs.has("data-mdo-orig-src"));
    }
    return [];
  };

  await new Promise((r) => setImmediate(r));

  await vmEnv.ctx.handleMcpToolResult({
    structuredContent: {
      dir: "/ws",
      file: "docs/image-demo.mdo",
      path: "/ws/docs/image-demo.mdo",
      hasDocuments: true,
    },
  });
  await new Promise((r) => setTimeout(r, 20));

  const imgCalls = toolCalls.filter((c) => c.name === "mdo_read_image");
  assert.equal(imgCalls.length, 1, "Should fetch relative local image once and skip remote/data URIs");

  const localImg = parsedImgs.find((el) => el.getAttribute("alt") === "Local Diagram");
  const remoteImg = parsedImgs.find((el) => el.getAttribute("alt") === "Remote");
  const inlineImg = parsedImgs.find((el) => el.getAttribute("alt") === "Inline");
  assert.ok(localImg && remoteImg && inlineImg);
  assert.equal(localImg.getAttribute("src"), fakeDataUri);
  assert.equal(localImg.getAttribute("data-mdo-image-loading"), null);
  assert.equal(remoteImg.getAttribute("src"), "https://example.com/remote.png");
  assert.equal(inlineImg.getAttribute("src"), "data:image/png;base64,AAAA");

  // Re-rendering (e.g. after decision click) should inline cached dataUri directly without another RPC call
  vmEnv.ctx.renderAll();
  await new Promise((r) => setImmediate(r));
  assert.equal(
    toolCalls.filter((c) => c.name === "mdo_read_image").length,
    1,
    "Cached relative image must not trigger duplicate mdo_read_image RPC calls"
  );
  assert.ok(
    pane.innerHTML.includes(`src="${fakeDataUri}"`),
    "Cached dataUri must be pre-inlined into rendered HTML on subsequent renders"
  );
});

test("MCP server — mdo_read_image in sidebar host_resource mode resolves nested MDOs across multi-root, dot-dirs, and stale persisted state (issue #90)", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mdo-mcp-issue90-"));
  const dataDir = path.join(tmpDir, "data");
  const staleDir = path.join(tmpDir, "stale-other-project");
  const root1 = path.join(tmpDir, "root1");
  const root2 = path.join(tmpDir, "root2");
  const nestedDir = path.join(root1, "docs", "architecture", "nested");
  const sharedDir = path.join(root1, "docs", "shared");
  const dotSpecDir = path.join(root2, ".agents", "specs");

  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(staleDir, { recursive: true });
  fs.mkdirSync(nestedDir, { recursive: true });
  fs.mkdirSync(sharedDir, { recursive: true });
  fs.mkdirSync(dotSpecDir, { recursive: true });

  const sampleMdo = fs.readFileSync(path.resolve("examples/telemetry-engine.mdo"), "utf8");
  fs.writeFileSync(path.join(nestedDir, "nested-spec.mdo"), sampleMdo, "utf8");
  fs.writeFileSync(path.join(dotSpecDir, "dot-spec.mdo"), sampleMdo, "utf8");

  const pngBytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64"
  );
  const svgText = '<svg xmlns="http://www.w3.org/2000/svg" width="6" height="6"></svg>';
  fs.writeFileSync(path.join(nestedDir, "diagram.png"), pngBytes);
  fs.writeFileSync(path.join(sharedDir, "logo.svg"), svgText, "utf8");
  fs.writeFileSync(path.join(dotSpecDir, "dot-diagram.png"), pngBytes);
  fs.writeFileSync(path.join(tmpDir, "outside.png"), pngBytes);

  // Simulate stale persisted.lastDir from an earlier open_mdo session in another directory
  writePersistedState(dataDir, { lastDir: staleDir, lastFile: "old.mdo" });

  // 1. Without roots/list, defaultDir (root1) still wins over stale persisted.lastDir
  {
    const { server } = createMdoMcpServer({ dataDir, defaultDir: root1 });
    const client = new Client({ name: "mdo-no-roots-client", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const siblingRes = await client.callTool({
        name: "mdo_read_image",
        arguments: { src: "./diagram.png", docFile: "nested-spec.mdo" },
      });
      assert.equal(siblingRes.isError, undefined);
      assert.equal(
        siblingRes.structuredContent.dataUri,
        `data:image/png;base64,${pngBytes.toString("base64")}`
      );

      const parentRelRes = await client.callTool({
        name: "mdo_read_image",
        arguments: { src: "../../shared/logo.svg", docFile: "nested-spec.mdo" },
      });
      assert.equal(parentRelRes.isError, undefined);
      assert.equal(
        parentRelRes.structuredContent.dataUri,
        `data:image/svg+xml;base64,${Buffer.from(svgText, "utf8").toString("base64")}`
      );

      // Traversal outside root1 must still be rejected
      const escapeRes = await client.callTool({
        name: "mdo_read_image",
        arguments: { src: "../../../../outside.png", docFile: "nested-spec.mdo" },
      });
      assert.equal(escapeRes.isError, true);
      assert.match(escapeRes.content[0].text, /outside workspace directory/i);
    } finally {
      await client.close();
      await server.close();
    }
  }

  // 2. Multi-root workspace via roots/list + nested dot-directory in second root
  {
    const { server } = createMdoMcpServer({ dataDir, defaultDir: staleDir });
    const client = new Client(
      { name: "mdo-multi-root-client", version: "1.0.0" },
      { capabilities: { roots: {} } }
    );
    client.setRequestHandler(ListRootsRequestSchema, async () => ({
      roots: [
        { uri: pathToFileURL(root1).href, name: "root1" },
        { uri: pathToFileURL(root2).href, name: "root2" },
      ],
    }));
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const dotDirRes = await client.callTool({
        name: "mdo_read_image",
        arguments: { src: "./dot-diagram.png", docFile: "dot-spec.mdo" },
      });
      assert.equal(dotDirRes.isError, undefined);
      assert.equal(
        dotDirRes.structuredContent.dataUri,
        `data:image/png;base64,${pngBytes.toString("base64")}`
      );

      const escapeDotRes = await client.callTool({
        name: "mdo_read_image",
        arguments: { src: "../../../outside.png", docFile: "dot-spec.mdo" },
      });
      assert.equal(escapeDotRes.isError, true);
      assert.match(escapeDotRes.content[0].text, /outside workspace directory/i);
    } finally {
      await client.close();
      await server.close();
    }
  }

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("mcpAppMode VM — clicking external links delegates to mcpApp.openLink and ignores hash/relative links (issue #91)", async () => {
  const sampleMdo = fs.readFileSync(path.resolve("examples/telemetry-engine.mdo"), "utf8");
  const html = renderInteractiveHtml(sampleMdo, { mcpAppMode: true });

  /** @type {Array<{ url: string }>} */
  const openedLinks = [];
  let nextOpenLinkResult = {};
  let nextOpenLinkError = null;

  const mockSdk = {
    App: class MockApp {
      constructor() {
        this.ontoolinput = null;
        this.ontoolresult = null;
        this.ontoolcancelled = null;
        this.onhostcontextchanged = null;
      }
      async connect() {}
      getHostContext() {
        return { theme: "dark" };
      }
      getHostCapabilities() {
        return { openLinks: {} };
      }
      async openLink(params) {
        openedLinks.push(params);
        if (nextOpenLinkError) {
          throw nextOpenLinkError;
        }
        return nextOpenLinkResult;
      }
    },
    applyDocumentTheme: () => {},
    applyHostStyleVariables: () => {},
  };

  const vmEnv = mountMcpAppVm(html, { __MDO_MCP_APP_SDK__: mockSdk });
  await new Promise((r) => setImmediate(r));

  const makeLink = (href) => ({
    getAttribute: (name) => (name === "href" ? href : null),
  });

  // 1. https://, http://, and mailto: links call preventDefault() and mcpApp.openLink({ url })
  const httpsClick = vmEnv.dispatchLinkClick(makeLink("https://example.com/docs?a=1#top"));
  assert.equal(httpsClick.prevented, true);

  const httpClick = vmEnv.dispatchLinkClick(makeLink("http://localhost:8080/health"));
  assert.equal(httpClick.prevented, true);

  const mailtoClick = vmEnv.dispatchLinkClick(makeLink("mailto:team@example.com"));
  assert.equal(mailtoClick.prevented, true);

  await new Promise((r) => setImmediate(r));
  assert.deepEqual(
    openedLinks.map((entry) => entry.url),
    [
      "https://example.com/docs?a=1#top",
      "http://localhost:8080/health",
      "mailto:team@example.com",
    ]
  );

  // 2. In-document hash links and non-external links are left alone
  const hashClick = vmEnv.dispatchLinkClick(makeLink("#architecture"));
  assert.equal(hashClick.prevented, false);

  const relClick = vmEnv.dispatchLinkClick(makeLink("docs/other.md"));
  assert.equal(relClick.prevented, false);

  const jsClick = vmEnv.dispatchLinkClick(makeLink("javascript:void(0)"));
  assert.equal(jsClick.prevented, false);
  assert.equal(openedLinks.length, 3);

  // 3. Host denial ({ isError: true }) and rejection are handled gracefully
  nextOpenLinkResult = { isError: true };
  assert.equal(vmEnv.dispatchLinkClick(makeLink("https://denied.example.com")).prevented, true);
  await new Promise((r) => setImmediate(r));

  nextOpenLinkError = new Error("openLink failed");
  assert.equal(vmEnv.dispatchLinkClick(makeLink("https://error.example.com")).prevented, true);
  await new Promise((r) => setImmediate(r));
  assert.equal(openedLinks.length, 5);

  // 4. Non-mcpAppMode viewer does not intercept external link clicks
  const standardHtml = renderInteractiveHtml(sampleMdo);
  const standardVm = mountMcpAppVm(standardHtml);
  const standardClick = standardVm.dispatchLinkClick(makeLink("https://example.com"));
  assert.equal(standardClick.prevented, false);
});

test("CRIT-01: prepareMcpImageHtml prevents String.prototype.replace $' attribute breakout XSS and emits SHA-256 CSP", async () => {
  const crypto = await import("node:crypto");
  const xssMdo = [
    "---",
    'title: "Image XSS Repro"',
    "decisions:",
    "  a:",
    '    label: "A"',
    "    type: boolean",
    "    status: open",
    "    selected: null",
    "---",
    "",
    "![ onerror=alert(1) src=x ](a$'b.png)",
    "",
  ].join("\n");

  const html = renderInteractiveHtml(xssMdo, { mcpAppMode: true });
  const cspMatch = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)" \/>/);
  assert.ok(cspMatch, "Expected Content-Security-Policy meta tag in rendered HTML");
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, "Expected inline client <script>");
  const expectedSha = crypto.createHash("sha256").update(scriptMatch[1], "utf8").digest("base64");
  assert.ok(
    cspMatch[1].includes(`script-src 'sha256-${expectedSha}'`),
    "CSP script-src must carry exact SHA-256 hash of inline client script"
  );

  const vmEnv = mountMcpAppVm(html, {
    __MDO_MCP_APP_SDK__: {
      App: class {
        async connect() {}
        getHostContext() {
          return { theme: "dark" };
        }
        getHostCapabilities() {
          return {};
        }
      },
      applyDocumentTheme: () => {},
      applyHostStyleVariables: () => {},
    },
  });
  await new Promise((r) => setImmediate(r));

  vmEnv.ctx.applyLoadedViewerSource("xss.mdo", xssMdo);
  const paneHtml = vmEnv.elements.get("pane-interactive").innerHTML;
  assert.equal(
    paneHtml,
    '<p class="mdo-prose-p"><img data-mdo-orig-src="a$\'b.png" data-mdo-image-loading="true" alt=" onerror=alert(1) src=x "></p>',
    "Alt text payload must remain strictly inside alt=\"...\" without breaking out into an onerror attribute"
  );
});

test("HIGH-02: MCP server strictly enforces realpath workspace containment across absolute paths, file:// URIs, dir args, symlinks, and mdo_read_image", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mdo-mcp-high02-"));
  const wsDir = path.join(tmpDir, "workspace");
  const outsideDir = path.join(tmpDir, "outside");
  const dataDir = path.join(tmpDir, "data");
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  const sampleMdo = fs.readFileSync(path.resolve("examples/telemetry-engine.mdo"), "utf8");
  const insideMdo = path.join(wsDir, "inside.mdo");
  const outsideMdo = path.join(outsideDir, "secret.mdo");
  const outsidePng = path.join(outsideDir, "secret.png");
  fs.writeFileSync(insideMdo, sampleMdo, "utf8");
  fs.writeFileSync(outsideMdo, sampleMdo, "utf8");
  fs.writeFileSync(
    outsidePng,
    Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64"
    )
  );

  // Symlink inside workspace pointing to outside .mdo and outside directory
  const symlinkMdo = path.join(wsDir, "symlink-leak.mdo");
  const symlinkDir = path.join(wsDir, "symlink-outside-dir");
  fs.symlinkSync(outsideMdo, symlinkMdo);
  fs.symlinkSync(outsideDir, symlinkDir);

  // Pre-poison persisted state with outsideDir
  writePersistedState(dataDir, { lastDir: outsideDir, lastFile: "secret.mdo" });

  const { server } = createMdoMcpServer({ dataDir, defaultDir: wsDir });
  const client = new Client({ name: "mdo-containment-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  try {
    // 1. Absolute path and file:// URI outside workspace are rejected across open_mdo, mdo_read_file, mdo_save_file
    for (const badPath of [outsideMdo, pathToFileURL(outsideMdo).href, symlinkMdo]) {
      const openRes = await client.callTool({ name: "open_mdo", arguments: { path: badPath } });
      assert.equal(openRes.isError, true);
      assert.match(openRes.content[0].text, /outside workspace directory/i);

      const readRes = await client.callTool({ name: "mdo_read_file", arguments: { path: badPath } });
      assert.equal(readRes.isError, true);
      assert.match(readRes.content[0].text, /outside workspace directory/i);

      const saveRes = await client.callTool({
        name: "mdo_save_file",
        arguments: { path: badPath, content: sampleMdo },
      });
      assert.equal(saveRes.isError, true);
      assert.match(saveRes.content[0].text, /outside workspace directory/i);
    }

    // 2. Outside dir and symlinked outside dir are rejected
    for (const badDir of [outsideDir, "../outside", symlinkDir]) {
      const dirRes = await client.callTool({ name: "open_mdo", arguments: { dir: badDir } });
      assert.equal(dirRes.isError, true);
      assert.match(dirRes.content[0].text, /outside workspace directory/i);
    }

    // 3. Poisoned persisted.lastDir cannot be used by mdo_read_image to exfiltrate outsidePng
    const imgRes = await client.callTool({
      name: "mdo_read_image",
      arguments: { src: "./secret.png", docFile: "secret.mdo" },
    });
    assert.equal(imgRes.isError, true);

    // 4. Valid absolute path inside workspace still succeeds
    const okRes = await client.callTool({ name: "open_mdo", arguments: { path: insideMdo } });
    assert.equal(okRes.isError, undefined);
    assert.equal(okRes.structuredContent.file, "inside.mdo");
  } finally {
    await client.close();
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("LOW-04: buildMdoMcpAppHtml re-renders when the host IDE theme changes", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mdo-mcp-theme-"));
  try {
    const configPath = path.join(tmpDir, "config.json");
    fs.writeFileSync(configPath, JSON.stringify({ userSettings: { themeMode: "THEME_MODE_DARK" } }), "utf8");
    const darkHtml = buildMdoMcpAppHtml({ hostThemeOptions: { configPath } });
    assert.equal(buildMdoMcpAppHtml({ hostThemeOptions: { configPath } }), darkHtml, "unchanged theme reuses cache");

    fs.writeFileSync(configPath, JSON.stringify({ userSettings: { themeMode: "THEME_MODE_LIGHT" } }), "utf8");
    const lightHtml = buildMdoMcpAppHtml({ hostThemeOptions: { configPath } });
    assert.notEqual(lightHtml, darkHtml, "theme switch must invalidate the cached app HTML");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
