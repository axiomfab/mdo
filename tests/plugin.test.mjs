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

test("syncPluginSources copies core src modules and main.mjs discovers workspace xspec files", async () => {
  syncPluginSources();
  assert.ok(fs.existsSync(path.resolve("plugin/sidecars/panel/src/html-renderer.mjs")));

  const { findWorkspaceXspecs, resolveTargetXspec } = await import("../plugin/sidecars/panel/main.mjs");
  const files = findWorkspaceXspecs(path.resolve("."));
  assert.ok(files.some((f) => f.relPath === "examples/telemetry-engine.xspec.mdx"));

  const resolved = resolveTargetXspec(path.resolve("."), "examples/telemetry-engine.xspec.mdx");
  assert.ok(resolved);
  assert.equal(resolved.relPath, "examples/telemetry-engine.xspec.mdx");

  // Failure paths
  assert.throws(() => findWorkspaceXspecs(""), /workspaceRoot must be a non-empty string/);
  assert.throws(() => findWorkspaceXspecs(path.resolve("nonexistent-dir-xyz")), /does not exist/);
});
