import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildBrowserRuntimeBundleCode,
  buildMcpAppRuntimeBundleCode,
  bundleMcpServerToDir,
  bundleSkillCliToDir,
} from "./build-extension.mjs";
import { installAntigravityPlugin, validatePluginBundle } from "./install-plugin.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const DEFAULT_PLUGIN_DIR = path.join(ROOT_DIR, "plugin");

/** @typedef {"antigravity" | "claude-code" | "codex" | "vscode" | "cursor" | "windsurf"} MdoClientId */

/** @type {readonly MdoClientId[]} */
export const SUPPORTED_CLIENTS = Object.freeze([
  "antigravity",
  "claude-code",
  "codex",
  "vscode",
  "cursor",
  "windsurf",
]);

/** @type {Record<string, MdoClientId>} */
const CLIENT_ALIASES = {
  antigravity: "antigravity",
  agy: "antigravity",
  "claude-code": "claude-code",
  claudecode: "claude-code",
  claude: "claude-code",
  codex: "codex",
  openai: "codex",
  vscode: "vscode",
  "vs-code": "vscode",
  code: "vscode",
  copilot: "vscode",
  cursor: "cursor",
  windsurf: "windsurf",
  codeium: "windsurf",
};

const INSTALL_CLIENTS_ALLOWED_OPTIONS = new Set([
  "clients",
  "pluginDir",
  "homeDir",
  "platform",
  "appData",
  "localAppData",
  "runtimeDir",
  "antigravityTargetDir",
  "legacyPluginDir",
  "includeAntigravityByDefault",
  "dryRun",
  "runtimeBundleCode",
  "mcpAppRuntimeBundleCode",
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
 * Normalizes a single client identifier or alias to its canonical `MdoClientId`.
 * @param {string} raw
 * @returns {MdoClientId}
 */
export function normalizeClientId(raw) {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new TypeError("CRITICAL: Client identifier must be a non-empty string.");
  }
  const normalized = CLIENT_ALIASES[raw.trim().toLowerCase()];
  if (!normalized) {
    throw new TypeError(
      `CRITICAL: Unsupported client '${raw}'. Supported clients: ${SUPPORTED_CLIENTS.join(", ")}.`
    );
  }
  return normalized;
}

/**
 * Parses a `--clients` selector (`"all"`, `"detected"`, comma-separated string, or string array).
 * @param {"all" | "detected" | string | string[]} selector
 * @returns {"all" | "detected" | MdoClientId[]}
 */
export function parseClientSelector(selector) {
  if (Array.isArray(selector)) {
    if (selector.length === 0) {
      throw new TypeError("CRITICAL: Client list cannot be empty.");
    }
    /** @type {MdoClientId[]} */
    const out = [];
    for (const item of selector) {
      const id = normalizeClientId(item);
      if (!out.includes(id)) {
        out.push(id);
      }
    }
    return out;
  }
  if (typeof selector !== "string" || !selector.trim()) {
    throw new TypeError(
      "CRITICAL: Client selector must be 'all', 'detected', a comma-separated list, or an array of client IDs."
    );
  }
  const trimmed = selector.trim().toLowerCase();
  if (trimmed === "all" || trimmed === "detected") {
    return trimmed;
  }
  const parts = trimmed
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    throw new TypeError("CRITICAL: Client selector must list at least one client.");
  }
  return parseClientSelector(parts);
}

/**
 * Resolves the VS Code user data directory for the given platform.
 * @param {string} homeDir
 * @param {string} platform
 * @param {string} appData
 * @returns {string}
 */
function resolveVsCodeUserDir(homeDir, platform, appData) {
  if (platform === "win32") {
    const base = appData.trim() ? appData.trim() : path.join(homeDir, "AppData", "Roaming");
    return path.join(base, "Code", "User");
  }
  if (platform === "darwin") {
    return path.join(homeDir, "Library", "Application Support", "Code", "User");
  }
  return path.join(homeDir, ".config", "Code", "User");
}

/**
 * Resolves skill and MCP configuration paths for a supported client.
 * @param {MdoClientId | string} client
 * @param {{ homeDir?: string, platform?: string, appData?: string }} [options={}]
 * @returns {{
 *   client: MdoClientId,
 *   skillDir: string,
 *   mcpConfigPath: string,
 *   mcpConfigFormat: "antigravity-plugin" | "json-mcpServers" | "json-servers" | "toml-codex",
 *   extraMcpConfigs: Array<{ path: string, format: "json-mcpServers" | "json-servers" }>,
 *   pluginDir?: string
 * }}
 */
export function resolveClientPaths(client, options = {}) {
  const id = normalizeClientId(client);
  if (!isPlainObject(options)) {
    throw new TypeError("CRITICAL: resolveClientPaths options must be a plain object.");
  }
  const homeDir =
    typeof options.homeDir === "string" && options.homeDir.trim()
      ? path.resolve(options.homeDir.trim())
      : os.homedir();
  const platform =
    typeof options.platform === "string" && options.platform.trim()
      ? options.platform.trim()
      : process.platform;
  const appData =
    typeof options.appData === "string" ? options.appData : process.env.APPDATA || "";

  switch (id) {
    case "antigravity": {
      const pluginDir = path.join(homeDir, ".gemini", "config", "plugins", "mdo");
      return {
        client: id,
        pluginDir,
        skillDir: path.join(pluginDir, "skills", "mdo"),
        mcpConfigPath: path.join(pluginDir, "mcp_config.json"),
        mcpConfigFormat: "antigravity-plugin",
        extraMcpConfigs: [],
      };
    }
    case "claude-code":
      return {
        client: id,
        skillDir: path.join(homeDir, ".claude", "skills", "mdo"),
        mcpConfigPath: path.join(homeDir, ".claude.json"),
        mcpConfigFormat: "json-mcpServers",
        extraMcpConfigs: [],
      };
    case "codex":
      return {
        client: id,
        skillDir: path.join(homeDir, ".agents", "skills", "mdo"),
        mcpConfigPath: path.join(homeDir, ".codex", "config.toml"),
        mcpConfigFormat: "toml-codex",
        extraMcpConfigs: [],
      };
    case "vscode": {
      const vscodeUserDir = resolveVsCodeUserDir(homeDir, platform, appData);
      return {
        client: id,
        skillDir: path.join(homeDir, ".copilot", "skills", "mdo"),
        mcpConfigPath: path.join(vscodeUserDir, "mcp.json"),
        mcpConfigFormat: "json-servers",
        extraMcpConfigs: [
          {
            path: path.join(homeDir, ".copilot", "mcp-config.json"),
            format: "json-mcpServers",
          },
        ],
      };
    }
    case "cursor":
      return {
        client: id,
        skillDir: path.join(homeDir, ".cursor", "skills", "mdo"),
        mcpConfigPath: path.join(homeDir, ".cursor", "mcp.json"),
        mcpConfigFormat: "json-mcpServers",
        extraMcpConfigs: [],
      };
    case "windsurf":
      return {
        client: id,
        skillDir: path.join(homeDir, ".codeium", "windsurf", "skills", "mdo"),
        mcpConfigPath: path.join(homeDir, ".codeium", "windsurf", "mcp_config.json"),
        mcpConfigFormat: "json-mcpServers",
        extraMcpConfigs: [],
      };
  }
}

/**
 * Detects which supported clients appear to be installed/configured on the machine.
 * @param {{ homeDir?: string, platform?: string, appData?: string, localAppData?: string }} [options={}]
 * @returns {MdoClientId[]}
 */
export function detectInstalledClients(options = {}) {
  if (!isPlainObject(options)) {
    throw new TypeError("CRITICAL: detectInstalledClients options must be a plain object.");
  }
  const homeDir =
    typeof options.homeDir === "string" && options.homeDir.trim()
      ? path.resolve(options.homeDir.trim())
      : os.homedir();
  const platform =
    typeof options.platform === "string" && options.platform.trim()
      ? options.platform.trim()
      : process.platform;
  const appData =
    typeof options.appData === "string" ? options.appData : process.env.APPDATA || "";
  const localAppData =
    typeof options.localAppData === "string"
      ? options.localAppData
      : process.env.LOCALAPPDATA || "";

  const vscodeUserDir = resolveVsCodeUserDir(homeDir, platform, appData);
  const vscodeDir = path.dirname(vscodeUserDir);

  /** @type {Record<MdoClientId, string[]>} */
  const probes = {
    antigravity: [
      path.join(homeDir, ".gemini"),
      ...(platform === "win32" && localAppData
        ? [path.join(localAppData, "Programs", "Antigravity IDE")]
        : []),
    ],
    "claude-code": [path.join(homeDir, ".claude"), path.join(homeDir, ".claude.json")],
    codex: [path.join(homeDir, ".codex"), path.join(homeDir, ".agents")],
    vscode: [
      vscodeDir,
      path.join(homeDir, ".vscode"),
      path.join(homeDir, ".copilot"),
      ...(platform === "win32" && localAppData
        ? [path.join(localAppData, "Programs", "Microsoft VS Code")]
        : []),
    ],
    cursor: [
      path.join(homeDir, ".cursor"),
      ...(platform === "win32" && localAppData
        ? [path.join(localAppData, "Programs", "cursor")]
        : []),
    ],
    windsurf: [
      path.join(homeDir, ".codeium", "windsurf"),
      path.join(homeDir, ".windsurf"),
      ...(platform === "win32" && localAppData
        ? [path.join(localAppData, "Programs", "Windsurf")]
        : []),
    ],
  };

  /** @type {MdoClientId[]} */
  const detected = [];
  for (const client of SUPPORTED_CLIENTS) {
    if (probes[client].some((probePath) => fs.existsSync(probePath))) {
      detected.push(client);
    }
  }
  return detected;
}

/**
 * Formats a JS string as a TOML basic string literal.
 * @param {string} value
 * @returns {string}
 */
export function formatTomlString(value) {
  if (typeof value !== "string") {
    throw new TypeError("CRITICAL: formatTomlString requires a string value.");
  }
  return `"${value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n")
    .replace(/\t/g, "\\t")}"`;
}

/**
 * Non-destructively upserts an MCP server entry in a JSON config file (`mcpServers` or `servers`),
 * preserving all unrelated top-level keys and sibling MCP server entries.
 * @param {string} configPath
 * @param {string} serverName
 * @param {Record<string, unknown>} serverEntry
 * @param {"mcpServers" | "servers"} [rootKey="mcpServers"]
 * @returns {string}
 */
export function upsertJsonMcpConfig(configPath, serverName, serverEntry, rootKey = "mcpServers") {
  if (typeof configPath !== "string" || !configPath.trim()) {
    throw new TypeError("CRITICAL: upsertJsonMcpConfig requires a non-empty configPath.");
  }
  if (typeof serverName !== "string" || !serverName.trim()) {
    throw new TypeError("CRITICAL: upsertJsonMcpConfig requires a non-empty serverName.");
  }
  if (!isPlainObject(serverEntry)) {
    throw new TypeError("CRITICAL: upsertJsonMcpConfig requires a plain object serverEntry.");
  }
  if (rootKey !== "mcpServers" && rootKey !== "servers") {
    throw new TypeError(`CRITICAL: Unsupported JSON MCP rootKey '${rootKey}'.`);
  }

  const resolvedPath = path.resolve(configPath.trim());
  /** @type {Record<string, unknown>} */
  let doc = {};

  if (fs.existsSync(resolvedPath)) {
    const raw = fs.readFileSync(resolvedPath, "utf8");
    if (raw.trim()) {
      /** @type {unknown} */
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch (err) {
        throw new Error(
          `CRITICAL: Invalid JSON in MCP config ${resolvedPath}: ${err instanceof Error ? err.message : String(err)}`
        );
      }
      if (!isPlainObject(parsed)) {
        throw new Error(`CRITICAL: MCP config root must be a JSON object: ${resolvedPath}`);
      }
      doc = parsed;
    }
  }

  const existingServers = doc[rootKey];
  if (existingServers !== undefined && !isPlainObject(existingServers)) {
    throw new Error(
      `CRITICAL: Existing '${rootKey}' property in ${resolvedPath} must be a JSON object.`
    );
  }

  const nextServers = {
    ...(existingServers || {}),
    [serverName.trim()]: serverEntry,
  };
  doc[rootKey] = nextServers;

  fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
  fs.writeFileSync(resolvedPath, JSON.stringify(doc, null, 2) + "\n", "utf8");
  return resolvedPath;
}

/**
 * Escapes a string for literal RegExp matching.
 * @param {string} value
 * @returns {string}
 */
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Non-destructively upserts a `[mcp_servers.<serverName>]` stdio block in Codex `config.toml`,
 * preserving all other TOML tables, comments, and keys.
 * @param {string} configPath
 * @param {string} serverName
 * @param {{ command: string, args: string[] }} serverEntry
 * @returns {string}
 */
export function upsertCodexTomlMcpConfig(configPath, serverName, serverEntry) {
  if (typeof configPath !== "string" || !configPath.trim()) {
    throw new TypeError("CRITICAL: upsertCodexTomlMcpConfig requires a non-empty configPath.");
  }
  if (typeof serverName !== "string" || !/^[A-Za-z0-9_-]+$/.test(serverName.trim())) {
    throw new TypeError(
      "CRITICAL: upsertCodexTomlMcpConfig requires an alphanumeric/dash/underscore serverName."
    );
  }
  if (
    !isPlainObject(serverEntry) ||
    typeof serverEntry.command !== "string" ||
    !serverEntry.command.trim() ||
    !Array.isArray(serverEntry.args) ||
    serverEntry.args.some((a) => typeof a !== "string")
  ) {
    throw new TypeError(
      "CRITICAL: upsertCodexTomlMcpConfig requires serverEntry with string 'command' and string[] 'args'."
    );
  }

  const resolvedPath = path.resolve(configPath.trim());
  const cleanName = serverName.trim();
  const formattedArgs = serverEntry.args.map((arg) => formatTomlString(arg)).join(", ");
  const blockLines = [
    `[mcp_servers.${cleanName}]`,
    `command = ${formatTomlString(serverEntry.command)}`,
    `args = [${formattedArgs}]`,
  ];

  const existing = fs.existsSync(resolvedPath) ? fs.readFileSync(resolvedPath, "utf8") : "";
  const lines = existing ? existing.replace(/\r\n/g, "\n").split("\n") : [];
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }

  const targetHeaderRe = new RegExp(
    `^\\s*\\[\\s*mcp_servers\\.(?:"${escapeRegExp(cleanName)}"|'${escapeRegExp(cleanName)}'|${escapeRegExp(cleanName)})(?:\\.[^\\]]+)?\\s*\\](?:\\s*#.*)?$`
  );
  const anyHeaderRe = /^\s*\[[^\]]+\](?:\s*#.*)?$/;

  /** @type {string[]} */
  const outLines = [];
  let skipping = false;
  let inserted = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (targetHeaderRe.test(line)) {
      if (!inserted) {
        outLines.push(...blockLines);
        inserted = true;
      }
      skipping = true;
      continue;
    }
    if (skipping) {
      if (anyHeaderRe.test(line)) {
        skipping = false;
        if (outLines.length > 0 && outLines[outLines.length - 1] !== "") {
          outLines.push("");
        }
        outLines.push(line);
      }
      continue;
    }
    outLines.push(line);
  }

  if (!inserted) {
    while (outLines.length > 0 && outLines[outLines.length - 1] === "") {
      outLines.pop();
    }
    if (outLines.length > 0) {
      outLines.push("");
    }
    outLines.push(...blockLines);
  }

  fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
  fs.writeFileSync(resolvedPath, outLines.join("\n") + "\n", "utf8");
  return resolvedPath;
}

/**
 * Installs the shared self-contained MDO MCP server bundle into `<runtimeDir>/mcp/`
 * and prepares `<runtimeDir>/data/`.
 * @param {string} runtimeDir
 * @param {{ runtimeBundleCode?: string, mcpAppRuntimeBundleCode?: string }} [options={}]
 * @returns {{ runtimeDir: string, serverPath: string, dataDir: string }}
 */
export function installSharedRuntime(runtimeDir, options = {}) {
  if (typeof runtimeDir !== "string" || !runtimeDir.trim()) {
    throw new TypeError("CRITICAL: installSharedRuntime requires a non-empty runtimeDir.");
  }
  const resolvedRuntimeDir = path.resolve(runtimeDir.trim());
  const rootPath = path.parse(resolvedRuntimeDir).root;
  const homePath = path.resolve(os.homedir());
  if (resolvedRuntimeDir === rootPath || resolvedRuntimeDir === homePath) {
    throw new Error(`CRITICAL: Unsafe shared runtime directory: ${resolvedRuntimeDir}`);
  }

  const mcpDir = path.join(resolvedRuntimeDir, "mcp");
  const dataDir = path.join(resolvedRuntimeDir, "data");
  fs.mkdirSync(dataDir, { recursive: true });

  const serverPath = bundleMcpServerToDir(mcpDir, {
    ...(options.runtimeBundleCode ? { runtimeBundleCode: options.runtimeBundleCode } : {}),
    ...(options.mcpAppRuntimeBundleCode
      ? { mcpAppRuntimeBundleCode: options.mcpAppRuntimeBundleCode }
      : {}),
  });

  return {
    runtimeDir: resolvedRuntimeDir,
    serverPath,
    dataDir,
  };
}

/**
 * Installs the MDO agent skill (`SKILL.md` + self-contained `scripts/mdo-cli.mjs`) into `skillDir`.
 * @param {string} skillDir
 * @param {{ pluginDir?: string, runtimeBundleCode?: string }} [options={}]
 * @returns {string}
 */
export function installSkillToDir(skillDir, options = {}) {
  if (typeof skillDir !== "string" || !skillDir.trim()) {
    throw new TypeError("CRITICAL: installSkillToDir requires a non-empty skillDir.");
  }
  const sourcePluginDir =
    typeof options.pluginDir === "string" && options.pluginDir.trim()
      ? path.resolve(options.pluginDir.trim())
      : DEFAULT_PLUGIN_DIR;
  const { pluginDir: resolvedPluginDir } = validatePluginBundle(sourcePluginDir);

  const resolvedSkillDir = path.resolve(skillDir.trim());
  const rootPath = path.parse(resolvedSkillDir).root;
  const homePath = path.resolve(os.homedir());
  if (resolvedSkillDir === rootPath || resolvedSkillDir === homePath) {
    throw new Error(`CRITICAL: Unsafe skill target directory: ${resolvedSkillDir}`);
  }

  fs.mkdirSync(resolvedSkillDir, { recursive: true });
  fs.copyFileSync(
    path.join(resolvedPluginDir, "skills", "mdo", "SKILL.md"),
    path.join(resolvedSkillDir, "SKILL.md")
  );
  bundleSkillCliToDir(path.join(resolvedSkillDir, "scripts"), {
    ...(options.runtimeBundleCode ? { runtimeBundleCode: options.runtimeBundleCode } : {}),
  });

  return resolvedSkillDir;
}

/**
 * Builds the stdio MCP server configuration entry for a given client format.
 * @param {string} serverPath
 * @param {string} dataDir
 * @param {"json-mcpServers" | "json-servers" | "toml-codex"} format
 * @returns {{ command: string, args: string[], type?: string }}
 */
function buildMcpServerEntry(serverPath, dataDir, format) {
  const args = [serverPath, "--data-dir", dataDir];
  if (format === "json-servers") {
    return {
      type: "stdio",
      command: "node",
      args,
    };
  }
  return {
    command: "node",
    args,
  };
}

/**
 * Installs MDO plugin/skill and MCP server configuration across any combination of
 * Antigravity, Claude Code, Codex, VS Code, Cursor, and Windsurf.
 * @param {{
 *   clients?: "all" | "detected" | string | string[],
 *   pluginDir?: string,
 *   homeDir?: string,
 *   platform?: string,
 *   appData?: string,
 *   localAppData?: string,
 *   runtimeDir?: string,
 *   antigravityTargetDir?: string,
 *   legacyPluginDir?: string | null,
 *   includeAntigravityByDefault?: boolean,
 *   dryRun?: boolean,
 *   runtimeBundleCode?: string,
 *   mcpAppRuntimeBundleCode?: string
 * }} [options={}]
 * @returns {{
 *   clients: MdoClientId[],
 *   dryRun: boolean,
 *   runtimeDir: string | null,
 *   serverPath: string | null,
 *   results: Record<string, {
 *     client: MdoClientId,
 *     skillDir: string,
 *     mcpConfigPath: string,
 *     extraMcpConfigPaths: string[],
 *     pluginDir?: string
 *   }>
 * }}
 */
export function installClients(options = {}) {
  if (!isPlainObject(options)) {
    throw new TypeError("CRITICAL: installClients options must be a plain object.");
  }
  for (const key of Object.keys(options)) {
    if (!INSTALL_CLIENTS_ALLOWED_OPTIONS.has(key)) {
      throw new TypeError(`CRITICAL: Unknown option '${key}' in installClients.`);
    }
  }
  if (options.dryRun !== undefined && typeof options.dryRun !== "boolean") {
    throw new TypeError("CRITICAL: options.dryRun must be a boolean when provided.");
  }
  if (
    options.includeAntigravityByDefault !== undefined &&
    typeof options.includeAntigravityByDefault !== "boolean"
  ) {
    throw new TypeError(
      "CRITICAL: options.includeAntigravityByDefault must be a boolean when provided."
    );
  }

  const homeDir =
    typeof options.homeDir === "string" && options.homeDir.trim()
      ? path.resolve(options.homeDir.trim())
      : os.homedir();
  const platform =
    typeof options.platform === "string" && options.platform.trim()
      ? options.platform.trim()
      : process.platform;
  const appData =
    typeof options.appData === "string" ? options.appData : process.env.APPDATA || "";
  const localAppData =
    typeof options.localAppData === "string"
      ? options.localAppData
      : process.env.LOCALAPPDATA || "";
  const dryRun = options.dryRun === true;
  const pluginDir =
    typeof options.pluginDir === "string" && options.pluginDir.trim()
      ? path.resolve(options.pluginDir.trim())
      : DEFAULT_PLUGIN_DIR;

  const parsedSelector = parseClientSelector(options.clients ?? "detected");
  /** @type {MdoClientId[]} */
  let targetClients;
  if (parsedSelector === "all") {
    targetClients = [...SUPPORTED_CLIENTS];
  } else if (parsedSelector === "detected") {
    targetClients = detectInstalledClients({ homeDir, platform, appData, localAppData });
    if (options.includeAntigravityByDefault !== false && !targetClients.includes("antigravity")) {
      targetClients = ["antigravity", ...targetClients];
    }
  } else {
    targetClients = parsedSelector;
  }

  const needsSharedRuntime = targetClients.some((c) => c !== "antigravity");
  const resolvedRuntimeDir = needsSharedRuntime
    ? typeof options.runtimeDir === "string" && options.runtimeDir.trim()
      ? path.resolve(options.runtimeDir.trim())
      : path.join(homeDir, ".mdo")
    : null;

  let runtimeBundleCode = options.runtimeBundleCode;
  let mcpAppRuntimeBundleCode = options.mcpAppRuntimeBundleCode;
  if (!dryRun && targetClients.length > 0) {
    if (!runtimeBundleCode) {
      runtimeBundleCode = buildBrowserRuntimeBundleCode();
    }
    if (!mcpAppRuntimeBundleCode) {
      mcpAppRuntimeBundleCode = buildMcpAppRuntimeBundleCode();
    }
  }

  /** @type {{ runtimeDir: string, serverPath: string, dataDir: string } | null} */
  let sharedRuntime = null;
  if (resolvedRuntimeDir) {
    if (dryRun) {
      sharedRuntime = {
        runtimeDir: resolvedRuntimeDir,
        serverPath: path.join(resolvedRuntimeDir, "mcp", "server.mjs"),
        dataDir: path.join(resolvedRuntimeDir, "data"),
      };
    } else {
      sharedRuntime = installSharedRuntime(resolvedRuntimeDir, {
        runtimeBundleCode,
        mcpAppRuntimeBundleCode,
      });
    }
  }

  /** @type {Record<string, { client: MdoClientId, skillDir: string, mcpConfigPath: string, extraMcpConfigPaths: string[], pluginDir?: string }>} */
  const results = {};

  for (const client of targetClients) {
    const resolved = resolveClientPaths(client, { homeDir, platform, appData });

    if (client === "antigravity") {
      const targetDir =
        typeof options.antigravityTargetDir === "string" && options.antigravityTargetDir.trim()
          ? path.resolve(options.antigravityTargetDir.trim())
          : resolved.pluginDir;
      if (!targetDir) {
        throw new Error("CRITICAL: Failed to resolve Antigravity plugin target directory.");
      }
      if (!dryRun) {
        installAntigravityPlugin({
          pluginDir,
          targetDir,
          legacyPluginDir:
            options.legacyPluginDir !== undefined
              ? options.legacyPluginDir
              : options.homeDir !== undefined || options.antigravityTargetDir !== undefined
                ? null
                : undefined,
          runtimeBundleCode,
          mcpAppRuntimeBundleCode,
        });
      }
      results[client] = {
        client,
        pluginDir: targetDir,
        skillDir: path.join(targetDir, "skills", "mdo"),
        mcpConfigPath: path.join(targetDir, "mcp_config.json"),
        extraMcpConfigPaths: [],
      };
      continue;
    }

    if (!sharedRuntime) {
      throw new Error("CRITICAL: Shared MCP runtime was not initialized.");
    }

    if (!dryRun) {
      installSkillToDir(resolved.skillDir, { pluginDir, runtimeBundleCode });

      if (resolved.mcpConfigFormat === "toml-codex") {
        upsertCodexTomlMcpConfig(
          resolved.mcpConfigPath,
          "mdo",
          buildMcpServerEntry(sharedRuntime.serverPath, sharedRuntime.dataDir, "toml-codex")
        );
      } else if (resolved.mcpConfigFormat === "json-servers") {
        upsertJsonMcpConfig(
          resolved.mcpConfigPath,
          "mdo",
          buildMcpServerEntry(sharedRuntime.serverPath, sharedRuntime.dataDir, "json-servers"),
          "servers"
        );
      } else {
        upsertJsonMcpConfig(
          resolved.mcpConfigPath,
          "mdo",
          buildMcpServerEntry(sharedRuntime.serverPath, sharedRuntime.dataDir, "json-mcpServers"),
          "mcpServers"
        );
      }

      for (const extra of resolved.extraMcpConfigs) {
        upsertJsonMcpConfig(
          extra.path,
          "mdo",
          buildMcpServerEntry(sharedRuntime.serverPath, sharedRuntime.dataDir, extra.format),
          extra.format === "json-servers" ? "servers" : "mcpServers"
        );
      }
    }

    results[client] = {
      client,
      skillDir: resolved.skillDir,
      mcpConfigPath: resolved.mcpConfigPath,
      extraMcpConfigPaths: resolved.extraMcpConfigs.map((e) => e.path),
    };
  }

  return {
    clients: targetClients,
    dryRun,
    runtimeDir: sharedRuntime ? sharedRuntime.runtimeDir : null,
    serverPath: sharedRuntime ? sharedRuntime.serverPath : null,
    results,
  };
}

/**
 * Parses CLI arguments for `scripts/install-clients.mjs`.
 * @param {string[]} argv
 * @returns {{ clients: "all" | "detected" | MdoClientId[], dryRun: boolean }}
 */
export function parseInstallClientsCliArgs(argv) {
  /** @type {"all" | "detected" | MdoClientId[]} */
  let clients = "detected";
  let dryRun = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--clients" && i + 1 < argv.length) {
      clients = parseClientSelector(argv[++i]);
    } else if (arg.startsWith("--clients=")) {
      clients = parseClientSelector(arg.slice("--clients=".length));
    } else {
      throw new Error(`CRITICAL: Unknown flag '${arg}' passed to install-clients.mjs.`);
    }
  }

  return { clients, dryRun };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cli = parseInstallClientsCliArgs(process.argv.slice(2));
  const summary = installClients({ clients: cli.clients, dryRun: cli.dryRun });
  const prefix = summary.dryRun ? "[dry-run] Would install" : "Installed";
  console.log(`${prefix} MDO for clients: ${summary.clients.join(", ")}`);
  if (summary.serverPath) {
    console.log(`  Shared MCP server -> ${summary.serverPath}`);
  }
  for (const client of summary.clients) {
    const entry = summary.results[client];
    console.log(`  [${client}] skill -> ${entry.skillDir}`);
    console.log(`  [${client}] mcp   -> ${entry.mcpConfigPath}`);
    for (const extraPath of entry.extraMcpConfigPaths) {
      console.log(`  [${client}] mcp+  -> ${extraPath}`);
    }
  }
}
