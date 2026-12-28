/**
 * MCP App (SEP-1865) server for `.mdo` and `.opt.md` interactive documents.
 * Serves `ui://mdo/app.html` (`text/html;profile=mcp-app`), exposes:
 * - `view_mdo_file` (`file` entrypoint for `.mdo` and `.opt.md` via `antigravity-file://`)
 * - `open_mdo` (model-callable tool to open a specific `.mdo` / `.opt.md` document)
 * - app-only `mdo_read_file` and `mdo_save_file` tools.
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

/**
 * Metadata for `open_mdo` (model-callable tool to open a specific `.mdo` / `.opt.md` document).
 * Note: Antigravity hides any tool with a `file` entrypoint from the model, so `file` lives on `view_mdo_file`.
 */
export const OPEN_MDO_TOOL_META = Object.freeze({
  ui: Object.freeze({
    resourceUri: MDO_APP_RESOURCE_URI,
  }),
});

/**
 * Metadata for `view_mdo_file` (host-invoked custom file viewer for `.mdo` and `.opt.md`).
 */
export const VIEW_MDO_FILE_TOOL_META = Object.freeze({
  ui: Object.freeze({
    resourceUri: MDO_APP_RESOURCE_URI,
  }),
  "com.google.antigravity/ui": Object.freeze({
    entrypoints: Object.freeze([
      Object.freeze({
        type: "file",
        title: "MDO Explorer",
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

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

const IMAGE_MIME_BY_EXT = Object.freeze({
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".bmp": "image/bmp",
});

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
 * Checks whether an existing `candidate` remains strictly inside `rootDir` after resolving symlinks.
 * @param {string} rootDir
 * @param {string} candidate
 * @returns {boolean}
 */
function isRealPathInsideDir(rootDir, candidate) {
  if (!isPathInsideDir(rootDir, candidate)) {
    return false;
  }
  try {
    const realRoot = normalizeResolvedPath(fs.realpathSync(rootDir));
    const realCandidate = normalizeResolvedPath(fs.realpathSync(candidate));
    return isPathInsideDir(realRoot, realCandidate);
  } catch {
    return false;
  }
}

/**
 * Checks whether an existing directory `candidateDir` is equal to or strictly inside `rootDir` (including after realpath resolution).
 * @param {string} rootDir
 * @param {string} candidateDir
 * @returns {boolean}
 */
function isRealDirEqualOrInsideRoot(rootDir, candidateDir) {
  const normRoot = normalizeResolvedPath(rootDir);
  const normCandidate = normalizeResolvedPath(candidateDir);
  if (normCandidate !== normRoot && !isPathInsideDir(normRoot, normCandidate)) {
    return false;
  }
  try {
    const realRoot = normalizeResolvedPath(fs.realpathSync(normRoot));
    const realCandidate = normalizeResolvedPath(fs.realpathSync(normCandidate));
    return realCandidate === realRoot || isPathInsideDir(realRoot, realCandidate);
  } catch {
    return false;
  }
}

/**
 * Resolves the list of authorized workspace root directories from MCP client roots or `defaultDir`.
 * @param {{ dataDir?: string | null, defaultDir?: string, clientRootDir?: string | null, clientRootDirs?: string[] }} [ctx={}]
 * @returns {string[]}
 */
function getAuthorizedWorkspaceRoots(ctx = {}) {
  /** @type {string[]} */
  const roots = [];
  const addRoot = /** @param {unknown} dir */ (dir) => {
    if (typeof dir !== "string" || !dir.trim()) return;
    const norm = normalizeResolvedPath(dir.trim());
    if (!roots.includes(norm) && fs.existsSync(norm) && fs.statSync(norm).isDirectory()) {
      roots.push(norm);
    }
  };
  if (Array.isArray(ctx.clientRootDirs) && ctx.clientRootDirs.length > 0) {
    for (const r of ctx.clientRootDirs) {
      addRoot(r);
    }
  }
  if (roots.length === 0) {
    addRoot(ctx.clientRootDir);
  }
  if (roots.length === 0) {
    addRoot(ctx.defaultDir);
  }
  if (roots.length === 0) {
    const fallback =
      typeof ctx.clientRootDir === "string" && ctx.clientRootDir.trim()
        ? normalizeResolvedPath(ctx.clientRootDir.trim())
        : typeof ctx.defaultDir === "string" && ctx.defaultDir.trim()
          ? normalizeResolvedPath(ctx.defaultDir.trim())
          : normalizeResolvedPath(process.cwd());
    roots.push(fallback);
  }
  return roots;
}

/**
 * Validates and normalizes a relative local image path (stripping query/hash and decoding URI segments).
 * @param {string} rawSrc
 * @returns {{ relativePath: string, mimeType: string }}
 */
export function normalizeRelativeImageSrc(rawSrc) {
  if (typeof rawSrc !== "string" || !rawSrc.trim()) {
    throw new TypeError("CRITICAL: mdo_read_image requires a non-empty 'src' string.");
  }
  const trimmed = rawSrc.trim();
  if (
    trimmed.startsWith("#") ||
    trimmed.startsWith("//") ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)
  ) {
    throw new Error(`CRITICAL: Only relative local image paths are supported: ${rawSrc}`);
  }
  const stripped = trimmed.split(/[?#]/, 1)[0];
  let decoded = stripped;
  try {
    decoded = decodeURIComponent(stripped);
  } catch {
    decoded = stripped;
  }
  if (
    !decoded ||
    decoded.includes("\0") ||
    decoded.startsWith("/") ||
    decoded.startsWith("\\") ||
    path.isAbsolute(decoded)
  ) {
    throw new Error(`CRITICAL: Invalid relative local image path: ${rawSrc}`);
  }
  const ext = path.extname(decoded).toLowerCase();
  const mimeType = IMAGE_MIME_BY_EXT[ext];
  if (!mimeType) {
    throw new Error(
      `CRITICAL: Unsupported image file extension '${ext || "(none)"}' for '${rawSrc}'.`
    );
  }
  return { relativePath: decoded, mimeType };
}

/**
 * Resolves a validated directory from explicit `dirArg`, client MCP root, persisted state, or `defaultDir`,
 * strictly enforcing realpath containment inside authorized workspace roots.
 * @param {string | undefined} dirArg
 * @param {{ dataDir?: string | null, defaultDir?: string, clientRootDir?: string | null, clientRootDirs?: string[] }} ctx
 * @returns {string}
 */
export function resolveTargetDirectory(dirArg, ctx = {}) {
  const authorizedRoots = getAuthorizedWorkspaceRoots(ctx);
  const fallbackBase = authorizedRoots[0];

  if (typeof dirArg === "string" && dirArg.trim()) {
    const normalized = normalizePathOrUri(dirArg);
    const resolved = path.isAbsolute(normalized)
      ? normalizeResolvedPath(normalized)
      : normalizeResolvedPath(path.resolve(fallbackBase, normalized));
    const lexicallyAllowed = authorizedRoots.some(
      (root) => resolved === root || isPathInsideDir(root, resolved)
    );
    if (!lexicallyAllowed) {
      throw new Error(
        `CRITICAL: Refusing to access directory outside workspace directory: ${dirArg}`
      );
    }
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      throw new Error(`CRITICAL: Directory does not exist: ${resolved}`);
    }
    if (!authorizedRoots.some((root) => isRealDirEqualOrInsideRoot(root, resolved))) {
      throw new Error(
        `CRITICAL: Refusing to access directory outside workspace directory: ${dirArg}`
      );
    }
    return resolved;
  }

  if (
    typeof ctx.clientRootDir === "string" &&
    ctx.clientRootDir.trim() &&
    fs.existsSync(ctx.clientRootDir.trim()) &&
    fs.statSync(ctx.clientRootDir.trim()).isDirectory()
  ) {
    return normalizeResolvedPath(ctx.clientRootDir.trim());
  }

  const persisted = readPersistedState(ctx.dataDir);
  if (
    persisted.lastDir &&
    fs.existsSync(persisted.lastDir) &&
    fs.statSync(persisted.lastDir).isDirectory() &&
    authorizedRoots.some((root) => isRealDirEqualOrInsideRoot(root, persisted.lastDir))
  ) {
    return persisted.lastDir;
  }

  if (!fs.existsSync(fallbackBase) || !fs.statSync(fallbackBase).isDirectory()) {
    throw new Error(`CRITICAL: Default workspace directory does not exist: ${fallbackBase}`);
  }
  return fallbackBase;
}

/**
 * Resolves a target `.mdo` or `.opt.md` file path (absolute, `file://` URI, or relative to `dir`),
 * strictly enforcing realpath workspace containment across all path forms and validating extension + file existence.
 * @param {string} rawPath
 * @param {string | undefined} dirArg
 * @param {{ dataDir?: string | null, defaultDir?: string, clientRootDir?: string | null, clientRootDirs?: string[] }} ctx
 * @returns {{ dir: string, file: string, path: string, extension: ".mdo" | ".opt.md" }}
 */
export function resolveMdoFileTarget(rawPath, dirArg, ctx = {}) {
  const normalizedInput = normalizePathOrUri(rawPath);
  const authorizedRoots = getAuthorizedWorkspaceRoots(ctx);
  const hasExplicitDir = typeof dirArg === "string" && Boolean(dirArg.trim());
  const baseDir = resolveTargetDirectory(dirArg, ctx);

  let candidate;
  let effectiveDir = baseDir;

  if (path.isAbsolute(normalizedInput)) {
    candidate = normalizeResolvedPath(normalizedInput);
    if (hasExplicitDir) {
      if (!isPathInsideDir(baseDir, candidate)) {
        throw new Error(
          `CRITICAL: Refusing to access document outside workspace directory: ${rawPath}`
        );
      }
    } else {
      const matchedRoot = authorizedRoots.find((root) => isPathInsideDir(root, candidate));
      if (!matchedRoot) {
        throw new Error(
          `CRITICAL: Refusing to access document outside workspace directory: ${rawPath}`
        );
      }
      effectiveDir = matchedRoot;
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

  if (
    !isRealPathInsideDir(effectiveDir, candidate) ||
    !authorizedRoots.some((root) => isRealPathInsideDir(root, candidate))
  ) {
    throw new Error(
      `CRITICAL: Refusing to access document outside workspace directory: ${rawPath}`
    );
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

/**
 * Extracts an opaque Antigravity host file viewer descriptor (`antigravity-file://<uuid>/name.mdo`)
 * when present in `args` or `args.file`.
 * @param {unknown} args
 * @returns {{ name: string, resourceUri: string } | null}
 */
export function extractHostFileResourceArg(args) {
  if (!isPlainObject(args)) return null;
  const fileObj = isPlainObject(args.file) ? args.file : args;
  const rawResourceUri =
    typeof fileObj.resourceUri === "string" && fileObj.resourceUri.trim()
      ? fileObj.resourceUri.trim()
      : typeof fileObj.uri === "string" && /^antigravity-file:/i.test(fileObj.uri.trim())
        ? fileObj.uri.trim()
        : typeof args.resourceUri === "string" && args.resourceUri.trim()
          ? args.resourceUri.trim()
          : "";
  if (!rawResourceUri || !/^antigravity-file:/i.test(rawResourceUri)) {
    return null;
  }
  let name =
    typeof fileObj.name === "string" && fileObj.name.trim()
      ? fileObj.name.trim()
      : "";
  if (!name) {
    const slashIdx = rawResourceUri.lastIndexOf("/");
    name = slashIdx >= 0 ? rawResourceUri.slice(slashIdx + 1) : "document.mdo";
  }
  return { name, resourceUri: rawResourceUri };
}

/**
 * Extracts a filesystem or `file://` path argument across `path`, `uri`, `filePath`, and `file`.
 * Ignores `name` fields and `antigravity-file://` URIs so bare filenames are never mistaken for paths.
 * @param {unknown} args
 * @returns {string | undefined}
 */
function extractRequestedFileArg(args) {
  if (!isPlainObject(args)) return undefined;
  for (const key of ["path", "uri", "filePath", "fileUri", "file"]) {
    const val = args[key];
    if (typeof val === "string" && val.trim() && !/^antigravity-file:/i.test(val.trim())) {
      return val.trim();
    }
    if (isPlainObject(val)) {
      for (const nestedKey of FILE_PATH_KEYS) {
        const nestedVal = val[nestedKey];
        if (
          typeof nestedVal === "string" &&
          nestedVal.trim() &&
          !/^antigravity-file:/i.test(nestedVal.trim())
        ) {
          return nestedVal.trim();
        }
      }
    }
  }
  return undefined;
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
 * Handler for `view_mdo_file` (`file` entrypoint custom viewer/editor).
 * Antigravity invokes this tool with `{"file": {"name": "foo.mdo", "resourceUri": "antigravity-file://<uuid>/foo.mdo"}}`.
 * The iframe reads bytes directly from the host via `resources/read` and writes back via
 * `com.google.antigravity/resources/write`, without exposing raw filesystem paths to the server.
 * Also supports local `file://` or filesystem paths as a fallback.
 * @param {Record<string, unknown> | undefined} args
 * @param {{ dataDir?: string | null, defaultDir?: string, clientRootDir?: string | null }} [ctx={}]
 */
export function handleViewMdoFile(args = {}, ctx = {}) {
  const safeArgs = isPlainObject(args) ? args : {};
  const hostResource = extractHostFileResourceArg(safeArgs);
  if (hostResource) {
    assertSupportedMdoPath(hostResource.name);
    const extension = getMdoExtension(hostResource.name) || ".mdo";
    return {
      content: [
        {
          type: "text",
          text: `Opened '${hostResource.name}' in MDO Explorer.`,
        },
      ],
      structuredContent: {
        mode: "host_resource",
        file: hostResource.name,
        resourceUri: hostResource.resourceUri,
        extension,
        singleFileMode: true,
        hasDocuments: true,
      },
    };
  }

  const localRes = handleOpenMdo(safeArgs, ctx);
  if (isPlainObject(localRes.structuredContent)) {
    localRes.structuredContent.singleFileMode = true;
  }
  return localRes;
}

/**
 * Handler for `open_mdo` (model-callable tool to open a specific `.mdo` or `.opt.md` document).
 * Also supports `antigravity-file://` if passed, or falls back to the last-viewed / first workspace document.
 * @param {Record<string, unknown> | undefined} args
 * @param {{ dataDir?: string | null, defaultDir?: string, clientRootDir?: string | null }} [ctx={}]
 */
export function handleOpenMdo(args = {}, ctx = {}) {
  const safeArgs = isPlainObject(args) ? args : {};
  const hostResource = extractHostFileResourceArg(safeArgs);
  if (hostResource) {
    return handleViewMdoFile(safeArgs, ctx);
  }

  const requestedPath = extractRequestedFileArg(safeArgs);
  const requestedDir = extractRequestedDirArg(safeArgs);

  if (requestedPath) {
    const target = resolveMdoFileTarget(requestedPath, requestedDir, ctx);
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
      hasDocuments: true,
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
        hasDocuments: false,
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
    hasDocuments: true,
    ...summary,
  };
  return {
    content: [
      {
        type: "text",
        text: `Opened '${summary.title}' (${chosen.relPath}) from ${targetDir}.`,
      },
    ],
    structuredContent,
  };
}

/**
 * Handler for app-only `mdo_read_file` tool.
 * @param {Record<string, unknown> | undefined} args
 * @param {{ dataDir?: string | null, defaultDir?: string, clientRootDir?: string | null }} [ctx={}]
 */
export function handleReadFile(args = {}, ctx = {}) {
  const safeArgs = isPlainObject(args) ? args : {};
  const requestedPath = extractRequestedFileArg(safeArgs);
  if (!requestedPath) {
    throw new TypeError("CRITICAL: mdo_read_file requires a non-empty 'path' string.");
  }
  const requestedDir = extractRequestedDirArg(safeArgs);
  const target = resolveMdoFileTarget(requestedPath, requestedDir, ctx);
  const rawSource = fs.readFileSync(target.path, "utf8");
  const stat = fs.statSync(target.path);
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
    },
  };
}

/**
 * Handler for app-only `mdo_save_file` tool.
 * Validates containment, extension, and MDO AST schema before writing to disk.
 * @param {Record<string, unknown> | undefined} args
 * @param {{ dataDir?: string | null, defaultDir?: string, clientRootDir?: string | null }} [ctx={}]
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
  const requestedDir = extractRequestedDirArg(safeArgs);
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

/**
 * Collects candidate workspace directories for `host_resource` image lookup in priority order,
 * avoiding single-root / stale-persisted-dir blind spots.
 * @param {string | undefined} requestedDir
 * @param {{ dataDir?: string | null, defaultDir?: string, clientRootDir?: string | null, clientRootDirs?: string[] }} ctx
 * @returns {string[]}
 */
function resolveImageSearchWorkspaces(requestedDir, ctx = {}) {
  if (typeof requestedDir === "string" && requestedDir.trim()) {
    return [resolveTargetDirectory(requestedDir, ctx)];
  }
  const authorizedRoots = getAuthorizedWorkspaceRoots(ctx);
  /** @type {string[]} */
  const candidates = [];
  const pushAuthorizedDir = /** @param {unknown} dir */ (dir) => {
    if (typeof dir !== "string" || !dir.trim()) return;
    const normalized = normalizeResolvedPath(dir.trim());
    if (candidates.includes(normalized)) return;
    try {
      if (
        fs.existsSync(normalized) &&
        fs.statSync(normalized).isDirectory() &&
        authorizedRoots.some((root) => isRealDirEqualOrInsideRoot(root, normalized))
      ) {
        candidates.push(normalized);
      }
    } catch {
      // Ignore inaccessible candidate directory
    }
  };

  for (const root of authorizedRoots) {
    pushAuthorizedDir(root);
  }

  const persisted = readPersistedState(ctx.dataDir);
  pushAuthorizedDir(persisted.lastDir);

  if (candidates.length === 0) {
    return [resolveTargetDirectory(undefined, ctx)];
  }
  return candidates;
}

/**
 * Fallback recursive walk for `.mdo` / `.opt.md` files matching `docBase` inside `workspaceDir`,
 * including dot-directories and deeper nesting while still skipping `node_modules` and `.git`.
 * @param {string} workspaceDir
 * @param {string} docBase
 * @returns {Array<{ path: string, relPath: string, mtime: number }>}
 */
function findNestedMdoFilesByBasename(workspaceDir, docBase) {
  const MAX_DEPTH = 20;
  const SKIP_DIRS = new Set(["node_modules", ".git"]);
  /** @type {Array<{ path: string, relPath: string, mtime: number }>} */
  const matches = [];
  const realRoot = (() => {
    try {
      return normalizeResolvedPath(fs.realpathSync(workspaceDir));
    } catch {
      return workspaceDir;
    }
  })();

  /**
   * @param {string} dir
   * @param {number} depth
   */
  function walk(dir, depth) {
    if (depth > MAX_DEPTH) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        const subDir = path.join(dir, entry.name);
        if (entry.isSymbolicLink() && !isRealPathInsideDir(realRoot, subDir)) {
          continue;
        }
        walk(subDir, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      if (entry.name.toLowerCase() !== docBase) continue;
      const fullPath = path.join(dir, entry.name);
      try {
        const stat = fs.statSync(fullPath);
        matches.push({
          path: fullPath,
          relPath: path.relative(workspaceDir, fullPath).replace(/\\/g, "/"),
          mtime: stat.mtimeMs,
        });
      } catch {
        // Ignore unreadable file
      }
    }
  }

  walk(workspaceDir, 0);
  return matches.sort((a, b) => b.mtime - a.mtime || a.relPath.localeCompare(b.relPath));
}

/**
 * Resolves `relativePath` against a list of discovered MDO entries inside `workspaceDir`.
 * @param {Array<{ path: string, relPath: string }>} entries
 * @param {string} normDocFile
 * @param {string} docBase
 * @param {string} workspaceDir
 * @param {string} relativePath
 * @returns {{ resolvedPath: string, sawEscape: boolean }}
 */
function resolveImageFromDocEntries(entries, normDocFile, docBase, workspaceDir, relativePath) {
  const exactMatches = entries.filter((entry) => entry.relPath === normDocFile);
  const baseMatches = entries.filter(
    (entry) =>
      entry.relPath !== normDocFile &&
      path.posix.basename(entry.relPath).toLowerCase() === docBase
  );
  let sawEscape = false;
  for (const entry of [...exactMatches, ...baseMatches]) {
    const candidate = normalizeResolvedPath(path.resolve(path.dirname(entry.path), relativePath));
    if (!isPathInsideDir(workspaceDir, candidate)) {
      sawEscape = true;
      continue;
    }
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      if (!isRealPathInsideDir(workspaceDir, candidate)) {
        sawEscape = true;
        continue;
      }
      return { resolvedPath: candidate, sawEscape };
    }
  }
  return { resolvedPath: "", sawEscape };
}

/**
 * Handler for app-only `mdo_read_image` tool.
 * Resolves a relative local image path against the active `.mdo` / `.opt.md` document (or workspace
 * in `host_resource` mode), enforces workspace containment and image MIME allowlist, and returns a
 * `data:` URI compatible with the default MCP App CSP.
 * @param {Record<string, unknown> | undefined} args
 * @param {{ dataDir?: string | null, defaultDir?: string, clientRootDir?: string | null, clientRootDirs?: string[] }} [ctx={}]
 */
export function handleReadImage(args = {}, ctx = {}) {
  const safeArgs = isPlainObject(args) ? args : {};
  const rawSrc = typeof safeArgs.src === "string" ? safeArgs.src : "";
  const { relativePath, mimeType } = normalizeRelativeImageSrc(rawSrc);
  const requestedDir = extractRequestedDirArg(safeArgs);
  const rawDocPath =
    typeof safeArgs.docPath === "string" &&
    safeArgs.docPath.trim() &&
    !/^antigravity-file:/i.test(safeArgs.docPath.trim())
      ? safeArgs.docPath.trim()
      : "";
  const rawDocFile =
    typeof safeArgs.docFile === "string" && safeArgs.docFile.trim() ? safeArgs.docFile.trim() : "";

  let resolvedPath = "";

  if (rawDocPath) {
    const docTarget = resolveMdoFileTarget(rawDocPath, requestedDir, ctx);
    const candidate = normalizeResolvedPath(path.resolve(path.dirname(docTarget.path), relativePath));
    if (!isPathInsideDir(docTarget.dir, candidate)) {
      throw new Error(`CRITICAL: Refusing to access image outside workspace directory: ${rawSrc}`);
    }
    if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) {
      throw new Error(`CRITICAL: Image file does not exist: ${rawSrc}`);
    }
    if (!isRealPathInsideDir(docTarget.dir, candidate)) {
      throw new Error(`CRITICAL: Refusing to access image outside workspace directory: ${rawSrc}`);
    }
    resolvedPath = candidate;
  } else {
    const workspaceDirs = resolveImageSearchWorkspaces(requestedDir, ctx);
    let sawEscape = false;

    if (rawDocFile) {
      const normDocFile = rawDocFile.replace(/\\/g, "/");
      const docBase = path.posix.basename(normDocFile).toLowerCase();
      for (const workspaceDir of workspaceDirs) {
        const discovered = discoverMdoFiles(workspaceDir);
        const fastMatch = resolveImageFromDocEntries(
          discovered,
          normDocFile,
          docBase,
          workspaceDir,
          relativePath
        );
        if (fastMatch.sawEscape) sawEscape = true;
        if (fastMatch.resolvedPath) {
          resolvedPath = fastMatch.resolvedPath;
          break;
        }

        const nestedEntries = findNestedMdoFilesByBasename(workspaceDir, docBase);
        const nestedMatch = resolveImageFromDocEntries(
          nestedEntries,
          normDocFile,
          docBase,
          workspaceDir,
          relativePath
        );
        if (nestedMatch.sawEscape) sawEscape = true;
        if (nestedMatch.resolvedPath) {
          resolvedPath = nestedMatch.resolvedPath;
          break;
        }
      }
    }

    if (!resolvedPath) {
      for (const workspaceDir of workspaceDirs) {
        const candidate = normalizeResolvedPath(path.resolve(workspaceDir, relativePath));
        if (!isPathInsideDir(workspaceDir, candidate)) {
          sawEscape = true;
          continue;
        }
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          if (!isRealPathInsideDir(workspaceDir, candidate)) {
            sawEscape = true;
            continue;
          }
          resolvedPath = candidate;
          break;
        }
      }
      if (!resolvedPath && sawEscape) {
        throw new Error(`CRITICAL: Refusing to access image outside workspace directory: ${rawSrc}`);
      }
    }

    if (!resolvedPath) {
      throw new Error(`CRITICAL: Image file does not exist: ${rawSrc}`);
    }
  }

  const stat = fs.statSync(resolvedPath);
  if (stat.size > MAX_IMAGE_BYTES) {
    throw new Error(
      `CRITICAL: Image file exceeds maximum size (${MAX_IMAGE_BYTES} bytes): ${rawSrc}`
    );
  }

  const buf = fs.readFileSync(resolvedPath);
  const dataUri = `data:${mimeType};base64,${buf.toString("base64")}`;

  return {
    content: [
      {
        type: "text",
        text: `Read image ${rawSrc} (${mimeType}, ${buf.length} bytes).`,
      },
    ],
    structuredContent: {
      src: rawSrc,
      mimeType,
      bytes: buf.length,
      dataUri,
    },
  };
}

let cachedMcpAppHtml = null;
/** Serialized host theme the cached HTML was rendered with; a change (IDE theme switch) invalidates the cache. */
let cachedMcpAppThemeKey = null;

/**
 * Builds (or loads via `MDO_MCP_APP_HTML` override) the single-file HTML document for `ui://mdo/app.html`.
 * The rendered HTML is cached per resolved host theme, so switching the IDE theme while the MCP server
 * is running produces a freshly themed app on the next request.
 * @param {{ htmlOverridePath?: string, forceRebuild?: boolean, hostThemeOptions?: Record<string, unknown> }} [options={}]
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
  const hostTheme = resolveAntigravityHostTheme(options.hostThemeOptions ?? {});
  const themeKey = JSON.stringify(hostTheme);
  if (cachedMcpAppHtml !== null && cachedMcpAppThemeKey === themeKey && options.forceRebuild !== true) {
    return cachedMcpAppHtml;
  }
  cachedMcpAppHtml = renderInteractiveHtml(MCP_PLACEHOLDER_MDO, {
    mcpAppMode: true,
    hostTheme,
  });
  cachedMcpAppThemeKey = themeKey;
  return cachedMcpAppHtml;
}

/**
 * Queries MCP `roots/list` when advertised by the connected client so manual `aux_pane` / `global`
 * launches (`{}`) discover all active workspaces instead of `${PLUGIN_ROOT}`.
 * @param {McpServer} mcpServer
 * @returns {Promise<string[]>}
 */
async function resolveClientWorkspaceRoots(mcpServer) {
  /** @type {string[]} */
  const validRoots = [];
  try {
    const lowLevel = mcpServer.server;
    if (!lowLevel || typeof lowLevel.getClientCapabilities !== "function") {
      return validRoots;
    }
    const caps = lowLevel.getClientCapabilities();
    if (!caps || !caps.roots || typeof lowLevel.listRoots !== "function") {
      return validRoots;
    }
    const result = await Promise.race([
      lowLevel.listRoots(),
      new Promise((resolve) => setTimeout(() => resolve(null), 1500)),
    ]);
    const roots = result && Array.isArray(result.roots) ? result.roots : [];
    for (const root of roots) {
      if (root && typeof root.uri === "string" && /^file:/i.test(root.uri.trim())) {
        try {
          const fsPath = normalizeResolvedPath(fileURLToPath(root.uri.trim()));
          if (fs.existsSync(fsPath) && fs.statSync(fsPath).isDirectory() && !validRoots.includes(fsPath)) {
            validRoots.push(fsPath);
          }
        } catch {
          // Ignore malformed root URI and continue
        }
      }
    }
  } catch {
    // Ignore when client does not support roots/list
  }
  return validRoots;
}

/**
 * Wraps a tool handler so client roots are resolved and errors return MCP `isError: true` cleanly.
 * @param {McpServer} mcpServer
 * @param {{ dataDir: string | null, defaultDir: string }} baseContext
 * @param {(args: Record<string, unknown>, ctx: { dataDir: string | null, defaultDir: string, clientRootDir: string | null, clientRootDirs: string[] }) => Record<string, unknown>} fn
 */
function wrapToolHandler(mcpServer, baseContext, fn) {
  return async (args) => {
    try {
      const clientRootDirs = await resolveClientWorkspaceRoots(mcpServer);
      const clientRootDir = clientRootDirs[0] || null;
      return fn(args || {}, { ...baseContext, clientRootDir, clientRootDirs });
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
    version: "1.0.0",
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
      inputSchema: z
        .object({
          path: z
            .string()
            .optional()
            .describe("Path or file:// URI to a .mdo or .opt.md document."),
          dir: z
            .string()
            .optional()
            .describe("Directory to discover .mdo and .opt.md documents in."),
          uri: z.string().optional().describe("Alias for path."),
          filePath: z.string().optional().describe("Alias for path."),
          file: z
            .union([z.string(), z.record(z.string(), z.unknown())])
            .optional()
            .describe("Optional file path or file descriptor."),
        })
        .passthrough(),
      _meta: OPEN_MDO_TOOL_META,
    },
    wrapToolHandler(server, context, (args, ctx) => handleOpenMdo(args, ctx))
  );

  registerAppTool(
    server,
    "view_mdo_file",
    {
      title: "MDO File Viewer",
      description:
        "Host-invoked custom file viewer and editor for .mdo and .opt.md documents.",
      inputSchema: z
        .object({
          file: z
            .union([
              z.string(),
              z
                .object({
                  name: z.string().optional(),
                  resourceUri: z.string().optional(),
                })
                .passthrough(),
            ])
            .optional(),
          path: z.string().optional(),
          uri: z.string().optional(),
          resourceUri: z.string().optional(),
        })
        .passthrough(),
      _meta: VIEW_MDO_FILE_TOOL_META,
    },
    wrapToolHandler(server, context, (args, ctx) => handleViewMdoFile(args, ctx))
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
    wrapToolHandler(server, context, (args, ctx) => handleReadFile(args, ctx))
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
    wrapToolHandler(server, context, (args, ctx) => handleSaveFile(args, ctx))
  );

  registerAppTool(
    server,
    "mdo_read_image",
    {
      title: "Read relative local image",
      description:
        "Read a relative local image referenced by an .mdo or .opt.md document and return a data URI for inline webview rendering.",
      inputSchema: {
        src: z
          .string()
          .describe("Relative local image path from the document (e.g. './images/arch.png')."),
        docPath: z
          .string()
          .optional()
          .describe("Optional path to the active .mdo or .opt.md document."),
        docFile: z
          .string()
          .optional()
          .describe("Optional filename of the active document (for host_resource mode)."),
        dir: z.string().optional().describe("Optional workspace directory for relative paths."),
      },
      _meta: APP_ONLY_TOOL_META,
    },
    wrapToolHandler(server, context, (args, ctx) => handleReadImage(args, ctx))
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
