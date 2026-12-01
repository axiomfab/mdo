import { existsSync, readFileSync, statSync, watchFile, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseMdoAst } from "./src/compiler.mjs";
import {
  assertSupportedMdoPath,
  discoverMdoFiles,
  resolveWorkspaceMdo,
} from "./src/file-loader.mjs";
import {
  resolveAntigravityHostTheme,
  renderSidecarStateHtml,
} from "./src/host-theme.mjs";
import { renderInteractiveHtml } from "./src/html-renderer.mjs";

/**
 * Checks whether a value is a non-null plain object.
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Escapes HTML special characters for fallback status pages.
 * @param {string} text
 * @returns {string}
 */
function escapeHtml(text) {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Resolves the active workspace directory from an incoming sidecar request payload (`workspaceUri`
 * or `workspacePath`), falling back to a validated directory path.
 * @param {unknown} data
 * @param {string} [fallbackDir=process.cwd()]
 * @returns {string}
 */
export function resolveSidecarWorkspace(data, fallbackDir = process.cwd()) {
  if (typeof fallbackDir !== "string" || !fallbackDir.trim()) {
    throw new TypeError("CRITICAL: fallbackDir must be a non-empty string.");
  }
  const resolvedFallback = path.resolve(fallbackDir.trim());
  if (!existsSync(resolvedFallback) || !statSync(resolvedFallback).isDirectory()) {
    throw new Error(`CRITICAL: Fallback workspace directory does not exist: ${resolvedFallback}`);
  }

  if (isPlainObject(data)) {
    const candidates = [data.workspacePath, data.workspaceUri].filter(
      (value) => typeof value === "string" && value.trim()
    );
    for (const rawCandidate of candidates) {
      const trimmed = rawCandidate.trim();
      try {
        const fsCandidate = /^file:/i.test(trimmed)
          ? fileURLToPath(trimmed)
          : path.resolve(trimmed);
        if (existsSync(fsCandidate) && statSync(fsCandidate).isDirectory()) {
          const resolved = path.resolve(fsCandidate);
          return process.platform === "win32"
            ? resolved.replace(/^([a-z]):\\/, (_, d) => `${d.toUpperCase()}:\\`)
            : resolved;
        }
      } catch {
        // Malformed file:// URI falls through to next candidate or resolvedFallback
      }
    }
  }

  return resolvedFallback;
}

/**
 * Lists all `.mdo` and `.opt.md` documents inside `workspaceRoot`.
 * @param {string} workspaceRoot
 * @returns {{
 *   workspace: string,
 *   files: Array<{ name: string, path: string, relPath: string, extension: ".mdo" | ".opt.md", mtime: number, size: number }>
 * }}
 */
export function listWorkspaceDocuments(workspaceRoot) {
  const files = discoverMdoFiles(workspaceRoot);
  return {
    workspace: path.resolve(workspaceRoot.trim()),
    files,
  };
}

/**
 * Reads the resolved target `.mdo` or `.opt.md` document payload and full workspace file list.
 * @param {string} workspaceRoot
 * @param {string | undefined} requestedRelPath
 * @returns {{
 *   workspace: string,
 *   file: string,
 *   path: string,
 *   extension: ".mdo" | ".opt.md",
 *   mtime: number,
 *   rawSource: string,
 *   files: string[]
 * } | null}
 */
export function readWorkspaceDocumentPayload(workspaceRoot, requestedRelPath) {
  const { workspace, files } = listWorkspaceDocuments(workspaceRoot);
  if (files.length === 0) {
    return null;
  }
  const target = resolveWorkspaceMdo(workspace, requestedRelPath);
  if (!target) {
    return null;
  }
  const rawSource = readFileSync(target.path, "utf8");
  const stat = statSync(target.path);
  return {
    workspace,
    file: target.relPath,
    path: target.path,
    extension: target.extension,
    mtime: stat.mtimeMs,
    rawSource,
    files: files.map((entry) => entry.relPath),
  };
}

/**
 * Resolves a sidecar `/api/doc` request payload and HTTP status code for a workspace and optional file.
 * @param {unknown} data
 * @param {string} [fallbackDir=process.cwd()]
 * @returns {{ status: number, body: Record<string, unknown> }}
 */
export function resolveSidecarDocResponse(data, fallbackDir = process.cwd()) {
  const ws = resolveSidecarWorkspace(data, fallbackDir);
  const requestedFile =
    isPlainObject(data) && typeof data.file === "string" && data.file.trim()
      ? data.file.trim()
      : undefined;
  const payload = readWorkspaceDocumentPayload(ws, requestedFile);
  if (!payload) {
    return { status: 404, body: { error: "No .mdo or .opt.md document found." } };
  }
  if (requestedFile) {
    const normalizedRequested = path
      .relative(ws, path.resolve(ws, requestedFile))
      .replace(/\\/g, "/");
    if (payload.file !== normalizedRequested) {
      return {
        status: 404,
        body: { error: `Requested document not found in workspace: ${requestedFile}` },
      };
    }
  }
  return { status: 200, body: payload };
}

/**
 * Validates path containment, `.mdo`/`.opt.md` extension, and `unified`/`remark` MDO AST schema
 * before persisting updated document text to disk.
 * @param {string} workspaceRoot
 * @param {string} requestedRelPath
 * @param {string} content
 * @returns {{ ok: true, file: string, path: string, mtime: number }}
 */
export function saveWorkspaceDocumentPayload(workspaceRoot, requestedRelPath, content) {
  if (typeof workspaceRoot !== "string" || !workspaceRoot.trim()) {
    throw new TypeError("CRITICAL: workspaceRoot must be a non-empty string.");
  }
  if (typeof requestedRelPath !== "string" || !requestedRelPath.trim()) {
    throw new TypeError("CRITICAL: requestedRelPath must be a non-empty string.");
  }
  if (typeof content !== "string" || !content.trim()) {
    throw new TypeError("CRITICAL: content must be a non-empty document string.");
  }

  const rootResolved = path.resolve(workspaceRoot.trim());
  if (!existsSync(rootResolved) || !statSync(rootResolved).isDirectory()) {
    throw new Error(`CRITICAL: Workspace directory does not exist: ${rootResolved}`);
  }

  const candidate = path.resolve(rootResolved, requestedRelPath.trim());
  const rel = path.relative(rootResolved, candidate);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(
      `CRITICAL: Refusing to write document outside workspace root: ${requestedRelPath}`
    );
  }
  assertSupportedMdoPath(candidate);
  if (!existsSync(candidate) || !statSync(candidate).isFile()) {
    throw new Error(`CRITICAL: Target document file does not exist: ${candidate}`);
  }

  parseMdoAst(content);
  writeFileSync(candidate, content, "utf8");
  const stat = statSync(candidate);

  return {
    ok: true,
    file: rel.replace(/\\/g, "/"),
    path: candidate,
    mtime: stat.mtimeMs,
  };
}

const NO_CACHE_HEADERS = {
  "Cache-Control": "no-cache, no-store, must-revalidate",
  Pragma: "no-cache",
  Expires: "0",
};

const isSidecar = Boolean(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT);
if (isSidecar) {
  const selfPath = fileURLToPath(import.meta.url);
  const initialSelfMtime = existsSync(selfPath) ? statSync(selfPath).mtimeMs : 0;
  const selfWatcher = watchFile(selfPath, { interval: 2000 }, (curr) => {
    if (curr.mtimeMs > 0 && initialSelfMtime > 0 && curr.mtimeMs !== initialSelfMtime) {
      process.exit(0);
    }
  });
  if (selfWatcher && typeof selfWatcher.unref === "function") {
    selfWatcher.unref();
  }

  const { Response, SidecarApp } = await import("sidecar_sdk");
  const app = new SidecarApp();

  const renderDocPage = (data) => {
    const ws = resolveSidecarWorkspace(data);
    const hostTheme = resolveAntigravityHostTheme();
    const payload = readWorkspaceDocumentPayload(ws, typeof data?.file === "string" ? data.file : undefined);
    if (!payload) {
      return new Response(
        renderSidecarStateHtml({
          kind: "empty",
          workspacePath: ws,
          hostTheme,
        }),
        { contentType: "text/html; charset=utf-8", headers: NO_CACHE_HEADERS }
      );
    }

    const html = renderInteractiveHtml(payload.rawSource, {
      sidecarMode: true,
      activeFile: payload.file,
      sidecarFiles: payload.files,
      sidecarWorkspace: payload.workspace,
      hostTheme,
    });
    return new Response(html, {
      contentType: "text/html; charset=utf-8",
      headers: NO_CACHE_HEADERS,
    });
  };

  app.page("/", (data) => {
    if (data?.workspaceUri || data?.workspacePath) {
      return renderDocPage(data);
    }
    const hostTheme = resolveAntigravityHostTheme();
    return new Response(
      renderSidecarStateHtml({
        kind: "loading",
        hostTheme,
        includeBootstrapScript: true,
      }),
      { contentType: "text/html; charset=utf-8", headers: NO_CACHE_HEADERS }
    );
  });

  app.api("/api/render", (data) => renderDocPage(data), "GET");

  const jsonResponse = (body, status = 200) =>
    new Response(JSON.stringify(body), {
      contentType: "application/json",
      status,
      headers: NO_CACHE_HEADERS,
    });

  app.api("/api/list", (data) => {
    const ws = resolveSidecarWorkspace(data);
    return jsonResponse(listWorkspaceDocuments(ws));
  }, "GET");

  app.api("/api/doc", (data) => {
    const { status, body } = resolveSidecarDocResponse(data);
    return jsonResponse(body, status);
  }, "GET");

  app.api("/api/poll", (data) => {
    const ws = resolveSidecarWorkspace(data);
    const payload = readWorkspaceDocumentPayload(ws, typeof data?.file === "string" ? data.file : undefined);
    if (!payload) {
      return jsonResponse({ files: [] });
    }
    return jsonResponse(payload);
  }, "GET");

  app.api("/api/save", (data) => {
    try {
      const ws = resolveSidecarWorkspace(data);
      return jsonResponse(
        saveWorkspaceDocumentPayload(
          ws,
          typeof data?.file === "string" ? data.file : "",
          typeof data?.content === "string" ? data.content : ""
        )
      );
    } catch (err) {
      return jsonResponse(
        { error: err instanceof Error ? err.message : String(err) },
        400
      );
    }
  }, "POST");

  app.run();
}
