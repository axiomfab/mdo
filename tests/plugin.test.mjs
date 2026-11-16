import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { clearDirectoryEntries } from "../scripts/build-extension.mjs";
import { validatePluginBundle, installAntigravityPlugin } from "../scripts/install-plugin.mjs";
import { parseXspecAst } from "../src/compiler.mjs";
import { spliceDecisionSelection } from "../src/persistence.mjs";

test("plugin bundle includes both Antigravity 2.0 xspec Explorer sidecar UI and agent skill", () => {
  const pluginDir = path.resolve("plugin");
  const { manifest, sidecarConfig } = validatePluginBundle(pluginDir);

  assert.equal(manifest.name, "xspec");
  assert.equal(manifest.displayName, "xspec Interactive Specs");
  assert.equal(manifest.logo, "assets/logo.svg");
  assert.ok(fs.existsSync(path.join(pluginDir, "assets", "logo.svg")));
  assert.equal(sidecarConfig.display_name, "xspec Explorer");
  assert.equal(sidecarConfig.has_web_ui, true);
  assert.ok(fs.existsSync(path.join(pluginDir, "sidecars", "panel", "main.mjs")));

  const skillText = fs.readFileSync(path.join(pluginDir, "skills", "xspec", "SKILL.md"), "utf8");
  assert.match(skillText, /\.mdo/);
  assert.match(skillText, /\.opt\.md/);
  assert.match(skillText, /xspec\.mdoEditor/);
  assert.match(skillText, /sidecar:\/\/xspec\/panel\//);
});

test("validatePluginBundle — failure paths reject invalid paths and broken sidecar manifests", () => {
  // Failure path 1: empty / missing pluginDir
  assert.throws(() => validatePluginBundle(""), {
    name: "TypeError",
    message: /pluginDir must be a non-empty string/,
  });
  assert.throws(() => validatePluginBundle(path.resolve("does-not-exist-plugin-xyz")), {
    message: /Plugin source directory does not exist/,
  });

  // Failure path 2: missing plugin.json or invalid sidecar.json entrypoint
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xspec-plugin-validate-"));
  try {
    const missingManifest = path.join(tmpDir, "no-manifest");
    fs.mkdirSync(missingManifest, { recursive: true });
    assert.throws(() => validatePluginBundle(missingManifest), {
      message: /Missing plugin manifest/,
    });

    const badSidecar = path.join(tmpDir, "bad-sidecar");
    fs.cpSync(path.resolve("plugin"), badSidecar, { recursive: true });
    fs.writeFileSync(
      path.join(badSidecar, "sidecars", "panel", "sidecar.json"),
      JSON.stringify({ command: "node", args: ["main.mjs"], has_web_ui: false }),
      "utf8"
    );
    assert.throws(() => validatePluginBundle(badSidecar), {
      message: /Sidecar manifest must declare a node SIDECAR_UI_ENTRYPOINT_AUX_PANE/,
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("installAntigravityPlugin — happy path bundles sidecar runtime and failure paths reject bad options/targets", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xspec-plugin-install-"));
  try {
    const targetDir = path.join(tmpDir, "installed-plugin");
    const resultPath = installAntigravityPlugin({ targetDir });
    assert.equal(resultPath, path.resolve(targetDir));
    assert.equal(fs.existsSync(path.join(resultPath, "plugin.json")), true);
    assert.equal(fs.existsSync(path.join(resultPath, "assets", "logo.svg")), true);
    assert.equal(fs.existsSync(path.join(resultPath, "skills", "xspec", "SKILL.md")), true);
    assert.equal(fs.existsSync(path.join(resultPath, "sidecars", "panel", "sidecar.json")), true);
    assert.equal(fs.existsSync(path.join(resultPath, "sidecars", "panel", "main.mjs")), true);
    assert.equal(
      fs.existsSync(path.join(resultPath, "sidecars", "panel", "src", "browser-runtime.bundle.js")),
      true
    );

    // Clear directory entries in-place & failure paths
    const subScratch = path.join(tmpDir, "scratch-clear");
    fs.mkdirSync(path.join(subScratch, "nested"), { recursive: true });
    fs.writeFileSync(path.join(subScratch, "nested", "a.txt"), "x", "utf8");
    clearDirectoryEntries(subScratch);
    assert.equal(fs.readdirSync(subScratch).length, 0);
    assert.throws(() => clearDirectoryEntries(""), {
      name: "TypeError",
      message: /clearDirectoryEntries requires a non-empty dirPath/,
    });
    // @ts-expect-error testing runtime check
    assert.throws(() => clearDirectoryEntries(null), {
      name: "TypeError",
      message: /clearDirectoryEntries requires a non-empty dirPath/,
    });

    // Failure path 1: invalid option types or unknown option keys
    // @ts-expect-error testing runtime check
    assert.throws(() => installAntigravityPlugin(null), {
      name: "TypeError",
      message: /options must be a plain object/,
    });
    // @ts-expect-error testing runtime check
    assert.throws(() => installAntigravityPlugin({ targetDir, bogusFlag: true }), {
      name: "TypeError",
      message: /Unknown option 'bogusFlag'/,
    });

    // Failure path 2: empty targetDir or unsafe home/source targets
    assert.throws(() => installAntigravityPlugin(""), {
      name: "TypeError",
      message: /targetDir must be a non-empty string/,
    });
    assert.throws(() => installAntigravityPlugin({ targetDir: os.homedir() }), {
      message: /Unsafe plugin target directory/,
    });
    assert.throws(() => installAntigravityPlugin({ targetDir: path.resolve("plugin") }), {
      message: /Unsafe plugin target directory/,
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("sidecar main.mjs helpers — happy path discovers/reads/saves .mdo & .opt.md and failure paths reject invalid inputs", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xspec-sidecar-isolated-"));
  const installedPlugin = installAntigravityPlugin({ targetDir: path.join(tmpDir, "plugin") });
  const sidecarMainUrl = pathToFileURL(path.join(installedPlugin, "sidecars", "panel", "main.mjs")).href;
  const sidecarMod = await import(sidecarMainUrl);

  const tmpWs = path.join(tmpDir, "ws");
  fs.mkdirSync(tmpWs, { recursive: true });
  try {
    const examplesDir = path.join(tmpWs, "examples");
    fs.mkdirSync(examplesDir, { recursive: true });
    const sampleMdo = fs.readFileSync(path.resolve("examples/telemetry-engine.mdo"), "utf8");
    const sampleOpt = fs.readFileSync(path.resolve("examples/starter-template.opt.md"), "utf8");
    fs.writeFileSync(path.join(examplesDir, "telemetry-engine.mdo"), sampleMdo, "utf8");
    fs.writeFileSync(path.join(examplesDir, "starter-template.opt.md"), sampleOpt, "utf8");
    fs.writeFileSync(path.join(tmpWs, "README.md"), "# Ignored plain Markdown\n", "utf8");

    // Happy path: workspace URI resolution, listing, reading, and validated save
    const wsUri = pathToFileURL(tmpWs).href;
    assert.equal(sidecarMod.resolveSidecarWorkspace({ workspaceUri: wsUri }), path.resolve(tmpWs));
    const listed = sidecarMod.listWorkspaceSpecs(tmpWs);
    assert.equal(listed.files.length, 2);

    const payload = sidecarMod.readWorkspaceSpecPayload(tmpWs, "examples/telemetry-engine.mdo");
    assert.ok(payload);
    assert.equal(payload.file, "examples/telemetry-engine.mdo");
    assert.equal(payload.extension, ".mdo");
    assert.equal(payload.files.length, 2);

    const parsedMdo = parseXspecAst(sampleMdo);
    const currentStore = parsedMdo.metadata.decisions.state_store.selected;
    const nextStore = currentStore === "rocksdb" ? "sqlite_wal" : "rocksdb";
    const updatedMdo = spliceDecisionSelection(
      sampleMdo,
      "state_store",
      nextStore,
      parsedMdo
    ).output;
    const saved = sidecarMod.saveWorkspaceSpecPayload(
      tmpWs,
      "examples/telemetry-engine.mdo",
      updatedMdo
    );
    assert.equal(saved.ok, true);
    assert.equal(saved.file, "examples/telemetry-engine.mdo");
    assert.match(
      fs.readFileSync(path.join(examplesDir, "telemetry-engine.mdo"), "utf8"),
      new RegExp(`selected:\\s*"?${nextStore}"?`)
    );

    // Failure path 1: path traversal, plain .md target, or missing file rejected
    assert.throws(
      () => sidecarMod.saveWorkspaceSpecPayload(tmpWs, "../escape.mdo", updatedMdo),
      { message: /Refusing to write specification outside workspace root/ }
    );
    assert.throws(
      () => sidecarMod.saveWorkspaceSpecPayload(tmpWs, "README.md", updatedMdo),
      { message: /Unsupported specification file extension/ }
    );
    assert.throws(
      () => sidecarMod.saveWorkspaceSpecPayload(tmpWs, "examples/missing.mdo", updatedMdo),
      { message: /Target specification file does not exist/ }
    );

    // Failure path 2: malformed xspec AST content, empty args, or invalid fallback directory
    assert.throws(
      () =>
        sidecarMod.saveWorkspaceSpecPayload(
          tmpWs,
          "examples/telemetry-engine.mdo",
          "not valid frontmatter"
        ),
      { message: /YAML frontmatter fence/ }
    );
    assert.throws(() => sidecarMod.saveWorkspaceSpecPayload("", "examples/a.mdo", updatedMdo), {
      name: "TypeError",
      message: /workspaceRoot must be a non-empty string/,
    });
    assert.throws(() => sidecarMod.resolveSidecarWorkspace({}, ""), {
      name: "TypeError",
      message: /fallbackDir must be a non-empty string/,
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
