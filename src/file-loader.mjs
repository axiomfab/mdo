/**
 * Standard file extension matching, loading, and workspace discovery for `.mdo` (primary)
 * and `.opt.md` (Markdown-compatible compound alias) documents.
 */

import fs from "node:fs";
import path from "node:path";

/** @type {".mdo"} */
export const PRIMARY_EXTENSION = ".mdo";

/** @type {".opt.md"} */
export const ALIAS_EXTENSION = ".opt.md";

/** @type {readonly [".mdo", ".opt.md"]} */
export const SUPPORTED_EXTENSIONS = Object.freeze([PRIMARY_EXTENSION, ALIAS_EXTENSION]);

const IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  ".solony",
  ".vscode",
  ".idea",
  "dist",
  "extension",
]);

const RECOVERABLE_FS_ERRORS = new Set(["ENOENT", "EACCES", "EPERM", "ENOTDIR"]);

/**
 * Checks whether a value is a non-null plain object.
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Returns the canonical supported extension (`.mdo` or `.opt.md`) for a file path, or `null` if unsupported.
 * Checks `.opt.md` before `.mdo` and rejects plain `.md` files or stemless dotfiles.
 * @param {string} filePath
 * @returns {".mdo" | ".opt.md" | null}
 */
export function getMdoExtension(filePath) {
  if (typeof filePath !== "string" || !filePath.trim()) {
    throw new TypeError("CRITICAL: filePath must be a non-empty string.");
  }
  const base = path.basename(filePath.trim()).toLowerCase();
  if (base.endsWith(ALIAS_EXTENSION) && base.length > ALIAS_EXTENSION.length) {
    return ALIAS_EXTENSION;
  }
  if (base.endsWith(PRIMARY_EXTENSION) && base.length > PRIMARY_EXTENSION.length) {
    return PRIMARY_EXTENSION;
  }
  return null;
}

/**
 * Returns `true` if `filePath` has a supported document extension (`.mdo` or `.opt.md`).
 * @param {string} filePath
 * @returns {boolean}
 */
export function isSupportedMdoPath(filePath) {
  return getMdoExtension(filePath) !== null;
}

/**
 * Validates that `filePath` ends with `.mdo` or `.opt.md` and returns the matched extension.
 * @param {string} filePath
 * @returns {".mdo" | ".opt.md"}
 */
export function assertSupportedMdoPath(filePath) {
  const ext = getMdoExtension(filePath);
  if (!ext) {
    throw new Error(
      `CRITICAL: Unsupported document file extension for '${filePath}' (expected .mdo or .opt.md).`
    );
  }
  return ext;
}

/**
 * Validates extension, existence, and file type, then reads a `.mdo` or `.opt.md` document.
 * @param {string} filePath
 * @returns {{ path: string, extension: ".mdo" | ".opt.md", rawSource: string }}
 */
export function loadMdoFile(filePath) {
  const extension = assertSupportedMdoPath(filePath);
  const resolvedPath = path.resolve(filePath.trim());
  if (!fs.existsSync(resolvedPath)) {
    throw new Error(`CRITICAL: Input document file does not exist: ${resolvedPath}`);
  }
  if (!fs.statSync(resolvedPath).isFile()) {
    throw new Error(
      `CRITICAL: Expected a document file but found non-file path: ${resolvedPath}`
    );
  }
  const rawSource = fs.readFileSync(resolvedPath, "utf8");
  return { path: resolvedPath, extension, rawSource };
}

/**
 * Recursively discovers `.mdo` and `.opt.md` documents under `workspaceRoot`.
 * @param {string} workspaceRoot
 * @param {{ maxDepth?: number }} [options={}]
 * @returns {Array<{ name: string, path: string, relPath: string, extension: ".mdo" | ".opt.md", mtime: number, size: number }>}
 */
export function discoverMdoFiles(workspaceRoot, options = {}) {
  if (typeof workspaceRoot !== "string" || !workspaceRoot.trim()) {
    throw new TypeError("CRITICAL: workspaceRoot must be a non-empty string.");
  }
  if (!isPlainObject(options)) {
    throw new TypeError("CRITICAL: options must be a non-null plain object.");
  }

  let maxDepth = 4;
  if (options.maxDepth !== undefined) {
    if (
      typeof options.maxDepth !== "number" ||
      !Number.isInteger(options.maxDepth) ||
      options.maxDepth < 0
    ) {
      throw new TypeError("CRITICAL: options.maxDepth must be a non-negative integer.");
    }
    maxDepth = options.maxDepth;
  }

  const resolvedRoot = path.resolve(workspaceRoot.trim());
  if (!fs.existsSync(resolvedRoot) || !fs.statSync(resolvedRoot).isDirectory()) {
    throw new Error(`CRITICAL: Workspace directory does not exist: ${resolvedRoot}`);
  }

  /** @type {Array<{ name: string, path: string, relPath: string, extension: ".mdo" | ".opt.md", mtime: number, size: number }>} */
  const results = [];

  /**
   * @param {string} dir
   * @param {number} depth
   */
  function walk(dir, depth) {
    if (depth > maxDepth) {
      return;
    }
    /** @type {fs.Dirent[]} */
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      if (err && typeof err === "object" && RECOVERABLE_FS_ERRORS.has(err.code)) {
        return;
      }
      throw err;
    }

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name) && !entry.name.startsWith(".")) {
          walk(fullPath, depth + 1);
        }
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }
      const extension = getMdoExtension(entry.name);
      if (!extension) {
        continue;
      }
      try {
        const stat = fs.statSync(fullPath);
        results.push({
          name: entry.name,
          path: fullPath,
          relPath: (path.relative(resolvedRoot, fullPath) || path.basename(fullPath)).replace(
            /\\/g,
            "/"
          ),
          extension,
          mtime: stat.mtimeMs,
          size: stat.size,
        });
      } catch (err) {
        if (err && typeof err === "object" && RECOVERABLE_FS_ERRORS.has(err.code)) {
          continue;
        }
        throw err;
      }
    }
  }

  walk(resolvedRoot, 0);
  return results.sort((a, b) => b.mtime - a.mtime || a.relPath.localeCompare(b.relPath));
}

/**
 * Resolves a requested relative `.mdo` / `.opt.md` path safely inside `workspaceRoot`,
 * falling back to the most recently modified workspace document if omitted or invalid.
 * @param {string} workspaceRoot
 * @param {string | undefined} requestedRelPath
 * @returns {{ path: string, relPath: string, extension: ".mdo" | ".opt.md" } | null}
 */
export function resolveWorkspaceMdo(workspaceRoot, requestedRelPath) {
  if (requestedRelPath !== undefined && typeof requestedRelPath !== "string") {
    throw new TypeError("CRITICAL: requestedRelPath must be a string when provided.");
  }

  const all = discoverMdoFiles(workspaceRoot);
  if (all.length === 0) {
    return null;
  }

  if (typeof requestedRelPath === "string" && requestedRelPath.trim()) {
    const rootResolved = path.resolve(workspaceRoot.trim());
    const candidate = path.resolve(rootResolved, requestedRelPath.trim());
    const rel = path.relative(rootResolved, candidate);
    const isInsideWorkspace = rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);

    if (
      isInsideWorkspace &&
      fs.existsSync(candidate) &&
      fs.statSync(candidate).isFile()
    ) {
      const extension = getMdoExtension(candidate);
      if (extension) {
        return {
          path: candidate,
          relPath: rel.replace(/\\/g, "/"),
          extension,
        };
      }
    }
  }

  return {
    path: all[0].path,
    relPath: all[0].relPath,
    extension: all[0].extension,
  };
}
