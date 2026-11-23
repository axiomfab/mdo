import { existsSync, readFileSync, statSync, watchFile, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseMdoAst } from "./src/compiler.mjs";
import {
  assertSupportedMdoPath,
  discoverMdoFiles,
  resolveWorkspaceMdo,
} from "./src/file-loader.mjs";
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
    const rawCandidate =
      typeof data.workspacePath === "string" && data.workspacePath.trim()
        ? data.workspacePath.trim()
        : typeof data.workspaceUri === "string" && data.workspaceUri.trim()
          ? data.workspaceUri.trim()
          : "";
    if (rawCandidate) {
      try {
        const fsCandidate = rawCandidate.startsWith("file:")
          ? fileURLToPath(rawCandidate)
          : path.resolve(rawCandidate);
        if (existsSync(fsCandidate) && statSync(fsCandidate).isDirectory()) {
          return path.resolve(fsCandidate);
        }
      } catch {
        // Malformed file:// URI falls back safely to resolvedFallback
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
    const payload = readWorkspaceDocumentPayload(ws, typeof data?.file === "string" ? data.file : undefined);
    if (!payload) {
      return new Response(
        `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8" /><script src="/preload.js"></script></head><body style="font-family:system-ui,sans-serif;padding:24px;background:#0d1117;color:#e6edf3;">
          <h3 style="margin-top:0;">No .mdo or .opt.md documents found</h3>
          <p style="color:#8b949e;">Workspace: <code>${escapeHtml(ws)}</code></p>
          <p style="color:#8b949e;">Create a <code>*.mdo</code> or <code>*.opt.md</code> document in your workspace to explore its interactive dropdowns here.</p>
        </body></html>`,
        { contentType: "text/html; charset=utf-8", headers: NO_CACHE_HEADERS }
      );
    }

    const html = renderInteractiveHtml(payload.rawSource, {
      sidecarMode: true,
      activeFile: payload.file,
      sidecarFiles: payload.files,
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
    return new Response(
      `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8" /><script src="/preload.js"></script></head><body style="font-family:system-ui,sans-serif;padding:24px;background:#0d1117;color:#e6edf3;">
        <div id="status" style="color:#8b949e;font-size:13px;">Loading workspace .mdo / .opt.md documents…</div>
        <script>
          (async () => {
            let loaded = false;
            async function loadWithUri(wsUri) {
              if (loaded) return;
              loaded = true;
              const params = new URLSearchParams(window.location.search);
              if (wsUri) params.set("workspaceUri", wsUri);
              const fetchFn = window.sidecar && typeof window.sidecar.fetch === "function"
                ? window.sidecar.fetch.bind(window.sidecar)
                : fetch;
              const res = await fetchFn("/api/render?" + params.toString(), { cache: "no-store" });
              const html = await res.text();
              document.open();
              document.write(html);
              document.close();
            }

            if (window.sidecar && typeof window.sidecar.onWorkspaceChange === "function") {
              window.sidecar.onWorkspaceChange((uris) => {
                if (uris && uris.length > 0) loadWithUri(uris[0]);
              });
            }

            let wsUri = null;
            if (window.sidecar && typeof window.sidecar.getWorkspaceUris === "function") {
              try {
                const uris = await Promise.race([
                  window.sidecar.getWorkspaceUris(),
                  new Promise((r) => setTimeout(() => r(null), 2500))
                ]);
                if (uris && uris.length > 0) wsUri = uris[0];
              } catch {}
            }

            if (wsUri) {
              await loadWithUri(wsUri);
            } else {
              document.getElementById("status").innerHTML =
                '<h3 style="margin-top:0;color:#e6edf3;">Waiting for workspace…</h3><p style="color:#8b949e;">Open a workspace containing <code>*.mdo</code> or <code>*.opt.md</code> files to explore them here.</p>';
            }
          })();
        </script>
      </body></html>`,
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
    const ws = resolveSidecarWorkspace(data);
    const requestedFile =
      typeof data?.file === "string" && data.file.trim() ? data.file.trim() : undefined;
    const payload = readWorkspaceDocumentPayload(ws, requestedFile);
    if (!payload) {
      return jsonResponse({ error: "No .mdo or .opt.md document found." }, 404);
    }
    if (requestedFile) {
      const normalizedRequested = path
        .relative(ws, path.resolve(ws, requestedFile))
        .replace(/\\/g, "/");
      if (payload.file !== normalizedRequested) {
        return jsonResponse(
          { error: `Requested document not found in workspace: ${requestedFile}` },
          404
        );
      }
    }
    return jsonResponse(payload);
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
