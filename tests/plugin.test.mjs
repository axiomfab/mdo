import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { syncPluginSources } from "../scripts/install-plugin.mjs";

test("plugin manifests define xspec plugin and auxiliary sidecar panel", () => {
  const pluginManifest = JSON.parse(fs.readFileSync(path.resolve("plugin/plugin.json"), "utf8"));
  assert.equal(pluginManifest.name, "xspec");
  assert.equal(pluginManifest.displayName, "xspec Interactive Specs");

  const sidecarManifest = JSON.parse(
    fs.readFileSync(path.resolve("plugin/sidecars/panel/sidecar.json"), "utf8")
  );
  assert.equal(sidecarManifest.has_web_ui, true);
  assert.equal(sidecarManifest.ui_config.views[0].entrypoint, "SIDECAR_UI_ENTRYPOINT_AUX_PANE");
});

test("syncPluginSources copies core src modules and main.mjs discovers workspace .mdo and .opt.md files", async () => {
  syncPluginSources();
  assert.ok(fs.existsSync(path.resolve("plugin/sidecars/panel/src/html-renderer.mjs")));
  assert.ok(fs.existsSync(path.resolve("plugin/sidecars/panel/src/file-loader.mjs")));

  const { findWorkspaceXspecs, resolveTargetXspec } = await import("../plugin/sidecars/panel/main.mjs");
  const files = findWorkspaceXspecs(path.resolve("."));
  assert.ok(files.some((f) => f.relPath === "examples/telemetry-engine.mdo"));
  assert.ok(files.some((f) => f.relPath === "examples/starter-template.opt.md"));
  assert.ok(!files.some((f) => f.relPath === "README.md"));
  assert.ok(!files.some((f) => f.relPath === "docs/schema.md"));

  const resolvedMdo = resolveTargetXspec(path.resolve("."), "examples/telemetry-engine.mdo");
  assert.ok(resolvedMdo);
  assert.equal(resolvedMdo.relPath, "examples/telemetry-engine.mdo");

  const resolvedOpt = resolveTargetXspec(path.resolve("."), "examples/starter-template.opt.md");
  assert.ok(resolvedOpt);
  assert.equal(resolvedOpt.relPath, "examples/starter-template.opt.md");

  const fallbackFromPlainMd = resolveTargetXspec(path.resolve("."), "README.md");
  assert.ok(fallbackFromPlainMd);
  assert.notEqual(fallbackFromPlainMd.relPath, "README.md");

  // Failure paths
  assert.throws(() => findWorkspaceXspecs(""), /workspaceRoot must be a non-empty string/);
  assert.throws(() => findWorkspaceXspecs(path.resolve("nonexistent-dir-xyz")), /does not exist/);
});
