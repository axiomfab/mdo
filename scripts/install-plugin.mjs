import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import {
  buildBrowserRuntimeBundleCode,
  buildMcpAppRuntimeBundleCode,
  bundleMcpServerToDir,
  bundleSkillCliToDir,
  bundleSourcesToDir,
  clearDirectoryEntries,
} from "./build-extension.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const PLUGIN_DIR = path.join(ROOT_DIR, "plugin");
const DEFAULT_PLUGIN_TARGET_DIR = path.join(os.homedir(), ".gemini", "config", "plugins", "mdo");
const LEGACY_PLUGIN_TARGET_DIR = path.join(os.homedir(), ".gemini", "config", "plugins", "xspec");

/**
 * Checks whether a value is a non-null plain object.
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Synchronizes `srcDir` into `destDir` in place (pruning stale files while preserving in-use
 * directory handles on Windows when Antigravity's sidecar process has `cwd` inside `destDir`).
 * @param {string} srcDir
 * @param {string} destDir
 * @returns {void}
 */
function syncDirectoryInPlace(srcDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  const srcEntries = fs.readdirSync(srcDir, { withFileTypes: true });
  const srcNames = new Set(srcEntries.map((e) => e.name));

  for (const existing of fs.readdirSync(destDir, { withFileTypes: true })) {
    if (!srcNames.has(existing.name)) {
      const stalePath = path.join(destDir, existing.name);
      if (existing.isDirectory()) {
        for (const child of fs.readdirSync(stalePath, { withFileTypes: true })) {
          fs.rmSync(path.join(stalePath, child.name), { recursive: true, force: true });
        }
        try {
          fs.rmdirSync(stalePath);
        } catch (err) {
          const code = err && typeof err === "object" && "code" in err ? err.code : "";
          if (code !== "EPERM" && code !== "EBUSY") {
            throw err;
          }
        }
      } else {
        fs.rmSync(stalePath, { force: true });
      }
    }
  }

  for (const entry of srcEntries) {
    const fromPath = path.join(srcDir, entry.name);
    const toPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      syncDirectoryInPlace(fromPath, toPath);
    } else {
      fs.copyFileSync(fromPath, toPath);
    }
  }
}

/**
 * Safely deletes a legacy plugin installation directory, tolerating Windows `EPERM` / `EBUSY`
 * directory handle locks after removing all nested manifests and scripts.
 * @param {string} legacyDir
 * @returns {boolean} `true` if the legacy path existed and was cleaned, `false` if absent
 */
export function removeLegacyPluginDir(legacyDir) {
  if (typeof legacyDir !== "string" || !legacyDir.trim()) {
    throw new TypeError("CRITICAL: removeLegacyPluginDir requires a non-empty legacyDir string.");
  }
  const resolvedLegacyDir = path.resolve(legacyDir.trim());
  const rootPath = path.parse(resolvedLegacyDir).root;
  const homePath = path.resolve(os.homedir());

  if (
    resolvedLegacyDir === rootPath ||
    resolvedLegacyDir === homePath ||
    resolvedLegacyDir === PLUGIN_DIR
  ) {
    throw new Error(`CRITICAL: Unsafe legacy plugin directory: ${resolvedLegacyDir}`);
  }

  if (!fs.existsSync(resolvedLegacyDir)) {
    return false;
  }
  if (!fs.statSync(resolvedLegacyDir).isDirectory()) {
    fs.rmSync(resolvedLegacyDir, { force: true });
    return true;
  }

  clearDirectoryEntries(resolvedLegacyDir);
  try {
    fs.rmdirSync(resolvedLegacyDir);
  } catch (err) {
    const code = err && typeof err === "object" && "code" in err ? err.code : "";
    if (code !== "EPERM" && code !== "EBUSY" && code !== "ENOTEMPTY" && code !== "ENOENT") {
      throw err;
    }
  }
  return true;
}

/**
 * Validates that an Antigravity plugin source directory contains a valid `plugin.json`,
 * `skills/mdo/SKILL.md`, `skills/mdo/scripts/mdo-cli.mjs`, and `sidecars/panel/`
 * (`sidecar.json` + `main.mjs`) UI bundle.
 * @param {string} pluginDir
 * @returns {{ pluginDir: string, manifest: Record<string, unknown>, sidecarConfig: Record<string, unknown> }}
 */
export function validatePluginBundle(pluginDir) {
  if (typeof pluginDir !== "string" || !pluginDir.trim()) {
    throw new TypeError("CRITICAL: pluginDir must be a non-empty string.");
  }

  const resolvedPluginDir = path.resolve(pluginDir.trim());
  if (!fs.existsSync(resolvedPluginDir) || !fs.statSync(resolvedPluginDir).isDirectory()) {
    throw new Error(`CRITICAL: Plugin source directory does not exist: ${resolvedPluginDir}`);
  }

  const manifestPath = path.join(resolvedPluginDir, "plugin.json");
  if (!fs.existsSync(manifestPath) || !fs.statSync(manifestPath).isFile()) {
    throw new Error(`CRITICAL: Missing plugin manifest at ${manifestPath}`);
  }

  /** @type {unknown} */
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch (err) {
    throw new Error(
      `CRITICAL: Invalid JSON in plugin manifest ${manifestPath}: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  if (!isPlainObject(manifest)) {
    throw new Error(`CRITICAL: Plugin manifest must be a JSON object: ${manifestPath}`);
  }
  if (typeof manifest.name !== "string" || !manifest.name.trim()) {
    throw new Error(`CRITICAL: Plugin manifest requires a non-empty 'name': ${manifestPath}`);
  }
  if (typeof manifest.description !== "string" || !manifest.description.trim()) {
    throw new Error(`CRITICAL: Plugin manifest requires a non-empty 'description': ${manifestPath}`);
  }

  if (manifest.logo !== undefined) {
    if (typeof manifest.logo !== "string" || !manifest.logo.trim()) {
      throw new Error("CRITICAL: Plugin manifest 'logo' must be a non-empty relative path.");
    }
    const logoPath = path.resolve(resolvedPluginDir, manifest.logo);
    const relLogo = path.relative(resolvedPluginDir, logoPath);
    if (relLogo.startsWith("..") || path.isAbsolute(relLogo) || !fs.existsSync(logoPath)) {
      throw new Error(`CRITICAL: Referenced plugin logo does not exist inside bundle: ${manifest.logo}`);
    }
  }

  const skillPath = path.join(resolvedPluginDir, "skills", "mdo", "SKILL.md");
  if (!fs.existsSync(skillPath) || !fs.statSync(skillPath).isFile()) {
    throw new Error(`CRITICAL: Missing agent skill file at ${skillPath}`);
  }

  const skillCliPath = path.join(resolvedPluginDir, "skills", "mdo", "scripts", "mdo-cli.mjs");
  if (!fs.existsSync(skillCliPath) || !fs.statSync(skillCliPath).isFile()) {
    throw new Error(`CRITICAL: Missing skill validator CLI entrypoint at ${skillCliPath}`);
  }

  const sidecarJsonPath = path.join(resolvedPluginDir, "sidecars", "panel", "sidecar.json");
  if (!fs.existsSync(sidecarJsonPath) || !fs.statSync(sidecarJsonPath).isFile()) {
    throw new Error(`CRITICAL: Missing Antigravity 2.0 sidecar manifest at ${sidecarJsonPath}`);
  }

  /** @type {unknown} */
  let sidecarConfig;
  try {
    sidecarConfig = JSON.parse(fs.readFileSync(sidecarJsonPath, "utf8"));
  } catch (err) {
    throw new Error(
      `CRITICAL: Invalid JSON in sidecar manifest ${sidecarJsonPath}: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (
    !isPlainObject(sidecarConfig) ||
    sidecarConfig.command !== "node" ||
    !Array.isArray(sidecarConfig.args) ||
    sidecarConfig.has_web_ui !== true ||
    !isPlainObject(sidecarConfig.ui_config) ||
    !Array.isArray(sidecarConfig.ui_config.views) ||
    !sidecarConfig.ui_config.views.some(
      (v) => isPlainObject(v) && v.entrypoint === "SIDECAR_UI_ENTRYPOINT_AUX_PANE"
    )
  ) {
    throw new Error(
      `CRITICAL: Sidecar manifest must declare a node SIDECAR_UI_ENTRYPOINT_AUX_PANE web UI: ${sidecarJsonPath}`
    );
  }

  const sidecarMainPath = path.join(resolvedPluginDir, "sidecars", "panel", "main.mjs");
  if (!fs.existsSync(sidecarMainPath) || !fs.statSync(sidecarMainPath).isFile()) {
    throw new Error(`CRITICAL: Missing sidecar server entrypoint at ${sidecarMainPath}`);
  }

  const mcpConfigPath = path.join(resolvedPluginDir, "mcp_config.json");
  if (!fs.existsSync(mcpConfigPath) || !fs.statSync(mcpConfigPath).isFile()) {
    throw new Error(`CRITICAL: Missing MCP server config at ${mcpConfigPath}`);
  }
  /** @type {unknown} */
  let mcpConfig;
  try {
    mcpConfig = JSON.parse(fs.readFileSync(mcpConfigPath, "utf8"));
  } catch (err) {
    throw new Error(
      `CRITICAL: Invalid JSON in MCP config ${mcpConfigPath}: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (!isPlainObject(mcpConfig) || !isPlainObject(mcpConfig.mcpServers) || !isPlainObject(mcpConfig.mcpServers.mdo)) {
    throw new Error(`CRITICAL: MCP config must declare mcpServers.mdo: ${mcpConfigPath}`);
  }

  const mcpServerPath = path.join(resolvedPluginDir, "mcp", "server.mjs");
  if (!fs.existsSync(mcpServerPath) || !fs.statSync(mcpServerPath).isFile()) {
    throw new Error(`CRITICAL: Missing MCP server entrypoint at ${mcpServerPath}`);
  }

  return { pluginDir: resolvedPluginDir, manifest, sidecarConfig, mcpConfig };
}

/**
 * Installs/updates the Antigravity 2.0 UI sidecar + agent skill plugin into
 * `~/.gemini/config/plugins/mdo` (or a validated target directory) with self-contained runtime bundles,
 * cleaning up any legacy plugin directory when configured.
 * @param {string | { pluginDir?: string, targetDir?: string, legacyPluginDir?: string | null }} [targetOrOptions={}]
 * @returns {string}
 */
export function installAntigravityPlugin(targetOrOptions = {}) {
  /** @type {{ pluginDir?: string, targetDir?: string, legacyPluginDir?: string | null }} */
  let opts;
  if (typeof targetOrOptions === "string") {
    if (!targetOrOptions.trim()) {
      throw new TypeError("CRITICAL: targetDir must be a non-empty string.");
    }
    opts = { targetDir: targetOrOptions };
  } else {
    if (!isPlainObject(targetOrOptions)) {
      throw new TypeError("CRITICAL: installAntigravityPlugin options must be a plain object.");
    }
    for (const key of Object.keys(targetOrOptions)) {
      if (key !== "pluginDir" && key !== "targetDir" && key !== "legacyPluginDir") {
        throw new TypeError(`CRITICAL: Unknown option '${key}' in installAntigravityPlugin.`);
      }
    }
    opts = targetOrOptions;
  }

  let sourceDir = PLUGIN_DIR;
  if (opts.pluginDir !== undefined) {
    if (typeof opts.pluginDir !== "string" || !opts.pluginDir.trim()) {
      throw new TypeError("CRITICAL: options.pluginDir must be a non-empty string.");
    }
    sourceDir = opts.pluginDir;
  }

  let destDir = DEFAULT_PLUGIN_TARGET_DIR;
  if (opts.targetDir !== undefined) {
    if (typeof opts.targetDir !== "string" || !opts.targetDir.trim()) {
      throw new TypeError("CRITICAL: options.targetDir must be a non-empty string.");
    }
    destDir = opts.targetDir;
  }

  if (opts.legacyPluginDir !== undefined && opts.legacyPluginDir !== null) {
    if (typeof opts.legacyPluginDir !== "string" || !opts.legacyPluginDir.trim()) {
      throw new TypeError(
        "CRITICAL: options.legacyPluginDir must be a non-empty string or null when provided."
      );
    }
  }
  const legacyDir =
    opts.legacyPluginDir !== undefined
      ? opts.legacyPluginDir
      : opts.targetDir === undefined
        ? LEGACY_PLUGIN_TARGET_DIR
        : null;

  const { pluginDir: resolvedPluginDir } = validatePluginBundle(sourceDir);
  const resolvedTargetDir = path.resolve(destDir.trim());
  const rootPath = path.parse(resolvedTargetDir).root;
  const homePath = path.resolve(os.homedir());

  if (
    resolvedTargetDir === rootPath ||
    resolvedTargetDir === homePath ||
    resolvedTargetDir === resolvedPluginDir
  ) {
    throw new Error(`CRITICAL: Unsafe plugin target directory: ${resolvedTargetDir}`);
  }

  if (legacyDir !== null) {
    const resolvedLegacyDir = path.resolve(legacyDir.trim());
    if (resolvedLegacyDir === resolvedTargetDir) {
      throw new Error(
        `CRITICAL: options.legacyPluginDir cannot equal targetDir: ${resolvedLegacyDir}`
      );
    }
    removeLegacyPluginDir(resolvedLegacyDir);
  }

  syncDirectoryInPlace(resolvedPluginDir, resolvedTargetDir);

  const runtimeBundleCode = buildBrowserRuntimeBundleCode();
  const mcpAppRuntimeBundleCode = buildMcpAppRuntimeBundleCode();
  const targetSidecarSrc = path.join(resolvedTargetDir, "sidecars", "panel", "src");
  bundleSourcesToDir(targetSidecarSrc, { runtimeBundleCode });

  const targetSkillScripts = path.join(resolvedTargetDir, "skills", "mdo", "scripts");
  bundleSkillCliToDir(targetSkillScripts, { runtimeBundleCode });

  const targetMcpDir = path.join(resolvedTargetDir, "mcp");
  bundleMcpServerToDir(targetMcpDir, { runtimeBundleCode, mcpAppRuntimeBundleCode });

  return resolvedTargetDir;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dest = installAntigravityPlugin();
  console.log(`Installed Antigravity plugin to ${dest}`);
}
