import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { buildVsixPackage, syncExtensionSources } from "../scripts/build-extension.mjs";

test("extension manifest defines xspec.mdxEditor custom editor for *.xspec.mdx", () => {
  const pkg = JSON.parse(fs.readFileSync(path.resolve("extension/package.json"), "utf8"));
  assert.equal(pkg.name, "xspec-editor");
  assert.equal(pkg.publisher, "axiomfab");
  assert.equal(pkg.contributes.customEditors[0].viewType, "xspec.mdxEditor");
  assert.equal(pkg.contributes.customEditors[0].selector[0].filenamePattern, "*.xspec.mdx");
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
