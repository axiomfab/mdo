import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { buildVsixPackage, syncExtensionSources } from "../scripts/build-extension.mjs";

test("extension manifest defines xspec.mdoEditor and mdo language for *.mdo and *.opt.md", () => {
  const pkg = JSON.parse(fs.readFileSync(path.resolve("extension/package.json"), "utf8"));
  assert.equal(pkg.name, "xspec-editor");
  assert.equal(pkg.publisher, "axiomfab");
  assert.ok(pkg.activationEvents.includes("onCustomEditor:xspec.mdoEditor"));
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

  assert.equal(pkg.contributes.customEditors[0].viewType, "xspec.mdoEditor");
  assert.deepEqual(
    pkg.contributes.customEditors[0].selector.map((s) => s.filenamePattern),
    ["*.mdo", "*.opt.md"]
  );
});

test("buildVsixPackage syncs core src modules and produces non-empty dist/xspec-editor.vsix", () => {
  syncExtensionSources();
  assert.ok(fs.existsSync(path.resolve("extension/src/html-renderer.mjs")));
  assert.ok(fs.existsSync(path.resolve("extension/src/sat-solver.mjs")));
  assert.ok(fs.existsSync(path.resolve("extension/src/browser-runtime.bundle.js")));

  const { vsixPath, version } = buildVsixPackage();
  assert.equal(version, "0.1.0");
  assert.ok(fs.existsSync(vsixPath));
  assert.ok(fs.statSync(vsixPath).size > 1024);
});

test("synced extension/src executes standalone without node_modules", async () => {
  syncExtensionSources();
  const sample = fs.readFileSync(path.resolve("examples/telemetry-engine.mdo"), "utf8");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xspec-ext-isolated-"));
  try {
    const isolatedSrc = path.join(tmpDir, "src");
    fs.cpSync(path.resolve("extension/src"), isolatedSrc, { recursive: true });
    assert.equal(fs.existsSync(path.join(tmpDir, "node_modules")), false);

    const compilerMod = await import(pathToFileURL(path.join(isolatedSrc, "compiler.mjs")).href);
    const rendererMod = await import(pathToFileURL(path.join(isolatedSrc, "html-renderer.mjs")).href);

    const parsed = compilerMod.parseXspecAst(sample);
    assert.equal(parsed.tree.type, "root");
    const html = rendererMod.renderInteractiveHtml(sample, { vscodeWebview: true });
    assert.match(html, /window\.XspecRuntime|XspecRuntime/);
    assert.match(html, /Edge Telemetry &amp; Anomaly Engine|Edge Telemetry/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
