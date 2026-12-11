import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildDemoSite, loadDemoExamples } from "../scripts/build-demo.mjs";
import { renderInteractiveHtml } from "../src/html-renderer.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

test("loadDemoExamples discovers and validates all curated examples with telemetry-engine.mdo first", () => {
  const examples = loadDemoExamples(path.join(REPO_ROOT, "examples"));
  assert.ok(examples.length >= 7, `expected at least 7 examples, got ${examples.length}`);
  assert.equal(examples[0].fileName, "telemetry-engine.mdo");

  const fileNames = new Set(examples.map((e) => e.fileName));
  for (const expected of [
    "telemetry-engine.mdo",
    "italy-trip.mdo",
    "omelette-recipe.mdo",
    "morning-routine.mdo",
    "pcb-sensor-node.mdo",
    "radio-show.mdo",
    "release-pipeline.mdo",
    "architecture-brief.mdo",
    "starter-template.opt.md",
  ]) {
    assert.ok(fileNames.has(expected), `expected example '${expected}' to be loaded`);
  }

  for (const ex of examples) {
    assert.ok(ex.title.length > 0, `expected non-empty title for ${ex.fileName}`);
    assert.ok(ex.rawSource.length > 0, `expected non-empty source for ${ex.fileName}`);
  }
});

test("buildDemoSite outputs self-contained index.html and .nojekyll with all examples and zero CDN deps", () => {
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), "mdo-demo-test-"));
  try {
    const result = buildDemoSite({ repoRoot: REPO_ROOT, outDir: tmpOut });
    assert.equal(result.primaryExample, "telemetry-engine.mdo");
    assert.ok(fs.existsSync(result.indexPath), "index.html should exist");
    assert.ok(fs.existsSync(result.nojekyllPath), ".nojekyll should exist");
    assert.ok(result.bytes > 50_000, "self-contained bundle should include MdoRuntime");

    const html = fs.readFileSync(result.indexPath, "utf8");
    assert.ok(html.includes('id="demo-example-select"'), "should render example switcher select");
    assert.ok(html.includes('id="btn-open-file"'), "should preserve local Open File button");
    assert.ok(html.includes('id="btn-repo-link"'), "should render GitHub repository link");
    assert.ok(html.includes("https://github.com/axiomfab/mdo"), "should link to axiomfab/mdo");

    // Zero external CDN script/stylesheet dependencies
    assert.ok(!/<script[^>]+src=["']https?:\/\//i.test(html), "must not load external CDN scripts");
    assert.ok(!/<link[^>]+href=["']https?:\/\//i.test(html), "must not load external CDN stylesheets");

    // All examples embedded as selectable options
    for (const ex of result.examples) {
      assert.ok(
        html.includes(`value="${ex.fileName}"`),
        `index.html should include option for ${ex.fileName}`
      );
    }
  } finally {
    fs.rmSync(tmpOut, { recursive: true, force: true });
  }
});

test("buildDemoSite supports defaultExample override and rejects invalid paths/names", () => {
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), "mdo-demo-override-"));
  try {
    const result = buildDemoSite({
      repoRoot: REPO_ROOT,
      outDir: tmpOut,
      defaultExample: "omelette-recipe.mdo",
    });
    assert.equal(result.primaryExample, "omelette-recipe.mdo");
    const html = fs.readFileSync(result.indexPath, "utf8");
    assert.ok(html.includes("<title>Customizable Omelette Recipe — MDO</title>"));

    assert.throws(
      () => buildDemoSite({ repoRoot: REPO_ROOT, outDir: tmpOut, defaultExample: "nonexistent.mdo" }),
      /not found/i
    );
    assert.throws(
      () => loadDemoExamples(path.join(tmpOut, "missing-dir")),
      /not found/i
    );
  } finally {
    fs.rmSync(tmpOut, { recursive: true, force: true });
  }
});

test("renderInteractiveHtml validates examples and repoUrl options strictly", () => {
  const sample = fs.readFileSync(path.join(REPO_ROOT, "examples", "telemetry-engine.mdo"), "utf8");
  assert.throws(
    () => renderInteractiveHtml(sample, { examples: "not-an-array" }),
    /must be an array/
  );
  assert.throws(
    () => renderInteractiveHtml(sample, { examples: [{ fileName: "bad.txt", rawSource: sample }] }),
    /must end with \.mdo or \.opt\.md/
  );
  assert.throws(
    () => renderInteractiveHtml(sample, { vscodeWebview: true, examples: [{ fileName: "a.mdo", rawSource: sample }] }),
    /cannot be combined/
  );
  assert.throws(
    () => renderInteractiveHtml(sample, { repoUrl: "javascript:alert(1)" }),
    /must be an http\(s\) URL/
  );
});
