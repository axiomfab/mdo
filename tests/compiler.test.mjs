import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { visit } from "unist-util-visit";
import { parseMdoDocument } from "../src/frontmatter.mjs";
import { validateMdoMetadata, resolveDecisionState } from "../src/schema.mjs";
import {
  parseMdoAst,
  validateMdoBody,
  materializeDecisions,
  compileToMarkdown,
} from "../src/compiler.mjs";
import { renderInteractiveHtml } from "../src/html-renderer.mjs";
import { validateMarkdownPreviewConfig, renderViewerStylesheet } from "../src/html-styles.mjs";
import { runCli } from "../scripts/mdo-cli.mjs";

const SAMPLE_MDO = `---
title: "Compiler Test Document"
version: "0.1.0"
decisions:
  lang:
    label: "Programming Language"
    category: "Core"
    status: "locked"
    selected: "cpp"
    rationale: "Hard p99 < 1ms latency requirement."
    options:
      python:
        label: "Python 3.12"
        pros: ["Fast iteration"]
        cons: ["Interpreter overhead"]
      cpp:
        label: "C++20"
        pros: ["Deterministic latency"]
        cons: ["Build complexity"]
  db:
    label: "Database"
    category: "Storage"
    status: "open"
    selected: "sqlite"
    options:
      sqlite:
        label: "SQLite"
        pros: ["Embedded"]
        cons: ["Single writer"]
      postgres:
        label: "PostgreSQL"
        pros: ["Concurrent"]
        cons: ["External service"]
---

# <Choice id="lang" /> Architecture

For the implementation we use the <Decision id="lang" /> programming language with <When expr="lang == cpp">CMake</When><When expr="lang == python">uv</When>.

<When expr="lang == cpp">
Using C++ templates safely inside code fences:

\`\`\`cpp
std::vector<When> safe_in_code_fence;
\`\`\`

And inline \`std::unique_ptr<Decision>\` will not break tag parsing.
</When>

<When expr="lang == python">
Python branch should be pruned.
</When>

## Database Layer

<Decision id="db" />

<When expr="db == sqlite">
Embedded SQLite mode active.
</When>
`;

test("validateMdoBody — happy path parses tags while ignoring C++ generics inside code fences and backticks", () => {
  const { metadata: rawMeta, body } = parseMdoDocument(SAMPLE_MDO);
  const meta = validateMdoMetadata(rawMeta);
  const ast = validateMdoBody(body, meta);
  assert.equal(ast.type, "root");
  assert.ok(Array.isArray(ast.children) && ast.children.length > 0);

  /** @type {Array<{ type: string, id?: string, decision?: string, position?: { start?: { offset?: number }, end?: { offset?: number } } }>} */
  const customNodes = [];
  visit(ast, (node) => {
    if (
      node.type === "decision" ||
      node.type === "choice" ||
      node.type === "when" ||
      node.type === "constraint"
    ) {
      customNodes.push(/** @type {typeof customNodes[number]} */ (node));
    }
  });

  const langDecision = customNodes.find((n) => n.type === "decision" && n.id === "lang");
  const langWhen = customNodes.find((n) => n.type === "when" && n.expression === "lang == cpp");
  assert.ok(langDecision);
  assert.ok(langWhen);
  assert.equal(customNodes.filter((n) => n.type === "when").length, 5);
  assert.equal(customNodes.filter((n) => n.type === "decision").length, 2);

  assert.equal(typeof langDecision.position?.start?.offset, "number");
  assert.equal(typeof langDecision.position?.end?.offset, "number");
  assert.equal(
    body.slice(langDecision.position.start.offset, langDecision.position.end.offset),
    '<Decision id="lang" />'
  );
  assert.ok(
    body
      .slice(langWhen.position.start.offset, langWhen.position.end.offset)
      .startsWith('<When expr="lang == cpp">')
  );
  assert.ok(
    body.slice(langWhen.position.start.offset, langWhen.position.end.offset).endsWith("</When>")
  );
});

test("validateMdoBody — failure path 1: rejects unclosed <When> or non-self-closing <Decision>", () => {
  const { metadata: rawMeta } = parseMdoDocument(SAMPLE_MDO);
  const meta = validateMdoMetadata(rawMeta);

  assert.throws(
    () => validateMdoBody('<When expr="lang == cpp">Missing close', meta),
    { message: /Unclosed <When expr="lang == cpp">/ }
  );
  assert.throws(
    () => validateMdoBody('<Decision id="lang">', meta),
    { message: /<Decision \/> must be self-closing/ }
  );
});

test("validateMdoBody — failure path 2: rejects unknown decision ID, unknown option ID, or unsupported Choice field attribute", () => {
  const { metadata: rawMeta } = parseMdoDocument(SAMPLE_MDO);
  const meta = validateMdoMetadata(rawMeta);

  assert.throws(
    () => validateMdoBody('<Decision id="unknown" />', meta),
    { message: /references unknown decision 'unknown'/ }
  );
  assert.throws(
    () => validateMdoBody('<When expr="lang == rust">x</When>', meta),
    { message: /unknown option 'rust'/ }
  );
  assert.throws(
    () => validateMdoBody('<Choice id="lang" field="missing_token" />', meta),
    { message: /Unsupported attribute 'field' on <Choice \/> \(allowed: id\)/ }
  );
});

test("materializeDecisions — happy path progressively materializes locked decision while keeping open decision interactive", () => {
  const partial = materializeDecisions(SAMPLE_MDO);
  assert.deepEqual(partial.materializedIds, ["lang"]);
  assert.deepEqual(partial.remainingIds, ["db"]);
  assert.equal(partial.isFullyMaterialized, false);
  assert.match(
    partial.output,
    /For the implementation we use the \*\*C\+\+20\*\* programming language with CMake\./
  );
  assert.doesNotMatch(partial.output, /Python branch should be pruned/);
  assert.match(partial.output, /<Decision id="db" \/>/);

  // Materializing the final remaining decision turns the document into pure .md
  const full = materializeDecisions(partial.output, { decisionIds: ["db"] });
  assert.equal(full.isFullyMaterialized, true);
  assert.doesNotMatch(full.output, /^---\n/);
  assert.match(full.output, /Embedded SQLite mode active\./);
});

test("materializeDecisions — failure path 1: rejects invalid options type or empty decisionIds array", () => {
  // @ts-expect-error testing runtime check
  assert.throws(() => materializeDecisions(SAMPLE_MDO, "bad"), {
    name: "TypeError",
    message: /options must be a plain object/,
  });
  assert.throws(() => materializeDecisions(SAMPLE_MDO, { decisionIds: [] }), {
    name: "TypeError",
    message: /decisionIds must be a non-empty array/,
  });
});

test("materializeDecisions — failure path 2: rejects unknown decision ID or unselected decision in decisionIds", () => {
  assert.throws(
    () => materializeDecisions(SAMPLE_MDO, { decisionIds: ["nonexistent"] }),
    { message: /Cannot materialize unknown decision 'nonexistent'/ }
  );

  const unselectedDoc = SAMPLE_MDO.replace('selected: "sqlite"', "selected: null");
  assert.throws(
    () => materializeDecisions(unselectedDoc, { decisionIds: ["db"] }),
    { message: /Cannot materialize decision 'db' because no option is selected/ }
  );
});

test("compileToMarkdown — happy path compiles complete document with overrides and Decision Records appendix", () => {
  const md = compileToMarkdown(SAMPLE_MDO, { overrides: { db: "postgres" } });
  assert.match(md, /# C\+\+20 Architecture/);
  assert.match(
    md,
    /For the implementation we use the \*\*C\+\+20\*\* programming language with CMake\./
  );
  assert.doesNotMatch(md, /Embedded SQLite mode active\./);
  assert.match(md, /## Decision Records/);
  assert.match(md, /### Decision — Database: PostgreSQL/);

  const noAppendix = compileToMarkdown(SAMPLE_MDO, { appendDecisionRecords: false });
  assert.doesNotMatch(noAppendix, /## Decision Records/);
});

test("compileToMarkdown — failure path 1: fails fast when an open decision is unselected in strict mode", () => {
  const unselectedDoc = SAMPLE_MDO.replace('selected: "sqlite"', "selected: null");
  assert.throws(() => compileToMarkdown(unselectedDoc), {
    message: /decisions remain unselected: \[db\]/,
  });
});

test("compileToMarkdown — failure path 2: rejects invalid option types", () => {
  // @ts-expect-error testing runtime check
  assert.throws(() => compileToMarkdown(SAMPLE_MDO, null), {
    name: "TypeError",
    message: /options must be a plain object/,
  });
  assert.throws(
    // @ts-expect-error testing runtime check
    () => compileToMarkdown(SAMPLE_MDO, { requireAllSelected: "yes" }),
    {
      name: "TypeError",
      message: /requireAllSelected must be a boolean/,
    }
  );
  assert.throws(
    // @ts-expect-error testing runtime check
    () => compileToMarkdown(SAMPLE_MDO, { appendDecisionRecords: "no" }),
    {
      name: "TypeError",
      message: /options\.appendDecisionRecords must be a boolean/,
    }
  );
});

function runViewerScriptInVm(html) {
  const scriptBlocks = Array.from(html.matchAll(/<script>([\s\S]*?)<\/script>/g));
  assert.equal(scriptBlocks.length, 1);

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
        files: [],
        listeners: {},
        classList: makeClassList(id === "viewer-file-error" || id === "viewer-drop-overlay" ? ["hidden"] : []),
        addEventListener(type, fn) {
          this.listeners[type] = this.listeners[type] || [];
          this.listeners[type].push(fn);
        },
        getAttribute: () => null,
        querySelectorAll: () => [],
        getBoundingClientRect: () => ({ left: 0, right: 100, top: 0, bottom: 20 }),
      });
    }
    return elements.get(id);
  };

  const windowListeners = {};
  const documentObj = {
    title: "",
    getElementById: getEl,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
  };
  const windowObj = {
    innerWidth: 1024,
    innerHeight: 768,
    location: { search: "" },
    __MDO_MCP_APP_SDK__: {
      App: class MockViewerApp {
        async connect() {}
        getHostContext() { return null; }
        getHostCapabilities() { return {}; }
      },
      applyDocumentTheme() {},
      applyHostStyleVariables() {},
    },
    addEventListener(type, fn) {
      windowListeners[type] = windowListeners[type] || [];
      windowListeners[type].push(fn);
    },
  };
  const ctx = vm.createContext({
    document: documentObj,
    window: windowObj,
    URL,
    URLSearchParams,
    navigator: { clipboard: { writeText: async () => {} } },
    setTimeout,
    clearTimeout,
    console,
  });
  vm.runInContext(scriptBlocks[0][1], ctx);
  return { ctx, elements, getEl, windowListeners };
}

test("renderInteractiveHtml — happy path generates self-contained HTML artifact without runtime Tailwind CDN", () => {
  const html = renderInteractiveHtml(SAMPLE_MDO);
  assert.match(html, /<!DOCTYPE html>/);
  assert.doesNotMatch(html, /tailwindcss\.min\.js/);
  assert.match(html, />Preview</);
  assert.match(html, />\.md</);
  assert.match(html, /Compiled Markdown \+ Decision Records/);
  assert.match(html, /Compiler Test Document/);
  assert.match(html, /data-decision-trigger/);
  assert.match(html, /mdo-pill-open/);
  assert.match(html, /mdo-pill-locked[\s\S]*border:\s*1\.5px solid/);
  assert.doesNotMatch(html, /🔒/);
  assert.match(html, /aria-label="Locked"/);
  assert.match(html, /mdo-pill-conflict/);
  assert.match(html, /mdo-option-conflict/);
  assert.match(html, /resolveMdoSatState/);
  assert.match(html, /evaluateOptionCandidate/);
  assert.match(html, /canLockDecision/);
  assert.match(html, /formatConstraintExpr/);
  assert.doesNotMatch(html, /id="conflict-banner"/);
  assert.match(html, /id="menu-backdrop"/);
  assert.match(html, /id="decision-menu"/);
  assert.match(html, /id="option-hover-card"/);
  assert.match(html, /id="comments-panel"/);
  assert.match(html, /id="btn-toggle-comments"/);
  assert.match(html, /id="viewer-file-input"[^>]*accept="\.mdo,\.opt\.md"/);
  assert.match(html, /id="btn-open-file"/);
  assert.match(html, /id="viewer-drop-overlay"/);

  const webviewHtml = renderInteractiveHtml(SAMPLE_MDO, { vscodeWebview: true });
  assert.match(webviewHtml, /syncDocument/);
  assert.match(webviewHtml, /externalUpdate/);
  assert.match(webviewHtml, /id="btn-undo"/);
  assert.match(webviewHtml, /id="btn-redo"/);
  assert.match(webviewHtml, /id="btn-open-source"/);
  assert.doesNotMatch(webviewHtml, /id="btn-reset"/);
  assert.doesNotMatch(webviewHtml, /id="sidecar-file-pill"/);
  assert.doesNotMatch(webviewHtml, /\/api\/save/);
  assert.doesNotMatch(webviewHtml, /id="viewer-file-input"/);
  assert.doesNotMatch(webviewHtml, /id="btn-open-file"/);
  const wvScripts = Array.from(webviewHtml.matchAll(/<script>([\s\S]*?)<\/script>/g));
  assert.equal(wvScripts.length, 1);
  assert.doesNotThrow(() => new vm.Script(wvScripts[0][1]));

  const mcpHtml = renderInteractiveHtml(SAMPLE_MDO, {
    mcpAppMode: true,
    activeFile: "examples/telemetry-engine.mdo",
  });
  assert.doesNotMatch(mcpHtml, /<script src="\/preload\.js"><\/script>/);
  assert.doesNotMatch(mcpHtml, /id="sidecar-file-pill"/);
  assert.doesNotMatch(mcpHtml, /id="sidecar-file-menu"/);
  assert.match(mcpHtml, /id="maturity-count"/);
  assert.match(mcpHtml, /id="toggle-reactive"[^>]*role="switch"/);
  assert.match(mcpHtml, /id="btn-undo"/);
  assert.match(mcpHtml, /id="btn-redo"/);
  assert.doesNotMatch(mcpHtml, /id="btn-open-source"/);
  assert.doesNotMatch(mcpHtml, /id="btn-open-file"/);
  const mcpScripts = Array.from(mcpHtml.matchAll(/<script>([\s\S]*?)<\/script>/g));
  assert.equal(mcpScripts.length, 1);
  assert.doesNotThrow(() => new vm.Script(mcpScripts[0][1]));

  assert.throws(
    // @ts-expect-error testing runtime check for non-boolean mcpAppMode
    () => renderInteractiveHtml(SAMPLE_MDO, { mcpAppMode: "yes" }),
    {
      name: "TypeError",
      message: /options\.mcpAppMode must be a boolean/,
    }
  );
  assert.throws(
    () => renderInteractiveHtml(SAMPLE_MDO, { vscodeWebview: true, mcpAppMode: true }),
    {
      message: /options\.mcpAppMode cannot be combined with vscodeWebview/,
    }
  );

  const scriptBlocks = Array.from(html.matchAll(/<script>([\s\S]*?)<\/script>/g));
  assert.equal(scriptBlocks.length, 1);
  assert.doesNotThrow(() => new vm.Script(scriptBlocks[0][1]));
});

test("renderInteractiveHtml viewer file picker and drag-and-drop — happy path & failure paths", async () => {
  const html = renderInteractiveHtml(SAMPLE_MDO, { activeFile: "examples/telemetry-engine.mdo" });
  const { ctx, getEl, windowListeners } = runViewerScriptInVm(html);

  // Happy path: load a valid .opt.md file in client-side viewer
  const optTemplate = fs.readFileSync(path.resolve("examples/starter-template.opt.md"), "utf8");
  assert.equal(ctx.isSupportedViewerFileName("starter-template.opt.md"), true);
  assert.equal(ctx.isSupportedViewerFileName("telemetry-engine.mdo"), true);
  const loaded = ctx.applyLoadedViewerSource("starter-template.opt.md", optTemplate);
  assert.equal(loaded, true);
  assert.match(ctx.document.title, /API Gateway Rollout Template/);
  assert.equal(getEl("tab-btn-source").textContent, ".opt.md");
  assert.equal(getEl("source-ext-label").textContent, ".opt.md");
  assert.equal(getEl("btn-copy-source").textContent, "Copy .opt.md");
  assert.equal(getEl("viewer-file-error").classList.contains("hidden"), true);

  // Failure path 1: reject unsupported plain .md or legacy .doc.mdx filenames
  assert.equal(ctx.isSupportedViewerFileName("README.md"), false);
  assert.equal(ctx.isSupportedViewerFileName("legacy.doc.mdx"), false);
  assert.equal(ctx.applyLoadedViewerSource("README.md", "# Plain markdown"), false);
  assert.equal(getEl("viewer-file-error").classList.contains("hidden"), false);
  assert.match(getEl("viewer-file-error-text").textContent, /Expected a \.mdo or \.opt\.md/);

  // Failure path 2: reject malformed .mdo frontmatter and drag-drop of unsupported extension
  assert.equal(ctx.applyLoadedViewerSource("broken.mdo", "not frontmatter"), false);
  assert.match(getEl("viewer-file-error-text").textContent, /YAML frontmatter fence/);

  const dropHandler = windowListeners.drop[0];
  assert.ok(typeof dropHandler === "function");
  dropHandler({
    preventDefault: () => {},
    dataTransfer: {
      types: ["Files"],
      files: [{ name: "notes.txt", text: async () => "plain text" }],
    },
  });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(getEl("viewer-file-error").classList.contains("hidden"), false);
  assert.match(getEl("viewer-file-error-text").textContent, /Unsupported file 'notes\.txt'/);
});

test("renderInteractiveHtml — failure path 1 & 2: rejects invalid options and malformed mdo input", () => {
  // @ts-expect-error testing runtime check
  assert.throws(() => renderInteractiveHtml(SAMPLE_MDO, 123), {
    name: "TypeError",
    message: /options must be a plain object/,
  });
  // @ts-expect-error testing runtime check
  assert.throws(() => renderInteractiveHtml(SAMPLE_MDO, { bogusOpt: true }), {
    name: "TypeError",
    message: /Unknown option 'bogusOpt'/,
  });
  assert.throws(() => renderInteractiveHtml("not valid mdo"), {
    message: /must start with a '---' YAML frontmatter fence/,
  });
});

test("html-styles & native Markdown preview layout — happy path & failure paths", () => {
  // Happy path: native docked panel, full-bleed Markdown preview typography, and custom preview config
  const html = renderInteractiveHtml(SAMPLE_MDO, {
    vscodeWebview: true,
    activeFile: "examples/doc.mdo",
    markdownPreviewConfig: {
      fontFamily: "Georgia",
      fontSize: 16,
      lineHeight: 1.75,
    },
  });
  assert.match(html, /id="mdo-top-panel"/);
  assert.match(html, /id="mdo-document-shell"/);
  assert.doesNotMatch(html, /max-w-4xl/);
  assert.match(html, /padding:\s*1em 26px 32px 26px/);
  assert.match(html, /font-size:\s*2em/);
  assert.match(html, /font-size:\s*1\.5em/);
  assert.match(html, /--markdown-font-family:\s*Georgia;/);
  assert.match(html, /--markdown-font-size:\s*16px;/);
  assert.match(html, /--markdown-line-height:\s*1\.75;/);
  assert.match(html, /\.mdo-when-branch-panel\s*\{\s*padding:\s*8px 0 2px 0;/);
  assert.doesNotMatch(html, /\.mdo-when-branch-caption/);
  // #45 / #46: Unified Amber-Dot + Left-Accent Soft Chips with C1 Neutral Hover + Steady Amber & flush alignment
  assert.match(html, /mdo-when-group\s*\{[^}]*margin:\s*12px 0 12px -12px;[^}]*padding:\s*6px 12px 6px 10px;[^}]*border-left:\s*2px solid color-mix\(in srgb,\s*var\(--warning\)\s*75%,\s*transparent\);[^}]*border-radius:\s*0 6px 6px 0;[^}]*background:\s*linear-gradient\(90deg,\s*color-mix\(in srgb,\s*var\(--warning\)\s*6%,\s*transparent\),\s*transparent 65%\);/);
  assert.match(html, /mdo-when-group\.mdo-when-group-preview\s*\{[^}]*border-left-color:\s*color-mix\(in srgb,\s*var\(--foreground\)\s*45%,\s*transparent\);[^}]*background:\s*linear-gradient\(90deg,\s*color-mix\(in srgb,\s*var\(--foreground\)\s*5%,\s*transparent\),\s*transparent 65%\);/);
  // #56: Flush contiguous strip (0px gap) for <mdo-when-group> option buttons
  assert.match(html, /\.mdo-when-group-tabs\s*\{[^}]*display:\s*inline-flex;[^}]*align-items:\s*center;[^}]*gap:\s*0;[^}]*border-radius:\s*6px;[^}]*overflow:\s*hidden;[^}]*background:\s*color-mix\(in srgb,\s*var\(--foreground\)\s*7%,\s*transparent\);/);
  assert.match(html, /\.mdo-when-branch-btn\s*\{[^}]*border-radius:\s*0;[^}]*border:\s*none;[^}]*background:\s*transparent;[^}]*cursor:\s*default;/);
  assert.doesNotMatch(html, /\.mdo-when-branch-btn-active/);
  assert.match(html, /:where\(\.mdo-when-group-single\)\s+\.mdo-when-branch-btn\s*\{[^}]*border-radius:\s*6px;[^}]*background:\s*color-mix\(in srgb,\s*var\(--foreground\)\s*7%,\s*transparent\);/);
  assert.match(html, /\.mdo-when-group-compound\s+\.mdo-when-group-tabs\s*\{[^}]*gap:\s*5px;[^}]*border-radius:\s*0;[^}]*overflow:\s*visible;[^}]*background:\s*transparent;/);
  assert.match(html, /\.mdo-when-branch-btn:hover,\s*\.mdo-when-branch-btn\.mdo-when-branch-btn-preview\s*\{[^}]*background:\s*color-mix\(in srgb,\s*var\(--foreground\)\s*18%,\s*transparent\);[^}]*color:\s*var\(--foreground\);/);
  // #68: Negated <When> branch buttons & formula atoms use neutral muted foreground + line-through (no --warning tint)
  assert.match(html, /\.mdo-when-branch-btn\.mdo-when-branch-btn-neg\s*\{[^}]*text-decoration:\s*line-through;[^}]*color:\s*var\(--vscode-descriptionForeground,\s*var\(--muted-foreground\)\);/);
  assert.match(html, /\.mdo-when-branch-btn\.mdo-when-branch-btn-neg:hover,\s*\.mdo-when-branch-btn\.mdo-when-branch-btn-neg\.mdo-when-branch-btn-preview\s*\{[^}]*color:\s*var\(--vscode-foreground,\s*var\(--foreground\)\);/);
  assert.match(html, /\.mdo-formula-atom-neg\s*\{[^}]*border-color:\s*var\(--vscode-widget-border,\s*var\(--mdo-border\)\);/);
  assert.match(html, /\.mdo-formula-atom-neg \.mdo-formula-val\s*\{[^}]*text-decoration:\s*line-through;[^}]*color:\s*var\(--vscode-descriptionForeground,\s*var\(--muted-foreground\)\);/);
  assert.doesNotMatch(html, /\.mdo-when-branch-btn-neg\s*\{[^}]*--warning/);
  assert.doesNotMatch(html, /\.mdo-formula-atom-neg(?:\s+\.mdo-formula-val)?\s*\{[^}]*--warning/);
  // #71: Scrollable option-popover rows keep full height (flex-shrink: 0) instead of crushing vertically
  assert.match(
    html,
    /\.mdo-option-row\s*\{[^}]*flex-shrink:\s*0;/
  );
  assert.match(html, /\.mdo-when-inline-group-preview\s*\{[^}]*background:\s*color-mix\(in srgb,\s*var\(--foreground\)\s*15%,\s*transparent\);[^}]*color:\s*var\(--foreground\);/);
  assert.match(html, /\.mdo-when-preview-spotlight\s*\{[^}]*background:\s*color-mix\(in srgb,\s*var\(--foreground\)\s*15%,\s*transparent\);[^}]*color:\s*var\(--foreground\);/);
  assert.match(html, /\.mdo-decision-pill\.mdo-pill-undecided\.mdo-decision-hover-target,\s*\.mdo-decision-pill\.mdo-decision-hover-preview\s*\{[^}]*background:\s*color-mix\(in srgb,\s*var\(--warning\)\s*38%,\s*transparent\);[^}]*box-shadow:\s*0 0 0 1px color-mix\(in srgb,\s*var\(--warning\)\s*75%,\s*transparent\);/);

  // Borderless soft chips with Vibrant (~36%) tint tier and normal foreground text color (#40, #44)
  assert.match(html, /\.mdo-decision-pill\s*\{[^}]*border:\s*1px solid transparent;[^}]*border-radius:\s*5px;[^}]*font-weight:\s*500;[^}]*color:\s*var\(--foreground\);/);
  assert.match(html, /\.mdo-pill-open\s*\{[^}]*background:\s*color-mix\(in srgb,\s*var\(--success\)\s*36%,\s*transparent\);[^}]*color:\s*var\(--foreground\);[^}]*box-shadow:\s*inset 0 1px 0 rgba\(255,\s*255,\s*255,\s*0\.08\);/);
  assert.doesNotMatch(html, /--implied\b|--chart-2\b|#14b8a6|#0d9488/i);
  assert.match(html, /\.mdo-pill-implied\s*\{[^}]*background:\s*color-mix\(in srgb,\s*var\(--success\)\s*36%,\s*transparent\);[^}]*color:\s*var\(--foreground\);[^}]*box-shadow:\s*inset 0 1px 0 rgba\(255,\s*255,\s*255,\s*0\.08\);/);
  assert.match(html, /\.mdo-pill-undecided\s*\{[^}]*background:\s*color-mix\(in srgb,\s*var\(--warning\)\s*36%,\s*transparent\);[^}]*color:\s*var\(--foreground\);[^}]*box-shadow:\s*inset 0 1px 0 rgba\(255,\s*255,\s*255,\s*0\.08\);/);
  assert.match(html, /\.mdo-pill-locked\s*\{[^}]*background:\s*color-mix\(in srgb,\s*var\(--foreground\)\s*18%,\s*transparent\);[^}]*color:\s*var\(--foreground\);[^}]*box-shadow:\s*inset 0 1px 0 rgba\(255,\s*255,\s*255,\s*0\.06\);/);
  assert.match(html, /\.mdo-pill-conflict\s*\{[^}]*background:\s*color-mix\(in srgb,\s*var\(--error\)\s*38%,\s*transparent\);[^}]*color:\s*var\(--foreground\);[^}]*box-shadow:\s*inset 0 1px 0 rgba\(255,\s*255,\s*255,\s*0\.08\);/);
  assert.match(html, /\.mdo-pill-boolean-false,\s*\.mdo-pill-implied\.mdo-boolean-false\s*\{[^}]*background:\s*color-mix\(in srgb,\s*var\(--foreground\)\s*5%,\s*transparent\);[^}]*color:\s*var\(--muted-foreground\);[^}]*text-decoration:\s*line-through;/);
  assert.match(html, /\.mdo-implied-icon\s*\{[^}]*color:\s*var\(--success\);/);
  assert.match(html, /\.mdo-boolean-false \.mdo-implied-icon\s*\{[^}]*color:\s*var\(--muted-foreground\);/);
  assert.match(html, /\.mdo-option-implied\s*\{[^}]*background:\s*color-mix\(in srgb,\s*var\(--success\)\s*16%,\s*var\(--card\)\);/);
  assert.match(html, /\.mdo-conflict-icon\s*\{[^}]*color:\s*var\(--error\);/);
  assert.match(html, /\.mdo-decision-pill \.mdo-lock-icon\s*\{[^}]*opacity:\s*0\.65;/);
  assert.match(
    html,
    /\.mdo-decision-pill:hover,\s*\.mdo-decision-pill:focus-visible,\s*\.mdo-decision-pill\.mdo-decision-hover-target,\s*\.mdo-numeric-pill:has\(\.mdo-decision-hover-target\)\s*\{[^}]*position:\s*relative;[^}]*z-index:\s*2;[^}]*outline:\s*none;[^}]*box-shadow:\s*0 0 0 1px var\(--primary\);/
  );
  assert.match(
    html,
    /\.mdo-when-inline-group-trigger\.mdo-decision-hover-target\s*\{[^}]*position:\s*relative;[^}]*z-index:\s*10;/
  );
  // #49: inner decorative spans ignore pointer events and active menu trigger keeps z-index: 45 above #menu-backdrop on hover
  assert.match(
    html,
    /\.mdo-when-inline-group-icon,\s*\.mdo-when-inline-group-count\s*\{[^}]*pointer-events:\s*none;/
  );
  const inlineHoverIdx = html.indexOf(".mdo-when-inline-group-trigger.mdo-decision-hover-target");
  const activeTriggerHoverMatch = html.match(
    /\.mdo-pill-active-trigger,\s*\.mdo-pill-active-trigger:hover,\s*\.mdo-pill-active-trigger:focus-visible,\s*\.mdo-pill-active-trigger\.mdo-decision-hover-target\s*\{[^}]*position:\s*relative;[^}]*z-index:\s*45;/
  );
  assert.ok(activeTriggerHoverMatch && typeof activeTriggerHoverMatch.index === "number");
  assert.ok(activeTriggerHoverMatch.index > inlineHoverIdx);

  const normalized = validateMarkdownPreviewConfig({ fontSize: 14 });
  assert.deepEqual(normalized, { fontFamily: null, fontSize: 14, lineHeight: null });

  // Failure path 1: non-object markdownPreviewConfig, unknown keys, or empty/non-string fontFamily
  assert.throws(
    // @ts-expect-error testing runtime check
    () => renderInteractiveHtml(SAMPLE_MDO, { markdownPreviewConfig: "bad" }),
    {
      name: "TypeError",
      message: /markdownPreviewConfig must be a plain object/,
    }
  );
  assert.throws(
    // @ts-expect-error testing runtime check
    () => validateMarkdownPreviewConfig({ bogusProp: true }),
    {
      name: "TypeError",
      message: /Unknown markdownPreviewConfig key 'bogusProp'/,
    }
  );
  assert.throws(
    () => validateMarkdownPreviewConfig({ fontFamily: "   " }),
    {
      name: "TypeError",
      message: /fontFamily must be a non-empty string/,
    }
  );

  // Failure path 2: non-positive/NaN fontSize or lineHeight and invalid renderViewerStylesheet options
  assert.throws(
    () => validateMarkdownPreviewConfig({ fontSize: 0 }),
    {
      name: "TypeError",
      message: /fontSize must be a positive finite number/,
    }
  );
  assert.throws(
    () => validateMarkdownPreviewConfig({ lineHeight: Number.NaN }),
    {
      name: "TypeError",
      message: /lineHeight must be a positive finite number/,
    }
  );
  assert.throws(
    // @ts-expect-error testing runtime check
    () => renderViewerStylesheet({ vscodeWebview: "yes" }),
    {
      name: "TypeError",
      message: /requires a boolean vscodeWebview/,
    }
  );
});

test("runCli — happy path validates .mdo, .opt.md, directory discovery, and renders HTML", () => {
  const mdoPath = path.resolve("examples/telemetry-engine.mdo");
  const optPath = path.resolve("examples/starter-template.opt.md");

  /** @type {string[]} */
  const mdoLogs = [];
  const mdoRes = runCli(["validate", mdoPath], { stdout: (m) => mdoLogs.push(m) });
  assert.equal(mdoRes.command, "validate");
  assert.match(mdoLogs[0], /VALID: 'Edge Telemetry & Anomaly Engine'/);

  /** @type {string[]} */
  const optLogs = [];
  const optRes = runCli(["validate", optPath], { stdout: (m) => optLogs.push(m) });
  assert.equal(optRes.command, "validate");
  assert.match(optLogs[0], /VALID: 'API Gateway Rollout Template'/);

  /** @type {string[]} */
  const dirLogs = [];
  const dirRes = runCli(["validate", path.resolve("examples")], { stdout: (m) => dirLogs.push(m) });
  assert.equal(dirRes.command, "validate");
  assert.equal(dirRes.summary, "VALIDATED 9 documents");
  assert.ok(dirLogs.some((l) => l.includes("architecture-brief.mdo")));
  assert.ok(dirLogs.some((l) => l.includes("italy-trip.mdo")));
  assert.ok(dirLogs.some((l) => l.includes("morning-routine.mdo")));
  assert.ok(dirLogs.some((l) => l.includes("omelette-recipe.mdo")));
  assert.ok(dirLogs.some((l) => l.includes("pcb-sensor-node.mdo")));
  assert.ok(dirLogs.some((l) => l.includes("radio-show.mdo")));
  assert.ok(dirLogs.some((l) => l.includes("release-pipeline.mdo")));
  assert.ok(dirLogs.some((l) => l.includes("telemetry-engine.mdo")));
  assert.ok(dirLogs.some((l) => l.includes("starter-template.opt.md")));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mdo-cli-test-"));
  try {
    const outHtml = path.join(tmpDir, "out.html");
    const renderRes = runCli(["render-html", optPath, outHtml], {
      stdout: () => {},
    });
    assert.equal(renderRes.command, "render-html");
    assert.equal(fs.existsSync(outHtml), true);
    assert.match(fs.readFileSync(outHtml, "utf8"), /Copy \.opt\.md/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("runCli — failure path 1 & 2: rejects missing args, unknown commands, unsupported extensions, missing files, and empty dirs", () => {
  assert.throws(() => runCli([]), {
    message: /Usage: mdo-cli/,
  });
  assert.throws(
    () => runCli(["unknown-cmd", "examples/telemetry-engine.mdo"]),
    { message: /Unknown CLI command 'unknown-cmd'/ }
  );
  assert.throws(() => runCli(["validate", "README.md"]), {
    message: /Unsupported document file extension/,
  });
  assert.throws(() => runCli(["validate", "examples/telemetry-engine.doc.mdx"]), {
    message: /Unsupported document file extension/,
  });
  assert.throws(() => runCli(["validate", "examples/does-not-exist.mdo"]), {
    message: /Input document file does not exist/,
  });

  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), "mdo-cli-empty-"));
  try {
    assert.throws(() => runCli(["validate", emptyDir]), {
      message: /No \.mdo or \.opt\.md documents found/,
    });
  } finally {
    fs.rmSync(emptyDir, { recursive: true, force: true });
  }
});

test("parseMdoAst — happy path returns mdast tree, file.data SAT graph, and exact source offsets", () => {
  const result = parseMdoAst(SAMPLE_MDO);
  assert.equal(result.tree.type, "root");
  assert.equal(result.file.data.mdoConstraintGraph, result.constraintGraph);
  assert.equal(result.file.data.mdoMetadata, result.metadata);
  assert.equal(result.frontmatterOffsets.eol, "\n");
  assert.equal(
    SAMPLE_MDO.slice(
      result.frontmatterOffsets.decisions.lang.selected.startOffset,
      result.frontmatterOffsets.decisions.lang.selected.endOffset
    ),
    '"cpp"'
  );

  /** @type {Array<{ type: string, id?: string, decision?: string, position?: { start?: { offset?: number }, end?: { offset?: number } } }>} */
  const astNodes = [];
  visit(result.tree, (node) => {
    if (node.type === "decision" || node.type === "choice" || node.type === "when") {
      astNodes.push(/** @type {typeof astNodes[number]} */ (node));
    }
  });

  const decNode = astNodes.find((n) => n.type === "decision" && n.id === "lang");
  const whenNode = astNodes.find((n) => n.type === "when" && n.expression === "lang == cpp");
  assert.ok(decNode?.position?.start?.offset !== undefined);
  assert.ok(decNode?.position?.end?.offset !== undefined);
  assert.equal(
    SAMPLE_MDO.slice(decNode.position.start.offset, decNode.position.end.offset),
    '<Decision id="lang" />'
  );
  assert.ok(whenNode?.position?.start?.offset !== undefined);
  assert.ok(whenNode?.position?.end?.offset !== undefined);
  assert.ok(
    SAMPLE_MDO.slice(whenNode.position.start.offset, whenNode.position.end.offset).startsWith(
      '<When expr="lang == cpp">'
    )
  );
});

test("parseMdoAst — failure path 1 & 2: rejects invalid inputs, unknown options, and bad AST references", () => {
  assert.throws(() => parseMdoAst(""), {
    name: "TypeError",
    message: /parseMdoAst requires a non-empty rawSource string/,
  });
  // @ts-expect-error testing invalid runtime input
  assert.throws(() => parseMdoAst(null), {
    name: "TypeError",
    message: /parseMdoAst requires a non-empty rawSource string/,
  });
  // @ts-expect-error testing unknown option key validation
  assert.throws(() => parseMdoAst(SAMPLE_MDO, { unsupportedFlag: true }), {
    name: "TypeError",
  });

  const badRefSource = SAMPLE_MDO.replace(
    '<When expr="db == sqlite">',
    '<When expr="nonexistent == sqlite">'
  );
  assert.throws(() => parseMdoAst(badRefSource), {
    message: /nonexistent/,
  });
});

test("renderInteractiveHtml vscodeWebview VM — preserves YAML comments and emits incremental syncDocument edits", () => {
  const commentedSource = `---
title: "VM Persistence Document"
version: "0.1.0"
# Top YAML comment must stay untouched
decisions:
  # Nested YAML comment must stay untouched
  lang:
    label: "Programming Language"
    category: "Core"
    status: "open"
    selected: "cpp" # inline comment preserved
    options:
      python:
        label: "Python 3.12"
        pros: ["Fast iteration"]
        cons: ["Slower execution"]
      cpp:
        label: "C++20"
        pros: ["Deterministic latency"]
        cons: ["Longer builds"]
---

# Decision Demo

Choose <Decision id="lang" />.
`;

  const html = renderInteractiveHtml(commentedSource, { vscodeWebview: true });
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch);

  /** @type {Array<{ type: string, content?: string, baseSource?: string, edits?: Array<{ startOffset: number, endOffset: number, newText: string }> }>} */
  const postedMessages = [];
  /** @type {Record<string, Array<(event: unknown) => void>>} */
  const documentListeners = {};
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

  const ctx = vm.createContext({
    URLSearchParams,
    acquireVsCodeApi: () => ({
      postMessage(msg) {
        postedMessages.push(msg);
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
      addEventListener() {},
    },
  });

  vm.runInContext(scriptMatch[1], ctx);

  // Trigger option pick via click listener
  const pickTarget = {
    getAttribute(attr) {
      if (attr === "data-pick-decision") return "lang";
      if (attr === "data-pick-option") return "python";
      return null;
    },
  };
  for (const handler of documentListeners.click || []) {
    handler({
      target: {
        closest(selector) {
          if (selector === "[data-pick-option]") return pickTarget;
          return null;
        },
      },
    });
  }

  // Trigger comment submit via form submit listener
  getEl("comment-target").value = "lang";
  getEl("comment-input").value = "Verified python tradeoff";
  for (const handler of getEl("comment-form").listeners.submit || []) {
    handler({ preventDefault() {} });
  }

  assert.equal(postedMessages.length, 2);
  const firstSync = postedMessages[0];
  const secondSync = postedMessages[1];
  assert.equal(firstSync.type, "syncDocument");
  assert.equal(firstSync.baseSource, commentedSource);
  assert.ok(Array.isArray(firstSync.edits) && firstSync.edits.length > 0);
  assert.match(firstSync.content, /selected: python # inline comment preserved/);
  assert.match(firstSync.content, /# Top YAML comment must stay untouched/);
  assert.match(firstSync.content, /# Nested YAML comment must stay untouched/);

  assert.equal(secondSync.type, "syncDocument");
  assert.equal(secondSync.baseSource, firstSync.content);
  assert.ok(Array.isArray(secondSync.edits) && secondSync.edits.length > 0);
  assert.match(secondSync.content, /Verified python tradeoff/);
  assert.match(secondSync.content, /# Top YAML comment must stay untouched/);
  assert.match(secondSync.content, /selected: python # inline comment preserved/);

  // Verify Ctrl+Z / Ctrl+Y / Cmd+Shift+Z and toolbar Undo/Redo forwarding while keeping <input> native undo untouched
  let undoPrevented = false;
  for (const handler of documentListeners.keydown || []) {
    handler({
      key: "z",
      ctrlKey: true,
      metaKey: false,
      shiftKey: false,
      altKey: false,
      target: { closest: () => null },
      preventDefault() {
        undoPrevented = true;
      },
    });
  }
  assert.equal(undoPrevented, true);
  assert.equal(postedMessages[2].type, "undo");

  let inputPrevented = false;
  for (const handler of documentListeners.keydown || []) {
    handler({
      key: "z",
      ctrlKey: true,
      metaKey: false,
      shiftKey: false,
      altKey: false,
      target: { closest: (sel) => (sel.includes("input") ? {} : null) },
      preventDefault() {
        inputPrevented = true;
      },
    });
  }
  assert.equal(inputPrevented, false);
  assert.equal(postedMessages.length, 3);

  let redoPrevented = false;
  for (const handler of documentListeners.keydown || []) {
    handler({
      key: "Z",
      ctrlKey: false,
      metaKey: true,
      shiftKey: true,
      altKey: false,
      target: { closest: () => null },
      preventDefault() {
        redoPrevented = true;
      },
    });
  }
  assert.equal(redoPrevented, true);
  assert.equal(postedMessages[3].type, "redo");

  for (const handler of documentListeners.click || []) {
    handler({
      target: {
        closest(selector) {
          if (selector === "button") return { id: "btn-undo", getAttribute: () => null };
          return null;
        },
      },
    });
  }
  assert.equal(postedMessages[4].type, "undo");
});

test("renderInteractiveHtml contingent <When> branch peek VM — clicking branch chip expands and collapses panel", () => {
  const contingentDoc = `---
title: "Contingent Peek VM"
version: "0.1.0"
decisions:
  proto:
    label: "Protocol"
    status: "open"
    selected: null
    options:
      grpc:
        label: "gRPC"
        pros: ["Typed"]
        cons: ["Build"]
      http:
        label: "HTTP"
        pros: ["Simple"]
        cons: ["Verbose"]
---

Choose <Decision id="proto" />.

<When expr="proto == grpc">
gRPC details.
</When>

<When expr="proto == http">
HTTP details.
</When>
`;
  const html = renderInteractiveHtml(contingentDoc);
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch);

  /** @type {Record<string, Array<(event: unknown) => void>>} */
  const documentListeners = {};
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

  const makeMockNode = (attrs, initialClasses = []) => {
    const attrMap = { ...attrs };
    return {
      classList: makeClassList(initialClasses),
      getAttribute: (k) => (Object.prototype.hasOwnProperty.call(attrMap, k) ? attrMap[k] : null),
      setAttribute: (k, v) => {
        attrMap[k] = String(v);
      },
    };
  };

  const branchBtn0 = makeMockNode({ "data-when-group": "when-group-0", "data-when-branch": "when-group-0:0" });
  const branchBtn1 = makeMockNode({ "data-when-group": "when-group-0", "data-when-branch": "when-group-0:1" });
  const branchPanel0 = makeMockNode(
    { "data-when-group-panel": "when-group-0", "data-when-branch-panel": "when-group-0:0" },
    ["hidden"]
  );
  const branchPanel1 = makeMockNode(
    { "data-when-group-panel": "when-group-0", "data-when-branch-panel": "when-group-0:1" },
    ["hidden"]
  );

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
        classList: makeClassList([]),
        addEventListener(type, fn) {
          this.listeners[type] = this.listeners[type] || [];
          this.listeners[type].push(fn);
        },
        focus() {},
        getAttribute: () => null,
        querySelectorAll(sel) {
          if (id === "pane-interactive") {
            if (sel === "[data-when-branch]") return [branchBtn0, branchBtn1];
            if (sel === "[data-when-branch-panel]") return [branchPanel0, branchPanel1];
          }
          return [];
        },
        getBoundingClientRect: () => ({ left: 0, right: 100, top: 0, bottom: 20 }),
      });
    }
    return elements.get(id);
  };

  const ctx = vm.createContext({
    URLSearchParams,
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
      addEventListener() {},
    },
  });

  vm.runInContext(scriptMatch[1], ctx);

  // Initially collapsed
  assert.equal(branchPanel0.classList.contains("hidden"), true);
  assert.equal(branchPanel1.classList.contains("hidden"), true);

  // Clicking branch 0 does NOT expand or pin it (issue #58: non-clickable, never green)
  for (const handler of documentListeners.click || []) {
    handler({
      target: {
        closest(selector) {
          return selector === "[data-when-branch]" ? branchBtn0 : null;
        },
      },
    });
  }
  assert.equal(branchPanel0.classList.contains("hidden"), true);
  assert.equal(branchPanel1.classList.contains("hidden"), true);
  assert.equal(branchBtn0.classList.contains("mdo-when-branch-btn-active"), false);
  assert.equal(branchBtn0.getAttribute("aria-expanded"), "false");

  const dispatchMouse = (type, btn, relatedBtn = null) => {
    const matchBtn = (targetBtn, selector) =>
      targetBtn && selector.includes(".mdo-when-branch-btn") ? targetBtn : null;
    for (const handler of documentListeners[type] || []) {
      handler({
        target: { closest: (selector) => matchBtn(btn, selector) },
        relatedTarget: relatedBtn
          ? { closest: (selector) => matchBtn(relatedBtn, selector) }
          : null,
      });
    }
  };

  // Hover branch 0 -> temporarily previews panel 0 with preview classes (never active/green)
  dispatchMouse("mouseover", branchBtn0);
  assert.equal(branchPanel0.classList.contains("hidden"), false);
  assert.equal(branchPanel0.classList.contains("mdo-when-branch-panel-preview"), true);
  assert.equal(branchPanel1.classList.contains("hidden"), true);
  assert.equal(branchBtn0.classList.contains("mdo-when-branch-btn-preview"), true);
  assert.equal(branchBtn0.classList.contains("mdo-when-branch-btn-active"), false);
  assert.equal(branchBtn0.getAttribute("aria-expanded"), "true");

  // Move directly from branch 0 to branch 1 -> switches preview to panel 1
  dispatchMouse("mouseout", branchBtn0, branchBtn1);
  assert.equal(branchPanel0.classList.contains("hidden"), true);
  assert.equal(branchPanel0.classList.contains("mdo-when-branch-panel-preview"), false);
  assert.equal(branchPanel1.classList.contains("hidden"), false);
  assert.equal(branchPanel1.classList.contains("mdo-when-branch-panel-preview"), true);
  assert.equal(branchBtn1.classList.contains("mdo-when-branch-btn-preview"), true);
  assert.equal(branchBtn1.classList.contains("mdo-when-branch-btn-active"), false);

  // Mouse leave branch 1 -> hides preview
  dispatchMouse("mouseout", branchBtn1, null);
  assert.equal(branchPanel1.classList.contains("hidden"), true);
  assert.equal(branchPanel1.classList.contains("mdo-when-branch-panel-preview"), false);
  assert.equal(branchBtn1.classList.contains("mdo-when-branch-btn-preview"), false);
  assert.equal(branchBtn1.getAttribute("aria-expanded"), "false");
});

test("renderInteractiveHtml When branch/condition chip VM — previews branch content on click without mutating decision selection, and styles inline variants consistently", () => {
  const doc = `---
title: "When Chip Select VM"
version: "0.1.0"
decisions:
  fat:
    label: "Cooking Fat"
    status: "open"
    selected: null
    options:
      butter:
        label: "Unsalted Butter (1 tbsp)"
      olive_oil:
        label: "Extra-Virgin Olive Oil (1 tbsp)"
  toast_side:
    label: "Toast"
    type: boolean
    status: "open"
    selected: null
    options:
      true:
        summary: "Include buttered sourdough toast"
      false:
        summary: "No toast"
  locked_choice:
    label: "Locked Choice"
    status: "locked"
    selected: a
    options:
      a:
        label: "Option A"
      b:
        label: "Option B"
constraints:
  - "!(fat == olive_oil && toast_side == true)"
---

Fat: <Decision id="fat" />
Toast: <Decision id="toast_side" />

<When expr="fat == butter">
Use butter.
</When>

<When expr="fat == olive_oil">
Use olive oil.
</When>

<When expr="toast_side == true">
Toast sourdough.
</When>

<When expr="locked_choice == b">
Locked branch.
</When>
`;
  const html = renderInteractiveHtml(doc, { vscodeWebview: true });
  // #45 / #46: inline variant trigger uses rounded soft pill with 6px amber dot, matched font & 1px solid transparent A11Y border
  assert.match(html, /\.mdo-when-inline-group-trigger\s*\{[^}]*border-radius:\s*999px;[^}]*border:\s*1px solid transparent;[^}]*background:\s*color-mix\(in srgb,\s*var\(--foreground\)\s*8%,\s*transparent\);[^}]*font-family:\s*inherit;[^}]*font-size:\s*12\.5px;/);
  assert.match(html, /\.mdo-when-inline-group-trigger\.mdo-when-inline-group-code\s*\{[^}]*font-family:\s*var\(--monaco-monospace-font/);
  assert.match(html, /\.mdo-when-inline-group-count\s*\{[^}]*font-size:\s*inherit;/);
  assert.match(html, /\.mdo-when-amber-dot,\s*\.mdo-when-inline-group-icon\s*\{[^}]*width:\s*6px;[^}]*height:\s*6px;[^}]*border-radius:\s*999px;[^}]*background:\s*var\(--warning\);/);
  // #26 / #45: standalone conditional section has amber dot + WHEN micro-label and no chevron
  assert.match(html, /<span class="mdo-when-group-title"[^>]*><span class="mdo-when-amber-dot" aria-hidden="true"><\/span>WHEN<\/span>/);
  assert.doesNotMatch(html, /◇/);
  assert.doesNotMatch(html, /mdo-when-single-toggle/);

  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch);

  /** @type {Record<string, Array<(event: unknown) => void>>} */
  const documentListeners = {};
  const elements = new Map();
  const makeClassList = (initial = []) => {
    const set = new Set(initial);
    return {
      add: (...names) => names.forEach((n) => set.add(n)),
      remove: (...names) => names.forEach((n) => set.delete(n)),
      toggle: (name, force) => {
        if (force === undefined) {
          if (set.has(name)) { set.delete(name); return false; }
          set.add(name); return true;
        }
        if (force) set.add(name);
        else set.delete(name);
        return Boolean(force);
      },
      contains: (name) => set.has(name),
    };
  };
  const makeMockNode = (attrs, initialClasses = []) => {
    const attrMap = { ...attrs };
    return {
      classList: makeClassList(initialClasses),
      getAttribute: (k) => (Object.prototype.hasOwnProperty.call(attrMap, k) ? attrMap[k] : null),
      setAttribute: (k, v) => { attrMap[k] = String(v); },
    };
  };

  const fatButterBtn = makeMockNode({
    "data-decision-id": "fat",
    "data-option-id": "butter",
    "data-when-group": "when-group-0",
    "data-when-branch": "when-group-0:0",
  }, ["mdo-when-branch-btn"]);
  const fatOliveBtn = makeMockNode({
    "data-decision-id": "fat",
    "data-option-id": "olive_oil",
    "data-when-group": "when-group-0",
    "data-when-branch": "when-group-0:1",
  }, ["mdo-when-branch-btn"]);
  const toastBtn = makeMockNode({
    "data-decision-id": "toast_side",
    "data-option-id": "true",
    "data-when-group": "when-group-1",
    "data-when-branch": "when-group-1:0",
  }, ["mdo-when-branch-btn"]);
  const lockedBtn = makeMockNode({
    "data-decision-id": "locked_choice",
    "data-option-id": "b",
    "data-when-group": "when-group-2",
    "data-when-branch": "when-group-2:0",
  }, ["mdo-when-branch-btn"]);

  const fatButterPanel = makeMockNode({
    "data-when-group-panel": "when-group-0",
    "data-when-branch-panel": "when-group-0:0",
  }, ["mdo-when-branch-panel", "hidden"]);
  const fatOlivePanel = makeMockNode({
    "data-when-group-panel": "when-group-0",
    "data-when-branch-panel": "when-group-0:1",
  }, ["mdo-when-branch-panel", "hidden"]);
  const toastPanel = makeMockNode({
    "data-when-group-panel": "when-group-1",
    "data-when-branch-panel": "when-group-1:0",
  }, ["mdo-when-branch-panel", "hidden"]);
  const lockedPanel = makeMockNode({
    "data-when-group-panel": "when-group-2",
    "data-when-branch-panel": "when-group-2:0",
  }, ["mdo-when-branch-panel", "hidden"]);

  const allWhenBtns = [fatButterBtn, fatOliveBtn, toastBtn, lockedBtn];
  const allWhenPanels = [fatButterPanel, fatOlivePanel, toastPanel, lockedPanel];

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
        classList: makeClassList([]),
        addEventListener(type, fn) {
          this.listeners[type] = this.listeners[type] || [];
          this.listeners[type].push(fn);
        },
        focus() {},
        getAttribute: () => null,
        querySelectorAll: (sel) => {
          if (id === "pane-interactive") {
            if (sel === "[data-when-branch]") return allWhenBtns;
            if (sel === "[data-when-branch-panel]") return allWhenPanels;
          }
          return [];
        },
        getBoundingClientRect: () => ({ left: 0, right: 100, top: 0, bottom: 20 }),
      });
    }
    return elements.get(id);
  };

  /** @type {unknown[]} */
  const postedMessages = [];
  const ctx = vm.createContext({
    URLSearchParams,
    navigator: { clipboard: { writeText: async () => {} } },
    setTimeout,
    console,
    acquireVsCodeApi: () => ({
      postMessage: (msg) => postedMessages.push(msg),
    }),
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
      addEventListener() {},
    },
  });

  vm.runInContext(scriptMatch[1], ctx);

  const clickNode = (node) => {
    for (const handler of documentListeners.click || []) {
      handler({
        target: {
          closest(selector) {
            return selector === "[data-when-branch]" ? node : null;
          },
        },
      });
    }
  };

  const hoverNode = (type, node, relatedNode = null) => {
    const matchBtn = (targetNode, selector) =>
      targetNode && selector.includes(".mdo-when-branch-btn") ? targetNode : null;
    for (const handler of documentListeners[type] || []) {
      handler({
        target: { closest: (selector) => matchBtn(node, selector) },
        relatedTarget: relatedNode ? { closest: (selector) => matchBtn(relatedNode, selector) } : null,
      });
    }
  };

  // Clicking branch chips is a no-op (never expands, pins, turns green, or mutates selection)
  clickNode(toastBtn);
  clickNode(fatOliveBtn);
  clickNode(lockedBtn);
  assert.equal(postedMessages.length, 0);
  assert.equal(toastPanel.classList.contains("hidden"), true);
  assert.equal(fatOlivePanel.classList.contains("hidden"), true);
  assert.equal(lockedPanel.classList.contains("hidden"), true);
  assert.equal(toastBtn.classList.contains("mdo-when-branch-btn-active"), false);
  assert.equal(fatOliveBtn.classList.contains("mdo-when-branch-btn-active"), false);
  assert.equal(lockedBtn.classList.contains("mdo-when-branch-btn-active"), false);

  // Hover [Toast] -> previews branch content without mutating toast_side selection
  hoverNode("mouseover", toastBtn);
  assert.equal(postedMessages.length, 0);
  assert.equal(toastPanel.classList.contains("hidden"), false);
  assert.equal(toastBtn.classList.contains("mdo-when-branch-btn-preview"), true);
  assert.equal(toastBtn.classList.contains("mdo-when-branch-btn-active"), false);
  assert.equal(toastBtn.getAttribute("aria-expanded"), "true");

  // Leave [Toast] -> collapses branch preview
  hoverNode("mouseout", toastBtn, null);
  assert.equal(toastPanel.classList.contains("hidden"), true);
  assert.equal(toastBtn.classList.contains("mdo-when-branch-btn-preview"), false);
  assert.equal(toastBtn.getAttribute("aria-expanded"), "false");

  // Hover [Extra-Virgin Olive Oil (1 tbsp)] -> previews branch content without mutating fat selection
  hoverNode("mouseover", fatOliveBtn);
  assert.equal(postedMessages.length, 0);
  assert.equal(fatOlivePanel.classList.contains("hidden"), false);
  assert.equal(fatButterPanel.classList.contains("hidden"), true);
  assert.equal(fatOliveBtn.classList.contains("mdo-when-branch-btn-preview"), true);
  assert.equal(fatOliveBtn.classList.contains("mdo-when-branch-btn-active"), false);

  // Move to [Unsalted Butter (1 tbsp)] -> switches preview to butter branch without mutating fat selection
  hoverNode("mouseout", fatOliveBtn, fatButterBtn);
  assert.equal(postedMessages.length, 0);
  assert.equal(fatButterPanel.classList.contains("hidden"), false);
  assert.equal(fatOlivePanel.classList.contains("hidden"), true);
  assert.equal(fatButterBtn.classList.contains("mdo-when-branch-btn-preview"), true);
  assert.equal(fatOliveBtn.classList.contains("mdo-when-branch-btn-preview"), false);

  // Hover locked decision chip -> previews locked branch content without mutating locked_choice
  hoverNode("mouseout", fatButterBtn, lockedBtn);
  assert.equal(postedMessages.length, 0);
  assert.equal(lockedPanel.classList.contains("hidden"), false);
  assert.equal(lockedBtn.classList.contains("mdo-when-branch-btn-preview"), true);
  assert.equal(lockedBtn.classList.contains("mdo-when-branch-btn-active"), false);
});

test("renderInteractiveHtml decision menu & hover card VM — formats conflict & constraint formulas with boxed pills", () => {
  const conflictDoc = `---
title: "Conflict Pill Test"
version: "0.1.0"
decisions:
  auth:
    label: "Authentication Mode"
    status: "open"
    selected: "mtls"
    options:
      mtls:
        label: "Mutual TLS (SPIFFE)"
        pros: ["Fast"]
        cons: ["Certs"]
      jwt:
        label: "OIDC Bearer JWT"
        pros: ["Stateless"]
        cons: ["JWKS"]
  limiter:
    label: "Rate Limiting Strategy"
    status: "open"
    selected: "sliding"
    options:
      token:
        label: "Token Bucket"
        pros: ["Local"]
        cons: ["Drift"]
      sliding:
        label: "Redis Sliding Window"
        pros: ["Global"]
        cons: ["Latency"]
constraints:
  - "auth == mtls => limiter == token"
---

Use <Decision id="auth" /> and <Decision id="limiter" />.
`;
  const html = renderInteractiveHtml(conflictDoc);
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch);

  const elements = new Map();
  const makeClassList = () => {
    const set = new Set();
    return {
      add: (...names) => names.forEach((n) => set.add(n)),
      remove: (...names) => names.forEach((n) => set.delete(n)),
      toggle: (n, f) => (f === undefined ? (set.has(n) ? (set.delete(n), false) : (set.add(n), true)) : (f ? set.add(n) : set.delete(n), Boolean(f))),
      contains: (n) => set.has(n),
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
        classList: makeClassList(),
        addEventListener() {},
        querySelectorAll: () => [],
        getBoundingClientRect: () => ({ left: 10, right: 200, top: 10, bottom: 30 }),
      });
    }
    return elements.get(id);
  };

  const ctx = vm.createContext({
    URLSearchParams,
    navigator: { clipboard: { writeText: async () => {} } },
    setTimeout,
    console,
    document: {
      title: "",
      getElementById: getEl,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener(type, fn) {
        ctx._listeners = ctx._listeners || {};
        ctx._listeners[type] = ctx._listeners[type] || [];
        ctx._listeners[type].push(fn);
      },
    },
    window: { innerWidth: 1024, innerHeight: 768, location: { search: "" }, addEventListener() {} },
  });

  vm.runInContext(scriptMatch[1], ctx);

  const fakeTrigger = {
    classList: makeClassList(),
    getBoundingClientRect: () => ({ left: 20, right: 120, top: 40, bottom: 60 }),
  };
  ctx.openDecisionMenu("auth", fakeTrigger);
  const menuHtml = getEl("decision-menu").innerHTML;
  assert.doesNotMatch(menuHtml, />Conflict</);
  assert.doesNotMatch(menuHtml, /mdo-menu-conflict-banner/);

  // Selected open option shows toggleable deselect hover symbol and header Clear button, no Leave undecided or inline Click to clear
  assert.doesNotMatch(menuHtml, /Leave undecided/);
  assert.doesNotMatch(menuHtml, /Click to clear/);
  assert.match(menuHtml, /data-clear-decision="auth"/);
  assert.match(menuHtml, /mdo-option-toggleable/);
  assert.match(menuHtml, /mdo-opt-sym-hover/);
  assert.match(menuHtml, /data-lock="auth" aria-label="Lock choice" title="Lock choice"/);
  assert.doesNotMatch(menuHtml, />Lock choice</);

  // Re-clicking the currently selected open option clears it to undecided (null)
  const reClickBtn = {
    getAttribute(attr) {
      if (attr === "data-pick-decision") return "auth";
      if (attr === "data-pick-option") return "mtls";
      return null;
    },
  };
  for (const handler of ctx._listeners.click || []) {
    handler({
      target: {
        closest(sel) {
          return sel === "[data-pick-option]" ? reClickBtn : null;
        },
      },
    });
  }
  assert.match(ctx.computeLiveOutput(), /selected:\s*null/);

  ctx.showOptionHoverCard("auth", "mtls", fakeTrigger);
  const hoverHtml = getEl("option-hover-card").innerHTML;
  assert.match(hoverHtml, /class="font-medium">Constraints<\/div>/);
  assert.match(hoverHtml, /class="mdo-constraint-conflict-row rounded px-2 py-1\.5"/);
  assert.equal((hoverHtml.match(/title="Rate Limiting Strategy = Token Bucket"/g) || []).length, 1);
  assert.match(hoverHtml, /title="Authentication Mode = Mutual TLS \(SPIFFE\)"/);
  assert.match(hoverHtml, /title="Rate Limiting Strategy = Token Bucket"/);
});

test("renderInteractiveHtml hover target VM — hovering formula atom highlights matching decision pill", () => {
  const html = renderInteractiveHtml(SAMPLE_MDO);
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch);

  const listeners = {};
  const makeClassList = () => {
    const set = new Set();
    return {
      add: (...n) => n.forEach((x) => set.add(x)),
      remove: (...n) => n.forEach((x) => set.delete(x)),
      toggle: (n, f) => (f === undefined ? (set.has(n) ? (set.delete(n), false) : (set.add(n), true)) : (f ? set.add(n) : set.delete(n), Boolean(f))),
      contains: (n) => set.has(n),
    };
  };
  const dbTrigger = { classList: makeClassList(), getAttribute: (k) => (k === "data-decision-trigger" ? "db" : null) };
  const elements = new Map();
  const getEl = (id) => {
    if (!elements.has(id)) {
      elements.set(id, {
        id,
        textContent: "",
        innerHTML: "",
        value: "",
        checked: false,
        style: {},
        classList: makeClassList(),
        addEventListener() {},
        querySelectorAll: () => [],
        getBoundingClientRect: () => ({ left: 0, right: 100, top: 0, bottom: 20 }),
      });
    }
    return elements.get(id);
  };

  const ctx = vm.createContext({
    URLSearchParams,
    navigator: { clipboard: { writeText: async () => {} } },
    setTimeout,
    console,
    document: {
      title: "",
      getElementById: getEl,
      querySelector: () => null,
      querySelectorAll(sel) {
        if (sel === '[data-decision-trigger="db"]') return [dbTrigger];
        if (sel === "[data-decision-trigger].mdo-decision-hover-target") {
          return dbTrigger.classList.contains("mdo-decision-hover-target") ? [dbTrigger] : [];
        }
        return [];
      },
      addEventListener(type, fn) {
        listeners[type] = listeners[type] || [];
        listeners[type].push(fn);
      },
    },
    window: { innerWidth: 1024, innerHeight: 768, location: { search: "" }, addEventListener() {} },
  });

  vm.runInContext(scriptMatch[1], ctx);

  const atomEl = {
    getAttribute: (k) => (k === "data-decision-id" ? "db" : null),
    closest: (sel) => (sel.includes("mdo-formula-atom") ? atomEl : null),
  };

  for (const h of listeners.mouseover || []) {
    h({ target: atomEl });
  }
  assert.equal(dbTrigger.classList.contains("mdo-decision-hover-target"), true);

  for (const h of listeners.mouseout || []) {
    h({ target: atomEl, relatedTarget: null });
  }
  assert.equal(dbTrigger.classList.contains("mdo-decision-hover-target"), false);
});

test("renderInteractiveHtml VM — renders confidence %, rationale, Details bullets, and suppresses empty hover cards", () => {
  const genericDoc = `---
title: "Generic Option Descriptions Document"
decisions:
  tier:
    label: "Compute Tier"
    status: "open"
    selected: null
    confidence:
      standard: 50
      performance: 50
    rationale: "50/50 split pending load test benchmarks."
    options:
      standard:
        label: "Standard (2 vCPU)"
        summary: "Shared general-purpose nodes."
        details:
          - "4 GB RAM ceiling"
      performance:
        label: "Performance (8 vCPU)"
        pros:
          - "Dedicated CPU pinning"
  tz:
    label: "Display Timezone"
    status: "open"
    selected: null
    options:
      utc:
        label: "UTC"
      local:
        label: "Browser Local"
        summary: "Formats timestamps in viewer locale."
---

Tier: <Decision id="tier" /> / TZ: <Decision id="tz" />.
`;

  const html = renderInteractiveHtml(genericDoc);
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch);

  const elements = new Map();
  const makeClassList = () => {
    const set = new Set();
    return {
      add: (...n) => n.forEach((x) => set.add(x)),
      remove: (...n) => n.forEach((x) => set.delete(x)),
      toggle: (n, f) => (f === undefined ? (set.has(n) ? (set.delete(n), false) : (set.add(n), true)) : (f ? set.add(n) : set.delete(n), Boolean(f))),
      contains: (n) => set.has(n),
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
        classList: makeClassList(),
        addEventListener() {},
        querySelectorAll: () => [],
        getBoundingClientRect: () => ({ left: 10, right: 200, top: 10, bottom: 34 }),
      });
    }
    return elements.get(id);
  };

  const ctx = vm.createContext({
    URLSearchParams,
    navigator: { clipboard: { writeText: async () => {} } },
    setTimeout,
    console,
    document: {
      title: "",
      getElementById: getEl,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
    },
    window: { innerWidth: 1024, innerHeight: 768, location: { search: "" }, addEventListener() {} },
  });

  vm.runInContext(scriptMatch[1], ctx);

  const trigger = {
    classList: makeClassList(),
    getBoundingClientRect: () => ({ left: 10, right: 120, top: 10, bottom: 32 }),
  };

  // Dropdown menu shows rationale + % confidence pills (no stars), omits "Open" and "Option | Confidence" subheader
  ctx.openDecisionMenu("tier", trigger);
  const tierMenuHtml = getEl("decision-menu").innerHTML;
  assert.match(tierMenuHtml, /50\/50 split pending load test benchmarks\./);
  assert.doesNotMatch(tierMenuHtml, />Open</);
  assert.doesNotMatch(tierMenuHtml, />Confidence<\/span>/);
  assert.equal((tierMenuHtml.match(/title="Recommendation: 50%"/g) || []).length, 2);
  assert.equal((tierMenuHtml.match(/class="mdo-confidence-pill"/g) || []).length, 2);
  assert.doesNotMatch(tierMenuHtml, /mdo-confidence-stars/);

  // Hover card on `standard` renders 50% confidence pill in header + Details and omits Pros/Cons headers
  ctx.showOptionHoverCard("tier", "standard", trigger);
  const standardHover = getEl("option-hover-card");
  assert.equal(standardHover.classList.contains("hidden"), false);
  assert.match(standardHover.innerHTML, /class="mdo-confidence-pill"/);
  assert.match(standardHover.innerHTML, />50%</);
  assert.doesNotMatch(standardHover.innerHTML, /mdo-confidence-stars/);
  assert.match(standardHover.innerHTML, />Details<\/div>/);
  assert.match(standardHover.innerHTML, /• 4 GB RAM ceiling/);
  assert.doesNotMatch(standardHover.innerHTML, />Pros<\/div>/);
  assert.doesNotMatch(standardHover.innerHTML, />Cons<\/div>/);

  // Hover card on `performance` renders Pros without Cons or Details
  ctx.showOptionHoverCard("tier", "performance", trigger);
  assert.match(standardHover.innerHTML, />Pros<\/div>/);
  assert.doesNotMatch(standardHover.innerHTML, />Cons<\/div>/);
  assert.doesNotMatch(standardHover.innerHTML, />Details<\/div>/);

  // Hover card on label-only `utc` stays hidden instead of showing an empty box
  ctx.showOptionHoverCard("tz", "utc", trigger);
  assert.equal(standardHover.classList.contains("hidden"), true);
  assert.equal(standardHover.innerHTML, "");
});

test("PB constraints & CLI solve/strict-validate end-to-end", () => {
  const pbMdo = [
    "---",
    'title: "PB Cost Constraint Spec"',
    'version: "0.1.0"',
    "decisions:",
    "  lang:",
    '    label: "Language"',
    "    status: open",
    "    selected: null",
    "    options:",
    "      cpp:",
    '        label: "C++20"',
    "      python:",
    '        label: "Python 3.12"',
    "  store:",
    '    label: "State Store"',
    "    status: open",
    "    selected: null",
    "    options:",
    "      rocksdb:",
    '        label: "RocksDB"',
    "      sqlite:",
    '        label: "SQLite"',
    "constraints:",
    '  - "lang == cpp => store == rocksdb"',
    '  - "10 * (lang == cpp) + 30 * (lang == python) + 20 * (store == rocksdb) + 5 * (store == sqlite) <= 35"',
    "---",
    "",
    "# Spec",
    "",
    'Choose <Decision id="lang" /> with <Decision id="store" />.',
    "",
    '<Constraint expr="lang == python => store != rocksdb" />',
    "",
    '<When expr="10 * (lang == cpp) + 20 * (store == rocksdb) <= 25">',
    "Within 25-point budget.",
    "</When>",
    "",
  ].join("\n");

  const parsed = parseMdoAst(pbMdo);
  assert.equal(parsed.constraintGraph.pbRules?.length, 1);
  assert.equal(parsed.constraintGraph.resolved.isSatisfiable, true);
  assert.ok(parsed.constraintGraph.resolved.validCompletion);

  // Materializing lang=cpp strips PB constraints referencing lang cleanly
  const mat = materializeDecisions(pbMdo, {
    decisionIds: ["lang"],
    overrides: { lang: "cpp" },
  });
  assert.doesNotMatch(mat.output, /10 \* \(lang == cpp\)/);
  const reparsedPartial = parseMdoAst(mat.output);
  assert.equal(reparsedPartial.constraintGraph.resolved.isSatisfiable, true);

  // CLI validate + solve + strict mode
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mdo-pb-cli-"));
  try {
    const docPath = path.join(tmpDir, "budget.mdo");
    fs.writeFileSync(docPath, pbMdo, "utf8");

    /** @type {string[]} */
    const valLogs = [];
    const valRes = runCli(["validate", docPath, "--strict"], {
      stdout: (m) => valLogs.push(m),
    });
    assert.equal(valRes.command, "validate");
    assert.match(valLogs[0], /VALID:/);

    /** @type {string[]} */
    const solveLogs = [];
    const solveRes = runCli(["solve", docPath, "--json"], {
      stdout: (m) => solveLogs.push(m),
    });
    assert.equal(solveRes.command, "solve");
    const parsedOut = JSON.parse(solveLogs[0]);
    assert.equal(parsedOut.satisfiable, true);
    assert.ok(parsedOut.assignment);

    // Strict validation fails on conflicting selections
    const conflictMdo = pbMdo.replace("selected: null", "selected: python").replace("selected: null", "selected: rocksdb");
    const conflictPath = path.join(tmpDir, "conflict.mdo");
    fs.writeFileSync(conflictPath, conflictMdo, "utf8");
    assert.throws(
      () => runCli(["validate", conflictPath, "--strict"], { stdout: () => {} }),
      /Strict validation failed/
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("renderInteractiveHtml VM — renders option attribute pills in hover cards and links sum(attr)/decision.attr constraints", () => {
  const attrMdo = `---
title: "Hover Card Attribute Pills"
version: "0.1.0"
decisions:
  lang:
    label: "Runtime Language"
    status: "open"
    selected: "python"
    options:
      cpp:
        label: "C++20"
        attributes:
          cost: 120
          weight: 0.4
          fips_ready: true
      python:
        label: "Python 3.12"
        attributes:
          cost: 40
          weight: 1.1
          tier: "managed"
  store:
    label: "Store"
    status: "open"
    selected: "rocksdb"
    options:
      rocksdb:
        label: "RocksDB"
        attributes:
          cost: 50
      sqlite:
        label: "SQLite"
        attributes:
          cost: 15
constraints:
  - "sum(cost) <= 150"
  - "lang.weight <= 1.5"
---

Stack: <Decision id="lang" /> + <Decision id="store" />.
`;

  const html = renderInteractiveHtml(attrMdo);
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch);

  const elements = new Map();
  const makeClassList = () => {
    const set = new Set();
    return {
      add: (...n) => n.forEach((x) => set.add(x)),
      remove: (...n) => n.forEach((x) => set.delete(x)),
      toggle: (n, f) =>
        f === undefined
          ? set.has(n)
            ? (set.delete(n), false)
            : (set.add(n), true)
          : (f ? set.add(n) : set.delete(n), Boolean(f)),
      contains: (n) => set.has(n),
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
        classList: makeClassList(),
        addEventListener() {},
        querySelectorAll: () => [],
        getBoundingClientRect: () => ({ left: 10, right: 200, top: 10, bottom: 34 }),
      });
    }
    return elements.get(id);
  };

  const ctx = vm.createContext({
    URLSearchParams,
    navigator: { clipboard: { writeText: async () => {} } },
    setTimeout,
    console,
    document: {
      title: "",
      getElementById: getEl,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
    },
    window: { innerWidth: 1024, innerHeight: 768, location: { search: "" }, addEventListener() {} },
  });

  vm.runInContext(scriptMatch[1], ctx);

  const trigger = {
    classList: makeClassList(),
    getBoundingClientRect: () => ({ left: 10, right: 120, top: 10, bottom: 32 }),
  };

  // Even with no summary/pros/cons/confidence, `cpp` shows hover card with attribute pills + conflicting `sum(cost) <= 150`
  ctx.showOptionHoverCard("lang", "cpp", trigger);
  const hoverCard = getEl("option-hover-card");
  assert.equal(hoverCard.classList.contains("hidden"), false);
  assert.match(hoverCard.innerHTML, /class="mdo-option-attributes/);
  assert.equal((hoverCard.innerHTML.match(/class="mdo-attr-pill"/g) || []).length, 3);
  assert.match(hoverCard.innerHTML, />cost:<\/span><span [^>]*>120<\/span>/);
  assert.match(hoverCard.innerHTML, />weight:<\/span><span [^>]*>0\.4<\/span>/);
  assert.match(hoverCard.innerHTML, />fips_ready:<\/span><span [^>]*>true<\/span>/);
  // Both `sum(cost) <= 150` (conflicting since 120 + 50 = 170 > 150) and `lang.weight <= 1.5` appear under Constraints
  assert.match(hoverCard.innerHTML, /sum\(cost\)/);
  assert.match(hoverCard.innerHTML, /Runtime Language\.weight/);
  assert.match(hoverCard.innerHTML, /mdo-constraint-conflict-row/);
});

test("renderInteractiveHtml collapsed inline <When> group VM — links hover/dropdown to Decision pill and live-previews branches on option hover", () => {
  const inlineGroupDoc = `---
title: "Inline Group VM"
version: "0.1.0"
decisions:
  potatoes:
    label: "Potatoes"
    status: "open"
    selected: null
    options:
      none:
        label: "None"
      diced:
        label: "Diced"
      hashed:
        label: "Hashed"
---

Potatoes (<Decision id="potatoes" />): <When expr="potatoes == none">No prep.</When><When expr="potatoes == diced">Pan-fry cubes.</When><When expr="potatoes == hashed">Crisp shredded.</When>
`;
  const html = renderInteractiveHtml(inlineGroupDoc);
  assert.match(html, /\.mdo-when-preview-spotlight\s*\{[^}]*z-index:\s*45/);
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch);

  /** @type {Record<string, Array<(event: unknown) => void>>} */
  const documentListeners = {};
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

  const makeNode = (attrs, initialClasses = []) => {
    const attrMap = { ...attrs };
    const node = {
      classList: makeClassList(initialClasses),
      style: {},
      getAttribute: (k) => (Object.prototype.hasOwnProperty.call(attrMap, k) ? attrMap[k] : null),
      setAttribute: (k, v) => {
        attrMap[k] = String(v);
      },
      hasAttribute: (k) => Object.prototype.hasOwnProperty.call(attrMap, k),
      getBoundingClientRect: () => ({ left: 20, right: 140, top: 20, bottom: 42, width: 120, height: 22 }),
      closest: (sel) => {
        const selectors = sel.split(",").map((s) => s.trim());
        for (const s of selectors) {
          const m = s.match(/^\[([a-z0-9-]+)\]$/i);
          if (m && Object.prototype.hasOwnProperty.call(attrMap, m[1])) return node;
          const m2 = s.match(/^\.([a-z0-9_-]+)\[([a-z0-9-]+)\]$/i);
          if (m2 && node.classList.contains(m2[1]) && Object.prototype.hasOwnProperty.call(attrMap, m2[2])) return node;
        }
        return null;
      },
    };
    return node;
  };

  const decisionPill = makeNode({ "data-decision-trigger": "potatoes" }, ["mdo-decision-pill"]);
  const groupTrigger = makeNode(
    {
      "data-decision-id": "potatoes",
      "data-when-inline-group-trigger": "potatoes",
      "data-when-inline-group-target": "when-inline-group-0",
    },
    ["mdo-when-inline-group-trigger"]
  );
  const panelNone = makeNode(
    {
      "data-when-group-panel": "when-inline-group-0",
      "data-when-branch-panel": "when-inline-group-0:0",
      "data-when-preview-decision": "potatoes",
      "data-when-preview-option": "none",
    },
    ["mdo-when-inline-preview", "mdo-when-inline-group-preview", "hidden"]
  );
  const panelDiced = makeNode(
    {
      "data-when-group-panel": "when-inline-group-0",
      "data-when-branch-panel": "when-inline-group-0:1",
      "data-when-preview-decision": "potatoes",
      "data-when-preview-option": "diced",
    },
    ["mdo-when-inline-preview", "mdo-when-inline-group-preview", "hidden"]
  );
  const panelHashed = makeNode(
    {
      "data-when-group-panel": "when-inline-group-0",
      "data-when-branch-panel": "when-inline-group-0:2",
      "data-when-preview-decision": "potatoes",
      "data-when-preview-option": "hashed",
    },
    ["mdo-when-inline-preview", "mdo-when-inline-group-preview", "hidden"]
  );
  const inlineGroupEl = {
    querySelector: (sel) => (sel === "[data-when-inline-group-trigger]" ? groupTrigger : null),
    querySelectorAll: (sel) => (sel === "[data-when-preview-option]" ? [panelNone, panelDiced, panelHashed] : []),
  };

  const paneInteractive = {
    innerHTML: "",
    classList: makeClassList(),
    querySelectorAll: (sel) => {
      if (sel === "mdo-when-inline-group" || sel === 'mdo-when-inline-group[data-decision-id="potatoes"]') {
        return [inlineGroupEl];
      }
      return [];
    },
  };

  const makeMockOptionRow = (optId) => {
    const listeners = {};
    return {
      getAttribute: (k) => (k === "data-pick-option" ? optId : null),
      addEventListener: (type, fn) => {
        listeners[type] = listeners[type] || [];
        listeners[type].push(fn);
      },
      trigger: (type) => {
        for (const fn of listeners[type] || []) fn();
      },
      getBoundingClientRect: () => ({ left: 40, right: 220, top: 60, bottom: 90, width: 180, height: 30 }),
    };
  };

  const mockOptionRows = [makeMockOptionRow("none"), makeMockOptionRow("diced"), makeMockOptionRow("hashed")];
  const optionsListListeners = {};

  const getEl = (id) => {
    if (id === "pane-interactive") return paneInteractive;
    if (id === "decision-options-list") {
      if (!elements.has(id)) {
        elements.set(id, {
          id,
          addEventListener: (type, fn) => {
            optionsListListeners[type] = optionsListListeners[type] || [];
            optionsListListeners[type].push(fn);
          },
          trigger: (type) => {
            for (const fn of optionsListListeners[type] || []) fn();
          },
        });
      }
      return elements.get(id);
    }
    if (!elements.has(id)) {
      elements.set(id, {
        id,
        innerHTML: "",
        textContent: "",
        checked: false,
        classList: makeClassList(),
        style: {},
        addEventListener: () => {},
        querySelectorAll: (sel) => (id === "decision-menu" && sel === ".option-row" ? mockOptionRows : []),
        getBoundingClientRect: () => ({ width: 200, height: 120 }),
      });
    }
    return elements.get(id);
  };

  const ctx = vm.createContext({
    URLSearchParams,
    navigator: { clipboard: { writeText: async () => {} } },
    setTimeout,
    console,
    document: {
      title: "",
      getElementById: getEl,
      querySelector: (sel) => {
        if (sel === '[data-when-inline-group-target="when-inline-group-0"]') return groupTrigger;
        if (sel === '[data-decision-trigger="potatoes"]') return decisionPill;
        return null;
      },
      querySelectorAll: (sel) => {
        if (sel === '[data-decision-trigger="potatoes"]') return [decisionPill];
        if (sel === '[data-when-inline-group-trigger="potatoes"]') return [groupTrigger];
        if (sel === "[data-decision-trigger].mdo-decision-hover-target") {
          return decisionPill.classList.contains("mdo-decision-hover-target") ? [decisionPill] : [];
        }
        if (sel === "[data-when-inline-group-trigger].mdo-decision-hover-target") {
          return groupTrigger.classList.contains("mdo-decision-hover-target") ? [groupTrigger] : [];
        }
        return [];
      },
      addEventListener: (type, fn) => {
        documentListeners[type] = documentListeners[type] || [];
        documentListeners[type].push(fn);
      },
    },
    window: {
      innerWidth: 1024,
      innerHeight: 768,
      location: { search: "" },
      addEventListener: () => {},
    },
  });

  vm.runInContext(scriptMatch[1], ctx);

  // 1. Hovering the collapsed inline group badge highlights & glows the linked <Decision> pill
  for (const fn of documentListeners.mouseover || []) fn({ target: groupTrigger });
  assert.equal(decisionPill.classList.contains("mdo-decision-hover-target"), true);
  assert.equal(decisionPill.classList.contains("mdo-halo-amber"), true);
  for (const fn of documentListeners.mouseout || []) fn({ target: groupTrigger, relatedTarget: null });
  assert.equal(decisionPill.classList.contains("mdo-decision-hover-target"), false);
  assert.equal(decisionPill.classList.contains("mdo-halo-amber"), false);

  // 2. Clicking the collapsed inline group badge does NOT open a selection dropdown;
  // clicking the <Decision> pill itself opens the dropdown menu
  const menu = getEl("decision-menu");
  for (const fn of documentListeners.click || []) fn({ target: groupTrigger });
  assert.equal(menu.innerHTML, "");

  for (const fn of documentListeners.click || []) fn({ target: decisionPill });
  assert.equal(menu.classList.contains("hidden"), false);
  assert.match(menu.innerHTML, /data-pick-decision="potatoes"/);

  // 3. Hovering an option row in the dropdown live-previews that option's <When> text in place
  // and spotlights it above the blur backdrop
  mockOptionRows[1].trigger("mouseenter"); // diced
  assert.equal(groupTrigger.classList.contains("hidden"), true);
  assert.equal(panelNone.classList.contains("hidden"), true);
  assert.equal(panelDiced.classList.contains("hidden"), false);
  assert.equal(panelHashed.classList.contains("hidden"), true);
  assert.equal(panelNone.classList.contains("mdo-when-preview-spotlight"), false);
  assert.equal(panelDiced.classList.contains("mdo-when-preview-spotlight"), true);
  assert.equal(panelHashed.classList.contains("mdo-when-preview-spotlight"), false);

  // 4. Hovering another option switches the in-place preview and spotlight
  mockOptionRows[2].trigger("mouseenter"); // hashed
  assert.equal(groupTrigger.classList.contains("hidden"), true);
  assert.equal(panelDiced.classList.contains("hidden"), true);
  assert.equal(panelHashed.classList.contains("hidden"), false);
  assert.equal(panelDiced.classList.contains("mdo-when-preview-spotlight"), false);
  assert.equal(panelHashed.classList.contains("mdo-when-preview-spotlight"), true);

  // 5. Leaving the options list restores the compact badge, hides all preview spans, and clears spotlight
  getEl("decision-options-list").trigger("mouseleave");
  assert.equal(groupTrigger.classList.contains("hidden"), false);
  assert.equal(panelNone.classList.contains("hidden"), true);
  assert.equal(panelDiced.classList.contains("hidden"), true);
  assert.equal(panelHashed.classList.contains("hidden"), true);
  assert.equal(panelNone.classList.contains("mdo-when-preview-spotlight"), false);
  assert.equal(panelDiced.classList.contains("mdo-when-preview-spotlight"), false);
  assert.equal(panelHashed.classList.contains("mdo-when-preview-spotlight"), false);

  // 5b. Hovering a block branch button scopes preview to its own <When> group without mutating
  // sibling inline <When> groups elsewhere in the document (prevents layout-shift oscillation, issue #77)
  const branchBtnDiced = makeNode({
    "data-decision-id": "potatoes",
    "data-option-id": "diced",
    "data-when-group": "when-group-1",
    "data-when-branch": "when-group-1:0",
  });
  branchBtnDiced.closest = (selector) => (selector.includes("mdo-when-branch-btn") ? branchBtnDiced : null);
  for (const fn of documentListeners.mouseover || []) fn({ target: branchBtnDiced });
  assert.equal(groupTrigger.classList.contains("hidden"), false);
  assert.equal(panelDiced.classList.contains("hidden"), true);
  assert.equal(panelDiced.classList.contains("mdo-when-preview-spotlight"), false);
  for (const fn of documentListeners.mouseout || []) fn({ target: branchBtnDiced, relatedTarget: null });
  assert.equal(groupTrigger.classList.contains("hidden"), false);
  assert.equal(panelDiced.classList.contains("hidden"), true);

  // 6. Selecting an option in the opened menu expands the active branch and removes the collapsed group
  const pickDiced = makeNode({ "data-pick-decision": "potatoes", "data-pick-option": "diced" });
  for (const fn of documentListeners.click || []) fn({ target: pickDiced });
  assert.doesNotMatch(paneInteractive.innerHTML, /<mdo-when-inline-group\b/);
  assert.match(paneInteractive.innerHTML, /Pan-fry cubes\./);
});

test("renderInteractiveHtml <When> branch hover VM — highlights linked <Decision> pill and toggles mdo-when-group-preview without changing pill text (issue #54)", () => {
  const doc = `---
title: Hover Preview Test
decisions:
  protocol:
    label: Wire Protocol
    status: open
    selected: null
    options:
      grpc:
        label: gRPC (Protobuf over HTTP/2)
      http1:
        label: HTTP/1.1
---

Select <Decision id="protocol" />.

<When expr="protocol == grpc">
- Wire Contract: \`4317/tcp\`
</When>

<When expr="protocol == http1">
- Wire Contract: \`8080/tcp\`
</When>
`;
  const html = renderInteractiveHtml(doc, { vscodeWebview: true });
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch);

  const makeClassList = (initial = []) => {
    const set = new Set(initial);
    return {
      add: (...names) => names.forEach((n) => set.add(n)),
      remove: (...names) => names.forEach((n) => set.delete(n)),
      toggle: (name, force) => {
        if (force === undefined) {
          if (set.has(name)) set.delete(name);
          else set.add(name);
        } else if (force) set.add(name);
        else set.delete(name);
      },
      contains: (name) => set.has(name),
    };
  };

  const makeNode = (attrs = {}, classes = [], textContent = "") => {
    const map = new Map(Object.entries(attrs));
    return {
      classList: makeClassList(classes),
      textContent,
      innerHTML: "",
      value: "",
      style: {},
      getAttribute: (k) => (map.has(k) ? map.get(k) : null),
      setAttribute: (k, v) => map.set(k, String(v)),
      removeAttribute: (k) => map.delete(k),
      closest: () => null,
      addEventListener: () => {},
      querySelector: () => null,
      querySelectorAll: () => [],
      getBoundingClientRect: () => ({ top: 100, left: 100, bottom: 120, right: 200, width: 100, height: 20 }),
    };
  };

  const pillLabelEl = makeNode({}, ["mdo-pill-title"], "Wire Protocol?");
  const decisionPill = makeNode({ "data-decision-trigger": "protocol", "data-decision-id": "protocol" }, [
    "mdo-decision-pill",
    "mdo-pill-undecided",
  ]);
  decisionPill.querySelector = (sel) => (sel.includes("mdo-pill-title") ? pillLabelEl : null);

  const whenGroupEl = makeNode({ "data-group-id": "when-group-0" }, ["mdo-when-group"]);
  const branchBtnGrpc = makeNode({
    "data-decision-id": "protocol",
    "data-option-id": "grpc",
    "data-when-group": "when-group-0",
    "data-when-branch": "when-group-0:0",
  }, ["mdo-when-branch-btn"]);
  branchBtnGrpc.closest = (sel) => (sel.includes("mdo-when-branch-btn") ? branchBtnGrpc : null);
  const branchPanelGrpc = makeNode({
    "data-when-group-panel": "when-group-0",
    "data-when-branch-panel": "when-group-0:0",
  }, ["mdo-when-branch-panel", "hidden"]);

  const paneInteractive = makeNode({});
  paneInteractive.querySelectorAll = (sel) => {
    if (sel === "mdo-when-group[data-group-id]") return [whenGroupEl];
    if (sel === "[data-when-branch]") return [branchBtnGrpc];
    if (sel === "[data-when-branch-panel]") return [branchPanelGrpc];
    return [];
  };

  const elements = new Map();
  const getEl = (id) => {
    if (id === "pane-interactive") return paneInteractive;
    if (!elements.has(id)) elements.set(id, makeNode({ id }));
    return elements.get(id);
  };

  const documentListeners = {};
  const ctx = vm.createContext({
    console,
    setTimeout,
    clearTimeout,
    acquireVsCodeApi: () => ({ postMessage: () => {} }),
    document: {
      getElementById: getEl,
      querySelector: () => null,
      querySelectorAll: (sel) => {
        if (sel === '[data-decision-trigger="protocol"]') return [decisionPill];
        if (sel === "[data-decision-trigger].mdo-decision-hover-target") {
          return decisionPill.classList.contains("mdo-decision-hover-target") ? [decisionPill] : [];
        }
        if (sel === "[data-decision-trigger].mdo-decision-hover-preview") {
          return decisionPill.classList.contains("mdo-decision-hover-preview") ? [decisionPill] : [];
        }
        return [];
      },
      addEventListener: (type, fn) => {
        documentListeners[type] = documentListeners[type] || [];
        documentListeners[type].push(fn);
      },
    },
    window: { innerWidth: 1024, innerHeight: 768, location: { search: "" }, addEventListener: () => {} },
  });

  vm.runInContext(scriptMatch[1], ctx);

  // Hovering gRPC option chip highlights & glows Wire Protocol pill and activates mdo-when-group-preview without mutating pill text
  for (const fn of documentListeners.mouseover || []) fn({ target: branchBtnGrpc });
  assert.equal(whenGroupEl.classList.contains("mdo-when-group-preview"), true);
  assert.equal(decisionPill.classList.contains("mdo-decision-hover-target"), true);
  assert.equal(decisionPill.classList.contains("mdo-halo-amber"), true);
  assert.equal(decisionPill.classList.contains("mdo-decision-hover-preview"), false);
  assert.equal(pillLabelEl.textContent, "Wire Protocol?");

  // Leaving clears highlight, halo glow, and preview group classes while preserving pill text
  for (const fn of documentListeners.mouseout || []) fn({ target: branchBtnGrpc, relatedTarget: null });
  assert.equal(whenGroupEl.classList.contains("mdo-when-group-preview"), false);
  assert.equal(decisionPill.classList.contains("mdo-decision-hover-target"), false);
  assert.equal(decisionPill.classList.contains("mdo-halo-amber"), false);
  assert.equal(decisionPill.classList.contains("mdo-decision-hover-preview"), false);
  assert.equal(pillLabelEl.textContent, "Wire Protocol?");
});

test("renderInteractiveHtml <When> boolean branch hover VM — highlights boolean decision pill without mutating pill text or adding preview classes (issue #54)", () => {
  const boolDoc = [
    "---",
    'title: "Boolean Hover Preview Spec"',
    'version: "1.0.0"',
    "decisions:",
    "  toast_side:",
    '    label: "Buttered Sourdough Toast"',
    "    type: boolean",
    "    status: open",
    "    selected: null",
    "    options:",
    "      true:",
    '        summary: "Include toast"',
    "      false:",
    '        summary: "Skip toast"',
    "---",
    "",
    "# Breakfast",
    "",
    "Side: <Decision id=\"toast_side\" />",
    "",
    '<When expr="toast_side == true">',
    "Serve warm sourdough.",
    "</When>",
    '<When expr="toast_side == false">',
    "No toast.",
    "</When>",
    "",
  ].join("\n");

  const html = renderInteractiveHtml(boolDoc);
  assert.match(
    html,
    /\.mdo-decision-pill\.mdo-decision-hover-preview\.mdo-decision-hover-preview-true,\s*\.mdo-decision-pill\.mdo-decision-hover-preview\.mdo-decision-hover-preview-true \.mdo-pill-title\s*\{\s*text-decoration:\s*none;/
  );
  assert.match(
    html,
    /\.mdo-decision-pill\.mdo-decision-hover-preview\.mdo-decision-hover-preview-false,\s*\.mdo-decision-pill\.mdo-decision-hover-preview\.mdo-decision-hover-preview-false \.mdo-pill-title\s*\{\s*text-decoration:\s*line-through;/
  );

  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, "Expected inline runtime script");

  const makeClassList = (initial = []) => {
    const set = new Set(initial);
    return {
      add: (...names) => names.forEach((n) => set.add(n)),
      remove: (...names) => names.forEach((n) => set.delete(n)),
      toggle: (name, force) => {
        if (force === undefined) {
          if (set.has(name)) set.delete(name);
          else set.add(name);
        } else if (force) set.add(name);
        else set.delete(name);
      },
      contains: (name) => set.has(name),
    };
  };

  const makeNode = (attrs = {}, classes = [], textContent = "") => {
    const map = new Map(Object.entries(attrs));
    return {
      classList: makeClassList(classes),
      textContent,
      innerHTML: "",
      value: "",
      style: {},
      getAttribute: (k) => (map.has(k) ? map.get(k) : null),
      setAttribute: (k, v) => map.set(k, String(v)),
      removeAttribute: (k) => map.delete(k),
      closest: () => null,
      addEventListener: () => {},
      querySelector: () => null,
      querySelectorAll: () => [],
      getBoundingClientRect: () => ({ top: 100, left: 100, bottom: 120, right: 200, width: 100, height: 20 }),
    };
  };

  const pillLabelEl = makeNode({}, ["mdo-pill-title"], "Buttered Sourdough Toast?");
  const decisionPill = makeNode(
    { "data-decision-trigger": "toast_side", "data-decision-id": "toast_side", "data-decision-type": "boolean" },
    ["mdo-decision-pill", "mdo-boolean-pill", "mdo-boolean-undecided", "mdo-pill-undecided"]
  );
  decisionPill.querySelector = (sel) => (sel.includes("mdo-pill-title") ? pillLabelEl : null);

  const whenGroupEl = makeNode({ "data-group-id": "when-group-0" }, ["mdo-when-group"]);
  const branchBtnTrue = makeNode({
    "data-decision-id": "toast_side",
    "data-option-id": "true",
    "data-when-group": "when-group-0",
    "data-when-branch": "when-group-0:0",
  }, ["mdo-when-branch-btn"]);
  branchBtnTrue.closest = (sel) => (sel.includes("mdo-when-branch-btn") ? branchBtnTrue : null);

  const branchBtnFalse = makeNode({
    "data-decision-id": "toast_side",
    "data-option-id": "false",
    "data-when-group": "when-group-0",
    "data-when-branch": "when-group-0:1",
  }, ["mdo-when-branch-btn", "mdo-when-branch-btn-neg"]);
  branchBtnFalse.closest = (sel) => (sel.includes("mdo-when-branch-btn") ? branchBtnFalse : null);

  const paneInteractive = makeNode({});
  paneInteractive.querySelectorAll = (sel) => {
    if (sel === "mdo-when-group[data-group-id]") return [whenGroupEl];
    if (sel === "[data-when-branch]") return [branchBtnTrue, branchBtnFalse];
    return [];
  };

  const elements = new Map();
  const getEl = (id) => {
    if (id === "pane-interactive") return paneInteractive;
    if (!elements.has(id)) elements.set(id, makeNode({ id }));
    return elements.get(id);
  };

  const documentListeners = {};
  const ctx = vm.createContext({
    console,
    setTimeout,
    clearTimeout,
    acquireVsCodeApi: () => ({ postMessage: () => {} }),
    document: {
      getElementById: getEl,
      querySelector: () => null,
      querySelectorAll: (sel) => {
        if (sel === '[data-decision-trigger="toast_side"]') return [decisionPill];
        if (sel === "[data-decision-trigger].mdo-decision-hover-target") {
          return decisionPill.classList.contains("mdo-decision-hover-target") ? [decisionPill] : [];
        }
        if (sel === "[data-decision-trigger].mdo-decision-hover-preview") {
          return decisionPill.classList.contains("mdo-decision-hover-preview") ? [decisionPill] : [];
        }
        return [];
      },
      addEventListener: (type, fn) => {
        documentListeners[type] = documentListeners[type] || [];
        documentListeners[type].push(fn);
      },
    },
    window: { innerWidth: 1024, innerHeight: 768, location: { search: "" }, addEventListener: () => {} },
  });

  vm.runInContext(scriptMatch[1], ctx);

  // Hovering true condition highlights linked pill without mutating label or adding pill preview classes
  for (const fn of documentListeners.mouseover || []) fn({ target: branchBtnTrue });
  assert.equal(pillLabelEl.textContent, "Buttered Sourdough Toast?");
  assert.equal(decisionPill.classList.contains("mdo-decision-hover-target"), true);
  assert.equal(decisionPill.classList.contains("mdo-decision-hover-preview"), false);
  assert.equal(decisionPill.classList.contains("mdo-decision-hover-preview-true"), false);
  assert.equal(decisionPill.classList.contains("mdo-decision-hover-preview-false"), false);

  // Moving directly to false condition keeps highlight without mutating label or adding pill preview classes
  for (const fn of documentListeners.mouseout || []) fn({ target: branchBtnTrue, relatedTarget: branchBtnFalse });
  assert.equal(pillLabelEl.textContent, "Buttered Sourdough Toast?");
  assert.equal(decisionPill.classList.contains("mdo-decision-hover-target"), true);
  assert.equal(decisionPill.classList.contains("mdo-decision-hover-preview"), false);
  assert.equal(decisionPill.classList.contains("mdo-decision-hover-preview-false"), false);
  assert.equal(decisionPill.classList.contains("mdo-decision-hover-preview-true"), false);

  // Leaving clears highlight and preserves original undecided label ('?')
  for (const fn of documentListeners.mouseout || []) fn({ target: branchBtnFalse, relatedTarget: null });
  assert.equal(pillLabelEl.textContent, "Buttered Sourdough Toast?");
  assert.equal(decisionPill.classList.contains("mdo-decision-hover-target"), false);
  assert.equal(decisionPill.classList.contains("mdo-decision-hover-preview"), false);
  assert.equal(decisionPill.classList.contains("mdo-decision-hover-preview-true"), false);
  assert.equal(decisionPill.classList.contains("mdo-decision-hover-preview-false"), false);
});

test("renderInteractiveHtml VM — visually distinguishes SAT/PB-implied options from user selections", () => {
  const impliedDoc = [
    "---",
    'title: "Implied Styling Spec"',
    'version: "1.0.0"',
    "decisions:",
    "  mcu:",
    '    label: "MCU"',
    "    status: open",
    "    selected: nrf52840",
    "    options:",
    "      nrf52840:",
    '        label: "nRF52840"',
    "        attributes: { cost: 4 }",
    "      stm32:",
    '        label: "STM32"',
    "        attributes: { cost: 6 }",
    "  battery:",
    '    label: "Battery"',
    "    status: open",
    "    selected: null",
    "    options:",
    "      cr2032:",
    '        label: "CR2032 Coin Cell"',
    "        attributes: { cost: 1 }",
    "      lipo:",
    '        label: "LiPo Pack"',
    "        attributes: { cost: 8 }",
    "  radio:",
    '    label: "Radio"',
    "    status: open",
    "    selected: null",
    "    options:",
    "      ble:",
    '        label: "BLE"',
    "      wifi:",
    '        label: "Wi-Fi"',
    "constraints:",
    '  - "sum(cost) <= 6"',
    '  - "mcu == nrf52840 => radio == ble"',
    "---",
    "",
    'Using <Decision id="mcu" />, <Decision id="battery" />, and <Decision id="radio" />.',
    "",
  ].join("\n");

  // 1. AST & solver track impliedSelections for both PB (battery=cr2032) and SAT (radio=ble)
  const parsed = parseMdoAst(impliedDoc);
  assert.equal(parsed.constraintGraph.resolved.impliedSelections.mcu, null);
  assert.equal(parsed.constraintGraph.resolved.impliedSelections.battery, "cr2032");
  assert.equal(parsed.constraintGraph.resolved.impliedSelections.radio, "ble");

  // Explicit overrides are NOT marked as implied
  const overridden = parseMdoAst(impliedDoc, { overrides: { battery: "cr2032" } });
  assert.equal(overridden.constraintGraph.resolved.impliedSelections.battery, null);

  // 2. Rendered HTML & CSS distinguish implied pills from user-selected pills
  const html = renderInteractiveHtml(impliedDoc);
  assert.match(html, /\.mdo-pill-implied\s*\{/);
  assert.match(html, /\.mdo-implied-icon\s*\{/);
  assert.match(html, /\.mdo-option-implied\s*\{/);
  assert.match(
    html,
    /class="mdo-decision-pill mdo-pill-open"[^>]*data-decision-id="mcu"[^>]*>.*?>nRF52840</
  );
  assert.match(
    html,
    /class="mdo-decision-pill mdo-pill-implied"[^>]*data-decision-id="battery"[^>]*><span class="mdo-implied-icon"[^>]*title="Implied by constraints"[^>]*><svg[^>]*width="12" height="12"[^>]*>.*?<\/svg><\/span><span class="mdo-pill-value">CR2032 Coin Cell<\/span><\/button>/
  );
  assert.match(
    html,
    /class="mdo-decision-pill mdo-pill-implied"[^>]*data-decision-id="radio"[^>]*><span class="mdo-implied-icon"[^>]*title="Implied by constraints"[^>]*><svg[^>]*width="12" height="12"[^>]*>.*?<\/svg><\/span><span class="mdo-pill-value">BLE<\/span><\/button>/
  );
  assert.doesNotMatch(html, /CR2032 Coin Cell \(implied\)/);
  assert.doesNotMatch(html, /BLE \(implied\)/);

  // 3. VM dropdown omits checkmark and "Click to clear" for implied options, and clicking selects explicitly
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch);

  const elements = new Map();
  const makeClassList = () => {
    const set = new Set();
    return {
      add: (...c) => c.forEach((x) => set.add(x)),
      remove: (...c) => c.forEach((x) => set.delete(x)),
      toggle: (n, f) =>
        f === undefined
          ? set.has(n)
            ? (set.delete(n), false)
            : (set.add(n), true)
          : (f ? set.add(n) : set.delete(n), Boolean(f)),
      contains: (n) => set.has(n),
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
        classList: makeClassList(),
        addEventListener() {},
        querySelectorAll: () => [],
        getBoundingClientRect: () => ({ left: 10, right: 200, top: 10, bottom: 34 }),
      });
    }
    return elements.get(id);
  };

  const ctx = vm.createContext({
    URLSearchParams,
    navigator: { clipboard: { writeText: async () => {} } },
    setTimeout,
    console,
    document: {
      title: "",
      getElementById: getEl,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener(type, fn) {
        ctx._listeners = ctx._listeners || {};
        ctx._listeners[type] = ctx._listeners[type] || [];
        ctx._listeners[type].push(fn);
      },
    },
    window: { innerWidth: 1024, innerHeight: 768, location: { search: "" }, addEventListener() {} },
  });

  vm.runInContext(scriptMatch[1], ctx);

  const trigger = {
    classList: makeClassList(),
    getBoundingClientRect: () => ({ left: 20, right: 140, top: 40, bottom: 60 }),
  };

  // Explicit user-selected decision (`mcu`) has checkmark, header Clear button, and mdo-option-selected
  ctx.openDecisionMenu("mcu", trigger);
  const mcuMenu = getEl("decision-menu").innerHTML;
  assert.match(mcuMenu, /mdo-option-selected/);
  assert.match(mcuMenu, /mdo-opt-sym-default"><svg[^>]*><path d="m3 8\.5 3\.2 3\.2L13 4\.5"/);
  assert.match(mcuMenu, /data-clear-decision="mcu"/);
  assert.doesNotMatch(mcuMenu, /Click to clear/);

  // PB-implied decision (`battery`) has mdo-option-implied, implication symbol, Implied hint, NO checkmark, NO Clear button
  ctx.openDecisionMenu("battery", trigger);
  const batteryMenu = getEl("decision-menu").innerHTML;
  assert.match(batteryMenu, /mdo-option-implied/);
  assert.doesNotMatch(batteryMenu, /mdo-option-selected/);
  assert.doesNotMatch(batteryMenu, /m3 8\.5 3\.2 3\.2L13 4\.5/);
  assert.doesNotMatch(batteryMenu, /data-clear-decision="battery"/);
  assert.doesNotMatch(batteryMenu, /mdo-option-toggleable/);
  assert.match(batteryMenu, /data-implied-opt="true"/);
  assert.match(batteryMenu, />Implied</);
  // Implied dropdown row uses the exact same corner-down-right implied arrow icon as the inline pill
  assert.match(batteryMenu, /class="mdo-implied-icon mdo-opt-implied-sym"/);
  assert.match(batteryMenu, /<polyline points="15 10 20 15 15 20"/);
  assert.match(batteryMenu, /<path d="M4 4v7a4 4 0 0 0 4 4h12"/);
  assert.doesNotMatch(batteryMenu, /aria-hidden="true">→<\/span>/);

  // Clicking the implied option (`cr2032`) explicitly selects it in the YAML frontmatter
  const pickImpliedBtn = {
    getAttribute(attr) {
      if (attr === "data-pick-decision") return "battery";
      if (attr === "data-pick-option") return "cr2032";
      return null;
    },
  };
  for (const handler of ctx._listeners.click || []) {
    handler({
      target: {
        closest(sel) {
          return sel === "[data-pick-option]" ? pickImpliedBtn : null;
        },
      },
    });
  }
  assert.match(ctx.computeLiveOutput(), /battery:[\s\S]*?selected:\s*cr2032/);
});

test("renderInteractiveHtml VM — renders simplified boolean pills (? for undecided, strikethrough for false, no checkbox box or option labels), cycles states on click, and distinguishes implied true/false", () => {
  const boolDoc = [
    "---",
    'title: "Boolean Checkbox Spec"',
    'version: "1.0.0"',
    "decisions:",
    "  enable_tls:",
    '    label: "Enable TLS"',
    "    type: boolean",
    "    status: open",
    "    selected: null",
    "    rationale: Encrypts network traffic.",
    "    options:",
    "      true:",
    '        label: "Use TLS"',
    "      false:",
    '        label: "No TLS"',
    "  require_mtls:",
    '    label: "Require mTLS"',
    "    type: boolean",
    "    status: open",
    "    selected: null",
    "  allow_http:",
    '    label: "Allow Plain HTTP"',
    "    type: boolean",
    "    status: open",
    "    selected: null",
    "    options:",
    "      false:",
    '        label: "No HTTP"',
    "constraints:",
    '  - "enable_tls => !allow_http"',
    '  - "require_mtls => enable_tls"',
    "---",
    "",
    'Security: <Decision id="enable_tls" />, <Decision id="require_mtls" />, <Decision id="allow_http" />.',
    "",
  ].join("\n");

  // 1. Initial undecided rendering uses trailing ? indicator, dashed amber pill, aria-checked="mixed", and no checkbox box
  const htmlUndecided = renderInteractiveHtml(boolDoc);
  assert.match(htmlUndecided, /class="mdo-decision-pill mdo-boolean-pill mdo-boolean-undecided mdo-pill-undecided"/);
  assert.match(htmlUndecided, /role="checkbox"[^>]*aria-checked="mixed"/);
  assert.match(htmlUndecided, /<span class="mdo-pill-title">Enable TLS\?<\/span>/);
  assert.doesNotMatch(htmlUndecided, /mdo-boolean-undecided-mark/);
  assert.doesNotMatch(htmlUndecided, /mdo-checkbox-box/);
  assert.match(htmlUndecided, /data-decision-menu-trigger="enable_tls"/);
  assert.match(htmlUndecided, /\.mdo-boolean-false \.mdo-pill-title\s*\{\s*text-decoration:\s*line-through;/);

  // 2. When enable_tls=true, allow_http is implied false (no option labels like (Use TLS) or (No HTTP), no checkbox box)
  const htmlTlsTrue = renderInteractiveHtml(
    boolDoc.replace("enable_tls:\n    label: \"Enable TLS\"\n    type: boolean\n    status: open\n    selected: null", "enable_tls:\n    label: \"Enable TLS\"\n    type: boolean\n    status: open\n    selected: true")
  );
  assert.match(
    htmlTlsTrue,
    /class="mdo-decision-pill mdo-boolean-pill mdo-boolean-true mdo-pill-open"[^>]*data-decision-id="enable_tls"/
  );
  assert.doesNotMatch(htmlTlsTrue, /\(Use TLS\)/);
  assert.doesNotMatch(htmlTlsTrue, /\(No HTTP/);
  assert.match(
    htmlTlsTrue,
    /class="mdo-decision-pill mdo-boolean-pill mdo-boolean-false mdo-pill-implied"[^>]*data-decision-id="allow_http"[^>]*data-implied="true"[^>]*><span class="mdo-implied-icon"[^>]*title="Implied by constraints"[^>]*><svg[^>]*width="12" height="12"[^>]*>.*?<\/svg><\/span><span class="mdo-pill-title">Allow Plain HTTP<\/span><\/button>/
  );
  assert.doesNotMatch(htmlTlsTrue, /Allow Plain HTTP<\/span><span[^>]*>\s*\(implied\)/);

  // 3. Explicit false uses mdo-boolean-false mdo-pill-boolean-false without option label suffix
  const htmlTlsFalse = renderInteractiveHtml(
    boolDoc.replace("enable_tls:\n    label: \"Enable TLS\"\n    type: boolean\n    status: open\n    selected: null", "enable_tls:\n    label: \"Enable TLS\"\n    type: boolean\n    status: open\n    selected: false")
  );
  assert.match(
    htmlTlsFalse,
    /class="mdo-decision-pill mdo-boolean-pill mdo-boolean-false mdo-pill-boolean-false"[^>]*data-decision-id="enable_tls"/
  );
  assert.doesNotMatch(htmlTlsFalse, /\(No TLS\)/);

  // 3. VM click-cycling: undecided (null) -> true -> false -> undecided (null)
  const scriptMatch = htmlUndecided.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch);

  const elements = new Map();
  const makeClassList = () => {
    const set = new Set();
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
    };
  };
  const getEl = (id) => {
    if (!elements.has(id)) {
      elements.set(id, {
        id,
        innerHTML: "",
        textContent: "",
        value: "",
        disabled: false,
        classList: makeClassList(),
        style: {},
        addEventListener() {},
        querySelectorAll() { return []; },
        querySelector() { return null; },
        getBoundingClientRect: () => ({ left: 10, right: 110, top: 10, bottom: 30, width: 100, height: 20 }),
      });
    }
    return elements.get(id);
  };
  const docStub = {
    body: { classList: makeClassList() },
    _listeners: {},
    getElementById: getEl,
    querySelectorAll: () => [],
    querySelector: () => null,
    addEventListener(type, fn) {
      if (!docStub._listeners[type]) docStub._listeners[type] = [];
      docStub._listeners[type].push(fn);
    },
  };
  const ctx = vm.createContext({
    window: { addEventListener() {}, innerWidth: 1200, innerHeight: 800, MDO_INTERACTIVE_CONFIG: {} },
    document: docStub,
    _listeners: docStub._listeners,
    setTimeout,
    clearTimeout,
    console,
  });
  vm.runInContext(scriptMatch[1], ctx);

  const boolTrigger = {
    getAttribute(attr) {
      if (attr === "data-decision-trigger") return "enable_tls";
      if (attr === "data-decision-type") return "boolean";
      return null;
    },
    classList: makeClassList(),
    getBoundingClientRect: () => ({ left: 20, right: 140, top: 40, bottom: 60 }),
  };

  const clickBool = () => {
    for (const handler of ctx._listeners.click || []) {
      handler({
        target: {
          closest(sel) {
            return sel.includes("[data-decision-trigger]") ? boolTrigger : null;
          },
        },
      });
    }
  };

  // null -> true
  clickBool();
  assert.match(ctx.computeLiveOutput(), /enable_tls:[\s\S]*?selected:\s*true\n/);

  // true -> false
  clickBool();
  assert.match(ctx.computeLiveOutput(), /enable_tls:[\s\S]*?selected:\s*false\n/);

  // false -> null
  clickBool();
  assert.match(ctx.computeLiveOutput(), /enable_tls:[\s\S]*?selected:\s*null\n/);
});

test("renderInteractiveHtml VM & CLI — bounded integer/numeric stepper, slider, quick-pick chips, implied bounds, and scalar .md compilation", () => {
  const numDoc = [
    "---",
    'title: "Cluster Scaling Spec"',
    'version: "1.0.0"',
    "decisions:",
    "  replicas:",
    '    label: "Replicas"',
    "    type: integer",
    "    min: 1",
    "    max: 10",
    "    step: 1",
    "    status: open",
    "    selected: null",
    "    attributes:",
    "      cost: 2.5",
    "  batch_size:",
    '    label: "Batch Size"',
    "    values: [8, 16, 32, 64]",
    "    status: open",
    "    selected: 16",
    "  workers:",
    '    label: "Worker Pool"',
    "    type: integer",
    "    min: 0",
    "    max: 200",
    "    step: 5",
    "    status: open",
    "    selected: 20",
    "constraints:",
    '  - "replicas * 2.5 <= 15"',
    '  - "sum(cost) <= 15"',
    '  - "batch_size == 64 => workers >= 100"',
    "---",
    "",
    'Run <Decision id="replicas" /> replicas (cost $<Value format="0.00">replicas * 2.5</Value>), batch <Decision id="batch_size" />, pool <Decision id="workers" />.',
    "",
  ].join("\n");

  const html = renderInteractiveHtml(numDoc);
  assert.match(html, /mdo-numeric-pill mdo-pill-undecided/);
  assert.match(html, /\[1, 6\]/);
  assert.match(html, /2\.50 – 15\.00/);

  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch);

  const elements = new Map();
  const makeClassList = () => {
    const set = new Set();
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
    };
  };
  const getEl = (id) => {
    if (!elements.has(id)) {
      elements.set(id, {
        id,
        innerHTML: "",
        textContent: "",
        value: "",
        checked: false,
        disabled: false,
        classList: makeClassList(),
        style: {},
        addEventListener() {},
        querySelectorAll() { return []; },
        querySelector() { return null; },
        getBoundingClientRect: () => ({ left: 10, right: 160, top: 10, bottom: 30, width: 150, height: 20 }),
      });
    }
    return elements.get(id);
  };
  const docStub = {
    body: { classList: makeClassList() },
    _listeners: {},
    getElementById: getEl,
    querySelectorAll: () => [],
    querySelector: () => null,
    addEventListener(type, fn) {
      if (!docStub._listeners[type]) docStub._listeners[type] = [];
      docStub._listeners[type].push(fn);
    },
  };
  const ctx = vm.createContext({
    URLSearchParams,
    window: { addEventListener() {}, innerWidth: 1200, innerHeight: 800, MDO_INTERACTIVE_CONFIG: {} },
    document: docStub,
    _listeners: docStub._listeners,
    setTimeout,
    clearTimeout,
    console,
  });
  vm.runInContext(scriptMatch[1], ctx);

  const fireClick = (stubEl, matchSelector) => {
    for (const handler of ctx._listeners.click || []) {
      handler({
        target: {
          closest(sel) {
            return sel.includes(matchSelector) ? stubEl : null;
          },
        },
      });
    }
  };

  // 1. Click inline increment stepper on undecided `replicas` -> selects feasible min `1`, then `2`
  const incReplicas = {
    disabled: false,
    getAttribute(attr) {
      if (attr === "data-decision-id") return "replicas";
      if (attr === "data-numeric-step") return "inc";
      return null;
    },
  };
  fireClick(incReplicas, "[data-numeric-step]");
  assert.match(ctx.computeLiveOutput(), /replicas:[\s\S]*?selected:\s*1\n/);
  fireClick(incReplicas, "[data-numeric-step]");
  assert.match(ctx.computeLiveOutput(), /replicas:[\s\S]*?selected:\s*2\n/);

  // 2. Open numeric decision popover for `replicas` (> 8 values -> custom slider with feasible track, readout, +/-) & `batch_size` (<= 8 values -> chip grid without slider)
  const triggerBtn = {
    getAttribute(attr) {
      if (attr === "data-decision-trigger") return "replicas";
      if (attr === "data-decision-type") return "integer";
      return null;
    },
    classList: makeClassList(),
    getBoundingClientRect: () => ({ left: 20, right: 160, top: 40, bottom: 60 }),
  };
  fireClick(triggerBtn, "[data-decision-trigger]");
  assert.match(getEl("decision-menu").innerHTML, /type="range"[^>]*data-numeric-slider="replicas"/);
  assert.match(getEl("decision-menu").innerHTML, /mdo-numeric-slider-feasible/);
  assert.match(getEl("decision-menu").innerHTML, /feasible 1–6/);
  assert.match(getEl("decision-menu").innerHTML, /data-clear-decision="replicas"/);

  // Small-domain `batch_size` (4 discrete values <= 8) renders clean chip grid with no slider or stepper
  ctx.openDecisionMenu("batch_size", triggerBtn);
  const batchMenuHtml = getEl("decision-menu").innerHTML;
  assert.match(batchMenuHtml, /class="mdo-numeric-chip /);
  assert.doesNotMatch(batchMenuHtml, /type="range"/);
  assert.doesNotMatch(batchMenuHtml, /data-numeric-step=/);

  // 3. Slider `input` updates only live readout without mutating live output or re-rendering; `change` commits & clamps to feasible values
  const readoutMock = { innerHTML: "" };
  getEl("decision-menu").querySelector = (sel) => (sel === '[data-numeric-readout="workers"]' ? readoutMock : null);
  ctx.openDecisionMenu("workers", triggerBtn);
  const workersSlider = {
    disabled: false,
    value: "125",
    getAttribute(attr) {
      if (attr === "data-numeric-slider") return "workers";
      if (attr === "data-slider-mode") return "value";
      return null;
    },
  };
  for (const handler of ctx._listeners.input || []) {
    handler({ target: workersSlider });
  }
  assert.match(readoutMock.innerHTML, />125</);
  assert.match(ctx.computeLiveOutput(), /workers:[\s\S]*?selected:\s*20\n/);
  for (const handler of ctx._listeners.change || []) {
    handler({ target: workersSlider });
  }
  assert.match(ctx.computeLiveOutput(), /workers:[\s\S]*?selected:\s*125\n/);

  // 4. Move discrete slider for `batch_size` (`index` mode, index 3 -> 64) via `change`
  const batchSlider = {
    disabled: false,
    value: "3",
    getAttribute(attr) {
      if (attr === "data-numeric-slider") return "batch_size";
      if (attr === "data-slider-mode") return "index";
      return null;
    },
  };
  for (const handler of ctx._listeners.change || []) {
    handler({ target: batchSlider });
  }
  assert.match(ctx.computeLiveOutput(), /batch_size:[\s\S]*?selected:\s*64\n/);

  // Under batch_size == 64, workers feasible bounds narrow to [100, 200]!
  assert.match(getEl("pane-interactive").innerHTML, /\[100, 200\]/);

  // 5. Compile resolved document to plain .md with scalar numbers and formatted <Value>
  const compiledMd = compileToMarkdown(ctx.computeLiveOutput());
  assert.match(compiledMd, /Run 2 replicas \(cost \$5\.00\), batch 64, pool 125\./);
  assert.match(compiledMd, /### Decision — Replicas: 2/);
  assert.match(compiledMd, /### Decision — Batch Size: 64/);
  assert.match(compiledMd, /### Decision — Worker Pool: 125/);

  // 6. Clear `replicas` back to `selected: null`
  const clearReplicasBtn = {
    getAttribute(attr) {
      return attr === "data-clear-decision" ? "replicas" : null;
    },
  };
  fireClick(clearReplicasBtn, "[data-clear-decision]");
  assert.match(ctx.computeLiveOutput(), /replicas:[\s\S]*?selected:\s*null\n/);
});

test("renderInteractiveHtml VM — Ctrl+F / Cmd+F find bar searches Compiled .md and .mdo views with highlighting and navigation", () => {
  const html = renderInteractiveHtml(SAMPLE_MDO, { vscodeWebview: true, activeFile: "examples/doc.mdo" });
  const scriptBlocks = Array.from(html.matchAll(/<script>([\s\S]*?)<\/script>/g));
  assert.equal(scriptBlocks.length, 1);

  const elements = new Map();
  const documentListeners = {};
  const makeClassList = (initial = []) => {
    const set = new Set(initial);
    return {
      add: (...names) => names.forEach((n) => set.add(n)),
      remove: (...names) => names.forEach((n) => set.delete(n)),
      toggle: (name, force) => {
        if (force === undefined) {
          if (set.has(name)) { set.delete(name); return false; }
          set.add(name); return true;
        }
        if (force) set.add(name); else set.delete(name);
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
        attrs: {},
        listeners: {},
        classList: makeClassList(["hidden"]),
        addEventListener(type, fn) {
          this.listeners[type] = this.listeners[type] || [];
          this.listeners[type].push(fn);
        },
        setAttribute(k, v) { this.attrs[k] = v; },
        getAttribute(k) { return this.attrs[k] ?? null; },
        focus() {},
        select() {},
        querySelector: () => null,
        querySelectorAll: () => [],
        getBoundingClientRect: () => ({ left: 0, right: 100, top: 0, bottom: 20 }),
      });
    }
    return elements.get(id);
  };

  const ctx = vm.createContext({
    URLSearchParams,
    acquireVsCodeApi: () => ({ postMessage() {} }),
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
    window: { innerWidth: 1024, innerHeight: 768, addEventListener() {} },
    navigator: { clipboard: { writeText: async () => {} } },
    setTimeout,
    console,
  });
  vm.runInContext(scriptBlocks[0][1], ctx);

  const fireClick = (target) => {
    const wrapped = {
      ...target,
      closest(sel) {
        if (sel === "button" && (target.id || target.getAttribute)) return wrapped;
        return null;
      },
    };
    for (const handler of documentListeners.click || []) {
      handler({ target: wrapped });
    }
  };

  const findBar = getEl("mdo-find-bar");
  const findInput = getEl("mdo-find-input");
  const findCount = getEl("mdo-find-count");
  const mdOutput = getEl("md-output");
  const sourceOutput = getEl("source-output");
  let focusCount = 0;
  let selectCount = 0;
  findInput.focus = () => { focusCount += 1; };
  findInput.select = () => { selectCount += 1; };

  const fireKeydown = (targetListeners, event) => {
    let prevented = false;
    for (const handler of targetListeners || []) {
      handler({
        ...event,
        preventDefault() {
          prevented = true;
        },
      });
    }
    return prevented;
  };

  // 1. Ctrl+F in Preview (interactive) tab does not open the find bar
  const preventedInPreview = fireKeydown(documentListeners.keydown, { key: "f", ctrlKey: true, shiftKey: false, altKey: false });
  assert.equal(preventedInPreview, false);
  assert.equal(findBar.classList.contains("hidden"), true);

  // 2. Switch to Compiled .md tab and press Ctrl+F
  fireClick({ getAttribute: (a) => (a === "data-tab" ? "markdown" : null) });
  const preventedInMd = fireKeydown(documentListeners.keydown, { key: "f", ctrlKey: true, shiftKey: false, altKey: false });
  assert.equal(preventedInMd, true);
  assert.equal(findBar.classList.contains("hidden"), false);
  assert.equal(focusCount, 1);
  assert.equal(selectCount, 1);
  assert.equal(findCount.textContent, "0/0");

  // 3. Type search query ("sqlite") into #mdo-find-input and verify case-insensitive highlights + navigation
  findInput.value = "sqlite";
  for (const handler of findInput.listeners.input || []) {
    handler({ target: findInput });
  }
  const mdMarks = mdOutput.innerHTML.match(/<mark class="mdo-find-match/g) || [];
  assert.ok(mdMarks.length >= 2, "Expected at least 2 matches for 'sqlite' in Compiled .md");
  assert.equal(findCount.textContent, `1/${mdMarks.length}`);
  assert.match(mdOutput.innerHTML, /<mark class="mdo-find-match mdo-find-match-active" data-find-idx="0">[^<]+<\/mark>/);

  // Navigate next with Enter, then previous with Shift+Enter (wrapping around)
  fireKeydown(findInput.listeners.keydown, { key: "Enter", shiftKey: false });
  assert.equal(findCount.textContent, `2/${mdMarks.length}`);
  assert.match(mdOutput.innerHTML, /<mark class="mdo-find-match mdo-find-match-active" data-find-idx="1">/);

  fireKeydown(findInput.listeners.keydown, { key: "Enter", shiftKey: true });
  assert.equal(findCount.textContent, `1/${mdMarks.length}`);
  fireKeydown(findInput.listeners.keydown, { key: "Enter", shiftKey: true });
  assert.equal(findCount.textContent, `${mdMarks.length}/${mdMarks.length}`);

  // 4. Case-sensitive toggle filters out lowercase "sqlite" in Compiled .md (only "SQLite" exists there)
  fireClick({ id: "mdo-find-case", getAttribute: () => null });
  assert.equal(findCount.textContent, "No results");
  assert.equal(getEl("mdo-find-case").classList.contains("mdo-find-btn-active"), true);

  // Toggle case sensitivity back off and verify matches return
  fireClick({ id: "mdo-find-case", getAttribute: () => null });
  assert.equal(findCount.textContent, `1/${mdMarks.length}`);

  // 5. No-match query displays "No results"
  findInput.value = "zzz_nonexistent_token_zzz";
  for (const handler of findInput.listeners.input || []) {
    handler({ target: findInput });
  }
  assert.equal(findCount.textContent, "No results");

  // 6. Switch to .mdo source tab, search for "sqlite", and test Escape + Cmd+F re-open
  findInput.value = "sqlite";
  for (const handler of findInput.listeners.input || []) {
    handler({ target: findInput });
  }
  fireClick({ getAttribute: (a) => (a === "data-tab" ? "source" : null) });
  assert.equal(findBar.classList.contains("hidden"), false);
  const srcMarks = sourceOutput.innerHTML.match(/<mark class="mdo-find-match/g) || [];
  assert.ok(srcMarks.length >= 1, "Expected matches in .mdo source tab");
  assert.equal(findCount.textContent, `1/${srcMarks.length}`);

  // Escape closes find bar and clears <mark> tags
  fireKeydown(findInput.listeners.keydown, { key: "Escape" });
  assert.equal(findBar.classList.contains("hidden"), true);
  assert.match(sourceOutput.textContent, /selected: "?sqlite"?/);

  // Cmd+F (metaKey) re-opens find bar in .mdo view
  const preventedCmdF = fireKeydown(documentListeners.keydown, { key: "f", metaKey: true, ctrlKey: false, shiftKey: false, altKey: false });
  assert.equal(preventedCmdF, true);
  assert.equal(findBar.classList.contains("hidden"), false);

  // 7. Switching back to Preview tab hides the find bar
  fireClick({ getAttribute: (a) => (a === "data-tab" ? "interactive" : null) });
  assert.equal(findBar.classList.contains("hidden"), true);
});

test("renderInteractiveHtml VM — allows direct editing in .mdo view with inline validation, host sync, and Undo/Redo", async () => {
  const html = renderInteractiveHtml(SAMPLE_MDO, { vscodeWebview: true, activeFile: "test.mdo" });
  assert.match(html, /<textarea id="source-editor"[^>]*>/);
  assert.match(html, /<div id="source-validation-error" role="alert" class="hidden mdo-banner-error"><\/div>/);

  const scriptBlocks = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.equal(scriptBlocks.length, 1);

  /** @type {Record<string, Array<(event: any) => void>>} */
  const documentListeners = {};
  /** @type {Record<string, Array<(event: any) => void>>} */
  const windowListeners = {};
  const elements = new Map();
  const makeClassList = (initial = []) => {
    const set = new Set(initial);
    return {
      add: (...names) => names.forEach((n) => set.add(n)),
      remove: (...names) => names.forEach((n) => set.delete(n)),
      toggle: (name, force) => {
        if (force === undefined) {
          if (set.has(name)) { set.delete(name); return false; }
          set.add(name); return true;
        }
        if (force) set.add(name); else set.delete(name);
        return Boolean(force);
      },
      contains: (name) => set.has(name),
    };
  };
  const getEl = (id) => {
    if (!elements.has(id)) {
      const listeners = {};
      const attrs = {};
      elements.set(id, {
        id,
        value: "",
        checked: false,
        textContent: "",
        innerHTML: "",
        style: {},
        classList: makeClassList(id === "source-output" || id === "source-validation-error" ? ["hidden"] : []),
        listeners,
        addEventListener(type, fn) {
          listeners[type] = listeners[type] || [];
          listeners[type].push(fn);
        },
        setAttribute(k, v) { attrs[k] = String(v); },
        getAttribute(k) { return attrs[k] ?? null; },
        querySelector: () => null,
        querySelectorAll: () => [],
        getBoundingClientRect: () => ({ left: 0, right: 100, top: 0, bottom: 20 }),
      });
    }
    return elements.get(id);
  };

  /** @type {any[]} */
  const postedMessages = [];
  const ctx = vm.createContext({
    URLSearchParams,
    acquireVsCodeApi: () => ({
      postMessage(msg) {
        postedMessages.push(msg);
      },
    }),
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
      addEventListener(type, fn) {
        windowListeners[type] = windowListeners[type] || [];
        windowListeners[type].push(fn);
      },
    },
    navigator: { clipboard: { writeText: async () => {} } },
    setTimeout,
    console,
  });
  vm.runInContext(scriptBlocks[0][1], ctx);

  const fireClick = (target) => {
    const wrapped = {
      ...target,
      closest(sel) {
        if (sel === "button" && (target.id || target.getAttribute)) return wrapped;
        return null;
      },
    };
    for (const handler of documentListeners.click || []) {
      handler({ target: wrapped });
    }
  };

  const sourceEditor = getEl("source-editor");
  const sourceOutput = getEl("source-output");
  const errorBox = getEl("source-validation-error");

  // 1. Switch to .mdo tab -> #source-editor is visible and populated, #source-output is hidden
  fireClick({ getAttribute: (a) => (a === "data-tab" ? "source" : null) });
  assert.equal(sourceEditor.classList.contains("hidden"), false);
  assert.equal(sourceOutput.classList.contains("hidden"), true);
  assert.equal(errorBox.classList.contains("hidden"), true);
  assert.equal(sourceEditor.value, SAMPLE_MDO);

  // 2. Edit directly in #source-editor with valid change -> syncs incremental edit to host & updates Preview
  const editedValid = SAMPLE_MDO.replace("programming language", "programming language in production");
  assert.notEqual(editedValid, SAMPLE_MDO);
  sourceEditor.value = editedValid;
  for (const fn of sourceEditor.listeners.input || []) {
    fn({ target: sourceEditor });
  }
  assert.equal(errorBox.classList.contains("hidden"), true);
  assert.equal(sourceEditor.getAttribute("aria-invalid"), "false");
  assert.equal(postedMessages.length, 1);
  assert.equal(postedMessages[0].type, "syncDocument");
  assert.equal(postedMessages[0].content, editedValid);
  assert.ok(Array.isArray(postedMessages[0].edits) && postedMessages[0].edits.length === 1);
  assert.equal(postedMessages[0].edits[0].newText, "in production ");

  // 3. Invalid edit in #source-editor -> shows inline error, preserves draft, does NOT sync invalid content
  const invalidDraft = editedValid.replace("</When>", "");
  sourceEditor.value = invalidDraft;
  for (const fn of sourceEditor.listeners.input || []) {
    fn({ target: sourceEditor });
  }
  assert.equal(errorBox.classList.contains("hidden"), false);
  assert.ok(errorBox.textContent.length > 0);
  assert.equal(sourceEditor.getAttribute("aria-invalid"), "true");
  assert.equal(sourceEditor.value, invalidDraft);
  assert.equal(postedMessages.length, 1);

  // 4. Fixing the invalid edit clears the inline error and syncs to host
  const fixedDraft = editedValid.replace("in production", "in staging");
  assert.notEqual(fixedDraft, editedValid);
  sourceEditor.value = fixedDraft;
  for (const fn of sourceEditor.listeners.input || []) {
    fn({ target: sourceEditor });
  }
  assert.equal(errorBox.classList.contains("hidden"), true);
  assert.equal(sourceEditor.getAttribute("aria-invalid"), "false");
  assert.equal(postedMessages.length, 2);
  assert.equal(postedMessages[1].content, fixedDraft);

  // 5. Ctrl+Z inside #source-editor is left to native textarea Undo/Redo; Ctrl+Z outside sends undo to host
  let preventedInside = false;
  for (const fn of documentListeners.keydown || []) {
    fn({
      key: "z",
      ctrlKey: true,
      metaKey: false,
      shiftKey: false,
      altKey: false,
      target: { closest: (sel) => (sel.includes("textarea") ? sourceEditor : null) },
      preventDefault() { preventedInside = true; },
    });
  }
  assert.equal(preventedInside, false);
  assert.equal(postedMessages.length, 2);

  let preventedOutside = false;
  for (const fn of documentListeners.keydown || []) {
    fn({
      key: "z",
      ctrlKey: true,
      metaKey: false,
      shiftKey: false,
      altKey: false,
      target: { closest: () => null },
      preventDefault() { preventedOutside = true; },
    });
  }
  assert.equal(preventedOutside, true);
  assert.equal(postedMessages.length, 3);
  assert.equal(postedMessages[2].type, "undo");

  // 6. externalUpdate from host (e.g. after undo) updates #source-editor.value
  for (const fn of windowListeners.message || []) {
    fn({ data: { type: "externalUpdate", rawSource: SAMPLE_MDO } });
  }
  assert.equal(sourceEditor.value, SAMPLE_MDO);
  assert.equal(errorBox.classList.contains("hidden"), true);

  // 7. MCP App mode: direct edit pushes to localUndoStack, persists via mdo_save_file, and Undo/Redo restores #source-editor
  const mcpHtml = renderInteractiveHtml(SAMPLE_MDO, {
    mcpAppMode: true,
    activeFile: "test.mdo",
  });
  const mcpScripts = [...mcpHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  const mcpDocListeners = {};
  const mcpEls = new Map();
  const getMcpEl = (id) => {
    if (!mcpEls.has(id)) {
      const listeners = {};
      const attrs = {};
      mcpEls.set(id, {
        id,
        value: "",
        checked: false,
        textContent: "",
        innerHTML: "",
        style: {},
        classList: makeClassList(id === "source-output" || id === "source-validation-error" ? ["hidden"] : []),
        listeners,
        addEventListener(t, fn) { listeners[t] = listeners[t] || []; listeners[t].push(fn); },
        setAttribute(k, v) { attrs[k] = String(v); },
        getAttribute(k) { return attrs[k] ?? null; },
        querySelector: () => null,
        querySelectorAll: () => [],
      });
    }
    return mcpEls.get(id);
  };
  const mcpSaves = [];
  const mockMcpSdk = {
    App: class MockSourceEditApp {
      async connect() {}
      getHostContext() { return { theme: "dark" }; }
      getHostCapabilities() { return { serverTools: {} }; }
      async callServerTool(req) {
        if (req.name === "mdo_save_file") mcpSaves.push(req.arguments);
        return { structuredContent: { ok: true } };
      }
    },
    applyDocumentTheme() {},
    applyHostStyleVariables() {},
  };
  const mcpCtx = vm.createContext({
    URL,
    URLSearchParams,
    window: {
      __MDO_MCP_APP_SDK__: mockMcpSdk,
      location: { search: "" },
      innerWidth: 1024,
      innerHeight: 768,
      addEventListener() {},
    },
    document: {
      title: "",
      getElementById: getMcpEl,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener(t, fn) { mcpDocListeners[t] = mcpDocListeners[t] || []; mcpDocListeners[t].push(fn); },
    },
    navigator: { clipboard: { writeText: async () => {} } },
    setTimeout,
    console,
  });
  vm.runInContext(mcpScripts[0][1], mcpCtx);
  await new Promise((r) => setImmediate(r));
  const mcpEditor = getMcpEl("source-editor");
  for (const fn of mcpDocListeners.click || []) {
    fn({
      target: {
        getAttribute: (a) => (a === "data-tab" ? "source" : null),
        closest(sel) { return sel === "button" ? this : null; },
      },
    });
  }
  mcpEditor.value = editedValid;
  for (const fn of mcpEditor.listeners.input || []) {
    fn({ target: mcpEditor });
  }
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(mcpSaves.length, 1);
  assert.equal(mcpSaves[0].content, editedValid);
  assert.equal(mcpCtx.performLocalUndo(), true);
  assert.equal(mcpEditor.value, SAMPLE_MDO);
  assert.equal(mcpCtx.performLocalRedo(), true);
  assert.equal(mcpEditor.value, editedValid);
});

test("renderInteractiveHtml single-row toolbar VM — borderless underline tabs, lock badge, reactive switch, comments badge, and undo/redo disabled state", () => {
  const html = renderInteractiveHtml(SAMPLE_MDO, {
    mcpAppMode: true,
    activeFile: "examples/pcb-sensor-node.mdo",
  });
  assert.match(html, /height:\s*40px;/);
  assert.match(html, /flex-wrap:\s*nowrap;/);
  assert.doesNotMatch(html, /id="sidecar-file-select"/);
  assert.doesNotMatch(html, /id="sidecar-file-pill"/);
  assert.match(html, /id="maturity-badge"/);
  assert.match(
    html,
    /#mdo-top-panel #maturity-badge\s*\{[^}]*background:\s*color-mix\(in srgb,\s*var\(--foreground\)\s*18%,\s*transparent\);[^}]*color:\s*var\(--foreground\);[^}]*border:\s*1px solid transparent;[^}]*box-shadow:\s*inset 0 1px 0 rgba\(255,\s*255,\s*255,\s*0\.06\);/
  );
  assert.doesNotMatch(
    html,
    /#mdo-top-panel #maturity-badge\s*\{[^}]*var\(--success\)/
  );
  assert.match(html, /id="maturity-count"/);
  assert.match(html, /class="mdo-lock-icon"/);

  const { ctx, elements } = runViewerScriptInVm(html);
  assert.equal(elements.get("maturity-count").textContent, "1/2");
  assert.equal(elements.get("maturity-badge").title, "1/2 decisions locked");
  assert.equal(elements.get("comments-count").textContent, "0");
  assert.equal(elements.get("comments-count").classList.contains("hidden"), true);
  assert.equal(elements.get("btn-toggle-comments").title, "Comments (0)");
  assert.equal(elements.get("btn-undo").disabled, true);
  assert.equal(elements.get("btn-redo").disabled, true);
  assert.equal(elements.get("toggle-reactive").classList.contains("mdo-toolbar-btn-active"), false);

  // Toggling reactive bounds via state + renderAll updates active class
  assert.equal(vm.runInContext("state.highlightReactive", ctx), false);
  vm.runInContext("state.highlightReactive = true; renderAll();", ctx);
  assert.equal(elements.get("toggle-reactive").classList.contains("mdo-toolbar-btn-active"), true);

  // Applying a mutation enables Undo while keeping Redo disabled, and undoing flips them
  vm.runInContext('applySourceMutation(spliceDecisionSelection(liveSource, "db", "postgres", parsedAst)); renderAll();', ctx);
  assert.equal(elements.get("btn-undo").disabled, false);
  assert.equal(elements.get("btn-redo").disabled, true);
  assert.equal(ctx.performLocalUndo(), true);
  assert.equal(elements.get("btn-undo").disabled, true);
  assert.equal(elements.get("btn-redo").disabled, false);
});

test("renderInteractiveHtml hover simplification VM — removes shimmer/live-implication preview (issue #52)", () => {
  const shimmerDoc = [
    "---",
    'title: "Hover Shimmer Spec"',
    'version: "1.0.0"',
    "decisions:",
    "  tier:",
    '    label: "Service Tier"',
    "    type: select",
    "    status: open",
    "    selected: null",
    "    options:",
    "      pro:",
    '        label: "Pro Plan"',
    "      free:",
    '        label: "Free Plan"',
    "  region:",
    '    label: "Region"',
    "    type: select",
    "    status: open",
    "    selected: null",
    "    options:",
    "      dedicated:",
    '        label: "Dedicated EU"',
    "      shared:",
    '        label: "Shared US"',
    "  replicas:",
    '    label: "Replicas"',
    "    type: integer",
    "    min: 1",
    "    max: 5",
    "    step: 1",
    "    status: open",
    "    selected: null",
    "  sla:",
    '    label: "99.99% SLA"',
    "    type: boolean",
    "    status: open",
    "    selected: null",
    "  ads:",
    '    label: "Sponsored Ads"',
    "    type: boolean",
    "    status: open",
    "    selected: null",
    "constraints:",
    '  - "tier == pro => region == dedicated"',
    '  - "tier == pro => replicas >= 5"',
    '  - "tier == pro => sla"',
    '  - "tier == pro => !ads"',
    "---",
    "",
    "# Plan",
    "",
    'Tier: <Decision id="tier" />',
    'Region: <Decision id="region" />',
    'Replicas: <Decision id="replicas" />',
    'SLA: <Decision id="sla" />',
    'Ads: <Decision id="ads" />',
    'Replica cost: <Value expr="replicas * 10" />',
    "",
    '<When expr="tier == pro">',
    "Pro features active.",
    "</When>",
    '<When expr="tier == free">',
    "Free tier active.",
    "</When>",
    "",
  ].join("\n");

  const html = renderInteractiveHtml(shimmerDoc);
  assert.doesNotMatch(html, /@keyframes mdoSweepShimmer\s*\{/);
  assert.doesNotMatch(html, /\.mdo-shimmer-green\s*\{/);
  assert.doesNotMatch(html, /\.mdo-shimmer-gray\s*\{/);
  assert.doesNotMatch(html, /\.mdo-value-chip\.mdo-value-hover-preview\s*\{/);

  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, "Expected inline runtime script");

  const makeClassList = (initial = []) => {
    const set = new Set(initial);
    return {
      add: (...names) => names.forEach((n) => set.add(n)),
      remove: (...names) => names.forEach((n) => set.delete(n)),
      toggle: (name, force) => {
        if (force === undefined) {
          if (set.has(name)) set.delete(name);
          else set.add(name);
        } else if (force) set.add(name);
        else set.delete(name);
      },
      contains: (name) => set.has(name),
    };
  };

  const makeNode = (attrs = {}, classes = [], textContent = "") => {
    const map = new Map(Object.entries(attrs));
    const listeners = {};
    return {
      classList: makeClassList(classes),
      textContent,
      innerHTML: "",
      value: "",
      style: {},
      getAttribute: (k) => (map.has(k) ? map.get(k) : null),
      setAttribute: (k, v) => map.set(k, String(v)),
      removeAttribute: (k) => map.delete(k),
      closest: () => null,
      addEventListener: (type, fn) => {
        listeners[type] = listeners[type] || [];
        listeners[type].push(fn);
      },
      _listeners: listeners,
      querySelector: () => null,
      querySelectorAll: () => [],
      getBoundingClientRect: () => ({ top: 100, left: 100, bottom: 120, right: 200, width: 100, height: 20 }),
    };
  };

  const tierLabel = makeNode({}, ["mdo-pill-title"], "Service Tier?");
  const tierPill = makeNode({ "data-decision-trigger": "tier", "data-decision-id": "tier" }, ["mdo-decision-pill", "mdo-pill-undecided"]);
  tierPill.querySelector = (sel) => (sel.includes("mdo-pill-title") ? tierLabel : null);

  const regionLabel = makeNode({}, ["mdo-pill-title"], "Region?");
  const regionPill = makeNode({ "data-decision-trigger": "region", "data-decision-id": "region" }, ["mdo-decision-pill", "mdo-pill-undecided"]);
  regionPill.querySelector = (sel) => (sel.includes("mdo-pill-title") ? regionLabel : null);

  const replicasLabel = makeNode({}, ["mdo-pill-title"], "Replicas?");
  const replicasOuterPill = makeNode({ "data-decision-id": "replicas" }, ["mdo-decision-pill", "mdo-numeric-pill", "mdo-pill-undecided"]);
  const replicasTrigger = makeNode({ "data-decision-trigger": "replicas", "data-decision-id": "replicas" }, ["mdo-numeric-trigger"]);
  replicasTrigger.querySelector = (sel) => (sel.includes("mdo-pill-title") ? replicasLabel : null);
  replicasTrigger.closest = (sel) => (sel === ".mdo-decision-pill" ? replicasOuterPill : null);

  const slaLabel = makeNode({}, ["mdo-pill-title"], "99.99% SLA?");
  const slaPill = makeNode({ "data-decision-trigger": "sla", "data-decision-id": "sla", "data-decision-type": "boolean" }, ["mdo-decision-pill", "mdo-boolean-pill", "mdo-pill-undecided"]);
  slaPill.querySelector = (sel) => (sel.includes("mdo-pill-title") ? slaLabel : null);

  const adsLabel = makeNode({}, ["mdo-pill-title"], "Sponsored Ads?");
  const adsPill = makeNode({ "data-decision-trigger": "ads", "data-decision-id": "ads", "data-decision-type": "boolean" }, ["mdo-decision-pill", "mdo-boolean-pill", "mdo-pill-undecided"]);
  adsPill.querySelector = (sel) => (sel.includes("mdo-pill-title") ? adsLabel : null);

  const valueChip = makeNode({ "data-expression": "replicas * 10" }, ["mdo-value-chip", "mdo-value-range"], "10–50");
  const valueEl = makeNode({ "data-expression": "replicas * 10" }, ["mdo-value"]);
  valueEl.querySelector = (sel) => (sel === ".mdo-value-chip" ? valueChip : null);

  const allTriggers = [tierPill, regionPill, replicasTrigger, slaPill, adsPill];
  const allPills = [tierPill, regionPill, replicasOuterPill, slaPill, adsPill];

  const branchBtnPro = makeNode({
    "data-decision-id": "tier",
    "data-option-id": "pro",
    "data-when-group": "when-group-0",
    "data-when-branch": "when-group-0:0",
  }, ["mdo-when-branch-btn"]);
  branchBtnPro.closest = (sel) => (sel.includes("mdo-when-branch-btn") ? branchBtnPro : null);

  const paneInteractive = makeNode({});
  paneInteractive.querySelectorAll = (sel) => {
    if (sel === "[data-when-branch]") return [branchBtnPro];
    return [];
  };

  const elements = new Map();
  const getEl = (id) => {
    if (id === "pane-interactive") return paneInteractive;
    if (!elements.has(id)) elements.set(id, makeNode({ id }));
    return elements.get(id);
  };

  const documentListeners = {};
  const ctx = vm.createContext({
    console,
    setTimeout,
    clearTimeout,
    acquireVsCodeApi: () => ({ postMessage: () => {} }),
    document: {
      getElementById: getEl,
      querySelector: () => null,
      querySelectorAll: (sel) => {
        if (sel === '[data-decision-trigger="tier"]') return [tierPill];
        if (sel === '[data-decision-trigger="region"]') return [regionPill];
        if (sel === '[data-decision-trigger="replicas"]') return [replicasTrigger];
        if (sel === '[data-decision-trigger="sla"]') return [slaPill];
        if (sel === '[data-decision-trigger="ads"]') return [adsPill];
        if (sel === "mdo-value[data-expression]") return [valueEl];
        if (sel === ".mdo-value-chip.mdo-value-hover-preview") {
          return valueChip.classList.contains("mdo-value-hover-preview") ? [valueChip] : [];
        }
        if (sel === "[data-decision-trigger].mdo-decision-hover-preview") {
          return allTriggers.filter((el) => el.classList.contains("mdo-decision-hover-preview"));
        }
        if (sel === ".mdo-decision-pill.mdo-decision-hover-preview") {
          return allPills.filter((el) => el.classList.contains("mdo-decision-hover-preview"));
        }
        if (sel === "[data-decision-trigger].mdo-decision-hover-target") {
          return allTriggers.filter((el) => el.classList.contains("mdo-decision-hover-target"));
        }
        return [];
      },
      addEventListener: (type, fn) => {
        documentListeners[type] = documentListeners[type] || [];
        documentListeners[type].push(fn);
      },
    },
    window: { innerWidth: 1024, innerHeight: 768, location: { search: "" }, addEventListener: () => {} },
  });

  vm.runInContext(scriptMatch[1], ctx);

  // Hovering "Pro" branch highlights the linked choice pill without changing its text, shimmer, or downstream SAT/PB mutation
  for (const fn of documentListeners.mouseover || []) fn({ target: branchBtnPro });

  // 1. Directly hovered select chip: label remains unchanged, highlighted, no shimmer
  assert.equal(tierLabel.textContent, "Service Tier?");
  assert.equal(tierPill.classList.contains("mdo-decision-hover-target"), true);
  assert.equal(tierPill.classList.contains("mdo-decision-hover-preview"), false);
  assert.equal(tierPill.classList.contains("mdo-shimmer-green"), false);

  // 2. Downstream choice chip remains untouched
  assert.equal(regionLabel.textContent, "Region?");
  assert.equal(regionPill.classList.contains("mdo-shimmer-green"), false);

  // 3. Downstream integer chip remains untouched
  assert.equal(replicasLabel.textContent, "Replicas?");
  assert.equal(replicasOuterPill.classList.contains("mdo-shimmer-green"), false);

  // 4. Downstream boolean true chip remains untouched
  assert.equal(slaLabel.textContent, "99.99% SLA?");
  assert.equal(slaPill.classList.contains("mdo-shimmer-green"), false);
  assert.equal(slaPill.classList.contains("mdo-decision-hover-preview-true"), false);

  // 5. Downstream boolean false chip remains untouched
  assert.equal(adsLabel.textContent, "Sponsored Ads?");
  assert.equal(adsPill.classList.contains("mdo-shimmer-gray"), false);
  assert.equal(adsPill.classList.contains("mdo-decision-hover-preview-false"), false);

  // 6. <Value> chip remains untouched
  assert.equal(valueChip.textContent, "10–50");
  assert.equal(valueChip.classList.contains("mdo-value-hover-preview"), false);

  // Leaving restores original label on directly hovered pill
  for (const fn of documentListeners.mouseout || []) fn({ target: branchBtnPro, relatedTarget: null });

  assert.equal(tierLabel.textContent, "Service Tier?");
  assert.equal(tierPill.classList.contains("mdo-decision-hover-preview"), false);
});

test("renderInteractiveHtml downstream 5s Soft Halo Glow Pulse VM — pulses implied green/gray, narrowed/reopened amber, conflict red, changed <Value>, and newly revealed <When> while excluding trigger (issue #57)", () => {
  const haloDoc = [
    "---",
    'title: "Downstream Halo Spec"',
    'version: "1.0.0"',
    "decisions:",
    "  tier:",
    '    label: "Service Tier"',
    "    type: select",
    "    status: open",
    "    selected: null",
    "    options:",
    "      pro:",
    '        label: "Pro Plan"',
    "      free:",
    '        label: "Free Plan"',
    "  region:",
    '    label: "Region"',
    "    type: select",
    "    status: open",
    "    selected: null",
    "    options:",
    "      dedicated:",
    '        label: "Dedicated EU"',
    "      shared:",
    '        label: "Shared US"',
    "  replicas:",
    '    label: "Replicas"',
    "    type: integer",
    "    min: 1",
    "    max: 5",
    "    step: 1",
    "    status: open",
    "    selected: null",
    "  workers:",
    '    label: "Workers"',
    "    type: integer",
    "    min: 1",
    "    max: 10",
    "    step: 1",
    "    status: open",
    "    selected: null",
    "  sla:",
    '    label: "99.99% SLA"',
    "    type: boolean",
    "    status: open",
    "    selected: null",
    "  ads:",
    '    label: "Sponsored Ads"',
    "    type: boolean",
    "    status: open",
    "    selected: null",
    "  unrelated:",
    '    label: "Unrelated"',
    "    type: select",
    "    status: open",
    "    selected: null",
    "    options:",
    "      a:",
    '        label: "Alpha"',
    "      b:",
    '        label: "Beta"',
    "  always_on:",
    '    label: "Always On"',
    "    type: select",
    "    status: locked",
    '    selected: "yes"',
    "    options:",
    "      yes:",
    '        label: "Yes"',
    "      no:",
    '        label: "No"',
    "constraints:",
    '  - "tier == pro => region == dedicated"',
    '  - "tier == pro => replicas >= 5"',
    '  - "tier == pro => workers >= 3"',
    '  - "tier == pro => sla"',
    '  - "tier == pro => !ads"',
    '  - "sla => !ads"',
    '  - "replicas >= 5 => sla"',
    "---",
    "",
    "# Plan",
    "",
    'Tier: <Decision id="tier" />',
    'Region: <Decision id="region" />',
    'Replicas: <Decision id="replicas" />',
    'Workers: <Decision id="workers" />',
    'SLA: <Decision id="sla" />',
    'Ads: <Decision id="ads" />',
    'Unrelated: <Decision id="unrelated" />',
    'Always On: <Decision id="always_on" />',
    'Replica cost: <Value expr="replicas * 10" />',
    'Static cost: <Value expr="100" />',
    "",
    'Inline status: <When expr="tier == pro">Pro inline features enabled.</When>',
    "",
    '<When expr="tier == pro">',
    "",
    "Pro block features active.",
    "",
    "</When>",
    "",
    '<When expr="always_on == yes">Always visible text.</When>',
    "",
  ].join("\n");

  const html = renderInteractiveHtml(haloDoc);

  // 1. Verify exact CSS rules and reduced-motion fallback
  assert.match(html, /@keyframes mdoHaloGreen\s*\{/);
  assert.match(html, /@keyframes mdoHaloAmber\s*\{/);
  assert.match(html, /@keyframes mdoHaloError\s*\{/);
  assert.match(html, /@keyframes mdoHaloGray\s*\{/);
  assert.match(html, /\.mdo-halo-green\s*\{\s*animation:\s*mdoHaloGreen 1\.66s ease-in-out 3;\s*\}/);
  assert.match(html, /\.mdo-halo-amber\s*\{\s*animation:\s*mdoHaloAmber 1\.66s ease-in-out 3;\s*\}/);
  assert.match(html, /\.mdo-halo-error\s*\{\s*animation:\s*mdoHaloError 1\.66s ease-in-out 3;\s*\}/);
  assert.match(html, /\.mdo-halo-gray\s*\{\s*animation:\s*mdoHaloGray 1\.66s ease-in-out 3;\s*\}/);
  assert.match(html, /\.mdo-halo-text\s*\{[^}]*box-decoration-break:\s*clone;[^}]*-webkit-box-decoration-break:\s*clone;[^}]*background:\s*color-mix\(in srgb,\s*var\(--foreground\)\s*10%,\s*transparent\);[^}]*animation:\s*mdoHaloGray 1\.66s ease-in-out 3;/);
  // Regression (issue #61): .mdo-halo-* classes must have zero layout impact (no padding, margin, or border-width)
  const haloRuleMatches = [...html.matchAll(/\.mdo-halo-(?:green|amber|error|gray|text)\s*\{([^}]*)\}/g)];
  assert.ok(haloRuleMatches.length >= 5, "Expected CSS rules for all .mdo-halo-* classes");
  for (const [, body] of haloRuleMatches) {
    assert.doesNotMatch(body, /(?:^|[;\s])(?:padding|margin|border-width|border)(?:-(?:top|right|bottom|left))?\s*:/i, `Halo rule must not shift layout: ${body}`);
  }
  assert.match(html, /@media \(prefers-reduced-motion: reduce\)\s*\{[\s\S]*?animation:\s*none;/);

  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, "Expected inline runtime script");

  const makeClassList = (initial = []) => {
    const set = new Set(initial);
    return {
      add: (...names) => names.forEach((n) => set.add(n)),
      remove: (...names) => names.forEach((n) => set.delete(n)),
      toggle: (name, force) => {
        if (force === undefined) {
          if (set.has(name)) set.delete(name);
          else set.add(name);
        } else if (force) set.add(name);
        else set.delete(name);
      },
      contains: (name) => set.has(name),
      toArray: () => Array.from(set),
    };
  };

  const makeNode = (attrs = {}, classes = [], textContent = "") => {
    const map = new Map(Object.entries(attrs));
    const listeners = {};
    return {
      classList: makeClassList(classes),
      textContent,
      innerHTML: "",
      value: "",
      style: {},
      getAttribute: (k) => (map.has(k) ? map.get(k) : null),
      setAttribute: (k, v) => map.set(k, String(v)),
      removeAttribute: (k) => map.delete(k),
      closest: () => null,
      addEventListener: (type, fn) => {
        listeners[type] = listeners[type] || [];
        listeners[type].push(fn);
      },
      removeEventListener: (type, fn) => {
        if (!listeners[type]) return;
        listeners[type] = listeners[type].filter((item) => item !== fn);
      },
      dispatchEvent: (type) => {
        for (const fn of (listeners[type] || []).slice()) fn({ type });
      },
      _listeners: listeners,
      querySelector: () => null,
      querySelectorAll: () => [],
      getBoundingClientRect: () => ({ top: 100, left: 100, bottom: 120, right: 200, width: 100, height: 20 }),
    };
  };

  const parseAttrs = (rawAttrStr) => {
    const attrs = {};
    const attrRe = /([a-zA-Z0-9_-]+)="([^"]*)"/g;
    let m;
    while ((m = attrRe.exec(rawAttrStr)) !== null) {
      attrs[m[1]] = m[2]
        .replace(/&quot;/g, '"')
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&amp;/g, "&");
    }
    return attrs;
  };

  // Live DOM model synchronized from pane-interactive.innerHTML produced by renderMdastToHtml
  let livePills = new Map();
  let liveValues = [];
  let liveActiveWhens = [];

  const syncDomFromHtml = (renderedHtml) => {
    livePills = new Map();
    liveValues = [];
    liveActiveWhens = [];

    // Parse all .mdo-decision-pill elements (<button> or <span>)
    const pillRe = /<(?:button|span)\b([^>]*class="[^"]*\bmdo-decision-pill\b[^"]*"[^>]*)>/g;
    let m;
    while ((m = pillRe.exec(renderedHtml)) !== null) {
      const attrs = parseAttrs(m[1]);
      const classes = (attrs.class || "").split(/\s+/).filter(Boolean);
      const id = attrs["data-decision-id"];
      if (id) {
        const node = makeNode(attrs, classes);
        if (!livePills.has(id)) livePills.set(id, []);
        livePills.get(id).push(node);
      }
    }

    // Parse all <mdo-value ...><span class="mdo-value-chip ...">TEXT</span></mdo-value>
    const valueRe = /<mdo-value\b([^>]*)><span\b([^>]*)>([\s\S]*?)<\/span><\/mdo-value>/g;
    while ((m = valueRe.exec(renderedHtml)) !== null) {
      const outerAttrs = parseAttrs(m[1]);
      const chipAttrs = parseAttrs(m[2]);
      const chipClasses = (chipAttrs.class || "").split(/\s+/).filter(Boolean);
      const chipNode = makeNode(chipAttrs, chipClasses, m[3]);
      const outerNode = makeNode(outerAttrs, (outerAttrs.class || "").split(/\s+/).filter(Boolean), m[3]);
      outerNode.querySelector = (sel) => (sel === ".mdo-value-chip" ? chipNode : null);
      outerNode._chip = chipNode;
      liveValues.push(outerNode);
    }

    // Parse all active <mdo-when ... data-active="true" ...>
    const whenRe = /<mdo-when\b([^>]*)>/g;
    while ((m = whenRe.exec(renderedHtml)) !== null) {
      const attrs = parseAttrs(m[1]);
      if (attrs["data-active"] === "true") {
        const classes = (attrs.class || "").split(/\s+/).filter(Boolean);
        liveActiveWhens.push(makeNode(attrs, classes));
      }
    }
  };

  let paneHtml = "";
  const paneInteractive = makeNode({});
  Object.defineProperty(paneInteractive, "innerHTML", {
    get: () => paneHtml,
    set: (val) => {
      paneHtml = String(val || "");
      syncDomFromHtml(paneHtml);
    },
  });
  paneInteractive.querySelectorAll = (sel) => {
    const pillMatch = sel.match(/^\.mdo-decision-pill\[data-decision-id="([^"]+)"\]$/);
    if (pillMatch) return livePills.get(pillMatch[1]) || [];
    if (sel === "mdo-value[data-expression]") return liveValues;
    if (sel === 'mdo-when[data-active="true"]') return liveActiveWhens;
    return [];
  };

  const elements = new Map();
  const getEl = (id) => {
    if (id === "pane-interactive") return paneInteractive;
    if (!elements.has(id)) elements.set(id, makeNode({ id }));
    return elements.get(id);
  };

  let nextTimerId = 1;
  const scheduledTimers = new Map();
  const clearedTimerIds = [];
  const fakeSetTimeout = (fn, delay) => {
    const id = nextTimerId++;
    scheduledTimers.set(id, { fn, delay });
    return id;
  };
  const fakeClearTimeout = (id) => {
    clearedTimerIds.push(id);
    scheduledTimers.delete(id);
  };

  const documentListeners = {};
  const ctx = vm.createContext({
    console,
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    acquireVsCodeApi: () => ({ postMessage: () => {} }),
    document: {
      getElementById: getEl,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: (type, fn) => {
        documentListeners[type] = documentListeners[type] || [];
        documentListeners[type].push(fn);
      },
    },
    window: { innerWidth: 1024, innerHeight: 768, location: { search: "" }, addEventListener: () => {} },
  });

  vm.runInContext(scriptMatch[1], ctx);

  const clickPickOption = (decId, optId) => {
    const btn = makeNode({ "data-pick-decision": decId, "data-pick-option": optId });
    btn.closest = (sel) => (sel === "[data-pick-option]" ? btn : null);
    for (const fn of documentListeners.click || []) fn({ target: btn });
  };

  const getPill = (id) => (livePills.get(id) || [])[0];
  const hasAnyHalo = (node) =>
    ["mdo-halo-green", "mdo-halo-amber", "mdo-halo-error", "mdo-halo-gray", "mdo-halo-text"].some(
      (cls) => node.classList.contains(cls)
    );

  // --- Scenario A: Select tier = pro via dropdown ---
  clickPickOption("tier", "pro");

  // Triggering decision excluded
  assert.equal(hasAnyHalo(getPill("tier")), false, "Triggering decision tier must NOT pulse");
  // Unchanged decisions excluded
  assert.equal(hasAnyHalo(getPill("unrelated")), false, "Unchanged decision unrelated must NOT pulse");
  assert.equal(hasAnyHalo(getPill("always_on")), false, "Unchanged locked decision always_on must NOT pulse");
  // Implied Green chips (choice, integer, boolean true)
  assert.equal(getPill("region").classList.contains("mdo-halo-green"), true, "Implied select region should pulse green");
  assert.equal(getPill("replicas").classList.contains("mdo-halo-green"), true, "Implied integer replicas should pulse green");
  assert.equal(getPill("sla").classList.contains("mdo-halo-green"), true, "Implied boolean true sla should pulse green");
  // Implied Gray chip (boolean false)
  assert.equal(getPill("ads").classList.contains("mdo-halo-gray"), true, "Implied boolean false ads should pulse gray");
  // Narrowed undecided chip (amber)
  assert.equal(getPill("workers").classList.contains("mdo-halo-amber"), true, "Narrowed undecided workers should pulse amber");
  // Changed <Value> pulses gray; unchanged <Value> does not pulse
  const replicaCostVal = liveValues.find((v) => v.getAttribute("data-expression") === "replicas * 10");
  const staticCostVal = liveValues.find((v) => v.getAttribute("data-expression") === "100");
  assert.equal(replicaCostVal._chip.classList.contains("mdo-halo-gray"), true, "Changed <Value> chip should pulse gray");
  assert.equal(hasAnyHalo(staticCostVal._chip), false, "Unchanged <Value> chip must NOT pulse");
  // Newly revealed <When> (both inline and block) pulse with .mdo-halo-text; already-active <When> does not
  const inlineProWhen = liveActiveWhens.find((w) => w.getAttribute("data-expression") === "tier == pro" && w.getAttribute("data-layout") === "inline");
  const blockProWhen = liveActiveWhens.find((w) => w.getAttribute("data-expression") === "tier == pro" && w.getAttribute("data-layout") === "block");
  const alwaysOnWhen = liveActiveWhens.find((w) => w.getAttribute("data-expression") === "always_on == yes");
  assert.ok(inlineProWhen && blockProWhen && alwaysOnWhen, "Expected active inline, block, and always_on <When> elements");
  assert.equal(inlineProWhen.classList.contains("mdo-halo-text"), true, "Newly revealed inline <When> should pulse with mdo-halo-text");
  assert.equal(blockProWhen.classList.contains("mdo-halo-text"), true, "Newly revealed block <When> should pulse with mdo-halo-text");
  assert.equal(hasAnyHalo(alwaysOnWhen), false, "Already-active <When> must NOT pulse");

  // Timer scheduled for 5000ms; animationend clears individual element immediately
  assert.equal(scheduledTimers.size, 1);
  const [timer1Id, timer1] = Array.from(scheduledTimers.entries())[0];
  assert.equal(timer1.delay, 5000);
  getPill("region").dispatchEvent("animationend");
  assert.equal(hasAnyHalo(getPill("region")), false, "animationend should clean up halo class immediately");
  assert.equal(getPill("sla").classList.contains("mdo-halo-green"), true, "Other elements remain pulsed until 5000ms");

  // --- Scenario B: Mid-pulse change cancels previous timer & re-opens implied decisions to amber ---
  clickPickOption("tier", "pro"); // deselect tier -> null
  assert.equal(clearedTimerIds.includes(timer1Id), true, "Mid-pulse change must cancel previous 5000ms timer");
  assert.equal(hasAnyHalo(getPill("tier")), false, "Triggering decision tier still excluded on deselect");
  assert.equal(getPill("region").classList.contains("mdo-halo-amber"), true, "Re-opened region should pulse amber");
  assert.equal(getPill("replicas").classList.contains("mdo-halo-amber"), true, "Re-opened replicas should pulse amber");
  assert.equal(getPill("workers").classList.contains("mdo-halo-amber"), true, "Re-opened workers bounds should pulse amber");
  assert.equal(getPill("sla").classList.contains("mdo-halo-amber"), true, "Re-opened sla should pulse amber");
  assert.equal(getPill("ads").classList.contains("mdo-halo-amber"), true, "Re-opened ads should pulse amber");
  const reopenedVal = liveValues.find((v) => v.getAttribute("data-expression") === "replicas * 10");
  assert.equal(reopenedVal._chip.classList.contains("mdo-halo-gray"), true, "Reverted <Value> chip should pulse gray");

  // Firing the 5000ms timer cleans up all remaining halo classes
  assert.equal(scheduledTimers.size, 1);
  const [, timer2] = Array.from(scheduledTimers.entries())[0];
  assert.equal(timer2.delay, 5000);
  timer2.fn();
  for (const id of ["region", "replicas", "workers", "sla", "ads"]) {
    assert.equal(hasAnyHalo(getPill(id)), false, `${id} halo class must be cleared after 5000ms`);
  }
  assert.equal(hasAnyHalo(reopenedVal._chip), false, "<Value> halo class must be cleared after 5000ms");

  // --- Scenario C: Conflict chip pulses red (.mdo-halo-error) ---
  clickPickOption("region", "shared");
  clickPickOption("tier", "pro"); // conflicts with region == shared
  assert.equal(hasAnyHalo(getPill("tier")), false, "Triggering decision tier excluded even in conflict");
  assert.equal(getPill("region").classList.contains("mdo-halo-error"), true, "Downstream conflicted region should pulse red");

  // Clear conflict back to clean state
  clickPickOption("tier", "pro");
  clickPickOption("region", "shared");

  // --- Scenario D: Boolean pill click & Integer stepper trigger downstream halo pulses ---
  const slaTrigger = makeNode({ "data-decision-trigger": "sla", "data-decision-id": "sla", "data-decision-type": "boolean" });
  slaTrigger.closest = (sel) => (sel.includes("[data-decision-trigger]") ? slaTrigger : null);
  for (const fn of documentListeners.click || []) fn({ target: slaTrigger }); // cycles sla: null -> true, implying !ads
  assert.equal(hasAnyHalo(getPill("sla")), false, "Clicked boolean sla must NOT pulse");
  assert.equal(getPill("ads").classList.contains("mdo-halo-gray"), true, "Boolean click should pulse downstream implied-false ads gray");

  // Clear sla back to null (true -> false -> null)
  for (const fn of documentListeners.click || []) fn({ target: slaTrigger });
  for (const fn of documentListeners.click || []) fn({ target: slaTrigger });

  // Integer stepper on replicas (step up 5 times: null->1->2->3->4->5, at 5 it implies sla=true and ads=false)
  const incBtn = makeNode({ "data-numeric-step": "inc", "data-decision-id": "replicas" });
  incBtn.closest = (sel) => (sel === "[data-numeric-step]" ? incBtn : null);
  for (let i = 0; i < 5; i += 1) {
    for (const fn of documentListeners.click || []) fn({ target: incBtn });
  }
  assert.equal(hasAnyHalo(getPill("replicas")), false, "Stepped integer replicas must NOT pulse");
  assert.equal(getPill("sla").classList.contains("mdo-halo-green"), true, "Integer stepper should pulse downstream implied-true sla green");
  assert.equal(getPill("ads").classList.contains("mdo-halo-gray"), true, "Integer stepper should pulse downstream implied-false ads gray");
});

test("renderInteractiveHtml <When> indicator & compound branch hover VM — glows linked <Decision> pills with state-matched Soft Halo Glow (issue #58)", () => {
  const doc = `---
title: "When Halo Hover Test"
decisions:
  fat:
    label: "Cooking Fat"
    status: "open"
    selected: null
    options:
      butter:
        label: "Unsalted Butter"
      olive_oil:
        label: "Olive Oil"
  toast_side:
    label: "Toast"
    type: boolean
    status: "open"
    selected: null
  locked_opt:
    label: "Locked Opt"
    status: "locked"
    selected: a
    options:
      a:
        label: "A"
      b:
        label: "B"
---

Fat: <Decision id="fat" />
Toast: <Decision id="toast_side" />
Locked: <Decision id="locked_opt" />

<When expr="fat == butter && toast_side == false">
Compound branch.
</When>

<When expr="locked_opt == b">
Locked branch.
</When>
`;
  const html = renderInteractiveHtml(doc, { vscodeWebview: true });
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch);

  const makeClassList = (initial = []) => {
    const set = new Set(initial);
    return {
      add: (...names) => names.forEach((n) => set.add(n)),
      remove: (...names) => names.forEach((n) => set.delete(n)),
      toggle: (name, force) => {
        if (force === undefined) {
          if (set.has(name)) set.delete(name);
          else set.add(name);
        } else if (force) set.add(name);
        else set.delete(name);
      },
      contains: (name) => set.has(name),
    };
  };

  const makeNode = (attrs = {}, classes = []) => {
    const map = new Map(Object.entries(attrs));
    const node = {
      classList: makeClassList(classes),
      textContent: "",
      innerHTML: "",
      value: "",
      style: {},
      getAttribute: (k) => (map.has(k) ? map.get(k) : null),
      setAttribute: (k, v) => map.set(k, String(v)),
      removeAttribute: (k) => map.delete(k),
      addEventListener: () => {},
      querySelector: () => null,
      querySelectorAll: () => [],
      getBoundingClientRect: () => ({ top: 100, left: 100, bottom: 120, right: 200, width: 100, height: 20 }),
      closest: (sel) => {
        const parts = sel.split(",").map((s) => s.trim());
        for (const p of parts) {
          const m = p.match(/^\.([a-z0-9_-]+)\[([a-z0-9-]+)\]$/i);
          if (m && node.classList.contains(m[1]) && map.has(m[2])) return node;
        }
        return null;
      },
    };
    return node;
  };

  const fatPill = makeNode({ "data-decision-trigger": "fat" }, ["mdo-decision-pill", "mdo-pill-undecided"]);
  const toastPill = makeNode({ "data-decision-trigger": "toast_side" }, ["mdo-decision-pill", "mdo-pill-open"]);
  const lockedPill = makeNode({ "data-decision-trigger": "locked_opt" }, ["mdo-decision-pill", "mdo-pill-locked"]);
  const allPills = { fat: fatPill, toast_side: toastPill, locked_opt: lockedPill };

  const compoundTitle = makeNode({ "data-decision-ids": "fat,toast_side" }, ["mdo-when-group-title"]);
  const lockedTitle = makeNode({ "data-decision-ids": "locked_opt" }, ["mdo-when-group-title"]);

  const elements = new Map();
  const getEl = (id) => {
    if (!elements.has(id)) elements.set(id, makeNode({ id }));
    return elements.get(id);
  };

  const documentListeners = {};
  const ctx = vm.createContext({
    console,
    setTimeout,
    clearTimeout,
    acquireVsCodeApi: () => ({ postMessage: () => {} }),
    document: {
      getElementById: getEl,
      querySelector: () => null,
      querySelectorAll: (sel) => {
        const m = sel.match(/^\[data-decision-trigger="([^"]+)"\]$/);
        if (m && allPills[m[1]]) return [allPills[m[1]]];
        if (sel === "[data-decision-trigger].mdo-decision-hover-target") {
          return Object.values(allPills).filter((p) => p.classList.contains("mdo-decision-hover-target"));
        }
        return [];
      },
      addEventListener: (type, fn) => {
        documentListeners[type] = documentListeners[type] || [];
        documentListeners[type].push(fn);
      },
    },
    window: { innerWidth: 1024, innerHeight: 768, location: { search: "" }, addEventListener: () => {} },
  });

  vm.runInContext(scriptMatch[1], ctx);

  assert.match(getEl("pane-interactive").innerHTML, /data-decision-ids="fat,toast_side"/);

  // Hovering compound ● WHEN indicator glows undecided fat (amber) and undecided toast_side (amber) continuously
  for (const fn of documentListeners.mouseover || []) fn({ target: compoundTitle });
  assert.equal(fatPill.classList.contains("mdo-halo-amber"), true);
  assert.equal(fatPill.classList.contains("mdo-halo-continuous"), true);
  assert.equal(toastPill.classList.contains("mdo-halo-amber"), true);
  assert.equal(toastPill.classList.contains("mdo-halo-continuous"), true);
  assert.equal(lockedPill.classList.contains("mdo-halo-gray"), false);
  assert.equal(lockedPill.classList.contains("mdo-halo-continuous"), false);

  // Moving to locked ● WHEN indicator clears fat/toast halos and glows locked_opt (gray) continuously
  for (const fn of documentListeners.mouseout || []) fn({ target: compoundTitle, relatedTarget: lockedTitle });
  for (const fn of documentListeners.mouseover || []) fn({ target: lockedTitle });
  assert.equal(fatPill.classList.contains("mdo-halo-amber"), false);
  assert.equal(fatPill.classList.contains("mdo-halo-continuous"), false);
  assert.equal(toastPill.classList.contains("mdo-halo-amber"), false);
  assert.equal(toastPill.classList.contains("mdo-halo-continuous"), false);
  assert.equal(lockedPill.classList.contains("mdo-halo-gray"), true);
  assert.equal(lockedPill.classList.contains("mdo-halo-continuous"), true);

  // Leaving removes all hover halos
  for (const fn of documentListeners.mouseout || []) fn({ target: lockedTitle, relatedTarget: null });
  assert.equal(lockedPill.classList.contains("mdo-halo-gray"), false);
  assert.equal(lockedPill.classList.contains("mdo-halo-continuous"), false);

  // CSS keeps finite 5s pulse for downstream changes and infinite iteration for continuous hover
  assert.match(html, /\.mdo-halo-amber\s*\{\s*animation:\s*mdoHaloAmber\s+1\.66s\s+ease-in-out\s+3;\s*\}/);
  assert.match(html, /\.mdo-halo-amber\.mdo-halo-continuous[\s\S]*?animation-iteration-count:\s*infinite;/);
});

test("renderInteractiveHtml — hostTheme attributes, live theme-change postMessage, VS Code body class sync, and maturity complete state", () => {
  const mcpThemedHtml = renderInteractiveHtml(SAMPLE_MDO, {
    mcpAppMode: true,
    activeFile: "sample.mdo",
    hostTheme: {
      mode: "light",
      contrast: "high",
      cssVariables: { "--background": "#fafafa", "--foreground": "#111111" },
    },
  });
  assert.match(mcpThemedHtml, /--background:\s*#fafafa;/);

  const html = renderInteractiveHtml(SAMPLE_MDO, {
    vscodeWebview: true,
    hostTheme: {
      theme: "light",
      contrast: "high",
    },
  });
  assert.match(
    html,
    /<html lang="en" class="light" data-theme="light" style="color-scheme: light;" data-contrast="high">/
  );
  assert.doesNotMatch(html, /var\(--destructive\)/);

  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch);

  const makeClassList = (initial = []) => {
    const s = new Set(initial);
    return {
      add: (...n) => n.forEach((x) => s.add(x)),
      remove: (...n) => n.forEach((x) => s.delete(x)),
      toggle: (n, f) => {
        const next = f === undefined ? !s.has(n) : Boolean(f);
        if (next) s.add(n);
        else s.delete(n);
        return next;
      },
      contains: (n) => s.has(n),
    };
  };

  /** @type {Record<string, string>} */
  const rootVars = {};
  const rootEl = {
    dataset: { theme: "light", contrast: "high" },
    classList: makeClassList(["light"]),
    style: {
      colorScheme: "light",
      setProperty(k, v) {
        rootVars[k] = v;
      },
    },
    setAttribute(k, v) {
      if (k === "data-theme") this.dataset.theme = v;
      if (k === "data-contrast") this.dataset.contrast = v;
    },
  };
  const bodyEl = { className: "mdo-viewer-body vscode-dark" };

  /** @type {Array<(cb: () => void) => void>} */
  let mutationCallback = null;
  class MockMutationObserver {
    constructor(cb) {
      mutationCallback = cb;
    }
    observe() {}
  }

  /** @type {Record<string, Array<(e: any) => void>>} */
  const windowListeners = {};
  const elements = new Map();
  const getEl = (id) => {
    if (!elements.has(id)) {
      elements.set(id, {
        id,
        textContent: "",
        innerHTML: "",
        value: "",
        title: "",
        style: {},
        classList: makeClassList(["hidden"]),
        addEventListener() {},
        setAttribute() {},
        getAttribute: () => null,
        querySelectorAll: () => [],
      });
    }
    return elements.get(id);
  };

  const ctx = vm.createContext({
    URLSearchParams,
    MutationObserver: MockMutationObserver,
    navigator: { clipboard: { writeText: async () => {} } },
    setTimeout,
    console,
    document: {
      title: "",
      documentElement: rootEl,
      body: bodyEl,
      getElementById: getEl,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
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

  // Initial syncVscodeBodyTheme picks up vscode-dark from body.className
  assert.equal(rootEl.dataset.theme, "dark");
  assert.equal(rootEl.dataset.contrast, "normal");
  assert.equal(rootEl.classList.contains("dark"), true);

  // MutationObserver updates root theme/contrast when VS Code switches to high-contrast light
  bodyEl.className = "mdo-viewer-body vscode-high-contrast vscode-high-contrast-light";
  assert.ok(mutationCallback);
  mutationCallback();
  assert.equal(rootEl.dataset.theme, "light");
  assert.equal(rootEl.dataset.contrast, "high");

  // Live postMessage theme-change updates theme, contrast, and CSS custom properties without reload
  for (const fn of windowListeners.message || []) {
    fn({
      data: {
        type: "theme-change",
        payload: {
          theme: "dark",
          contrast: "normal",
          cssVariables: { "--primary": "#38bdf8", "--background": "#0f172a" },
        },
      },
    });
  }
  assert.equal(rootEl.dataset.theme, "dark");
  assert.equal(rootEl.dataset.contrast, "normal");
  assert.equal(rootVars["--primary"], "#38bdf8");
  assert.equal(rootVars["--background"], "#0f172a");

  // Materializing remaining open decisions marks #maturity-badge with .mdo-maturity-complete
  assert.equal(getEl("maturity-badge").classList.contains("mdo-maturity-complete"), false);
  vm.runInContext('Object.keys(parsedAst.metadata.decisions).forEach((id) => state.materializedSet.add(id)); renderAll();', ctx);
  assert.equal(getEl("maturity-badge").classList.contains("mdo-maturity-complete"), true);
});

test("renderInteractiveHtml — neutral Pros/Cons hover card, narrow-pane vertical flip, and popover keyboard navigation", () => {
  const html = renderInteractiveHtml(SAMPLE_MDO);
  // Neutral Pros/Cons labels in CSS (no colored heading overrides)
  assert.match(html, /\.mdo-hover-section-label\s*\{[^}]*color:\s*var\(--mdo-muted-fg\)/);

  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch);

  const makeClassList = (initial = []) => {
    const s = new Set(initial);
    return {
      add: (...n) => n.forEach((x) => s.add(x)),
      remove: (...n) => n.forEach((x) => s.delete(x)),
      toggle: (n, f) => {
        const next = f === undefined ? !s.has(n) : Boolean(f);
        if (next) s.add(n);
        else s.delete(n);
        return next;
      },
      contains: (n) => s.has(n),
    };
  };

  /** @type {Record<string, Array<(e: any) => void>>} */
  const docListeners = {};
  let focusedItem = null;
  let triggerFocused = false;

  const optRow0 = { addEventListener() {}, getAttribute: () => null, focus() { focusedItem = "row0"; } };
  const optRow1 = { addEventListener() {}, getAttribute: () => null, focus() { focusedItem = "row1"; } };

  const elements = new Map();
  const getEl = (id) => {
    if (!elements.has(id)) {
      elements.set(id, {
        id,
        textContent: "",
        innerHTML: "",
        value: "",
        title: "",
        offsetWidth: id === "option-hover-card" ? 296 : 272,
        offsetHeight: 160,
        style: {},
        classList: makeClassList(["hidden"]),
        addEventListener() {},
        setAttribute() {},
        getAttribute: () => null,
        querySelectorAll: (sel) => (id === "decision-menu" && sel.includes(".option-row") ? [optRow0, optRow1] : []),
        getBoundingClientRect: () => ({ left: 20, right: 292, top: 50, bottom: 180 }),
      });
    }
    return elements.get(id);
  };

  const ctx = vm.createContext({
    URLSearchParams,
    navigator: { clipboard: { writeText: async () => {} } },
    setTimeout,
    console,
    document: {
      title: "",
      getElementById: getEl,
      querySelector: (sel) =>
        sel.startsWith('[data-decision-trigger=') ? { focus() { triggerFocused = true; } } : null,
      querySelectorAll: () => [],
      addEventListener(type, fn) {
        docListeners[type] = docListeners[type] || [];
        docListeners[type].push(fn);
      },
    },
    // Narrow 380px sidecar viewport forces hover card below menu instead of overlapping horizontally
    window: {
      innerWidth: 380,
      innerHeight: 768,
      location: { search: "" },
      addEventListener() {},
    },
  });

  vm.runInContext(scriptMatch[1], ctx);

  const firstDecId = vm.runInContext("Object.keys(parsedAst.metadata.decisions)[0]", ctx);
  const firstOptId = vm.runInContext("Object.keys(parsedAst.metadata.decisions[Object.keys(parsedAst.metadata.decisions)[0]].options)[0]", ctx);
  ctx.openDecisionMenu(firstDecId, {
    classList: makeClassList(),
    getBoundingClientRect: () => ({ left: 20, right: 140, top: 40, bottom: 60 }),
  });

  ctx.showOptionHoverCard(firstDecId, firstOptId, {
    getBoundingClientRect: () => ({ left: 24, right: 288, top: 80, bottom: 108 }),
  });
  const hoverCard = getEl("option-hover-card");
  assert.equal(hoverCard.classList.contains("hidden"), false);
  // Vertically flipped below menu bottom (180 + 6 = 186px)
  assert.equal(hoverCard.style.top, "186px");
  assert.doesNotMatch(hoverCard.innerHTML, /color:\s*var\(--success\)/);
  assert.doesNotMatch(hoverCard.innerHTML, /color:\s*var\(--warning\)/);

  // ArrowDown focuses row0 -> row1; Escape closes menu and restores focus to trigger pill
  for (const fn of docListeners.keydown || []) {
    fn({ key: "ArrowDown", target: {}, preventDefault() {} });
  }
  assert.equal(focusedItem, "row0");
  for (const fn of docListeners.keydown || []) {
    fn({ key: "ArrowDown", target: optRow0, preventDefault() {} });
  }
  assert.equal(focusedItem, "row1");
  for (const fn of docListeners.keydown || []) {
    fn({ key: "Escape", target: optRow1, preventDefault() {} });
  }
  assert.equal(getEl("decision-menu").classList.contains("hidden"), true);
  assert.equal(triggerFocused, true);
});

test("renderInteractiveHtml VM & CLI — permutation reorderable card Confirm, Move Up/Down, Preset, Reset, Lock, and solve CLI", () => {
  const permMdo = `---
title: "Interactive Permutation Spec"
version: "0.1.0"
decisions:
  pipeline:
    label: "Middleware Pipeline"
    type: permutation
    status: open
    selected: null
    confidence:
      - order: [tls, cors, auth]
        weight: 70
      - order: [tls, auth, cors]
        weight: 30
    items:
      tls:
        label: "TLS Termination"
      cors:
        label: "CORS Preflight"
      auth:
        label: "JWT Auth"
constraints:
  - "pipeline.tls.pos == 1"
---

Sequence: <Choice id="pipeline" />

<Decision id="pipeline" />
`;

  const html = renderInteractiveHtml(permMdo);
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch);

  const elements = new Map();
  const docListeners = {};
  const makeClassList = (initial = []) => {
    const s = new Set(initial);
    return {
      add: (...n) => n.forEach((x) => s.add(x)),
      remove: (...n) => n.forEach((x) => s.delete(x)),
      toggle: (n, f) => {
        if (f === undefined) {
          if (s.has(n)) { s.delete(n); return false; }
          s.add(n); return true;
        }
        if (f) s.add(n); else s.delete(n);
        return Boolean(f);
      },
      contains: (n) => s.has(n),
    };
  };
  const getEl = (id) => {
    if (!elements.has(id)) {
      elements.set(id, {
        id,
        textContent: "",
        innerHTML: "",
        value: "",
        title: "",
        style: {},
        classList: makeClassList(["hidden"]),
        addEventListener() {},
        setAttribute() {},
        getAttribute: () => null,
        querySelectorAll: () => [],
        getBoundingClientRect: () => ({ left: 20, right: 260, top: 40, bottom: 160 }),
      });
    }
    return elements.get(id);
  };
  const ctx = vm.createContext({
    URLSearchParams,
    navigator: { clipboard: { writeText: async () => {} } },
    setTimeout,
    clearTimeout,
    console,
    document: {
      title: "",
      getElementById: getEl,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener(type, fn) {
        docListeners[type] = docListeners[type] || [];
        docListeners[type].push(fn);
      },
    },
    window: { innerWidth: 1024, innerHeight: 768, location: { search: "" }, addEventListener() {} },
  });
  vm.runInContext(scriptMatch[1], ctx);

  const makeTarget = (attrs, selMatch) => {
    const node = {
      disabled: false,
      classList: makeClassList(),
      getAttribute: (k) => (Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null),
      getBoundingClientRect: () => ({ left: 20, right: 180, top: 40, bottom: 70 }),
      closest: (sel) => (sel === selMatch ? node : null),
    };
    return node;
  };
  const clickTarget = (target) => {
    for (const fn of docListeners.click || []) {
      fn({ target, preventDefault() {}, stopPropagation() {} });
    }
  };

  // Initial state: undecided (0/1 locked, Confirm button rendered)
  assert.equal(elements.get("maturity-count").textContent, "0/1");
  assert.match(elements.get("pane-interactive").innerHTML, /data-perm-confirm="pipeline"/);

  // 1. Click Confirm -> commits top SAT-viable preset [tls, cors, auth]
  clickTarget(
    makeTarget(
      { "data-perm-confirm": "pipeline", "data-perm-order": "tls,cors,auth" },
      "[data-perm-confirm]"
    )
  );
  assert.match(vm.runInContext("liveSource", ctx), /selected: \[tls, cors, auth\]/);
  assert.match(
    elements.get("pane-interactive").innerHTML,
    /TLS Termination → CORS Preflight → JWT Auth/
  );

  // 2. Click Move Down on index 1 (cors -> swaps with auth -> [tls, auth, cors])
  clickTarget(
    makeTarget(
      {
        "data-perm-move": "down",
        "data-decision-id": "pipeline",
        "data-perm-index": "1",
      },
      "[data-perm-move]"
    )
  );
  assert.match(vm.runInContext("liveSource", ctx), /selected: \[tls, auth, cors\]/);

  // 3. Click Preset 70% chip -> switches back to [tls, cors, auth]
  clickTarget(
    makeTarget(
      {
        "data-decision-id": "pipeline",
        "data-perm-preset": "tls,cors,auth",
      },
      "[data-perm-preset]"
    )
  );
  assert.match(vm.runInContext("liveSource", ctx), /selected: \[tls, cors, auth\]/);

  // 4. Click Reset -> clears back to `selected: null`
  clickTarget(makeTarget({ "data-clear-decision": "pipeline" }, "[data-clear-decision]"));
  assert.match(vm.runInContext("liveSource", ctx), /selected: null/);

  // 4b. Live drag-reordering: dragstart adds mdo-perm-list-dragging + mdo-perm-row-dragging,
  //     dragover live-resorts DOM rows & renumbers indices, and drop commits the live order
  const rowEls = ["tls", "cors", "auth"].map((itemId, idx) => {
    const idxNode = { textContent: `${idx + 1}.` };
    const r = {
      classList: makeClassList(["mdo-perm-row"]),
      parentNode: null,
      nextSibling: null,
      attrs: { "data-perm-row": "pipeline", "data-perm-item": itemId, "data-perm-index": String(idx) },
      getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      querySelector: (sel) => (sel === ".mdo-perm-index" ? idxNode : null),
      getBoundingClientRect: () => ({ top: idx * 30, height: 30, bottom: (idx + 1) * 30 }),
      closest: (sel) => {
        if (sel === "[data-perm-row]" || sel === '[data-perm-row="pipeline"]') return r;
        if (sel === '[data-perm-list="pipeline"]') return listEl;
        return null;
      },
      _idxNode: idxNode,
    };
    return r;
  });
  const listEl = {
    classList: makeClassList(["mdo-perm-list"]),
    children: [...rowEls],
    syncSiblings() {
      for (let i = 0; i < this.children.length; i += 1) {
        this.children[i].parentNode = this;
        this.children[i].nextSibling = this.children[i + 1] || null;
      }
    },
    insertBefore(node, ref) {
      const oldIdx = this.children.indexOf(node);
      if (oldIdx >= 0) this.children.splice(oldIdx, 1);
      const refIdx = ref ? this.children.indexOf(ref) : -1;
      if (refIdx >= 0) this.children.splice(refIdx, 0, node);
      else this.children.push(node);
      this.syncSiblings();
    },
    querySelectorAll: () => listEl.children,
    closest: (sel) => (sel === '[data-perm-list="pipeline"]' ? listEl : null),
  };
  listEl.syncSiblings();

  for (const fn of docListeners.dragstart || []) {
    fn({ target: rowEls[1], dataTransfer: { effectAllowed: "", setData() {} } });
  }
  assert.equal(listEl.classList.contains("mdo-perm-list-dragging"), true);
  assert.equal(rowEls[1].classList.contains("mdo-perm-row-dragging"), true);

  // Drag row 1 (cors) past the midpoint of row 2 (auth) -> live DOM order becomes [tls, auth, cors]
  for (const fn of docListeners.dragover || []) {
    fn({ target: rowEls[2], clientY: 85, preventDefault() {}, dataTransfer: {} });
  }
  assert.deepEqual(
    listEl.children.map((r) => r.getAttribute("data-perm-item")),
    ["tls", "auth", "cors"]
  );
  assert.deepEqual(
    listEl.children.map((r) => r._idxNode.textContent),
    ["1.", "2.", "3."]
  );

  for (const fn of docListeners.drop || []) {
    fn({ target: rowEls[2], preventDefault() {}, stopPropagation() {} });
  }
  assert.match(vm.runInContext("liveSource", ctx), /selected: \[tls, auth, cors\]/);

  // Reset back to undecided before testing lock-from-undecided
  clickTarget(makeTarget({ "data-clear-decision": "pipeline" }, "[data-clear-decision]"));
  assert.match(vm.runInContext("liveSource", ctx), /selected: null/);

  // 5. Lock directly from undecided state -> locks suggested order [tls, cors, auth] and updates maturity 1/1
  clickTarget(makeTarget({ "data-lock": "pipeline" }, "button"));
  assert.match(vm.runInContext("liveSource", ctx), /status: locked/);
  assert.match(vm.runInContext("liveSource", ctx), /selected: \[tls, cors, auth\]/);
  assert.equal(elements.get("maturity-count").textContent, "1/1");

  // 6. Markdown compilation & CLI `solve` formatting
  const compiledMd = compileToMarkdown(vm.runInContext("liveSource", ctx));
  assert.match(compiledMd, /1\. TLS Termination\n2\. CORS Preflight\n3\. JWT Auth/);
  assert.match(compiledMd, /Sequence: TLS Termination → CORS Preflight → JWT Auth/);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mdo-perm-cli-"));
  try {
    const tmpFile = path.join(tmpDir, "perm.mdo");
    fs.writeFileSync(tmpFile, permMdo, "utf8");
    const res = runCli(["solve", tmpFile]);
    assert.equal(res.command, "solve");
    assert.match(res.summary, /SOLVED: pipeline=\[tls,(cors,auth|auth,cors)\]/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("renderInteractiveHtml VM — Mode B <Permutation>/<Item> handle-only drag across stationary prose, nested dropdown, Outline toggle, and per-element popover anchoring", () => {
  const modeBMdo = `---
title: "Mode B Interactive Spec"
version: "0.1.0"
decisions:
  slo:
    label: "Latency SLO"
    status: open
    selected: p99_50ms
    options:
      p99_50ms:
        label: "p99 < 50ms"
      best_effort:
        label: "Best-effort"
  section_order:
    label: "Document Section Order"
    type: permutation
    status: open
    selected: null
    confidence:
      - order: [context, threat_model, architecture, rollout]
        weight: 70
      - order: [context, rollout, threat_model, architecture]
        weight: 30
    items: [context, threat_model, architecture, rollout]
constraints:
  - "section_order.context.pos == 1"
  - "section_order.threat_model before section_order.architecture"
---

<Permutation id="section_order">
  <Item id="context">
  ## Context & Goals
  Target <Decision id="slo" /> latency.
  </Item>

Stationary prose paragraph between slot 1 and slot 2.

  <Item id="threat_model">
  ## Threat Model
  Trust boundaries.
  </Item>
  <Item id="architecture">
  ## Architecture
  Core services.
  </Item>
  <Item id="rollout">
  ## Rollout Plan
  Canary rollout.
  </Item>
</Permutation>
`;

  const html = renderInteractiveHtml(modeBMdo);
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch);

  /** @type {Record<string, Array<(event: any) => void>>} */
  const docListeners = {};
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

  let lastMenuAnchorRect = null;
  const mockTriggerArch = {
    classList: makeClassList(["mdo-boolean-menu-btn", "mdo-perm-menu-btn"]),
    getAttribute(k) {
      if (k === "data-decision-menu-trigger") return "section_order";
      if (k === "data-perm-menu-item") return "architecture";
      return null;
    },
    setAttribute() {},
    getBoundingClientRect: () => ({ left: 40, right: 200, top: 320, bottom: 340 }),
  };

  const getEl = (id) => {
    if (!elements.has(id)) {
      elements.set(id, {
        id,
        textContent: "",
        innerHTML: "",
        value: "",
        checked: false,
        disabled: false,
        style: {},
        listeners: {},
        classList: makeClassList(["hidden"]),
        addEventListener(type, fn) {
          this.listeners[type] = this.listeners[type] || [];
          this.listeners[type].push(fn);
        },
        focus() {},
        setAttribute() {},
        getAttribute: () => null,
        querySelectorAll: () => [],
        getBoundingClientRect() {
          if (id === "decision-menu") {
            return { width: 260, height: 180 };
          }
          return { left: 20, right: 260, top: 40, bottom: 160 };
        },
      });
    }
    return elements.get(id);
  };

  const ctx = vm.createContext({
    URLSearchParams,
    navigator: { clipboard: { writeText: async () => {} } },
    setTimeout,
    clearTimeout,
    console,
    document: {
      title: "",
      getElementById: getEl,
      querySelector(sel) {
        if (sel === '[data-decision-menu-trigger="section_order"][data-perm-menu-item="architecture"]') {
          return mockTriggerArch;
        }
        return null;
      },
      querySelectorAll: () => [],
      addEventListener(type, fn) {
        docListeners[type] = docListeners[type] || [];
        docListeners[type].push(fn);
      },
    },
    window: { innerWidth: 1024, innerHeight: 768, location: { search: "" }, addEventListener() {} },
  });
  vm.runInContext(scriptMatch[1], ctx);

  const makeTarget = (attrs, selMatch) => {
    const node = {
      disabled: false,
      classList: makeClassList(),
      getAttribute: (k) => (Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null),
      setAttribute() {},
      getBoundingClientRect: () => ({ left: 20, right: 180, top: 40, bottom: 70 }),
      closest: (sel) => (sel === selMatch ? node : null),
    };
    return node;
  };
  const clickTarget = (target) => {
    for (const fn of docListeners.click || []) {
      fn({ target, preventDefault() {}, stopPropagation() {} });
    }
  };

  // 1. Nested <Decision id="slo" /> pick works without altering permutation selection
  clickTarget(makeTarget({ "data-pick-decision": "slo", "data-pick-option": "best_effort" }, "[data-pick-option]"));
  assert.match(vm.runInContext("liveSource", ctx), /selected: best_effort/);
  assert.match(vm.runInContext("liveSource", ctx), /selected: null/);

  // 2. Outline toggle collapses section bodies to 1-line headings and toggles back
  clickTarget(makeTarget({ "data-perm-outline-toggle": "section_order" }, "[data-perm-outline-toggle]"));
  assert.match(elements.get("pane-interactive").innerHTML, /data-collapsed="true"/);
  assert.match(elements.get("pane-interactive").innerHTML, /mdo-perm-block-outline-title/);
  clickTarget(makeTarget({ "data-perm-outline-toggle": "section_order" }, "[data-perm-outline-toggle]"));
  assert.match(elements.get("pane-interactive").innerHTML, /data-collapsed="false"/);
  assert.match(elements.get("pane-interactive").innerHTML, /Trust boundaries\./);

  // 3. Per-element ⋯ button anchors #decision-menu to the clicked item's trigger
  const archMenuBtn = {
    classList: makeClassList(["mdo-boolean-menu-btn", "mdo-perm-menu-btn"]),
    getAttribute(k) {
      if (k === "data-decision-menu-trigger") return "section_order";
      if (k === "data-perm-menu-item") return "architecture";
      return null;
    },
    closest: (sel) => (sel === "[data-decision-menu-trigger]" ? archMenuBtn : null),
  };
  clickTarget(archMenuBtn);
  const menuEl = elements.get("decision-menu");
  assert.equal(menuEl.classList.contains("hidden"), false);
  assert.match(menuEl.innerHTML, /Context &amp; Goals → Threat Model → Architecture → Rollout Plan/);
  lastMenuAnchorRect = menuEl.style.top;
  assert.ok(lastMenuAnchorRect, "expected #decision-menu to be positioned relative to clicked item");

  // Close menu via backdrop before drag test
  clickTarget(makeTarget({}, "#menu-backdrop"));

  // 4. Handle-only drag & interleaved reordering across stationary prose separator
  const rowEls = ["context", "threat_model", "architecture", "rollout"].map((itemId, idx) => {
    const posNode = { textContent: `#${idx + 1}` };
    const r = {
      classList: makeClassList(["mdo-perm-block-item"]),
      parentNode: null,
      nextSibling: null,
      attrs: {
        "data-perm-row": "section_order",
        "data-perm-block-row": "section_order",
        "data-perm-item": itemId,
        "data-perm-index": String(idx),
      },
      hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k); },
      getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      removeAttribute(k) { delete this.attrs[k]; },
      querySelector: (sel) => (sel === ".mdo-perm-block-pos" ? posNode : null),
      querySelectorAll: () => [],
      getBoundingClientRect: () => ({ top: idx * 50, height: 40, bottom: idx * 50 + 40 }),
      closest: (sel) => {
        if (sel === "[data-perm-row]" || sel === '[data-perm-row="section_order"]' || sel === "[data-perm-block-row]") {
          return r;
        }
        if (sel === '[data-perm-list="section_order"]') return listEl;
        return null;
      },
      _posNode: posNode,
    };
    return r;
  });
  const sepEl = {
    classList: makeClassList(["mdo-perm-block-sep"]),
    parentNode: null,
    nextSibling: null,
    attrs: { "data-perm-sep": "0" },
    hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k); },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; },
    closest: () => null,
  };
  const listEl = {
    classList: makeClassList(["mdo-permutation"]),
    // Interleaved stationary separator between slot 0 and slot 1!
    children: [rowEls[0], sepEl, rowEls[1], rowEls[2], rowEls[3]],
    syncSiblings() {
      for (let i = 0; i < this.children.length; i += 1) {
        this.children[i].parentNode = this;
        this.children[i].nextSibling = this.children[i + 1] || null;
      }
    },
    insertBefore(node, ref) {
      const oldIdx = this.children.indexOf(node);
      if (oldIdx >= 0) this.children.splice(oldIdx, 1);
      const refIdx = ref ? this.children.indexOf(ref) : -1;
      if (refIdx >= 0) this.children.splice(refIdx, 0, node);
      else this.children.push(node);
      this.syncSiblings();
    },
    querySelectorAll: (sel) => {
      if (sel.includes("data-perm-row")) return listEl.children.filter((c) => c.hasAttribute("data-perm-row"));
      return [];
    },
    closest: (sel) => (sel === '[data-perm-list="section_order"]' ? listEl : null),
  };
  listEl.syncSiblings();

  // Dragstart WITHOUT grabbing handle (no draggable="true") is ignored
  for (const fn of docListeners.dragstart || []) {
    fn({ target: rowEls[3], dataTransfer: { effectAllowed: "", setData() {} } });
  }
  assert.equal(listEl.classList.contains("mdo-perm-list-dragging"), false);

  // Mousedown on handle enables draggable="true"
  const handleTarget = {
    closest(sel) {
      if (sel === ".mdo-perm-block-handle") return handleTarget;
      if (sel === "[data-perm-block-row]") return rowEls[3];
      return null;
    },
  };
  for (const fn of docListeners.mousedown || []) {
    fn({ target: handleTarget });
  }
  assert.equal(rowEls[3].getAttribute("draggable"), "true");

  for (const fn of docListeners.dragstart || []) {
    fn({ target: rowEls[3], dataTransfer: { effectAllowed: "", setData() {} } });
  }
  assert.equal(listEl.classList.contains("mdo-perm-list-dragging"), true);

  // Drag `rollout` (index 3) above `threat_model` (index 1, across stationary sepEl!)
  for (const fn of docListeners.dragover || []) {
    fn({ target: rowEls[1], clientY: 55, preventDefault() {}, dataTransfer: {} });
  }
  // sepEl stays anchored at index 1 while item slots become [context, rollout, threat_model, architecture]!
  assert.equal(listEl.children[1], sepEl);
  assert.deepEqual(
    listEl.children.filter((c) => c.hasAttribute("data-perm-row")).map((r) => r.getAttribute("data-perm-item")),
    ["context", "rollout", "threat_model", "architecture"]
  );
  assert.deepEqual(
    listEl.children.filter((c) => c.hasAttribute("data-perm-row")).map((r) => r._posNode.textContent),
    ["#1", "#2", "#3", "#4"]
  );

  for (const fn of docListeners.drop || []) {
    fn({ target: rowEls[1], preventDefault() {}, stopPropagation() {} });
  }
  assert.match(vm.runInContext("liveSource", ctx), /selected: \[context, rollout, threat_model, architecture\]/);
  // Raw body <Item> order remains untouched until Materialize
  const liveBody = vm.runInContext("liveSource", ctx);
  assert.ok(liveBody.indexOf('<Item id="threat_model">') < liveBody.indexOf('<Item id="rollout">'));
});

test("CLI validate --strict Phi-only viability checks, SKILL.md template, stats, solve --sample, and batch compile --sample (issue #66)", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mdo-issue-66-"));
  try {
    // 1. SKILL.md locked-decision template passes `validate --strict` (options pruned by locked auth_mode are still viable under Phi)
    const skillContent = fs.readFileSync(path.resolve("plugin", "skills", "mdo", "SKILL.md"), "utf8");
    const mdoBlockMatch = skillContent.match(/```mdo\r?\n([\s\S]*?)\r?\n```/);
    assert.ok(mdoBlockMatch, "Expected minimal .mdo template block in SKILL.md");
    const skillTemplatePath = path.join(tmpDir, "skill-template.mdo");
    fs.writeFileSync(skillTemplatePath, mdoBlockMatch[1], "utf8");

    /** @type {string[]} */
    const skillLogs = [];
    const skillVal = runCli(["validate", skillTemplatePath, "--strict"], {
      stdout: (m) => skillLogs.push(m),
    });
    assert.equal(skillVal.command, "validate");
    assert.match(skillLogs[0], /VALID: 'Service Cache & Auth Decisions'/);

    // 2. Dead option fails `validate --strict` but passes plain `validate`
    const deadOptPath = path.join(tmpDir, "dead-opt.mdo");
    fs.writeFileSync(
      deadOptPath,
      [
        "---",
        'title: "Dead Option Spec"',
        "decisions:",
        "  tier:",
        '    label: "Tier"',
        "    status: open",
        "    selected: null",
        "    options:",
        "      basic:",
        '        label: "Basic"',
        "        attributes: { cost: 10 }",
        "      enterprise:",
        '        label: "Enterprise"',
        "        attributes: { cost: 100 }",
        "constraints:",
        '  - "tier.cost <= 50"',
        "---",
        'Tier: <Decision id="tier" />',
        "",
      ].join("\n"),
      "utf8"
    );
    assert.doesNotThrow(() => runCli(["validate", deadOptPath], { stdout: () => {} }));
    assert.throws(
      () => runCli(["validate", deadOptPath, "--strict"], { stdout: () => {} }),
      /CRITICAL: Strict validation failed.*tier\.enterprise/
    );

    // 3. Dead boolean polarity, singleton numeric, pinned permutation, dead <When>, tautological <When>
    const deadBoolPath = path.join(tmpDir, "dead-bool.mdo");
    fs.writeFileSync(
      deadBoolPath,
      [
        "---",
        'title: "Dead Bool"',
        "decisions:",
        "  tls:",
        '    label: "TLS"',
        "    type: boolean",
        "    status: open",
        "    selected: null",
        "constraints:",
        '  - "tls == true"',
        "---",
        'TLS: <Decision id="tls" />',
        "",
      ].join("\n"),
      "utf8"
    );
    assert.throws(
      () => runCli(["validate", deadBoolPath, "--strict"], { stdout: () => {} }),
      /CRITICAL: Strict validation failed.*tls\.false/
    );

    const singletonNumPath = path.join(tmpDir, "singleton-num.mdo");
    fs.writeFileSync(
      singletonNumPath,
      [
        "---",
        'title: "Singleton Numeric"',
        "decisions:",
        "  workers:",
        '    label: "Workers"',
        "    type: integer",
        "    status: open",
        "    selected: null",
        "    min: 1",
        "    max: 16",
        "constraints:",
        '  - "workers == 8"',
        "---",
        'Workers: <Decision id="workers" />',
        "",
      ].join("\n"),
      "utf8"
    );
    assert.throws(
      () => runCli(["validate", singletonNumPath, "--strict"], { stdout: () => {} }),
      /CRITICAL: Strict validation failed.*Numeric decision 'workers'/
    );

    const pinnedPermPath = path.join(tmpDir, "pinned-perm.mdo");
    fs.writeFileSync(
      pinnedPermPath,
      [
        "---",
        'title: "Pinned Perm"',
        "decisions:",
        "  steps:",
        '    label: "Steps"',
        "    type: permutation",
        "    status: open",
        "    selected: null",
        "    items:",
        "      a: { label: A }",
        "      b: { label: B }",
        "      c: { label: C }",
        "constraints:",
        '  - "steps.a before steps.b"',
        '  - "steps.b before steps.c"',
        "---",
        'Steps: <Decision id="steps" />',
        "",
      ].join("\n"),
      "utf8"
    );
    assert.throws(
      () => runCli(["validate", pinnedPermPath, "--strict"], { stdout: () => {} }),
      /CRITICAL: Strict validation failed.*Permutation decision 'steps'/
    );

    const deadWhenPath = path.join(tmpDir, "dead-when.mdo");
    fs.writeFileSync(
      deadWhenPath,
      [
        "---",
        'title: "Dead When"',
        "decisions:",
        "  a:",
        '    label: "A"',
        "    status: open",
        "    selected: null",
        "    options:",
        "      x: { label: X }",
        "      y: { label: Y }",
        "  b:",
        '    label: "B"',
        "    status: open",
        "    selected: null",
        "    options:",
        "      p: { label: P }",
        "      q: { label: Q }",
        "constraints:",
        '  - "a == x => b == p"',
        "---",
        'Choices: <Decision id="a" /> <Decision id="b" />',
        '<When expr="a == x && b == q">Dead branch</When>',
        "",
      ].join("\n"),
      "utf8"
    );
    assert.throws(
      () => runCli(["validate", deadWhenPath, "--strict"], { stdout: () => {} }),
      /CRITICAL: Strict validation failed.*unconditionally dead/
    );

    const tautWhenPath = path.join(tmpDir, "taut-when.mdo");
    fs.writeFileSync(
      tautWhenPath,
      [
        "---",
        'title: "Taut When"',
        "decisions:",
        "  a:",
        '    label: "A"',
        "    status: open",
        "    selected: null",
        "    options:",
        "      x: { label: X }",
        "      y: { label: Y }",
        "  b:",
        '    label: "B"',
        "    status: open",
        "    selected: null",
        "    options:",
        "      p: { label: P }",
        "      q: { label: Q }",
        "constraints:",
        '  - "a == x => b == p"',
        "---",
        'Choices: <Decision id="a" /> <Decision id="b" />',
        '<When expr="a == y || b == p">Always true branch</When>',
        "",
      ].join("\n"),
      "utf8"
    );
    assert.throws(
      () => runCli(["validate", tautWhenPath, "--strict"], { stdout: () => {} }),
      /CRITICAL: Strict validation failed.*unconditionally tautological/
    );

    // 4. `stats --json` and `--respect-locked` on SKILL.md template (crossProduct=4, feasible=2, lockedFeasible=1)
    /** @type {string[]} */
    const statsLogs = [];
    runCli(["stats", skillTemplatePath, "--json", "--respect-locked"], {
      stdout: (m) => statsLogs.push(m),
    });
    const statsObj = JSON.parse(statsLogs[0]);
    assert.equal(statsObj.crossProductSize, 4);
    assert.deepEqual(statsObj.feasibleCount, { count: 2, exact: true });
    assert.equal(statsObj.pruningRatio, 0.5);
    assert.deepEqual(statsObj.lockedFeasibleCount, { count: 1, exact: true });

    // 5. `solve --sample=K --json` and batch `compile --sample=K <outDir>`
    const sampleDocPath = path.resolve("examples", "telemetry-engine.mdo");
    /** @type {string[]} */
    const solveSampleLogs = [];
    runCli(["solve", sampleDocPath, "--sample=5", "--ignore-locked", "--seed=11", "--json"], {
      stdout: (m) => solveSampleLogs.push(m),
    });
    const samplePayload = JSON.parse(solveSampleLogs[0]);
    assert.equal(samplePayload.satisfiable, true);
    assert.equal(samplePayload.requested, 5);
    assert.equal(samplePayload.count, 5);
    assert.equal(samplePayload.exhaustive, false);
    assert.equal(new Set(samplePayload.assignments.map((a) => JSON.stringify(a))).size, 5);

    const outDir = path.join(tmpDir, "compiled-variants");
    /** @type {string[]} */
    const compileLogs = [];
    runCli(["compile", sampleDocPath, outDir, "--sample=4", "--ignore-locked", "--seed=11"], {
      stdout: (m) => compileLogs.push(m),
    });
    assert.match(compileLogs[0], /Compiled 4 distinct Markdown variants/);
    const writtenFiles = fs.readdirSync(outDir).sort();
    assert.deepEqual(writtenFiles, [
      "telemetry-engine-001.md",
      "telemetry-engine-002.md",
      "telemetry-engine-003.md",
      "telemetry-engine-004.md",
    ]);
    const contents = writtenFiles.map((f) => fs.readFileSync(path.join(outDir, f), "utf8"));
    for (const md of contents) {
      assert.doesNotMatch(md, /<Decision\b|<When\b/);
    }
    assert.equal(new Set(contents).size, 4);

    // 6. CLI flag failure paths
    assert.throws(
      () => runCli(["solve", sampleDocPath, "--sample=0"], { stdout: () => {} }),
      /CRITICAL: Flag '--sample' must be >= 1/
    );
    assert.throws(
      () => runCli(["stats", sampleDocPath, "--max-count=abc"], { stdout: () => {} }),
      /CRITICAL: Invalid integer value/
    );
    assert.throws(
      () => runCli(["compile", sampleDocPath, "--sample=2"], { stdout: () => {} }),
      /CRITICAL: 'compile --sample=<K>' requires an explicit <outputDir>/
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("CLI validate --strict & Interactive HTML VM — explicit pinned permutation items, undeclared pin rejection, conditional pin, and skip-over drag/move (issue #70)", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mdo-issue70-"));
  try {
    // 1. Valid explicit pinned: 3 on a 5-item permutation passes validate --strict
    const validPinDoc = [
      "---",
      'title: "Explicit Pin Pipeline"',
      "decisions:",
      "  strict_mode:",
      '    label: "Strict Mode"',
      "    type: boolean",
      "    status: open",
      "    selected: null",
      "  pipeline:",
      '    label: "Pipeline"',
      "    type: permutation",
      "    status: open",
      "    selected: null",
      "    items:",
      '      prep: { label: "Prep" }',
      '      build: { label: "Build" }',
      '      checkpoint: { label: "Checkpoint", pinned: 3 }',
      '      verify: { label: "Verify" }',
      '      audit: { label: "Audit" }',
      "constraints:",
      '  - "strict_mode == true => pipeline.prep.pos == 1"',
      "---",
      "",
      '<Decision id="strict_mode" />',
      "",
      '<Decision id="pipeline" />',
      "",
    ].join("\n");
    const validPinPath = path.join(tmpDir, "valid-pin.mdo");
    fs.writeFileSync(validPinPath, validPinDoc, "utf8");
    const validLogs = [];
    runCli(["validate", validPinPath, "--strict"], { stdout: (m) => validLogs.push(m) });
    assert.ok(validLogs.some((l) => /VALID/i.test(l)));

    // 2. Undeclared unconditional pin fails validate --strict
    const undeclaredPinPath = path.join(tmpDir, "undeclared-pin.mdo");
    fs.writeFileSync(
      undeclaredPinPath,
      [
        "---",
        'title: "Undeclared Pin"',
        "decisions:",
        "  p:",
        '    label: "Order"',
        "    type: permutation",
        "    status: open",
        "    selected: null",
        "    items:",
        '      a: { label: "A" }',
        '      b: { label: "B" }',
        '      c: { label: "C" }',
        "constraints:",
        '  - "p.a.pos == 1"',
        "---",
        '<Decision id="p" />',
        "",
      ].join("\n"),
      "utf8"
    );
    assert.throws(
      () => runCli(["validate", undeclaredPinPath, "--strict"], { stdout: () => {} }),
      /CRITICAL: Strict validation failed.*unconditionally pinned to position 1.*pinned: 1/
    );

    // 3. Interactive HTML VM: clicking Down on item #2 (build) skips over pinned item #3 (checkpoint)
    //    and swaps with item #4 (verify), keeping checkpoint pinned at slot 3
    const html = renderInteractiveHtml(validPinDoc, { vscodeWebview: true });
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch);

    const makeClassList = (initial = []) => {
      const set = new Set(initial);
      return {
        add: (...names) => names.forEach((n) => set.add(n)),
        remove: (...names) => names.forEach((n) => set.delete(n)),
        toggle: (name, force) => {
          const next = force === undefined ? !set.has(name) : Boolean(force);
          if (next) set.add(name);
          else set.delete(name);
          return next;
        },
        contains: (name) => set.has(name),
      };
    };
    const makeNode = (attrs = {}, classes = []) => {
      const map = new Map(Object.entries(attrs));
      return {
        classList: makeClassList(classes),
        textContent: "",
        innerHTML: "",
        value: "",
        style: {},
        disabled: false,
        getAttribute: (k) => (map.has(k) ? map.get(k) : null),
        setAttribute: (k, v) => map.set(k, String(v)),
        hasAttribute: (k) => map.has(k),
        removeAttribute: (k) => map.delete(k),
        closest: () => null,
        addEventListener: () => {},
        querySelector: () => null,
        querySelectorAll: () => [],
      };
    };

    const elements = new Map();
    const getEl = (id) => {
      if (!elements.has(id)) elements.set(id, makeNode({ id }));
      return elements.get(id);
    };
    const documentListeners = {};
    const ctx = vm.createContext({
      console,
      setTimeout,
      clearTimeout,
      acquireVsCodeApi: () => ({ postMessage: () => {} }),
      document: {
        getElementById: getEl,
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener: (type, fn) => {
          documentListeners[type] = documentListeners[type] || [];
          documentListeners[type].push(fn);
        },
      },
      window: { innerWidth: 1024, innerHeight: 768, location: { search: "" }, addEventListener: () => {} },
    });

    vm.runInContext(scriptMatch[1], ctx);

    // Click Down on index 1 ("build") — should skip pinned index 2 ("checkpoint") and swap with index 3 ("verify")
    const downBtn = makeNode({
      "data-decision-id": "pipeline",
      "data-perm-move": "down",
      "data-perm-index": "1",
    });
    downBtn.closest = (sel) => (sel === "[data-perm-move]" ? downBtn : null);
    for (const fn of documentListeners.click || []) fn({ target: downBtn });

    const renderedAfterMove = getEl("pane-interactive").innerHTML;
    assert.match(renderedAfterMove, /data-displayed-order="prep,verify,checkpoint,build,audit"/);

    // Attempting dragstart on pinned checkpoint row is blocked (preventDefault called, no drag state started)
    let prevented = false;
    const pinnedRow = makeNode({
      "data-perm-row": "pipeline",
      "data-perm-item": "checkpoint",
      "data-perm-pinned": "true",
      draggable: "false",
    });
    pinnedRow.closest = (sel) => (sel === "[data-perm-row]" ? pinnedRow : null);
    for (const fn of documentListeners.dragstart || []) {
      fn({ target: pinnedRow, preventDefault: () => { prevented = true; } });
    }
    assert.equal(prevented, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("numeric advisory confidence — CLI validate --strict and Interactive Preview UI chips, slider markers, pruning, and uncommitted state (issue #80)", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mdo-num-conf-"));
  try {
    const validDoc = [
      "---",
      'title: "Numeric Confidence Preview"',
      "decisions:",
      "  profile:",
      '    label: "Profile"',
      "    type: select",
      "    status: open",
      "    selected: tight",
      "    options:",
      '      tight: { label: "Tight" }',
      '      relaxed: { label: "Relaxed" }',
      "  cache_gb:",
      '    label: "Cache GB"',
      "    type: integer",
      "    status: open",
      "    selected: null",
      "    values: [8, 16, 32, 64]",
      "    confidence:",
      "      - { value: 16, weight: 70 }",
      "      - { value: 32, weight: 30 }",
      "  ingest_workers:",
      '    label: "Ingest Workers"',
      "    type: integer",
      "    status: open",
      "    selected: null",
      "    min: 2",
      "    max: 20",
      "    step: 2",
      "    confidence:",
      "      - { value: 4, weight: 70 }",
      "      - { value: 16, weight: 30 }",
      "constraints:",
      '  - "profile == tight => cache_gb <= 16"',
      '  - "profile == tight => ingest_workers <= 10"',
      "---",
      "",
      'Profile <Decision id="profile" />, cache <Decision id="cache_gb" />, workers <Decision id="ingest_workers" />.',
      "",
    ].join("\n");

    const validPath = path.join(tmpDir, "valid-num-conf.mdo");
    fs.writeFileSync(validPath, validDoc, "utf8");
    const logs = [];
    runCli(["validate", validPath, "--strict"], { stdout: (m) => logs.push(m) });
    assert.ok(logs.some((l) => /VALID/i.test(l)));

    // Invalid numeric confidence (off-step value) fails CLI validate
    const badPath = path.join(tmpDir, "bad-num-conf.mdo");
    fs.writeFileSync(
      badPath,
      validDoc.replace("- { value: 4, weight: 70 }", "- { value: 5, weight: 70 }"),
      "utf8"
    );
    assert.throws(
      () => runCli(["validate", badPath, "--strict"], { stdout: () => {} }),
      /outside allowed domain/
    );

    // Interactive Preview UI VM checks
    const html = renderInteractiveHtml(validDoc, { vscodeWebview: true });
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch);

    const makeClassList = (initial = []) => {
      const set = new Set(initial);
      return {
        add: (...names) => names.forEach((n) => set.add(n)),
        remove: (...names) => names.forEach((n) => set.delete(n)),
        toggle: (name, force) => {
          const next = force === undefined ? !set.has(name) : Boolean(force);
          if (next) set.add(name);
          else set.delete(name);
          return next;
        },
        contains: (name) => set.has(name),
      };
    };
    const makeNode = (attrs = {}, classes = []) => {
      const map = new Map(Object.entries(attrs));
      return {
        classList: makeClassList(classes),
        style: {},
        innerHTML: "",
        textContent: "",
        value: "",
        getAttribute: (k) => (map.has(k) ? map.get(k) : null),
        setAttribute: (k, v) => map.set(k, String(v)),
        removeAttribute: (k) => map.delete(k),
        getBoundingClientRect: () => ({ left: 20, right: 160, top: 40, bottom: 60, width: 140, height: 20 }),
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener: () => {},
        focus: () => {},
      };
    };

    const elements = new Map();
    const getEl = (id) => {
      if (!elements.has(id)) elements.set(id, makeNode({ id }));
      return elements.get(id);
    };
    const documentListeners = {};
    const ctx = vm.createContext({
      console,
      setTimeout,
      clearTimeout,
      acquireVsCodeApi: () => ({ postMessage: () => {} }),
      document: {
        getElementById: getEl,
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener: (type, fn) => {
          documentListeners[type] = documentListeners[type] || [];
          documentListeners[type].push(fn);
        },
      },
      window: { innerWidth: 1024, innerHeight: 768, location: { search: "" }, addEventListener: () => {} },
    });

    vm.runInContext(scriptMatch[1], ctx);

    // 1. Neither numeric decision is auto-committed when selected: null
    const initialLive = ctx.computeLiveOutput();
    assert.match(initialLive, /cache_gb:[\s\S]*?selected:\s*null\n/);
    assert.match(initialLive, /ingest_workers:[\s\S]*?selected:\s*null\n/);

    // 2. Small discrete domain (cache_gb, m=4 <= 8): renders confidence pills on 16 (70%) and 32 (30%),
    //    and marks constrained-out 32 as mdo-numeric-chip-infeasible
    const triggerEl = makeNode();
    ctx.openDecisionMenu("cache_gb", triggerEl);
    const cacheMenuHtml = getEl("decision-menu").innerHTML;
    assert.match(cacheMenuHtml, /data-pick-number="16"[^>]*class="mdo-numeric-chip "[^>]*>16 <span class="mdo-confidence-pill"[^>]*>70%<\/span>/);
    assert.match(cacheMenuHtml, /data-pick-number="32"[^>]*class="mdo-numeric-chip mdo-numeric-chip-infeasible"[^>]*>32 <span class="mdo-confidence-pill"[^>]*>30%<\/span>/);

    // 3. Large slider domain (ingest_workers, m=10 > 8): renders slider markers + Recommended values chips,
    //    marks infeasible 16 as pruned, and keeps readout Undecided
    ctx.openDecisionMenu("ingest_workers", triggerEl);
    const workersMenuHtml = getEl("decision-menu").innerHTML;
    assert.match(workersMenuHtml, /mdo-numeric-undecided">Undecided</);
    assert.match(workersMenuHtml, /data-numeric-marker="4"/);
    assert.match(workersMenuHtml, /mdo-numeric-slider-marker-infeasible" data-numeric-marker="16"/);
    assert.match(workersMenuHtml, /class="mdo-numeric-presets"/);
    assert.match(workersMenuHtml, /Recommended values/);
    assert.match(workersMenuHtml, /data-pick-number="4"[^>]*class="mdo-numeric-chip "[^>]*>4 <span class="mdo-confidence-pill"[^>]*>70%<\/span>/);
    assert.match(workersMenuHtml, /data-pick-number="16"[^>]*class="mdo-numeric-chip mdo-numeric-chip-infeasible"[^>]*>16 <span class="mdo-confidence-pill"[^>]*>30%<\/span>/);

    // 4. Clicking a recommended value chip commits selected = 4
    const pickBtn = makeNode({
      "data-pick-decision": "ingest_workers",
      "data-pick-number": "4",
    });
    pickBtn.closest = (sel) => (sel === "[data-pick-number]" ? pickBtn : null);
    for (const fn of documentListeners.click || []) fn({ target: pickBtn });
    assert.match(ctx.computeLiveOutput(), /ingest_workers:[\s\S]*?selected:\s*4\n/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("cyclic permutations, next/adjacent predicates, and Boolean-indicator multiplication — CLI strict validation, compile, and interactive VM popover (issue #81)", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mdo-cyclic-perm-"));
  try {
    const mdoPath = path.join(tmpDir, "tour.mdo");
    const mdoSource = [
      "---",
      'title: "Italian Cyclic Tour"',
      "decisions:",
      "  travel_by_air:",
      '    label: "Travel by Air"',
      "    type: boolean",
      "    status: open",
      "    selected: null",
      "  travel_by_car:",
      '    label: "Travel by Car"',
      "    type: boolean",
      "    status: open",
      "    selected: null",
      "  city_order:",
      '    label: "City Loop"',
      "    type: permutation",
      "    cyclic: true",
      "    status: open",
      "    selected: null",
      "    confidence:",
      "      - order: [rome, florence, venice, milan]",
      "        weight: 75",
      "      - order: [rome, venice, florence, milan]",
      "        weight: 25",
      "    items:",
      '      rome: { label: "Rome" }',
      '      florence: { label: "Florence" }',
      '      venice: { label: "Venice" }',
      '      milan: { label: "Milan" }',
      "constraints:",
      '  - "travel_by_air <=> !travel_by_car"',
      '  - "275 * travel_by_air * (city_order.rome adjacent city_order.florence) + 120 * travel_by_car * (city_order.rome adjacent city_order.florence) <= 900"',
      "---",
      "",
      'Tour overview: <Choice id="city_order" />',
      "",
      'Transport: <Decision id="travel_by_air" /> / <Decision id="travel_by_car" />',
      "",
      '<Decision id="city_order" />',
      "",
      'Leg cost: <Value format="$0">275 * travel_by_air * (city_order.rome adjacent city_order.florence) + 120 * travel_by_car * (city_order.rome adjacent city_order.florence)</Value>',
      "",
      '<When expr="city_order.milan next city_order.rome">',
      "Milan returns directly to Rome to close the loop.",
      "</When>",
      "",
    ].join("\n");

    fs.writeFileSync(mdoPath, mdoSource, "utf8");

    // 1. CLI validate --strict passes with zero dead options or dead/tautological guards
    const valRes = runCli(["validate", mdoPath, "--strict"], { stdout: () => {} });
    assert.match(valRes.summary, /VALID: 'Italian Cyclic Tour'/);

    // 2. Compile with wrap-around selection [rome, florence, venice, milan] & travel_by_air=true
    const compiledMd = compileToMarkdown(mdoSource, {
      overrides: {
        travel_by_air: true,
        travel_by_car: false,
        city_order: ["rome", "florence", "venice", "milan"],
      },
    });
    assert.match(compiledMd, /Tour overview: Rome → Florence → Venice → Milan → Rome/);
    assert.match(compiledMd, /Leg cost: \$275/);
    assert.match(compiledMd, /Milan returns directly to Rome to close the loop\./);

    // 3. Interactive HTML + VM: renders ↻ Cyclic header badge and loop-closed preset sequences in popover
    const html = renderInteractiveHtml(mdoSource, { vscodeWebview: true });
    assert.match(html, /↻ Cyclic/);
    assert.match(html, /\$0 – \$275/);

    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch, "Expected inline runtime script");

    const makeNode = (attrs = {}) => {
      const map = new Map(Object.entries(attrs));
      return {
        innerHTML: "",
        textContent: "",
        style: {},
        classList: {
          add: () => {},
          remove: () => {},
          toggle: () => {},
          contains: () => false,
        },
        dataset: {},
        disabled: false,
        value: "",
        getAttribute: (k) => (map.has(k) ? map.get(k) : null),
        setAttribute: (k, v) => map.set(k, String(v)),
        removeAttribute: (k) => map.delete(k),
        getBoundingClientRect: () => ({ left: 20, right: 160, top: 40, bottom: 60, width: 140, height: 20 }),
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener: () => {},
        focus: () => {},
      };
    };

    const elements = new Map();
    const getEl = (id) => {
      if (!elements.has(id)) elements.set(id, makeNode({ id }));
      return elements.get(id);
    };
    const ctx = vm.createContext({
      console,
      setTimeout,
      clearTimeout,
      acquireVsCodeApi: () => ({ postMessage: () => {} }),
      document: {
        getElementById: getEl,
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener: () => {},
      },
      window: { innerWidth: 1024, innerHeight: 768, location: { search: "" }, addEventListener: () => {} },
    });

    vm.runInContext(scriptMatch[1], ctx);
    ctx.openDecisionMenu("city_order", makeNode());
    const menuHtml = getEl("decision-menu").innerHTML;
    assert.match(menuHtml, /mdo-perm-cyclic-badge[^>]*>↻ Cyclic<\/span>/);
    assert.match(menuHtml, /Rome → Florence → Venice → Milan → Rome/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("frontmatter values: named expression macros — CLI strict validation, stats, solve, interactive HTML, partial materialization, and full compile (issue #82)", () => {
  const valuesDoc = `---
title: "Roadtrip Budget with Named Values"
version: "0.1.0"
decisions:
  city_order:
    label: "City Route"
    type: permutation
    cyclic: true
    status: open
    selected: null
    items:
      rome:
        label: "Rome"
      florence:
        label: "Florence"
      venice:
        label: "Venice"
      milan:
        label: "Milan"
  nights:
    label: "Nights"
    type: integer
    status: open
    selected: null
    min: 2
    max: 4
  hotel_tier:
    label: "Hotel Tier"
    status: open
    selected: null
    options:
      budget:
        label: "Budget"
        attributes:
          nightly: 80
      luxury:
        label: "Luxury"
        attributes:
          nightly: 200
values:
  tour_km: "10 * (city_order.rome adjacent city_order.florence) + 10 * (city_order.florence adjacent city_order.venice) + 10 * (city_order.venice adjacent city_order.milan) + 50 * (city_order.rome adjacent city_order.venice) + 50 * (city_order.florence adjacent city_order.milan) + 100 * (city_order.rome adjacent city_order.milan)"
  km_per_night: "tour_km / nights"
  lodging_total: "hotel_tier.nightly * nights"
  is_short_tour: "tour_km <= 130"
constraints:
  - "tour_km <= 130"
  - "is_short_tour => nights >= 2"
---

# Roadtrip Plan

Route: <Decision id="city_order" /> for <Decision id="nights" /> nights at <Decision id="hotel_tier" />.

Total distance: **<Value>tour_km</Value> km** (<Value expr="km_per_night" format="0.0" /> km/night), lodging: **<Value expr="lodging_total" format="$0" />**.

<Constraint expr="hotel_tier == luxury => nights <= 3" />

<When expr="tour_km == 120">
Optimal 120 km loop selected!
</When>

<When expr="tour_km == 130">
Standard 130 km loop selected!
</When>
`;

  const parsed = parseMdoAst(valuesDoc);
  assert.equal(parsed.constraintGraph.resolved.isSatisfiable, true);
  assert.equal(parsed.metadata.values?.tour_km, "10 * (city_order.rome adjacent city_order.florence) + 10 * (city_order.florence adjacent city_order.venice) + 10 * (city_order.venice adjacent city_order.milan) + 50 * (city_order.rome adjacent city_order.venice) + 50 * (city_order.florence adjacent city_order.milan) + 100 * (city_order.rome adjacent city_order.milan)");

  // 1. CLI validate --strict, stats, and solve
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mdo-issue82-"));
  try {
    const docPath = path.join(tmpDir, "roadtrip.mdo");
    fs.writeFileSync(docPath, valuesDoc, "utf8");

    const valLogs = [];
    runCli(["validate", docPath, "--strict"], { stdout: (m) => valLogs.push(m) });
    assert.match(valLogs[0], /VALID:/);

    const statsLogs = [];
    runCli(["stats", docPath, "--json"], { stdout: (m) => statsLogs.push(m) });
    const statsJson = JSON.parse(statsLogs[0]);
    assert.ok(statsJson.feasibleCount.count > 0);

    const solveLogs = [];
    runCli(["solve", docPath, "--json"], { stdout: (m) => solveLogs.push(m) });
    const solveJson = JSON.parse(solveLogs[0]);
    assert.equal(solveJson.satisfiable, true);
    assert.ok(Array.isArray(solveJson.assignment.city_order));

    // 2. Interactive HTML VM renders macro name chips and constrained <Value> ranges
    const html = renderInteractiveHtml(valuesDoc, { vscodeWebview: true });
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch, "Expected inline runtime script");
    const makeNode = (attrs = {}) => {
      const map = new Map(Object.entries(attrs));
      return {
        innerHTML: "",
        textContent: "",
        style: {},
        classList: { add: () => {}, remove: () => {}, toggle: () => {}, contains: () => false },
        dataset: {},
        disabled: false,
        value: "",
        getAttribute: (k) => (map.has(k) ? map.get(k) : null),
        setAttribute: (k, v) => map.set(k, String(v)),
        removeAttribute: (k) => map.delete(k),
        getBoundingClientRect: () => ({ left: 20, right: 160, top: 40, bottom: 60, width: 140, height: 20 }),
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener: () => {},
        focus: () => {},
      };
    };
    const elements = new Map();
    const getEl = (id) => {
      if (!elements.has(id)) elements.set(id, makeNode({ id }));
      return elements.get(id);
    };
    const ctx = vm.createContext({
      console,
      setTimeout,
      clearTimeout,
      acquireVsCodeApi: () => ({ postMessage: () => {} }),
      document: {
        getElementById: getEl,
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener: () => {},
      },
      window: { innerWidth: 1024, innerHeight: 768, location: { search: "" }, addEventListener: () => {} },
    });
    vm.runInContext(scriptMatch[1], ctx);
    const previewHtml = getEl("pane-interactive").innerHTML;
    // tour_km is constrained to [120, 130] (the 210 km cycle is pruned by `tour_km <= 130`)
    assert.match(previewHtml, /120 – 130/);
    // km_per_night = tour_km / nights -> [120/4, 130/2] = [30.0, 65.0]
    assert.match(previewHtml, /30\.0 – 65\.0/);
    // Macro name `tour_km` renders cleanly in <When> formula chip
    assert.match(previewHtml, />tour_km<\/span>/);

    // 3. Partial materialization: materializing `hotel_tier` simplifies `lodging_total` in frontmatter
    //    while keeping `tour_km` and `km_per_night` intact, and the resulting .mdo re-parses cleanly!
    const partial = materializeDecisions(valuesDoc, {
      decisionIds: ["hotel_tier"],
      overrides: { hotel_tier: "budget" },
    });
    assert.equal(partial.isFullyMaterialized, false);
    assert.match(partial.output, /tour_km:/);
    assert.match(partial.output, /km_per_night:/);
    assert.match(partial.output, /lodging_total: "80 \* nights"/);
    const reparsedPartial = parseMdoAst(partial.output);
    assert.equal(reparsedPartial.constraintGraph.resolved.isSatisfiable, true);

    // 4. Full compilation strips frontmatter values: and emits exact scalars and unwrapped <When>
    const compiled = compileToMarkdown(valuesDoc, {
      overrides: {
        city_order: ["rome", "florence", "milan", "venice"],
        nights: 3,
        hotel_tier: "budget",
      },
      requireAllSelected: true,
    });
    assert.doesNotMatch(compiled, /^---/);
    assert.doesNotMatch(compiled, /\bvalues:/);
    assert.match(compiled, /Total distance: \*\*120 km\*\* \(40\.0 km\/night\), lodging: \*\*\$240\*\*/);
    assert.match(compiled, /Optimal 120 km loop selected!/);
    assert.doesNotMatch(compiled, /Standard 130 km loop selected!/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("CLI validate --strict & compileToMarkdown — accept quoted Boolean override keys (\"true\": / \"false\": and 'true': / 'false':) end-to-end (issue #88)", () => {
  const quotedBoolDoc = `---
title: "Quoted Boolean Overrides"
version: "0.1.0"
decisions:
  enable_cache:
    label: "Enable Cache"
    type: boolean
    status: open
    selected: null
    confidence:
      "true": 70
      "false": 30
    options:
      "true":
        summary: "Add Redis layer"
        attributes:
          cost: 25
      "false":
        summary: "Direct database reads"
        attributes:
          cost: 0
  audit_log:
    label: "Audit Log"
    type: boolean
    status: open
    selected: null
    options:
      'true':
        summary: "Record immutable audit events"
      'false':
        summary: "Omit audit logging"
constraints:
  - "enable_cache == true => audit_log == true"
---

# Service Policy

Caching: <Decision id="enable_cache" />, Audit: <Decision id="audit_log" />, Cost: <Value>enable_cache.cost</Value>.

<When expr="enable_cache == true">
Cache is enabled with audit trail.
</When>
`;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mdo-quoted-bool-"));
  try {
    const docPath = path.join(tmpDir, "quoted-bool.mdo");
    fs.writeFileSync(docPath, quotedBoolDoc, "utf8");

    const logs = [];
    const cliRes = runCli(["validate", docPath, "--strict"], { stdout: (m) => logs.push(m) });
    assert.equal(cliRes.command, "validate");
    assert.match(cliRes.summary, /^VALID: 'Quoted Boolean Overrides' \(2 decisions, 0 locked, 0 conflicts\)$/);

    const ast = parseMdoAst(quotedBoolDoc);
    assert.equal(ast.metadata.decisions.enable_cache.options.true.summary, "Add Redis layer");
    assert.equal(ast.metadata.decisions.enable_cache.options.false.summary, "Direct database reads");
    assert.equal(ast.metadata.decisions.audit_log.options.true.summary, "Record immutable audit events");
    assert.equal(ast.metadata.decisions.audit_log.options.false.summary, "Omit audit logging");

    const compiled = compileToMarkdown(quotedBoolDoc, {
      overrides: { enable_cache: true, audit_log: true },
      requireAllSelected: true,
    });
    assert.match(compiled, /Cost: 25\./);
    assert.match(compiled, /Cache is enabled with audit trail\./);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("HIGH-08: vscodeWebview materializing the final decision keeps a valid .mdo frontmatter", () => {
  const source = `---
title: "Final Decision VM"
version: "0.1.0"
decisions:
  lang:
    label: "Language"
    status: locked
    selected: ts
    options:
      ts:
        label: "TypeScript"
      go:
        label: "Go"
---

Use <Decision id="lang" />.
`;
  const html = renderInteractiveHtml(source, { vscodeWebview: true });
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch);

  /** @type {Array<any>} */
  const postedMessages = [];
  /** @type {Record<string, Array<(event: unknown) => void>>} */
  const documentListeners = {};
  const elements = new Map();
  const makeClassList = () => {
    const set = new Set(["hidden"]);
    return {
      add: (/** @type {string[]} */ ...n) => n.forEach((x) => set.add(x)),
      remove: (/** @type {string[]} */ ...n) => n.forEach((x) => set.delete(x)),
      toggle: (/** @type {string} */ name, /** @type {boolean | undefined} */ force) => {
        const on = force === undefined ? !set.has(name) : Boolean(force);
        if (on) set.add(name);
        else set.delete(name);
        return on;
      },
      contains: (/** @type {string} */ name) => set.has(name),
    };
  };
  const getEl = (/** @type {string} */ id) => {
    if (!elements.has(id)) {
      elements.set(id, {
        id,
        textContent: "",
        innerHTML: "",
        value: "",
        checked: false,
        style: {},
        listeners: {},
        classList: makeClassList(),
        addEventListener(/** @type {string} */ type, /** @type {any} */ fn) {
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
  const ctx = vm.createContext({
    URLSearchParams,
    acquireVsCodeApi: () => ({ postMessage: (/** @type {any} */ msg) => postedMessages.push(msg) }),
    navigator: { clipboard: { writeText: async () => {} } },
    setTimeout,
    console,
    document: {
      title: "",
      getElementById: getEl,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener(/** @type {string} */ type, /** @type {any} */ fn) {
        documentListeners[type] = documentListeners[type] || [];
        documentListeners[type].push(fn);
      },
    },
    window: { innerWidth: 1024, innerHeight: 768, location: { search: "" }, addEventListener() {} },
  });
  vm.runInContext(scriptMatch[1], ctx);

  const matButton = {
    getAttribute: (/** @type {string} */ attr) => (attr === "data-materialize-one" ? "lang" : null),
  };
  for (const handler of documentListeners.click || []) {
    handler({
      target: {
        closest: (/** @type {string} */ selector) => (selector === "button" ? matButton : null),
      },
    });
  }

  const syncs = postedMessages.filter((m) => m.type === "syncDocument");
  assert.equal(syncs.length, 1);
  assert.match(syncs[0].content, /^---\ntitle: "Final Decision VM"\nversion: "0\.1\.0"\ndecisions: \{\}\n---/);
  assert.match(syncs[0].content, /Use \*\*TypeScript\*\*\./);
  assert.equal(syncs[0].baseSource, source);
  assert.ok(Array.isArray(syncs[0].edits) && syncs[0].edits.length > 0);
  assert.deepEqual(parseMdoAst(syncs[0].content).metadata.decisions, {});
});

test("MED-04: compileToMarkdown supports valid zero-decision documents", () => {
  const zeroDoc = [
    "---",
    'title: "Zero Decisions"',
    'version: "1.0.0"',
    "decisions: {}",
    "---",
    "",
    "# Hello",
    "",
    "Total: <Value>2 + 3</Value>.",
    "",
    '<Constraint expr="1 <= 2" />',
    "",
  ].join("\n");
  const md = compileToMarkdown(zeroDoc);
  assert.doesNotMatch(md, /^---/);
  assert.doesNotMatch(md, /decisions:/);
  assert.match(md, /^# Hello\n\nTotal: 5\./);
  assert.doesNotMatch(md, /<Constraint|<Value/);
  assert.doesNotMatch(md, /Decision Records/);

  // An explicit empty decisionIds array is still rejected.
  assert.throws(() => materializeDecisions(zeroDoc, { decisionIds: [] }), {
    name: "TypeError",
    message: /decisionIds must be a non-empty array/,
  });
});

test("MED-05: Object.prototype member names never resolve as decisions, options, or items", () => {
  const fm = [
    "---",
    'title: "Prototype Keys"',
    'version: "1.0.0"',
    "decisions:",
    "  db:",
    '    label: "DB"',
    "    status: open",
    "    selected: null",
    "    options:",
    "      a:",
    '        label: "A"',
    "      b:",
    '        label: "B"',
    "---",
    "",
    "",
  ].join("\n");
  assert.throws(() => parseMdoAst(`${fm}<Choice id="constructor" />\n`), /references unknown decision 'constructor'/);
  assert.throws(
    () => parseMdoAst(`${fm}<Permutation id="constructor">\n<Item id="x">X</Item>\n</Permutation>\n`),
    /references unknown decision 'constructor'/
  );
  const { metadata } = parseMdoAst(`${fm}Body.\n`);
  assert.throws(() => resolveDecisionState(metadata, { constructor: "a" }), /Override references unknown decision 'constructor'/);
});

test("MED-08: select/boolean decision menus show conflicts and MCP summary keeps conflict messages", () => {
  const conflictDoc = `---
title: "Conflict Menu"
version: "0.1.0"
decisions:
  auth:
    label: "Authentication Mode"
    status: "open"
    selected: "mtls"
    options:
      mtls:
        label: "Mutual TLS"
        pros: ["Fast"]
        cons: ["Certs"]
      jwt:
        label: "JWT"
        pros: ["Stateless"]
        cons: ["JWKS"]
  cache:
    label: "Cache"
    type: boolean
    status: "open"
    selected: false
constraints:
  - "auth == mtls => cache"
---

Use <Decision id="auth" /> and <Decision id="cache" />.
`;
  const html = renderInteractiveHtml(conflictDoc);
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch);
  const elements = new Map();
  const makeClassList = () => {
    const set = new Set();
    return {
      add: (...names) => names.forEach((n) => set.add(n)),
      remove: (...names) => names.forEach((n) => set.delete(n)),
      toggle: (n, f) => (f === undefined ? (set.has(n) ? (set.delete(n), false) : (set.add(n), true)) : (f ? set.add(n) : set.delete(n), Boolean(f))),
      contains: (n) => set.has(n),
    };
  };
  const getEl = (id) => {
    if (!elements.has(id)) {
      elements.set(id, {
        id, textContent: "", innerHTML: "", value: "", checked: false, style: {},
        classList: makeClassList(), addEventListener() {}, querySelectorAll: () => [],
        getBoundingClientRect: () => ({ left: 10, right: 200, top: 10, bottom: 30 }),
      });
    }
    return elements.get(id);
  };
  const ctx = vm.createContext({
    URLSearchParams,
    navigator: { clipboard: { writeText: async () => {} } },
    setTimeout,
    console,
    document: {
      title: "", getElementById: getEl, querySelector: () => null, querySelectorAll: () => [],
      addEventListener() {},
    },
    window: { innerWidth: 1024, innerHeight: 768, location: { search: "" }, addEventListener() {} },
  });
  vm.runInContext(scriptMatch[1], ctx);
  const trigger = { classList: makeClassList(), getBoundingClientRect: () => ({ left: 20, right: 120, top: 40, bottom: 60 }) };

  for (const id of ["auth", "cache"]) {
    ctx.openDecisionMenu(id, trigger);
    const menuHtml = getEl("decision-menu").innerHTML;
    assert.match(menuHtml, /mdo-popover-conflict-wrap/, id);
    assert.match(menuHtml, /mdo-constraint-conflict-row/, id);
  }

  const summary = ctx.buildMcpStateSummaryText();
  assert.match(summary, /Conflicts \(\d+\): /);
  assert.doesNotMatch(summary, /Conflicts \(\d+\): conflict(?:; conflict)*$/m);
  assert.match(summary, /auth/);
});

test("LOW-01: multiline rationale stays inside its Decision Records bullet", () => {
  const doc = `---
title: "Rationale"
version: "0.1.0"
decisions:
  db:
    label: "Database"
    status: "locked"
    selected: "pg"
    rationale: "We need MVCC.\\nAlso strong JSON support.\\n\\nRevisit in Q3."
    options:
      pg:
        label: "Postgres"
        pros: ["MVCC"]
        cons: ["Ops"]
      sqlite:
        label: "SQLite"
        pros: ["Embedded"]
        cons: ["Single writer"]
---

Use <Decision id="db" />.
`;
  const md = compileToMarkdown(doc);
  assert.match(md, /- \*\*Rationale:\*\* We need MVCC\.\n  Also strong JSON support\.\n\n  Revisit in Q3\.\n- \*\*/);
  assert.doesNotMatch(md, /^Also strong JSON support\./m);
  assert.doesNotMatch(md, /^Revisit in Q3\./m);
});

test("LOW-02: runCli rejects unknown or misspelled flags per command", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mdo-cli-flags-"));
  const mdoPath = path.join(tmpDir, "doc.mdo");
  fs.writeFileSync(mdoPath, SAMPLE_MDO, "utf8");
  const logs = [];
  const out = { stdout: (m) => logs.push(m) };

  assert.throws(() => runCli(["validate", mdoPath, "--strcit"], out), {
    message: /CRITICAL: Unknown flag '--strcit' for command 'validate' \(allowed: --strict\)/,
  });
  assert.throws(() => runCli(["stats", mdoPath, "--strict"], out), {
    message: /Unknown flag '--strict' for command 'stats'/,
  });
  assert.throws(() => runCli(["solve", mdoPath, "--samples=3"], out), {
    message: /Unknown flag '--samples' for command 'solve'/,
  });
  assert.throws(() => runCli(["render-html", mdoPath, path.join(tmpDir, "o.html"), "--json"], out), {
    message: /Unknown flag '--json' for command 'render-html' \(this command takes no flags\)/,
  });
  assert.equal(logs.length, 0);

  // Known flags keep working
  const res = runCli(["stats", mdoPath, "--json", "--max-count=10"], out);
  assert.equal(res.command, "stats");
  fs.rmSync(tmpDir, { recursive: true, force: true });
});
