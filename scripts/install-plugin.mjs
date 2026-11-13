import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const SRC_DIR = path.join(ROOT_DIR, "src");
const PLUGIN_DIR = path.join(ROOT_DIR, "plugin");
const PLUGIN_SIDECAR_SRC = path.join(PLUGIN_DIR, "sidecars", "panel", "src");

/**
 * Copies `src/*.mjs` into `plugin/sidecars/panel/src/`.
 * @returns {void}
 */
export function syncPluginSources() {
  fs.rmSync(PLUGIN_SIDECAR_SRC, { recursive: true, force: true });
  fs.mkdirSync(PLUGIN_SIDECAR_SRC, { recursive: true });
  for (const entry of fs.readdirSync(SRC_DIR, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith(".mjs")) {
      fs.copyFileSync(path.join(SRC_DIR, entry.name), path.join(PLUGIN_SIDECAR_SRC, entry.name));
    }
  }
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
