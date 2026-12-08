import path from "node:path";
import { fileURLToPath } from "node:url";
import { installAntigravityPlugin } from "./install-plugin.mjs";
import { installClients, parseClientSelector } from "./install-clients.mjs";
import { buildVsixPackage, installVsixToIdes } from "./build-extension.mjs";
import { installGitHooks } from "./install-git-hooks.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

const ALLOWED_OPTIONS = new Set([
  "pluginDir",
  "pluginTargetDir",
  "legacyPluginDir",
  "clients",
  "homeDir",
  "runtimeDir",
  "platform",
  "appData",
  "localAppData",
  "repoDir",
  "hooksDir",
  "skipHooks",
  "skipIdeInstall",
  "ideCandidates",
  "legacyExtensionIds",
  "execCommand",
  "vsixBuilder",
]);

/**
 * Checks whether a value is a non-null plain object.
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Runs the unified installation for the MDO plugin, skills, and MCP server across
 * Antigravity, Claude Code, Codex, VS Code, Cursor, and Windsurf, the IDE Custom Editor `.vsix`,
 * and the `main`-branch Git hooks.
 * @param {{
 *   pluginDir?: string,
 *   pluginTargetDir?: string,
 *   legacyPluginDir?: string | null,
 *   clients?: "all" | "detected" | string | string[],
 *   homeDir?: string,
 *   runtimeDir?: string,
 *   platform?: string,
 *   appData?: string,
 *   localAppData?: string,
 *   repoDir?: string,
 *   hooksDir?: string,
 *   skipHooks?: boolean,
 *   skipIdeInstall?: boolean,
 *   ideCandidates?: Array<{ name: string, bin: string, shell?: boolean }>,
 *   legacyExtensionIds?: string[],
 *   execCommand?: Function,
 *   vsixBuilder?: () => { vsixPath: string, version: string }
 * }} [options={}]
 * @returns {{
 *   pluginPath: string,
 *   installedClients: string[],
 *   clientResults: Record<string, {
 *     client: string,
 *     skillDir: string,
 *     mcpConfigPath: string,
 *     extraMcpConfigPaths: string[],
 *     pluginDir?: string
 *   }>,
 *   vsixPath: string,
 *   version: string,
 *   installedIdes: string[],
 *   hookPath: string | null
 * }}
 */
export function installAll(options = {}) {
  if (!isPlainObject(options)) {
    throw new TypeError("CRITICAL: installAll options must be a plain object.");
  }
  for (const key of Object.keys(options)) {
    if (!ALLOWED_OPTIONS.has(key)) {
      throw new TypeError(`CRITICAL: Unknown option '${key}' in installAll.`);
    }
  }
  if (options.skipHooks !== undefined && typeof options.skipHooks !== "boolean") {
    throw new TypeError("CRITICAL: options.skipHooks must be a boolean when provided.");
  }
  if (options.skipIdeInstall !== undefined && typeof options.skipIdeInstall !== "boolean") {
    throw new TypeError("CRITICAL: options.skipIdeInstall must be a boolean when provided.");
  }
  if (options.vsixBuilder !== undefined && typeof options.vsixBuilder !== "function") {
    throw new TypeError("CRITICAL: options.vsixBuilder must be a function when provided.");
  }

  let pluginPath = "";
  /** @type {string[]} */
  let installedClients = [];
  /** @type {Record<string, { client: string, skillDir: string, mcpConfigPath: string, extraMcpConfigPaths: string[], pluginDir?: string }>} */
  let clientResults = {};

  if (options.clients === undefined && options.pluginTargetDir !== undefined) {
    pluginPath = installAntigravityPlugin({
      ...(options.pluginDir !== undefined ? { pluginDir: options.pluginDir } : {}),
      targetDir: options.pluginTargetDir,
      ...(options.legacyPluginDir !== undefined ? { legacyPluginDir: options.legacyPluginDir } : {}),
    });
    installedClients = ["antigravity"];
    clientResults = {
      antigravity: {
        client: "antigravity",
        pluginDir: pluginPath,
        skillDir: path.join(pluginPath, "skills", "mdo"),
        mcpConfigPath: path.join(pluginPath, "mcp_config.json"),
        extraMcpConfigPaths: [],
      },
    };
  } else {
    const clientSummary = installClients({
      clients: options.clients ?? "detected",
      ...(options.pluginDir !== undefined ? { pluginDir: options.pluginDir } : {}),
      ...(options.pluginTargetDir !== undefined
        ? { antigravityTargetDir: options.pluginTargetDir }
        : {}),
      ...(options.legacyPluginDir !== undefined ? { legacyPluginDir: options.legacyPluginDir } : {}),
      ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
      ...(options.runtimeDir !== undefined ? { runtimeDir: options.runtimeDir } : {}),
      ...(options.platform !== undefined ? { platform: options.platform } : {}),
      ...(options.appData !== undefined ? { appData: options.appData } : {}),
      ...(options.localAppData !== undefined ? { localAppData: options.localAppData } : {}),
    });
    installedClients = clientSummary.clients;
    clientResults = clientSummary.results;
    pluginPath = clientSummary.results.antigravity?.pluginDir ?? clientSummary.runtimeDir ?? "";
  }

  const buildFn = options.vsixBuilder ?? buildVsixPackage;
  const built = buildFn();
  if (!isPlainObject(built) || typeof built.vsixPath !== "string" || !built.vsixPath.trim()) {
    throw new Error("CRITICAL: vsixBuilder must return an object with a non-empty 'vsixPath'.");
  }
  const vsixPath = built.vsixPath;
  const version = typeof built.version === "string" ? built.version : "0.0.0";

  const installedIdes =
    options.skipIdeInstall === true
      ? []
      : installVsixToIdes(vsixPath, {
          ...(options.ideCandidates !== undefined ? { candidates: options.ideCandidates } : {}),
          ...(options.legacyExtensionIds !== undefined
            ? { legacyExtensionIds: options.legacyExtensionIds }
            : {}),
          ...(options.execCommand !== undefined ? { execCommand: options.execCommand } : {}),
        });

  const hookResult =
    options.skipHooks === true
      ? null
      : installGitHooks({
          ...(options.repoDir !== undefined ? { repoDir: options.repoDir } : {}),
          ...(options.hooksDir !== undefined ? { hooksDir: options.hooksDir } : {}),
        });

  return {
    pluginPath,
    installedClients,
    clientResults,
    vsixPath,
    version,
    installedIdes,
    hookPath: hookResult ? hookResult.hookPath : null,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  /** @type {"all" | "detected" | string[] | undefined} */
  let clients;
  let skipHooks = false;
  let skipIdeInstall = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--from-hook") {
      skipHooks = true;
    } else if (arg === "--skip-ide") {
      skipIdeInstall = true;
    } else if (arg === "--clients" && i + 1 < args.length) {
      clients = parseClientSelector(args[++i]);
    } else if (arg.startsWith("--clients=")) {
      clients = parseClientSelector(arg.slice("--clients=".length));
    } else {
      throw new Error(`CRITICAL: Unknown flag '${arg}' passed to install-all.mjs.`);
    }
  }

  const result = installAll({
    ...(clients !== undefined ? { clients } : {}),
    skipHooks,
    skipIdeInstall,
  });
  console.log(`Installed MDO for clients: ${result.installedClients.join(", ")}`);
  if (result.pluginPath) {
    console.log(`Primary plugin/runtime path -> ${result.pluginPath}`);
  }
  console.log(`Built IDE Custom Editor VSIX -> ${path.relative(ROOT_DIR, result.vsixPath)} (v${result.version})`);
  console.log(
    result.installedIdes.length > 0
      ? `Installed VSIX into: ${result.installedIdes.join(", ")}`
      : "Skipped or no supported IDE CLI found; install dist/mdo-editor.vsix manually if needed."
  );
  if (result.hookPath) {
    console.log(`Installed Git post-commit hook -> ${result.hookPath}`);
  }
}
