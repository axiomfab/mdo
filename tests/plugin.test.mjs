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

test("plugin bundle includes Antigravity 2.0 MCP App server and agent skill with no legacy HTTP sidecar", () => {
  const pluginDir = path.resolve("plugin");
  const { manifest, mcpConfig } = validatePluginBundle(pluginDir);

  assert.equal(manifest.name, "mdo");
  assert.equal(manifest.displayName, "MDO");
  assert.equal(manifest.logo, "assets/logo.svg");
  const logoPath = path.join(pluginDir, "assets", "logo.svg");
  assert.ok(fs.existsSync(logoPath));
  const logoSvg = fs.readFileSync(logoPath, "utf8");
  assert.match(logoSvg, /viewBox="0 0 128 128"/);
  assert.match(logoSvg, /id="mdoBg"/);
  assert.match(logoSvg, /id="mdoRim"/);
  assert.match(logoSvg, /id="mdoRed"/);
  assert.ok(mcpConfig.mcpServers.mdo);
  assert.ok(fs.existsSync(path.join(pluginDir, "mcp", "server.mjs")));
  assert.equal(fs.existsSync(path.join(pluginDir, "sidecars")), false);
  assert.ok(fs.existsSync(path.join(pluginDir, "skills", "mdo", "scripts", "mdo-cli.mjs")));

  // Multi-host plugin manifests for Claude Code and Codex
  const claudeManifest = JSON.parse(
    fs.readFileSync(path.join(pluginDir, ".claude-plugin", "plugin.json"), "utf8")
  );
  assert.equal(claudeManifest.name, "mdo");
  const claudeMcp = JSON.parse(fs.readFileSync(path.join(pluginDir, ".mcp.json"), "utf8"));
  assert.ok(claudeMcp.mcpServers.mdo);
  const codexManifest = JSON.parse(
    fs.readFileSync(path.join(pluginDir, ".codex-plugin", "plugin.json"), "utf8")
  );
  assert.equal(codexManifest.name, "mdo");
  const codexMcp = JSON.parse(fs.readFileSync(path.join(pluginDir, "mcp.json"), "utf8"));
  assert.ok(codexMcp.mcpServers.mdo);

  const skillText = fs.readFileSync(path.join(pluginDir, "skills", "mdo", "SKILL.md"), "utf8");
  assert.match(skillText, /\.mdo/);
  assert.match(skillText, /\.opt\.md/);
  assert.match(skillText, /mdo\.editor/);
  assert.match(skillText, /view_mdo_file/);
  assert.doesNotMatch(skillText, /sidecar:\/\/mdo\/panel\//);
  assert.match(skillText, /\.\/scripts\/mdo-cli\.mjs/);
});

test("validatePluginBundle — failure paths reject invalid paths and broken MCP manifests", () => {
  // Failure path 1: empty / missing pluginDir
  assert.throws(() => validatePluginBundle(""), {
    name: "TypeError",
    message: /pluginDir must be a non-empty string/,
  });
  assert.throws(() => validatePluginBundle(path.resolve("does-not-exist-plugin-xyz")), {
    message: /Plugin source directory does not exist/,
  });

  // Failure path 2: missing plugin.json, missing skill CLI entrypoint, or invalid mcp_config.json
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

    const badMcp = path.join(tmpDir, "bad-mcp");
    fs.cpSync(path.resolve("plugin"), badMcp, { recursive: true });
    fs.writeFileSync(
      path.join(badMcp, "mcp_config.json"),
      JSON.stringify({ mcpServers: {} }),
      "utf8"
    );
    assert.throws(() => validatePluginBundle(badMcp), {
      message: /MCP config must declare mcpServers\.mdo/,
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("installAntigravityPlugin & removeLegacyPluginDir — happy path bundles MCP runtime/cleans legacy dir, failure paths reject bad options/targets", () => {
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
    assert.equal(fs.existsSync(path.join(resultPath, "mcp_config.json")), true);
    assert.equal(fs.existsSync(path.join(resultPath, "mcp", "server.mjs")), true);
    assert.equal(fs.existsSync(path.join(resultPath, "sidecars")), false);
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
  assert.match(skillText, /`true:`\/`false:`.*metadata overrides/i);
  assert.match(skillText, /`"true":`\/`"false":`/i);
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
        if (rel === "extension/src") {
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

test("host-theme — resolves Antigravity presets, contrast, font scaling, and monochrome SVGs", async () => {
  const {
    MDO_ICONS,
    normalizeHostFontSize,
    resolveAntigravityHostTheme,
    formatCssVariablesBlock,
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

  // @ts-expect-error testing runtime check
  assert.throws(() => resolveAntigravityHostTheme(null), { name: "TypeError" });
});


test("LOW-04: plugin manifests share the package version", () => {
  const rootVersion = JSON.parse(fs.readFileSync(path.resolve("package.json"), "utf8")).version;
  for (const rel of [
    "extension/package.json",
    "plugin/plugin.json",
    "plugin/.claude-plugin/plugin.json",
    "plugin/.codex-plugin/plugin.json",
  ]) {
    assert.equal(JSON.parse(fs.readFileSync(path.resolve(rel), "utf8")).version, rootVersion, rel);
  }
  for (const wf of [".github/workflows/deploy-demo.yml", ".github/workflows/release.yml"]) {
    const text = fs.readFileSync(path.resolve(wf), "utf8");
    assert.match(text, /run: npm run typecheck/, wf);
    assert.match(text, /run: npm test/, wf);
  }
});
