import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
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

  const { vsixPath, version } = buildVsixPackage();
  assert.equal(version, "0.1.0");
  assert.ok(fs.existsSync(vsixPath));
  assert.ok(fs.statSync(vsixPath).size > 1024);
});
