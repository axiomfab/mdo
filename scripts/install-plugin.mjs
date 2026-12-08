import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import {
  buildBrowserRuntimeBundleCode,
  buildMcpAppRuntimeBundleCode,
  bundleMcpServerToDir,
  bundleSkillCliToDir,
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
 * directory handles on Windows when Antigravity's MCP process has `cwd` inside `destDir`).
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
        clearDirectoryEntries(stalePath);
        try {
          fs.rmdirSync(stalePath);
        } catch (err) {
          const code = err && typeof err === "object" && "code" in err ? err.code : "";
          if (code !== "EPERM" && code !== "EBUSY" && code !== "ENOTEMPTY" && code !== "ENOENT") {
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
 * `skills/mdo/SKILL.md`, `skills/mdo/scripts/mdo-cli.mjs`, `mcp_config.json`, and `mcp/server.mjs`.
 * @param {string} pluginDir
 * @returns {{ pluginDir: string, manifest: Record<string, unknown>, mcpConfig: Record<string, unknown> }}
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

  return { pluginDir: resolvedPluginDir, manifest, mcpConfig };
}

/**
 * Installs/updates the Antigravity 2.0 MCP App file viewer + agent skill plugin into
 * `~/.gemini/config/plugins/mdo` (or a validated target directory) with self-contained runtime bundles,
 * cleaning up any legacy plugin directory when configured.
 * @param {string | {
 *   pluginDir?: string,
 *   targetDir?: string,
 *   legacyPluginDir?: string | null,
 *   runtimeBundleCode?: string,
 *   mcpAppRuntimeBundleCode?: string
 * }} [targetOrOptions={}]
 * @returns {string}
 */
export function installAntigravityPlugin(targetOrOptions = {}) {
  /** @type {{
   *   pluginDir?: string,
   *   targetDir?: string,
   *   legacyPluginDir?: string | null,
   *   runtimeBundleCode?: string,
   *   mcpAppRuntimeBundleCode?: string
   * }} */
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
      if (
        key !== "pluginDir" &&
        key !== "targetDir" &&
        key !== "legacyPluginDir" &&
        key !== "runtimeBundleCode" &&
        key !== "mcpAppRuntimeBundleCode"
      ) {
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

  const runtimeBundleCode =
    typeof opts.runtimeBundleCode === "string" && opts.runtimeBundleCode.trim()
      ? opts.runtimeBundleCode
      : buildBrowserRuntimeBundleCode();
  const mcpAppRuntimeBundleCode =
    typeof opts.mcpAppRuntimeBundleCode === "string" && opts.mcpAppRuntimeBundleCode.trim()
      ? opts.mcpAppRuntimeBundleCode
      : buildMcpAppRuntimeBundleCode();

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
