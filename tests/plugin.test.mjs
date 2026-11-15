import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { validatePluginBundle, installAntigravityPlugin } from "../scripts/install-plugin.mjs";

test("plugin bundle is purely agent-facing with zero sidecar UI files", () => {
  const pluginDir = path.resolve("plugin");
  const { manifest } = validatePluginBundle(pluginDir);

  assert.equal(manifest.name, "xspec");
  assert.equal(manifest.displayName, "xspec Interactive Specs");
  assert.equal(manifest.logo, "assets/logo.svg");
  assert.ok(fs.existsSync(path.join(pluginDir, "assets", "logo.svg")));
  assert.equal(fs.existsSync(path.join(pluginDir, "sidecars")), false);

  const skillText = fs.readFileSync(path.join(pluginDir, "skills", "xspec", "SKILL.md"), "utf8");
  assert.match(skillText, /\.mdo/);
  assert.match(skillText, /\.opt\.md/);
  assert.match(skillText, /xspec\.mdoEditor/);
  assert.doesNotMatch(skillText, /ui-plugin-navigation/i);
  assert.doesNotMatch(skillText, /sidecar/i);
});

test("validatePluginBundle — failure paths reject invalid paths and legacy sidecars directories", () => {
  // Failure path 1: empty / non-string / missing pluginDir
  assert.throws(() => validatePluginBundle(""), {
    name: "TypeError",
    message: /pluginDir must be a non-empty string/,
  });
  assert.throws(() => validatePluginBundle(path.resolve("does-not-exist-plugin-xyz")), {
    message: /Plugin source directory does not exist/,
  });

  // Failure path 2: staged plugin directory containing legacy sidecars/ or missing plugin.json
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xspec-plugin-validate-"));
  try {
    const withSidecar = path.join(tmpDir, "with-sidecar");
    fs.cpSync(path.resolve("plugin"), withSidecar, { recursive: true });
    fs.mkdirSync(path.join(withSidecar, "sidecars", "panel"), { recursive: true });
    assert.throws(() => validatePluginBundle(withSidecar), {
      message: /Legacy plugin\/sidecars directory must not be present/,
    });

    const missingManifest = path.join(tmpDir, "no-manifest");
    fs.mkdirSync(missingManifest, { recursive: true });
    assert.throws(() => validatePluginBundle(missingManifest), {
      message: /Missing plugin manifest/,
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("installAntigravityPlugin — happy path installs agent plugin and purges stale sidecars, failure paths reject bad options/targets", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xspec-plugin-install-"));
  try {
    const targetDir = path.join(tmpDir, "installed-plugin");
    const staleSidecar = path.join(targetDir, "sidecars", "panel", "sidecar.json");
    fs.mkdirSync(path.dirname(staleSidecar), { recursive: true });
    fs.writeFileSync(staleSidecar, "{}", "utf8");

    const resultPath = installAntigravityPlugin({ targetDir });
    assert.equal(resultPath, path.resolve(targetDir));
    assert.equal(fs.existsSync(path.join(resultPath, "sidecars")), false);
    assert.equal(fs.existsSync(path.join(resultPath, "plugin.json")), true);
    assert.equal(fs.existsSync(path.join(resultPath, "assets", "logo.svg")), true);
    assert.equal(fs.existsSync(path.join(resultPath, "skills", "xspec", "SKILL.md")), true);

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
