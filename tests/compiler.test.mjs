import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { parseXspecDocument } from "../src/frontmatter.mjs";
import { validateXspecMetadata } from "../src/schema.mjs";
import {
  validateXspecBody,
  materializeDecisions,
  compileToMarkdown,
} from "../src/compiler.mjs";
import { renderInteractiveHtml } from "../src/html-renderer.mjs";
import { runCli } from "../scripts/xspec-cli.mjs";

const SAMPLE_XSPEC = `---
title: "Compiler Test Spec"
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
        tokens:
          build: "uv"
      cpp:
        label: "C++20"
        pros: ["Deterministic latency"]
        cons: ["Build complexity"]
        tokens:
          build: "CMake"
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

For the implementation we use the <Decision id="lang" /> programming language with <Choice id="lang" field="build" />.

<When decision="lang" is="cpp">
Using C++ templates safely inside code fences:

\`\`\`cpp
std::vector<When> safe_in_code_fence;
\`\`\`

And inline \`std::unique_ptr<Decision>\` will not break tag parsing.
</When>

<When decision="lang" is="python">
Python branch should be pruned.
</When>

## Database Layer

<Decision id="db" />

<When decision="db" is="sqlite">
Embedded SQLite mode active.
</When>
`;

test("validateXspecBody — happy path parses tags while ignoring C++ generics inside code fences and backticks", () => {
  const { metadata: rawMeta, body } = parseXspecDocument(SAMPLE_XSPEC);
  const meta = validateXspecMetadata(rawMeta);
  const ast = validateXspecBody(body, meta);
  assert.ok(ast.length > 0);
  assert.ok(ast.some((n) => n.type === "decision" && n.id === "lang"));
  assert.ok(ast.some((n) => n.type === "when" && n.decision === "lang"));
});

test("validateXspecBody — failure path 1: rejects unclosed <When> or non-self-closing <Decision>", () => {
  const { metadata: rawMeta } = parseXspecDocument(SAMPLE_XSPEC);
  const meta = validateXspecMetadata(rawMeta);

  assert.throws(
    () => validateXspecBody('<When decision="lang" is="cpp">Missing close', meta),
    { message: /Unclosed <When decision="lang">/ }
  );
  assert.throws(
    () => validateXspecBody('<Decision id="lang">', meta),
    { message: /<Decision \/> must be self-closing/ }
  );
});

test("validateXspecBody — failure path 2: rejects unknown decision ID, unknown option ID, or missing Choice token", () => {
  const { metadata: rawMeta } = parseXspecDocument(SAMPLE_XSPEC);
  const meta = validateXspecMetadata(rawMeta);

  assert.throws(
    () => validateXspecBody('<Decision id="unknown" />', meta),
    { message: /references unknown decision 'unknown'/ }
  );
  assert.throws(
    () => validateXspecBody('<When decision="lang" is="rust">x</When>', meta),
    { message: /references unknown option 'rust'/ }
  );
  assert.throws(
    () => validateXspecBody('<Choice id="lang" field="missing_token" />', meta),
    { message: /requires token 'missing_token' on every option/ }
  );
});

test("materializeDecisions — happy path progressively materializes locked decision while keeping open decision interactive", () => {
  const partial = materializeDecisions(SAMPLE_XSPEC);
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
  assert.throws(() => materializeDecisions(SAMPLE_XSPEC, "bad"), {
    name: "TypeError",
    message: /options must be a plain object/,
  });
  assert.throws(() => materializeDecisions(SAMPLE_XSPEC, { decisionIds: [] }), {
    name: "TypeError",
    message: /decisionIds must be a non-empty array/,
  });
});

test("materializeDecisions — failure path 2: rejects unknown decision ID or unselected decision in decisionIds", () => {
  assert.throws(
    () => materializeDecisions(SAMPLE_XSPEC, { decisionIds: ["nonexistent"] }),
    { message: /Cannot materialize unknown decision 'nonexistent'/ }
  );

  const unselectedSpec = SAMPLE_XSPEC.replace('selected: "sqlite"', "selected: null");
  assert.throws(
    () => materializeDecisions(unselectedSpec, { decisionIds: ["db"] }),
    { message: /Cannot materialize decision 'db' because no option is selected/ }
  );
});

test("compileToMarkdown — happy path compiles complete spec with overrides and ADR appendix", () => {
  const md = compileToMarkdown(SAMPLE_XSPEC, { overrides: { db: "postgres" } });
  assert.match(md, /# C\+\+20 Architecture/);
  assert.match(
    md,
    /For the implementation we use the \*\*C\+\+20\*\* programming language with CMake\./
  );
  assert.doesNotMatch(md, /Embedded SQLite mode active\./);
  assert.match(md, /## Architecture Decision Records/);
  assert.match(md, /### ADR — Database: PostgreSQL/);
});

test("compileToMarkdown — failure path 1: fails fast when an open decision is unselected in strict mode", () => {
  const unselectedSpec = SAMPLE_XSPEC.replace('selected: "sqlite"', "selected: null");
  assert.throws(() => compileToMarkdown(unselectedSpec), {
    message: /decisions remain unselected: \[db\]/,
  });
});

test("compileToMarkdown — failure path 2: rejects invalid option types", () => {
  // @ts-expect-error testing runtime check
  assert.throws(() => compileToMarkdown(SAMPLE_XSPEC, null), {
    name: "TypeError",
    message: /options must be a plain object/,
  });
  assert.throws(
    // @ts-expect-error testing runtime check
    () => compileToMarkdown(SAMPLE_XSPEC, { requireAllSelected: "yes" }),
    {
      name: "TypeError",
      message: /requireAllSelected must be a boolean/,
    }
  );
});

test("renderInteractiveHtml — happy path generates self-contained HTML artifact with allowlisted Tailwind", () => {
  const html = renderInteractiveHtml(SAMPLE_XSPEC);
  assert.match(html, /<!DOCTYPE html>/);
  assert.match(html, /tailwindcss\.min\.js/);
  assert.match(html, /Compiler Test Spec/);
  assert.match(html, /data-decision-trigger/);
  assert.match(html, /xspec-pill-open/);
  assert.match(html, /xspec-pill-locked[\s\S]*border:\s*1\.5px solid/);
  assert.doesNotMatch(html, /🔒/);
  assert.match(html, /aria-label="Locked"/);
  assert.match(html, /xspec-pill-conflict/);
  assert.match(html, /xspec-option-conflict/);
  assert.match(html, /resolveXspecSatState/);
  assert.match(html, /evaluateOptionCandidate/);
  assert.match(html, /canLockDecision/);
  assert.match(html, /formatConstraintExpr/);
  assert.doesNotMatch(html, /id="conflict-banner"/);
  assert.match(html, /id="menu-backdrop"/);
  assert.match(html, /id="decision-menu"/);
  assert.match(html, /id="option-hover-card"/);
  assert.match(html, /id="comments-panel"/);
  assert.match(html, /id="btn-toggle-comments"/);

  const webviewHtml = renderInteractiveHtml(SAMPLE_XSPEC, { vscodeWebview: true });
  assert.match(webviewHtml, /syncDocument/);
  assert.match(webviewHtml, /externalUpdate/);
  assert.match(webviewHtml, /id="btn-open-source"/);
  const wvScripts = Array.from(webviewHtml.matchAll(/<script>([\s\S]*?)<\/script>/g));
  assert.equal(wvScripts.length, 1);
  assert.doesNotThrow(() => new vm.Script(wvScripts[0][1]));

  const sidecarHtml = renderInteractiveHtml(SAMPLE_XSPEC, {
    sidecarMode: true,
    activeFile: "examples/telemetry-engine.xspec.mdx",
    sidecarFiles: ["examples/telemetry-engine.xspec.mdx"]
  });
  assert.match(sidecarHtml, /id="sidecar-file-select"/);
  assert.match(sidecarHtml, /\/api\/save/);
  const scScripts = Array.from(sidecarHtml.matchAll(/<script>([\s\S]*?)<\/script>/g));
  assert.equal(scScripts.length, 1);
  assert.doesNotThrow(() => new vm.Script(scScripts[0][1]));

  const scriptBlocks = Array.from(html.matchAll(/<script>([\s\S]*?)<\/script>/g));
  assert.equal(scriptBlocks.length, 1);
  assert.doesNotThrow(() => new vm.Script(scriptBlocks[0][1]));
});

test("renderInteractiveHtml — failure path 1 & 2: rejects invalid options and malformed xspec input", () => {
  // @ts-expect-error testing runtime check
  assert.throws(() => renderInteractiveHtml(SAMPLE_XSPEC, 123), {
    name: "TypeError",
    message: /options must be a plain object/,
  });
  assert.throws(() => renderInteractiveHtml("not valid xspec"), {
    message: /must start with a '---' YAML frontmatter fence/,
  });
});

test("runCli — happy path validates and renders example .xspec.mdx", () => {
  const examplePath = path.resolve("examples/telemetry-engine.xspec.mdx");
  /** @type {string[]} */
  const logs = [];
  const res = runCli(["validate", examplePath], { stdout: (m) => logs.push(m) });
  assert.equal(res.command, "validate");
  assert.match(logs[0], /VALID: 'Edge Telemetry & Anomaly Engine'/);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xspec-cli-test-"));
  try {
    const outHtml = path.join(tmpDir, "out.html");
    const renderRes = runCli(["render-html", examplePath, outHtml], {
      stdout: () => {},
    });
    assert.equal(renderRes.command, "render-html");
    assert.equal(fs.existsSync(outHtml), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("runCli — failure path 1 & 2: rejects missing arguments, unknown commands, or missing input files", () => {
  assert.throws(() => runCli([]), {
    message: /Usage: xspec-cli/,
  });
  assert.throws(
    () => runCli(["unknown-cmd", "examples/telemetry-engine.xspec.mdx"]),
    { message: /Unknown CLI command 'unknown-cmd'/ }
  );
  assert.throws(() => runCli(["validate", "examples/does-not-exist.xspec.mdx"]), {
    message: /Input specification file does not exist/,
  });
});
