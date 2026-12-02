/**
 * MCP App (SEP-1865) server for `.mdo` and `.opt.md` interactive documents.
 * Serves `ui://mdo/app.html` (`text/html;profile=mcp-app`), exposes `open_mdo`
 * with Antigravity `aux_pane`, `global`, and `file` entrypoints, and provides
 * app-only file discovery/read/save tools with persistent `${PLUGIN_DATA}` state.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  RESOURCE_MIME_TYPE,
  registerAppResource,
  registerAppTool,
} from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { parseMdoAst } from "./compiler.mjs";
import {
  assertSupportedMdoPath,
  discoverMdoFiles,
  getMdoExtension,
} from "./file-loader.mjs";
import { resolveAntigravityHostTheme } from "./host-theme.mjs";
import { renderInteractiveHtml } from "./html-renderer.mjs";

export const MDO_APP_RESOURCE_URI = "ui://mdo/app.html";
export const MDO_APP_MIME_TYPE = RESOURCE_MIME_TYPE;

export const OPEN_MDO_TOOL_META = Object.freeze({
  ui: Object.freeze({
    resourceUri: MDO_APP_RESOURCE_URI,
  }),
  "com.google.antigravity/ui": Object.freeze({
    entrypoints: Object.freeze([
      Object.freeze({ type: "aux_pane", title: "MDO Explorer (MCP)" }),
      Object.freeze({ type: "global", title: "MDO Explorer (MCP)" }),
      Object.freeze({
        type: "file",
        title: "MDO Explorer (MCP)",
        extensions: Object.freeze([".mdo", ".opt.md"]),
      }),
    ]),
  }),
});

export const APP_ONLY_TOOL_META = Object.freeze({
  ui: Object.freeze({
    visibility: Object.freeze(["app"]),
  }),
});

const MCP_PLACEHOLDER_MDO = `---
title: "MDO Explorer"
decisions:
  placeholder:
    label: "Document"
    status: open
    selected: null
    options:
      a:
        label: "Option A"
      b:
        label: "Option B"
---

Loading document... <Decision id="placeholder" />
`;

const STATE_FILENAME = "mdo-mcp-state.json";

/**
 * Checks whether a value is a non-null plain object.
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Normalizes Windows drive-letter casing on resolved paths.
 * @param {string} absPath
 * @returns {string}
 */
function normalizeResolvedPath(absPath) {
  const resolved = path.resolve(absPath);
  return process.platform === "win32"
    ? resolved.replace(/^([a-z]):\\/, (_, d) => `${d.toUpperCase()}:\\`)
    : resolved;
}

/**
 * Converts a `file://` URI or filesystem path string into a resolved path (or preserves relative paths).
 * @param {string} raw
 * @returns {string}
 */
export function normalizePathOrUri(raw) {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new TypeError("CRITICAL: Path must be a non-empty string.");
  }
  const trimmed = raw.trim();
  if (/^file:/i.test(trimmed)) {
    return normalizeResolvedPath(fileURLToPath(trimmed));
  }
  return trimmed;
}

/**
 * Reads persisted `{ lastDir, lastFile }` state from `dataDir`, returning `{}` if unavailable.
 * @param {string | null | undefined} dataDir
 * @returns {{ lastDir?: string, lastFile?: string }}
 */
export function readPersistedState(dataDir) {
  if (typeof dataDir !== "string" || !dataDir.trim()) {
    return {};
  }
  const statePath = path.join(path.resolve(dataDir.trim()), STATE_FILENAME);
  try {
    if (!fs.existsSync(statePath) || !fs.statSync(statePath).isFile()) {
      return {};
    }
    const parsed = JSON.parse(fs.readFileSync(statePath, "utf8"));
    if (!isPlainObject(parsed)) {
      return {};
    }
    /** @type {{ lastDir?: string, lastFile?: string }} */
    const out = {};
    if (typeof parsed.lastDir === "string" && parsed.lastDir.trim()) {
      out.lastDir = normalizeResolvedPath(parsed.lastDir.trim());
    }
    if (typeof parsed.lastFile === "string" && parsed.lastFile.trim()) {
      out.lastFile = parsed.lastFile.trim();
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * Persists `{ lastDir, lastFile }` into `dataDir` (used instead of isolated iframe `localStorage`).
 * @param {string | null | undefined} dataDir
 * @param {{ lastDir?: string, lastFile?: string | null }} patch
 * @returns {boolean}
 */
export function writePersistedState(dataDir, patch) {
  if (typeof dataDir !== "string" || !dataDir.trim()) {
    return false;
  }
  const resolvedDataDir = path.resolve(dataDir.trim());
  const prev = readPersistedState(resolvedDataDir);
  /** @type {{ lastDir?: string, lastFile?: string }} */
  const next = { ...prev };
  if (typeof patch.lastDir === "string" && patch.lastDir.trim()) {
    next.lastDir = normalizeResolvedPath(patch.lastDir.trim());
  }
  if (patch.lastFile === null) {
    delete next.lastFile;
  } else if (typeof patch.lastFile === "string" && patch.lastFile.trim()) {
    next.lastFile = patch.lastFile.trim();
  }
  try {
    fs.mkdirSync(resolvedDataDir, { recursive: true });
    fs.writeFileSync(
      path.join(resolvedDataDir, STATE_FILENAME),
      JSON.stringify(next, null, 2) + "\n",
      "utf8"
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Checks whether `candidate` is strictly inside `rootDir`.
 * @param {string} rootDir
 * @param {string} candidate
 * @returns {boolean}
 */
function isPathInsideDir(rootDir, candidate) {
  const rel = path.relative(rootDir, candidate);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * Resolves a validated directory from explicit `dirArg`, persisted state, or `defaultDir`.
 * @param {string | undefined} dirArg
 * @param {{ dataDir?: string | null, defaultDir?: string }} ctx
 * @returns {string}
 */
export function resolveTargetDirectory(dirArg, ctx = {}) {
  const defaultDir =
    typeof ctx.defaultDir === "string" && ctx.defaultDir.trim()
      ? normalizeResolvedPath(ctx.defaultDir.trim())
      : normalizeResolvedPath(process.cwd());

  if (typeof dirArg === "string" && dirArg.trim()) {
    const normalized = normalizePathOrUri(dirArg);
    const resolved = path.isAbsolute(normalized)
      ? normalizeResolvedPath(normalized)
      : normalizeResolvedPath(path.resolve(defaultDir, normalized));
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      throw new Error(`CRITICAL: Directory does not exist: ${resolved}`);
    }
    return resolved;
  }

  const persisted = readPersistedState(ctx.dataDir);
  if (
    persisted.lastDir &&
    fs.existsSync(persisted.lastDir) &&
    fs.statSync(persisted.lastDir).isDirectory()
  ) {
    return persisted.lastDir;
  }

  if (!fs.existsSync(defaultDir) || !fs.statSync(defaultDir).isDirectory()) {
    throw new Error(`CRITICAL: Default workspace directory does not exist: ${defaultDir}`);
  }
  return defaultDir;
}

/**
 * Resolves a target `.mdo` or `.opt.md` file path (absolute, `file://` URI, or relative to `dir`),
 * enforcing workspace containment for relative paths and validating extension + file existence.
 * @param {string} rawPath
 * @param {string | undefined} dirArg
 * @param {{ dataDir?: string | null, defaultDir?: string }} ctx
 * @returns {{ dir: string, file: string, path: string, extension: ".mdo" | ".opt.md" }}
 */
export function resolveMdoFileTarget(rawPath, dirArg, ctx = {}) {
  const normalizedInput = normalizePathOrUri(rawPath);
  const baseDir = resolveTargetDirectory(dirArg, ctx);

  let candidate;
  let effectiveDir = baseDir;

  if (path.isAbsolute(normalizedInput)) {
    candidate = normalizeResolvedPath(normalizedInput);
    if (!isPathInsideDir(baseDir, candidate)) {
      effectiveDir = normalizeResolvedPath(path.dirname(candidate));
    }
  } else {
    candidate = normalizeResolvedPath(path.resolve(baseDir, normalizedInput));
    if (!isPathInsideDir(baseDir, candidate)) {
      throw new Error(
        `CRITICAL: Refusing to access document outside workspace directory: ${rawPath}`
      );
    }
  }

  const extension = assertSupportedMdoPath(candidate);
  if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) {
    throw new Error(`CRITICAL: Target document file does not exist: ${candidate}`);
  }

  const rel = path.relative(effectiveDir, candidate).replace(/\\/g, "/");
  return {
    dir: effectiveDir,
    file: rel || path.basename(candidate),
    path: candidate,
    extension,
  };
}

/**
 * Computes lightweight summary metadata for an `.mdo` / `.opt.md` document without embedding
 * full file contents into `open_mdo` tool results (respecting the 1 MiB trajectory cap).
 * @param {string} rawSource
 * @returns {{ title: string, decisionCount: number, lockedCount: number, conflictCount: number, unresolvedComments: number }}
 */
function summarizeDocument(rawSource) {
  try {
    const parsed = parseMdoAst(rawSource);
    const decisions = Object.values(parsed.metadata.decisions || {});
    const lockedCount = decisions.filter((d) => d.status === "locked").length;
    const conflicts = parsed.constraintGraph?.resolved?.conflicts;
    const conflictCount = Array.isArray(conflicts) ? conflicts.length : 0;
    const comments = Array.isArray(parsed.metadata.comments) ? parsed.metadata.comments : [];
    const unresolvedComments = comments.filter((c) => !c.resolved).length;
    return {
      title: parsed.metadata.title || "Untitled",
      decisionCount: decisions.length,
      lockedCount,
      conflictCount,
      unresolvedComments,
    };
  } catch {
    return {
      title: "Untitled",
      decisionCount: 0,
      lockedCount: 0,
      conflictCount: 0,
      unresolvedComments: 0,
    };
  }
}

const FILE_PATH_KEYS = [
  "path",
  "uri",
  "filePath",
  "fileUri",
  "absolutePath",
  "absPath",
  "fsPath",
  "localPath",
  "fullPath",
  "url",
  "href",
  "target",
  "location",
];

const DIR_PATH_KEYS = [
  "dir",
  "workspacePath",
  "workspaceUri",
  "workspaceDir",
  "rootPath",
  "rootUri",
  "cwd",
];

/**
 * Recursively scans an object for a `file://` URI or `.mdo`/`.opt.md` path string.
 * @param {unknown} value
 * @param {number} [depth=0]
 * @returns {string | undefined}
 */
function findNestedMdoPath(value, depth = 0) {
  if (depth > 4 || value === null || value === undefined) return undefined;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    if (/^file:/i.test(trimmed)) return trimmed;
    if (getMdoExtension(trimmed)) return trimmed;
    return undefined;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findNestedMdoPath(item, depth + 1);
      if (found) return found;
    }
    return undefined;
  }
  if (isPlainObject(value)) {
    for (const key of FILE_PATH_KEYS) {
      if (typeof value[key] === "string" && value[key].trim()) {
        const trimmed = value[key].trim();
        if (/^file:/i.test(trimmed) || getMdoExtension(trimmed)) {
          return trimmed;
        }
      }
    }
    for (const [k, v] of Object.entries(value)) {
      if (DIR_PATH_KEYS.includes(k)) continue;
      const found = findNestedMdoPath(v, depth + 1);
      if (found) return found;
    }
  }
  return undefined;
}

/**
 * Extracts an optional file path argument across `path`, `uri`, `filePath`, and `file` aliases
 * (including nested object payloads passed by Antigravity `file` entrypoints).
 * @param {unknown} args
 * @returns {string | undefined}
 */
function extractRequestedFileArg(args) {
  if (!isPlainObject(args)) return undefined;
  for (const key of ["path", "uri", "filePath", "fileUri", "file"]) {
    const val = args[key];
    if (typeof val === "string" && val.trim()) {
      return val.trim();
    }
    if (isPlainObject(val)) {
      const nested = findNestedMdoPath(val, 0);
      if (nested) return nested;
    }
  }
  return findNestedMdoPath(args, 0);
}

/**
 * Extracts an optional workspace/directory argument across `dir`, `workspacePath`, `workspaceUri`,
 * and nested `file` object fields.
 * @param {unknown} args
 * @returns {string | undefined}
 */
function extractRequestedDirArg(args) {
  if (!isPlainObject(args)) return undefined;
  for (const key of DIR_PATH_KEYS) {
    const val = args[key];
    if (typeof val === "string" && val.trim()) {
      return val.trim();
    }
  }
  if (isPlainObject(args.file)) {
    for (const key of DIR_PATH_KEYS) {
      const val = args.file[key];
      if (typeof val === "string" && val.trim()) {
        return val.trim();
      }
    }
  }
  return undefined;
}

/**
 * Handler for `open_mdo` (entrypoint & model-callable tool).
 * Handles `{}` cleanly for `aux_pane` and `global` entrypoints, and opens a specific file
 * for `file` entrypoint launches or agent calls.
 * @param {Record<string, unknown> | undefined} args
 * @param {{ dataDir?: string | null, defaultDir?: string }} [ctx={}]
 */
export function handleOpenMdo(args = {}, ctx = {}) {
  const safeArgs = isPlainObject(args) ? args : {};
  const isFileEntrypoint = isPlainObject(safeArgs.file);
  const requestedPath = extractRequestedFileArg(safeArgs);
  const requestedDir = extractRequestedDirArg(safeArgs);

  if (requestedPath) {
    const target = resolveMdoFileTarget(requestedPath, requestedDir, ctx);
    const discovered = discoverMdoFiles(target.dir);
    const relPaths = discovered.map((entry) => entry.relPath);
    if (!relPaths.includes(target.file)) {
      relPaths.unshift(target.file);
    }
    const rawSource = fs.readFileSync(target.path, "utf8");
    const stat = fs.statSync(target.path);
    const summary = summarizeDocument(rawSource);
    writePersistedState(ctx.dataDir, { lastDir: target.dir, lastFile: target.file });

    const structuredContent = {
      dir: target.dir,
      file: target.file,
      path: target.path,
      extension: target.extension,
      mtime: stat.mtimeMs,
      files: relPaths,
      hasDocuments: true,
      singleFileMode: isFileEntrypoint,
      ...summary,
    };
    return {
      content: [
        {
          type: "text",
          text: `Opened '${summary.title}' (${target.file}) — ${summary.lockedCount}/${summary.decisionCount} decisions locked, ${summary.conflictCount} conflicts, ${summary.unresolvedComments} unresolved comments.`,
        },
      ],
      structuredContent,
    };
  }

  const targetDir = resolveTargetDirectory(requestedDir, ctx);
  const discovered = discoverMdoFiles(targetDir);
  if (discovered.length === 0) {
    writePersistedState(ctx.dataDir, { lastDir: targetDir, lastFile: null });
    const receivedFileKeys = isFileEntrypoint ? Object.keys(safeArgs.file) : [];
    return {
      content: [
        {
          type: "text",
          text: `No .mdo or .opt.md documents found in ${targetDir}.`,
        },
      ],
      structuredContent: {
        dir: targetDir,
        file: null,
        path: null,
        extension: null,
        mtime: null,
        files: [],
        hasDocuments: false,
        singleFileMode: isFileEntrypoint,
        ...(receivedFileKeys.length > 0 ? { receivedFileKeys } : {}),
      },
    };
  }

  const persisted = readPersistedState(ctx.dataDir);
  let chosen = discovered[0];
  if (persisted.lastDir === targetDir && persisted.lastFile) {
    const match = discovered.find(
      (entry) => entry.relPath === persisted.lastFile || entry.path === persisted.lastFile
    );
    if (match) {
      chosen = match;
    }
  }

  const rawSource = fs.readFileSync(chosen.path, "utf8");
  const summary = summarizeDocument(rawSource);
  writePersistedState(ctx.dataDir, { lastDir: targetDir, lastFile: chosen.relPath });

  const structuredContent = {
    dir: targetDir,
    file: chosen.relPath,
    path: chosen.path,
    extension: chosen.extension,
    mtime: chosen.mtime,
    files: discovered.map((entry) => entry.relPath),
    hasDocuments: true,
    ...summary,
  };
  return {
    content: [
      {
        type: "text",
        text: `Opened '${summary.title}' (${chosen.relPath}) from ${targetDir} (${discovered.length} document${discovered.length === 1 ? "" : "s"} found).`,
      },
    ],
    structuredContent,
  };
}

/**
 * Handler for app-only `mdo_list_files` tool.
 * @param {Record<string, unknown> | undefined} args
 * @param {{ dataDir?: string | null, defaultDir?: string }} [ctx={}]
 */
export function handleListFiles(args = {}, ctx = {}) {
  const safeArgs = isPlainObject(args) ? args : {};
  const requestedDir =
    typeof safeArgs.dir === "string" && safeArgs.dir.trim() ? safeArgs.dir.trim() : undefined;
  const targetDir = resolveTargetDirectory(requestedDir, ctx);
  const files = discoverMdoFiles(targetDir);
  const relPaths = files.map((entry) => entry.relPath);
  writePersistedState(ctx.dataDir, { lastDir: targetDir });

  return {
    content: [
      {
        type: "text",
        text: `Found ${files.length} .mdo/.opt.md file${files.length === 1 ? "" : "s"} in ${targetDir}.`,
      },
    ],
    structuredContent: {
      dir: targetDir,
      files,
      relPaths,
    },
  };
}

/**
 * Handler for app-only `mdo_read_file` tool.
 * @param {Record<string, unknown> | undefined} args
 * @param {{ dataDir?: string | null, defaultDir?: string }} [ctx={}]
 */
export function handleReadFile(args = {}, ctx = {}) {
  const safeArgs = isPlainObject(args) ? args : {};
  const requestedPath = extractRequestedFileArg(safeArgs);
  if (!requestedPath) {
    throw new TypeError("CRITICAL: mdo_read_file requires a non-empty 'path' string.");
  }
  const requestedDir =
    typeof safeArgs.dir === "string" && safeArgs.dir.trim() ? safeArgs.dir.trim() : undefined;
  const target = resolveMdoFileTarget(requestedPath, requestedDir, ctx);
  const rawSource = fs.readFileSync(target.path, "utf8");
  const stat = fs.statSync(target.path);
  const discovered = discoverMdoFiles(target.dir);
  const files = discovered.map((entry) => entry.relPath);
  if (!files.includes(target.file)) {
    files.unshift(target.file);
  }
  writePersistedState(ctx.dataDir, { lastDir: target.dir, lastFile: target.file });

  return {
    content: [
      {
        type: "text",
        text: `Read ${target.file} (${rawSource.length} bytes).`,
      },
    ],
    structuredContent: {
      dir: target.dir,
      file: target.file,
      path: target.path,
      extension: target.extension,
      mtime: stat.mtimeMs,
      rawSource,
      files,
    },
  };
}

/**
 * Handler for app-only `mdo_save_file` tool.
 * Validates containment, extension, and MDO AST schema before writing to disk.
 * @param {Record<string, unknown> | undefined} args
 * @param {{ dataDir?: string | null, defaultDir?: string }} [ctx={}]
 */
export function handleSaveFile(args = {}, ctx = {}) {
  const safeArgs = isPlainObject(args) ? args : {};
  const requestedPath = extractRequestedFileArg(safeArgs);
  if (!requestedPath) {
    throw new TypeError("CRITICAL: mdo_save_file requires a non-empty 'path' string.");
  }
  if (typeof safeArgs.content !== "string" || !safeArgs.content.trim()) {
    throw new TypeError("CRITICAL: mdo_save_file requires a non-empty 'content' string.");
  }
  const requestedDir =
    typeof safeArgs.dir === "string" && safeArgs.dir.trim() ? safeArgs.dir.trim() : undefined;
  const target = resolveMdoFileTarget(requestedPath, requestedDir, ctx);

  // Fail-fast AST validation before writing to disk.
  parseMdoAst(safeArgs.content);
  fs.writeFileSync(target.path, safeArgs.content, "utf8");
  const stat = fs.statSync(target.path);
  writePersistedState(ctx.dataDir, { lastDir: target.dir, lastFile: target.file });

  return {
    content: [
      {
        type: "text",
        text: `Saved ${target.file}.`,
      },
    ],
    structuredContent: {
      ok: true,
      dir: target.dir,
      file: target.file,
      path: target.path,
      mtime: stat.mtimeMs,
    },
  };
}

let cachedMcpAppHtml = null;

/**
 * Builds (or loads via `MDO_MCP_APP_HTML` override) the single-file HTML document for `ui://mdo/app.html`.
 * @param {{ htmlOverridePath?: string, forceRebuild?: boolean }} [options={}]
 * @returns {string}
 */
export function buildMdoMcpAppHtml(options = {}) {
  const overridePath =
    (typeof options.htmlOverridePath === "string" && options.htmlOverridePath.trim()) ||
    (typeof process.env.MDO_MCP_APP_HTML === "string" && process.env.MDO_MCP_APP_HTML.trim()) ||
    "";
  if (overridePath && fs.existsSync(overridePath) && fs.statSync(overridePath).isFile()) {
    return fs.readFileSync(overridePath, "utf8");
  }
  if (cachedMcpAppHtml !== null && options.forceRebuild !== true) {
    return cachedMcpAppHtml;
  }
  const hostTheme = resolveAntigravityHostTheme();
  cachedMcpAppHtml = renderInteractiveHtml(MCP_PLACEHOLDER_MDO, {
    mcpAppMode: true,
    hostTheme,
  });
  return cachedMcpAppHtml;
}

/**
 * Wraps a synchronous tool handler so validation/IO errors return MCP `isError: true` cleanly.
 * @param {(args: Record<string, unknown>) => Record<string, unknown>} fn
 */
function wrapToolHandler(fn) {
  return async (args) => {
    try {
      return fn(args || {});
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        isError: true,
        content: [{ type: "text", text: message }],
      };
    }
  };
}

/**
 * Creates a configured `McpServer` instance for the MDO MCP App.
 * @param {{ dataDir?: string | null, defaultDir?: string, htmlOverridePath?: string }} [options={}]
 * @returns {{ server: McpServer, context: { dataDir: string | null, defaultDir: string } }}
 */
export function createMdoMcpServer(options = {}) {
  if (!isPlainObject(options)) {
    throw new TypeError("CRITICAL: createMdoMcpServer options must be a plain object.");
  }
  const context = {
    dataDir:
      typeof options.dataDir === "string" && options.dataDir.trim()
        ? path.resolve(options.dataDir.trim())
        : typeof process.env.MDO_MCP_DATA_DIR === "string" && process.env.MDO_MCP_DATA_DIR.trim()
          ? path.resolve(process.env.MDO_MCP_DATA_DIR.trim())
          : null,
    defaultDir:
      typeof options.defaultDir === "string" && options.defaultDir.trim()
        ? normalizeResolvedPath(options.defaultDir.trim())
        : normalizeResolvedPath(process.cwd()),
  };

  const server = new McpServer({
    name: "mdo",
    version: "0.1.0",
  });

  registerAppResource(
    server,
    "MDO Explorer",
    MDO_APP_RESOURCE_URI,
    {
      description: "Interactive viewer and editor for .mdo and .opt.md decision documents.",
      mimeType: MDO_APP_MIME_TYPE,
      _meta: {
        ui: {
          prefersBorder: false,
        },
      },
    },
    async () => {
      const html = buildMdoMcpAppHtml({ htmlOverridePath: options.htmlOverridePath });
      return {
        contents: [
          {
            uri: MDO_APP_RESOURCE_URI,
            mimeType: MDO_APP_MIME_TYPE,
            _meta: {
              ui: {
                prefersBorder: false,
              },
            },
            text: html,
          },
        ],
      };
    }
  );

  registerAppTool(
    server,
    "open_mdo",
    {
      title: "MDO Explorer",
      description:
        "Open an interactive .mdo or .opt.md document in the MDO Explorer MCP App. Omit arguments to open the last-viewed or most recent workspace document.",
      inputSchema: {
        path: z
          .string()
          .optional()
          .describe("Path or file:// URI to a .mdo or .opt.md document."),
        dir: z
          .string()
          .optional()
          .describe("Directory to discover .mdo and .opt.md documents in."),
        uri: z
          .string()
          .optional()
          .describe("Alias for path when launched from a file entrypoint."),
        filePath: z
          .string()
          .optional()
          .describe("Alias for path when launched from a file entrypoint."),
        file: z
          .union([z.string(), z.record(z.string(), z.unknown())])
          .optional()
          .describe("File path string or Antigravity file entrypoint descriptor object."),
      },
      _meta: OPEN_MDO_TOOL_META,
    },
    wrapToolHandler((args) => handleOpenMdo(args, context))
  );

  registerAppTool(
    server,
    "mdo_list_files",
    {
      title: "List MDO files",
      description: "Discover .mdo and .opt.md documents in the target directory.",
      inputSchema: {
        dir: z.string().optional().describe("Directory to scan for .mdo and .opt.md files."),
      },
      _meta: APP_ONLY_TOOL_META,
    },
    wrapToolHandler((args) => handleListFiles(args, context))
  );

  registerAppTool(
    server,
    "mdo_read_file",
    {
      title: "Read MDO file",
      description: "Read the raw source of a .mdo or .opt.md document from disk.",
      inputSchema: {
        path: z.string().describe("Path to the .mdo or .opt.md file to read."),
        dir: z.string().optional().describe("Optional workspace directory for relative paths."),
      },
      _meta: APP_ONLY_TOOL_META,
    },
    wrapToolHandler((args) => handleReadFile(args, context))
  );

  registerAppTool(
    server,
    "mdo_save_file",
    {
      title: "Save MDO file",
      description: "Validate and persist updated .mdo or .opt.md document content to disk.",
      inputSchema: {
        path: z.string().describe("Path to the .mdo or .opt.md file to save."),
        content: z.string().describe("Full validated .mdo or .opt.md source text."),
        dir: z.string().optional().describe("Optional workspace directory for relative paths."),
      },
      _meta: APP_ONLY_TOOL_META,
    },
    wrapToolHandler((args) => handleSaveFile(args, context))
  );

  return { server, context };
}

/**
 * Parses CLI flags (`--data-dir`, `--default-dir`) for the stdio MCP server entrypoint.
 * @param {string[]} argv
 * @returns {{ dataDir?: string, defaultDir?: string }}
 */
export function parseMcpServerArgs(argv) {
  /** @type {{ dataDir?: string, defaultDir?: string }} */
  const parsed = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--data-dir" && i + 1 < argv.length) {
      parsed.dataDir = argv[++i];
    } else if (arg.startsWith("--data-dir=")) {
      parsed.dataDir = arg.slice("--data-dir=".length);
    } else if (arg === "--default-dir" && i + 1 < argv.length) {
      parsed.defaultDir = argv[++i];
    } else if (arg.startsWith("--default-dir=")) {
      parsed.defaultDir = arg.slice("--default-dir=".length);
    }
  }
  return parsed;
}

/**
 * Starts the MDO MCP server over stdio.
 * @param {string[]} [argv=process.argv.slice(2)]
 * @returns {Promise<McpServer>}
 */
export async function startMdoMcpServer(argv = process.argv.slice(2)) {
  const cliOptions = parseMcpServerArgs(argv);
  const { server } = createMdoMcpServer(cliOptions);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  return server;
}

/**
 * Returns `true` when `currentFilePath` matches the executed Node entrypoint.
 * @param {string} currentFilePath
 * @returns {boolean}
 */
export function isDirectExecution(currentFilePath) {
  return Boolean(process.argv[1] && path.resolve(process.argv[1]) === path.resolve(currentFilePath));
}

if (isDirectExecution(fileURLToPath(import.meta.url))) {
  startMdoMcpServer().catch((err) => {
    console.error("[mdo-mcp] Fatal server error:", err);
    process.exit(1);
  });
}
