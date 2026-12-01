import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  buildBrowserRuntimeBundleCode,
  bundleSkillCliToDir,
  bundleSourcesToDir,
  clearDirectoryEntries,
} from "../scripts/build-extension.mjs";
import {
  validatePluginBundle,
  installAntigravityPlugin,
  removeLegacyPluginDir,
} from "../scripts/install-plugin.mjs";
import { parseMdoAst } from "../src/compiler.mjs";
import { spliceDecisionSelection } from "../src/persistence.mjs";

test("plugin bundle includes both Antigravity 2.0 MDO Explorer sidecar UI and agent skill", () => {
  const pluginDir = path.resolve("plugin");
  const { manifest, sidecarConfig } = validatePluginBundle(pluginDir);

  assert.equal(manifest.name, "mdo");
  assert.equal(manifest.displayName, "MDO");
  assert.equal(manifest.logo, "assets/logo.svg");
  assert.ok(fs.existsSync(path.join(pluginDir, "assets", "logo.svg")));
  assert.equal(sidecarConfig.display_name, "MDO Explorer");
  assert.equal(sidecarConfig.has_web_ui, true);
  assert.ok(fs.existsSync(path.join(pluginDir, "sidecars", "panel", "main.mjs")));
  assert.ok(fs.existsSync(path.join(pluginDir, "skills", "mdo", "scripts", "mdo-cli.mjs")));

  const skillText = fs.readFileSync(path.join(pluginDir, "skills", "mdo", "SKILL.md"), "utf8");
  assert.match(skillText, /\.mdo/);
  assert.match(skillText, /\.opt\.md/);
  assert.match(skillText, /mdo\.editor/);
  assert.match(skillText, /sidecar:\/\/mdo\/panel\//);
  assert.match(skillText, /\.\/scripts\/mdo-cli\.mjs/);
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

  // Failure path 2: missing plugin.json, missing skill CLI entrypoint, or invalid sidecar.json entrypoint
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mdo-plugin-validate-"));
  try {
    const missingManifest = path.join(tmpDir, "no-manifest");
    fs.mkdirSync(missingManifest, { recursive: true });
    assert.throws(() => validatePluginBundle(missingManifest), {
      message: /Missing plugin manifest/,
    });

    const missingSkillCli = path.join(tmpDir, "missing-skill-cli");
    fs.cpSync(path.resolve("plugin"), missingSkillCli, { recursive: true });
    fs.rmSync(path.join(missingSkillCli, "skills", "mdo", "scripts", "mdo-cli.mjs"), {
      force: true,
    });
    assert.throws(() => validatePluginBundle(missingSkillCli), {
      message: /Missing skill validator CLI entrypoint/,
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

test("installAntigravityPlugin & removeLegacyPluginDir — happy path bundles sidecar runtime/cleans legacy dir, failure paths reject bad options/targets", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mdo-plugin-install-"));
  try {
    const legacyDir = path.join(tmpDir, "legacy-xspec");
    fs.mkdirSync(path.join(legacyDir, "skills", "xspec"), { recursive: true });
    fs.writeFileSync(path.join(legacyDir, "plugin.json"), '{"name":"xspec"}', "utf8");
    assert.equal(removeLegacyPluginDir(legacyDir), true);
    assert.equal(fs.existsSync(legacyDir), false);
    assert.equal(removeLegacyPluginDir(legacyDir), false);

    // Re-create legacyDir and let installAntigravityPlugin clean it up via options.legacyPluginDir
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, "plugin.json"), '{"name":"xspec"}', "utf8");

    const targetDir = path.join(tmpDir, "installed-plugin");
    const resultPath = installAntigravityPlugin({ targetDir, legacyPluginDir: legacyDir });
    assert.equal(fs.existsSync(legacyDir), false);
    assert.equal(resultPath, path.resolve(targetDir));
    assert.equal(fs.existsSync(path.join(resultPath, "plugin.json")), true);
    assert.equal(fs.existsSync(path.join(resultPath, "assets", "logo.svg")), true);
    assert.equal(fs.existsSync(path.join(resultPath, "skills", "mdo", "SKILL.md")), true);
    assert.equal(fs.existsSync(path.join(resultPath, "sidecars", "panel", "sidecar.json")), true);
    assert.equal(fs.existsSync(path.join(resultPath, "sidecars", "panel", "main.mjs")), true);
    assert.equal(
      fs.existsSync(path.join(resultPath, "sidecars", "panel", "src", "browser-runtime.bundle.js")),
      true
    );
    assert.equal(
      fs.existsSync(path.join(resultPath, "skills", "mdo", "scripts", "mdo-cli.mjs")),
      true
    );
    assert.equal(
      fs.existsSync(
        path.join(resultPath, "skills", "mdo", "scripts", "browser-runtime.bundle.js")
      ),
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

    // Failure path 1: invalid option types, unknown option keys, or unsafe removeLegacyPluginDir args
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
    assert.throws(() => removeLegacyPluginDir(""), {
      name: "TypeError",
      message: /removeLegacyPluginDir requires a non-empty legacyDir string/,
    });
    assert.throws(() => removeLegacyPluginDir(os.homedir()), {
      message: /Unsafe legacy plugin directory/,
    });
    assert.throws(() => removeLegacyPluginDir(path.resolve("plugin")), {
      message: /Unsafe legacy plugin directory/,
    });

    // Failure path 2: empty targetDir, unsafe home/source targets, or invalid legacyPluginDir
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
    assert.throws(() => installAntigravityPlugin({ targetDir, legacyPluginDir: "   " }), {
      name: "TypeError",
      message: /options\.legacyPluginDir must be a non-empty string or null/,
    });
    assert.throws(() => installAntigravityPlugin({ targetDir, legacyPluginDir: targetDir }), {
      message: /legacyPluginDir cannot equal targetDir/,
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("sidecar main.mjs helpers — happy path discovers/reads/saves .mdo & .opt.md and failure paths reject invalid inputs", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mdo-sidecar-isolated-"));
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
    const listed = sidecarMod.listWorkspaceDocuments(tmpWs);
    assert.equal(listed.files.length, 2);

    const payload = sidecarMod.readWorkspaceDocumentPayload(tmpWs, "examples/telemetry-engine.mdo");
    assert.ok(payload);
    assert.equal(payload.file, "examples/telemetry-engine.mdo");
    assert.equal(payload.extension, ".mdo");
    assert.equal(payload.files.length, 2);

    const parsedMdo = parseMdoAst(sampleMdo);
    const currentStore = parsedMdo.metadata.decisions.state_store.selected;
    const nextStore = currentStore === "rocksdb" ? "sqlite_wal" : "rocksdb";
    const updatedMdo = spliceDecisionSelection(
      sampleMdo,
      "state_store",
      nextStore,
      parsedMdo
    ).output;
    const saved = sidecarMod.saveWorkspaceDocumentPayload(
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
      () => sidecarMod.saveWorkspaceDocumentPayload(tmpWs, "../escape.mdo", updatedMdo),
      { message: /Refusing to write document outside workspace root/ }
    );
    assert.throws(
      () => sidecarMod.saveWorkspaceDocumentPayload(tmpWs, "README.md", updatedMdo),
      { message: /Unsupported document file extension/ }
    );
    assert.throws(
      () => sidecarMod.saveWorkspaceDocumentPayload(tmpWs, "examples/missing.mdo", updatedMdo),
      { message: /Target document file does not exist/ }
    );

    // Failure path 2: malformed MDO AST content, empty args, or invalid fallback directory
    assert.throws(
      () =>
        sidecarMod.saveWorkspaceDocumentPayload(
          tmpWs,
          "examples/telemetry-engine.mdo",
          "not valid frontmatter"
        ),
      { message: /YAML frontmatter fence/ }
    );
    assert.throws(() => sidecarMod.saveWorkspaceDocumentPayload("", "examples/a.mdo", updatedMdo), {
      name: "TypeError",
      message: /workspaceRoot must be a non-empty string/,
    });
    assert.throws(() => sidecarMod.resolveSidecarWorkspace({}, ""), {
      name: "TypeError",
      message: /fallbackDir must be a non-empty string/,
    });

    // Regression (issue #67): Windows file:// URI variants, workspacePath fallback, and /api/doc switching across nested subdirectories
    const emptyFallbackDir = path.join(tmpDir, "empty-sidecar-cwd");
    const deepSubDir = path.join(tmpWs, "experiments", "authoring", "artifacts", "model-a", "task-1");
    fs.mkdirSync(emptyFallbackDir, { recursive: true });
    fs.mkdirSync(deepSubDir, { recursive: true });
    fs.writeFileSync(path.join(deepSubDir, "deep-decision.mdo"), sampleMdo, "utf8");

    // 1. file:// URI variants (including Windows percent-encoded drive colon & lowercase drive letter)
    assert.equal(
      sidecarMod.resolveSidecarWorkspace({ workspaceUri: wsUri }, emptyFallbackDir),
      path.resolve(tmpWs)
    );
    if (process.platform === "win32") {
      const encodedDriveUri = wsUri.replace(/^file:\/\/\/([A-Za-z]):/, (_, d) => `file:///${d.toLowerCase()}%3A`);
      assert.equal(
        sidecarMod.resolveSidecarWorkspace({ workspaceUri: encodedDriveUri }, emptyFallbackDir),
        path.resolve(tmpWs)
      );
      const lowerDriveUri = wsUri.replace(/^file:\/\/\/([A-Za-z]):/, (_, d) => `file:///${d.toLowerCase()}:`);
      assert.equal(
        sidecarMod.resolveSidecarWorkspace({ workspaceUri: lowerDriveUri }, emptyFallbackDir),
        path.resolve(tmpWs)
      );
    }

    // 2. Malformed workspaceUri falls through to valid workspacePath (and vice versa)
    assert.equal(
      sidecarMod.resolveSidecarWorkspace(
        { workspaceUri: "file:///%ZZ-invalid", workspacePath: tmpWs },
        emptyFallbackDir
      ),
      path.resolve(tmpWs)
    );
    assert.equal(
      sidecarMod.resolveSidecarWorkspace(
        { workspacePath: path.join(tmpDir, "nonexistent-ws"), workspaceUri: wsUri },
        emptyFallbackDir
      ),
      path.resolve(tmpWs)
    );

    // 3. /api/doc switching across subdirectories with workspacePath when fallbackDir has no .mdo files
    const switchedDeep = sidecarMod.resolveSidecarDocResponse(
      {
        workspacePath: tmpWs,
        file: "experiments/authoring/artifacts/model-a/task-1/deep-decision.mdo",
      },
      emptyFallbackDir
    );
    assert.equal(switchedDeep.status, 200);
    assert.equal(
      switchedDeep.body.file,
      "experiments/authoring/artifacts/model-a/task-1/deep-decision.mdo"
    );
    assert.equal(switchedDeep.body.workspace, path.resolve(tmpWs));

    const switchedOpt = sidecarMod.resolveSidecarDocResponse(
      { workspacePath: tmpWs, file: "examples/starter-template.opt.md" },
      emptyFallbackDir
    );
    assert.equal(switchedOpt.status, 200);
    assert.equal(switchedOpt.body.file, "examples/starter-template.opt.md");

    // Missing workspace params falls back to emptyFallbackDir and returns 404
    const missingWsRes = sidecarMod.resolveSidecarDocResponse(
      { file: "examples/starter-template.opt.md" },
      emptyFallbackDir
    );
    assert.equal(missingWsRes.status, 404);
    assert.equal(missingWsRes.body.error, "No .mdo or .opt.md document found.");

    // Missing requested file inside a valid workspace returns 404
    const missingFileRes = sidecarMod.resolveSidecarDocResponse(
      { workspacePath: tmpWs, file: "examples/does-not-exist.mdo" },
      emptyFallbackDir
    );
    assert.equal(missingFileRes.status, 404);
    assert.match(String(missingFileRes.body.error), /Requested document not found in workspace/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("bundleSkillCliToDir & bundleSourcesToDir options — happy path and failure paths", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mdo-skill-cli-bundle-"));
  try {
    const runtimeBundleCode = buildBrowserRuntimeBundleCode();
    const cliDir = path.join(tmpDir, "cli-bundle");
    const outCliPath = bundleSkillCliToDir(cliDir, { runtimeBundleCode });
    assert.equal(outCliPath, path.join(path.resolve(cliDir), "mdo-cli.mjs"));
    assert.equal(fs.existsSync(outCliPath), true);
    assert.equal(fs.existsSync(path.join(cliDir, "browser-runtime.bundle.js")), true);
    const bundledCode = fs.readFileSync(outCliPath, "utf8");
    assert.doesNotMatch(bundledCode, /\.\.\/\.\.\/\.\.\/\.\.\/scripts\//);

    const srcDir = path.join(tmpDir, "src-bundle");
    bundleSourcesToDir(srcDir, { runtimeBundleCode });
    assert.equal(fs.existsSync(path.join(srcDir, "browser-runtime.bundle.js")), true);
    assert.equal(fs.existsSync(path.join(srcDir, "compiler.mjs")), true);

    // Failure path 1: invalid targetDir or options for bundleSkillCliToDir
    assert.throws(() => bundleSkillCliToDir(""), {
      name: "TypeError",
      message: /bundleSkillCliToDir requires a non-empty targetDir path/,
    });
    // @ts-expect-error testing runtime validation
    assert.throws(() => bundleSkillCliToDir(null), {
      name: "TypeError",
      message: /bundleSkillCliToDir requires a non-empty targetDir path/,
    });
    // @ts-expect-error testing runtime validation
    assert.throws(() => bundleSkillCliToDir(cliDir, null), {
      name: "TypeError",
      message: /bundleSkillCliToDir options must be a plain object/,
    });
    // @ts-expect-error testing runtime validation
    assert.throws(() => bundleSkillCliToDir(cliDir, { badKey: true }), {
      name: "TypeError",
      message: /Unknown option 'badKey' in bundleSkillCliToDir/,
    });
    assert.throws(() => bundleSkillCliToDir(cliDir, { runtimeBundleCode: "" }), {
      name: "TypeError",
      message: /options\.runtimeBundleCode must be a non-empty string/,
    });

    // Failure path 2: invalid options for bundleSourcesToDir
    // @ts-expect-error testing runtime validation
    assert.throws(() => bundleSourcesToDir(srcDir, null), {
      name: "TypeError",
      message: /bundleSourcesToDir options must be a plain object/,
    });
    // @ts-expect-error testing runtime validation
    assert.throws(() => bundleSourcesToDir(srcDir, { badKey: true }), {
      name: "TypeError",
      message: /Unknown option 'badKey' in bundleSourcesToDir/,
    });
    assert.throws(() => bundleSourcesToDir(srcDir, { runtimeBundleCode: "   " }), {
      name: "TypeError",
      message: /options\.runtimeBundleCode must be a non-empty string/,
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("SKILL.md self-containment, embedded .mdo example, and standalone installed CLI in an arbitrary workspace", () => {
  const skillText = fs.readFileSync(path.resolve("plugin/skills/mdo/SKILL.md"), "utf8");
  assert.match(skillText, /\^\[a-z\]\[a-z0-9_\]\*\$/)
  assert.match(skillText, /at least 2 options/i);
  assert.match(skillText, /status: "locked"` with `selected: null`.*fails validation/i);
  assert.match(skillText, /<Decision\b/);
  assert.match(skillText, /<Choice\b/);
  assert.match(skillText, /<Constraint\b/);
  assert.match(skillText, /<When\b/);
  assert.match(skillText, /\.\/scripts\/mdo-cli\.mjs/);
  assert.doesNotMatch(skillText, /(?:^|[^/])node\s+scripts\/mdo-cli\.mjs/);
  assert.match(skillText, /bare `true:`\/`false:` metadata overrides/i);
  assert.match(skillText, /blank line before `<\/When>`/i);
  assert.match(skillText, /blank line before `<\/Item>`/i);

  const mdoExampleMatch = /```mdo\r?\n([\s\S]*?)\r?\n```/.exec(skillText);
  assert.ok(mdoExampleMatch, "SKILL.md must embed a fenced ```mdo copy-pasteable example");
  const embeddedExample = `${mdoExampleMatch[1]}\n`;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mdo-arbitrary-ws-"));
  try {
    const pluginTarget = path.join(tmpDir, "installed-plugin");
    installAntigravityPlugin({ targetDir: pluginTarget });
    // Verify idempotent re-installation over an already bundled plugin directory
    installAntigravityPlugin({ targetDir: pluginTarget });
    validatePluginBundle(pluginTarget);

    const installedCli = path.join(pluginTarget, "skills", "mdo", "scripts", "mdo-cli.mjs");
    const installedBrowserRuntime = path.join(
      pluginTarget,
      "skills",
      "mdo",
      "scripts",
      "browser-runtime.bundle.js"
    );
    assert.equal(fs.existsSync(installedCli), true);
    assert.equal(fs.existsSync(installedBrowserRuntime), true);

    const arbitraryWs = path.join(tmpDir, "arbitrary-workspace");
    fs.mkdirSync(arbitraryWs, { recursive: true });
    const docPath = path.join(arbitraryWs, "service-auth.mdo");
    fs.writeFileSync(docPath, embeddedExample, "utf8");

    // Happy path 1: validate single file & directory inside an empty workspace with zero node_modules
    const validateSingleOut = execFileSync(
      process.execPath,
      [installedCli, "validate", "service-auth.mdo"],
      { cwd: arbitraryWs, encoding: "utf8" }
    );
    assert.match(
      validateSingleOut,
      /VALID: 'Service Cache & Auth Decisions' \(2 decisions, 1 locked, 0 conflicts\)/
    );

    const validateDirOut = execFileSync(process.execPath, [installedCli, "validate", "."], {
      cwd: arbitraryWs,
      encoding: "utf8",
    });
    assert.match(validateDirOut, /VALID: 'Service Cache & Auth Decisions' \[service-auth\.mdo\]/);

    // Happy path 2: materialize, compile, and render-html work standalone without node_modules
    execFileSync(process.execPath, [installedCli, "materialize", "service-auth.mdo", "partial.mdo"], {
      cwd: arbitraryWs,
      encoding: "utf8",
    });
    const partialText = fs.readFileSync(path.join(arbitraryWs, "partial.mdo"), "utf8");
    assert.match(partialText, /\*\*OIDC Bearer JWT\*\*/);
    assert.match(partialText, /Authorization: Bearer <token>/);
    assert.match(partialText, /<Decision id="cache_tier" \/>/);

    execFileSync(
      process.execPath,
      [installedCli, "compile", "service-auth.mdo", "compiled.md", "--allow-open"],
      { cwd: arbitraryWs, encoding: "utf8" }
    );
    assert.equal(fs.existsSync(path.join(arbitraryWs, "compiled.md")), true);

    execFileSync(
      process.execPath,
      [installedCli, "render-html", "service-auth.mdo", "preview.html"],
      { cwd: arbitraryWs, encoding: "utf8" }
    );
    const previewHtml = fs.readFileSync(path.join(arbitraryWs, "preview.html"), "utf8");
    assert.match(previewHtml, /<!DOCTYPE html>/);
    assert.match(previewHtml, /Service Cache &amp; Auth Decisions|Service Cache & Auth Decisions/);

    // Happy path 3: validate counts conflicts from inline <Constraint /> tags via unified AST
    const conflictDoc = embeddedExample
      .replace("selected: jwt_oidc", "selected: mtls_spiffe")
      .replace("selected: null", "selected: redis_cluster");
    fs.writeFileSync(path.join(arbitraryWs, "inline-conflict.mdo"), conflictDoc, "utf8");
    const conflictOut = execFileSync(
      process.execPath,
      [installedCli, "validate", "inline-conflict.mdo"],
      { cwd: arbitraryWs, encoding: "utf8" }
    );
    assert.match(conflictOut, /VALID: 'Service Cache & Auth Decisions' \(2 decisions, 1 locked, 1 conflicts\)/);

    // Failure path 1: hyphenated decision ID and < 2 options fail fast via standalone CLI
    const badIdDoc = embeddedExample.replace("auth_mode:", "bad-id:");
    fs.writeFileSync(path.join(arbitraryWs, "bad-id.mdo"), badIdDoc, "utf8");
    assert.throws(
      () =>
        execFileSync(process.execPath, [installedCli, "validate", "bad-id.mdo"], {
          cwd: arbitraryWs,
          encoding: "utf8",
          stdio: "pipe",
        }),
      (err) =>
        Boolean(
          err &&
            typeof err === "object" &&
            "stderr" in err &&
            /CRITICAL:.*bad-id/.test(String(err.stderr))
        )
    );

    const singleOptionDoc = `---
title: "Single Option Invalid"
decisions:
  mode:
    label: "Mode"
    status: open
    selected: null
    options:
      only_one:
        label: "Only One"
---

Choose <Decision id="mode" />.
`;
    fs.writeFileSync(path.join(arbitraryWs, "single-option.mdo"), singleOptionDoc, "utf8");
    assert.throws(
      () =>
        execFileSync(process.execPath, [installedCli, "validate", "single-option.mdo"], {
          cwd: arbitraryWs,
          encoding: "utf8",
          stdio: "pipe",
        }),
      (err) =>
        Boolean(
          err &&
            typeof err === "object" &&
            "stderr" in err &&
            /CRITICAL:.*at least 2 options/.test(String(err.stderr))
        )
    );

    // Failure path 2: unsupported plain .md extension and missing CLI arguments fail fast
    fs.writeFileSync(path.join(arbitraryWs, "README.md"), "# Plain Markdown\n", "utf8");
    assert.throws(
      () =>
        execFileSync(process.execPath, [installedCli, "validate", "README.md"], {
          cwd: arbitraryWs,
          encoding: "utf8",
          stdio: "pipe",
        }),
      (err) =>
        Boolean(
          err &&
            typeof err === "object" &&
            "stderr" in err &&
            /CRITICAL: Unsupported document file extension/.test(String(err.stderr))
        )
    );
    assert.throws(
      () =>
        execFileSync(process.execPath, [installedCli], {
          cwd: arbitraryWs,
          encoding: "utf8",
          stdio: "pipe",
        }),
      (err) =>
        Boolean(
          err &&
            typeof err === "object" &&
            "stderr" in err &&
            /CRITICAL: Usage: mdo-cli/.test(String(err.stderr))
        )
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("source plugin/skills/mdo/scripts/mdo-cli.mjs wrapper — happy path and failure paths", async () => {
  const wrapperPath = path.resolve("plugin/skills/mdo/scripts/mdo-cli.mjs");
  const wrapperUrl = pathToFileURL(wrapperPath).href;
  const wrapperMod = await import(wrapperUrl);

  /** @type {string[]} */
  const logs = [];
  const res = wrapperMod.runCli(["validate", path.resolve("examples/telemetry-engine.mdo")], {
    stdout: (msg) => logs.push(msg),
  });
  assert.equal(res.command, "validate");
  assert.match(logs[0], /VALID: 'Edge Telemetry & Anomaly Engine'/);

  // Direct CLI execution via source wrapper + isDirectExecution happy path
  const directOut = execFileSync(
    process.execPath,
    [wrapperPath, "validate", path.resolve("examples/telemetry-engine.mdo")],
    { encoding: "utf8" }
  );
  assert.match(directOut, /VALID: 'Edge Telemetry & Anomaly Engine'/);
  assert.equal(wrapperMod.isDirectExecution(wrapperPath), false);

  // Failure path 1 & 2: missing args, unsupported extension, and invalid isDirectExecution inputs
  assert.throws(() => wrapperMod.runCli([]), { message: /Usage: mdo-cli/ });
  assert.throws(() => wrapperMod.runCli(["validate", "README.md"]), {
    message: /Unsupported document file extension/,
  });
  assert.throws(() => wrapperMod.isDirectExecution(""), {
    name: "TypeError",
    message: /currentFilePath must be a non-empty string/,
  });
  // @ts-expect-error testing runtime check
  assert.throws(() => wrapperMod.isDirectExecution(null), {
    name: "TypeError",
    message: /currentFilePath must be a non-empty string/,
  });
});

test("repository identifier hygiene — zero legacy product or outdated terminology remains", () => {
  const LEGACY_TERM_RE = new RegExp("x" + "spec", "i");
  const SPEC_TERM_RE = new RegExp("spec" + "ification", "i");
  const EXCLUDED_NAMES = new Set([
    ".git",
    ".solony",
    ".agents",
    "node_modules",
    "dist",
    "tmp",
    "logs",
  ]);
  const LEGACY_ALLOWED_TESTS = new Set([
    "tests/plugin.test.mjs",
    "tests/extension.test.mjs",
    "tests/install-all.test.mjs",
  ]);
  const LEGACY_ALLOWED_SCRIPTS = new Set([
    "scripts/install-plugin.mjs",
    "scripts/build-extension.mjs",
  ]);

  /** @type {string[]} */
  const filesToCheck = [];
  /**
   * @param {string} relDir
   */
  function collectFiles(relDir) {
    const absDir = relDir ? path.resolve(relDir) : path.resolve(".");
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
      if (EXCLUDED_NAMES.has(entry.name)) {
        continue;
      }
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (rel === "extension/src" || rel === "plugin/sidecars/panel/src") {
          continue;
        }
        collectFiles(rel);
      } else if (entry.isFile()) {
        filesToCheck.push(rel);
      }
    }
  }
  collectFiles("");

  /** @type {string[]} */
  const violations = [];
  for (const relPath of filesToCheck) {
    const content = fs.readFileSync(path.resolve(relPath), "utf8");
    const lines = content.split(/\r?\n/);

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (SPEC_TERM_RE.test(line)) {
        violations.push(`${relPath}:${i + 1} contains outdated terminology`);
      }
      if (LEGACY_TERM_RE.test(line)) {
        if (LEGACY_ALLOWED_TESTS.has(relPath)) {
          continue;
        }
        if (LEGACY_ALLOWED_SCRIPTS.has(relPath)) {
          const trimmed = line.trim();
          if (trimmed.startsWith("const LEGACY_") || trimmed.startsWith("export const LEGACY_")) {
            continue;
          }
        }
        violations.push(`${relPath}:${i + 1} contains legacy identifier`);
      }
    }
  }

  assert.deepEqual(violations, []);
});

test("host-theme — resolves Antigravity presets, contrast, font scaling, monochrome SVGs, and sidecar state pages", async () => {
  const {
    MDO_ICONS,
    normalizeHostFontSize,
    resolveAntigravityHostTheme,
    formatCssVariablesBlock,
    renderSidecarStateHtml,
  } = await import("../src/host-theme.mjs");

  for (const [name, svg] of Object.entries(MDO_ICONS)) {
    assert.match(svg, /^<svg\b[^>]*stroke="currentColor"/, `icon ${name} must be monochrome stroke SVG`);
  }

  assert.deepEqual(normalizeHostFontSize("small"), { fontSizePx: 12, fontScale: 0.857143 });
  assert.deepEqual(normalizeHostFontSize("large"), { fontSizePx: 16, fontScale: 1.142857 });
  assert.deepEqual(normalizeHostFontSize(1.25), { fontSizePx: 17.5, fontScale: 1.25 });

  const onyxLight = resolveAntigravityHostTheme({
    settings: { themeMode: "THEME_MODE_LIGHT", contrast: "CONTRAST_HIGH", "jetski.fontSize": "large" },
  });
  assert.equal(onyxLight.mode, "light");
  assert.equal(onyxLight.contrast, "high");
  assert.equal(onyxLight.cssVariables["--background"], "#FFFFFF");
  assert.equal(onyxLight.cssVariables["--foreground"], "#000000");
  assert.equal(onyxLight.cssVariables["--app-font-scale"], "1.142857");

  const catppuccinDark = resolveAntigravityHostTheme({
    settings: { userSettings: { themeMode: "dark", themePresetDark: "Catppuccin" } },
  });
  assert.equal(catppuccinDark.mode, "dark");
  assert.equal(catppuccinDark.cssVariables["--background"], "#24273A");
  assert.equal(catppuccinDark.cssVariables["--primary"], "#C6A0F6");

  // Sanitizes unsafe CSS variable values
  const safeCss = formatCssVariablesBlock({
    "--primary": "#2f71e3",
    "--bad": "red; } body { display: none",
  });
  assert.match(safeCss, /--primary:\s*#2f71e3;/);
  assert.doesNotMatch(safeCss, /--bad/);

  const emptyHtml = renderSidecarStateHtml({
    kind: "empty",
    workspacePath: "/workspace/sample",
    hostTheme: onyxLight,
  });
  assert.match(emptyHtml, /data-theme="light"/);
  assert.match(emptyHtml, /data-contrast="high"/);
  assert.match(emptyHtml, /<script src="\/preload\.js"><\/script>/);
  assert.doesNotMatch(emptyHtml, /#0d1117|#161b22|#8b949e/i);
  assert.match(emptyHtml, /\/workspace\/sample/);
  assert.match(emptyHtml, /theme-change/);

  // @ts-expect-error testing runtime check
  assert.throws(() => resolveAntigravityHostTheme(null), { name: "TypeError" });
  // @ts-expect-error testing runtime check
  assert.throws(() => renderSidecarStateHtml(null), { name: "TypeError" });
});

