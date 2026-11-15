import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const PLUGIN_DIR = path.join(ROOT_DIR, "plugin");
const DEFAULT_PLUGIN_TARGET_DIR = path.join(os.homedir(), ".gemini", "config", "plugins", "xspec");

/**
 * Checks whether a value is a non-null plain object.
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validates that an Antigravity plugin source directory contains a valid agent-only bundle
 * without legacy `sidecars/` UI artifacts.
 * @param {string} pluginDir
 * @returns {{ pluginDir: string, manifest: Record<string, unknown> }}
 */
export function validatePluginBundle(pluginDir) {
  if (typeof pluginDir !== "string" || !pluginDir.trim()) {
    throw new TypeError("CRITICAL: pluginDir must be a non-empty string.");
  }

  const resolvedPluginDir = path.resolve(pluginDir.trim());
  if (!fs.existsSync(resolvedPluginDir) || !fs.statSync(resolvedPluginDir).isDirectory()) {
    throw new Error(`CRITICAL: Plugin source directory does not exist: ${resolvedPluginDir}`);
  }

  const legacySidecarDir = path.join(resolvedPluginDir, "sidecars");
  if (fs.existsSync(legacySidecarDir)) {
    throw new Error(
      `CRITICAL: Legacy plugin/sidecars directory must not be present in agent-only plugin bundle: ${legacySidecarDir}`
    );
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
      throw new Error(`CRITICAL: Plugin manifest 'logo' must be a non-empty relative path.`);
    }
    const logoPath = path.resolve(resolvedPluginDir, manifest.logo);
    const relLogo = path.relative(resolvedPluginDir, logoPath);
    if (relLogo.startsWith("..") || path.isAbsolute(relLogo) || !fs.existsSync(logoPath)) {
      throw new Error(`CRITICAL: Referenced plugin logo does not exist inside bundle: ${manifest.logo}`);
    }
  }

  const skillPath = path.join(resolvedPluginDir, "skills", "xspec", "SKILL.md");
  if (!fs.existsSync(skillPath) || !fs.statSync(skillPath).isFile()) {
    throw new Error(`CRITICAL: Missing agent skill file at ${skillPath}`);
  }

  return { pluginDir: resolvedPluginDir, manifest };
}

/**
 * Installs/updates the agent-only Antigravity plugin into `~/.gemini/config/plugins/xspec`
 * (or a validated target directory), cleanly removing stale `sidecars/` directories.
 * @param {string | { pluginDir?: string, targetDir?: string }} [targetOrOptions={}]
 * @returns {string}
 */
export function installAntigravityPlugin(targetOrOptions = {}) {
  /** @type {{ pluginDir?: string, targetDir?: string }} */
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
      if (key !== "pluginDir" && key !== "targetDir") {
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

  fs.rmSync(resolvedTargetDir, { recursive: true, force: true });
  fs.mkdirSync(resolvedTargetDir, { recursive: true });
  fs.cpSync(resolvedPluginDir, resolvedTargetDir, { recursive: true });
  return resolvedTargetDir;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dest = installAntigravityPlugin();
  console.log(`Installed Antigravity plugin to ${dest}`);
}
