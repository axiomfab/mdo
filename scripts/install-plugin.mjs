import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { bundleSourcesToDir } from "./build-extension.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const PLUGIN_DIR = path.join(ROOT_DIR, "plugin");
const PLUGIN_SIDECAR_SRC = path.join(PLUGIN_DIR, "sidecars", "panel", "src");

/**
 * Bundles `src/*.mjs` and `browser-runtime.bundle.js` into `plugin/sidecars/panel/src/`.
 * @returns {void}
 */
export function syncPluginSources() {
  bundleSourcesToDir(PLUGIN_SIDECAR_SRC);
}

/**
 * Installs/updates the Antigravity 2.0 plugin into `~/.gemini/config/plugins/xspec`.
 * @param {string} [targetDir]
 * @returns {string}
 */
export function installAntigravityPlugin(targetDir = path.join(os.homedir(), ".gemini", "config", "plugins", "xspec")) {
  syncPluginSources();
  fs.mkdirSync(targetDir, { recursive: true });
  fs.cpSync(PLUGIN_DIR, targetDir, { recursive: true, force: true });
  return targetDir;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dest = installAntigravityPlugin();
  console.log(`Installed Antigravity plugin to ${dest}`);
}
