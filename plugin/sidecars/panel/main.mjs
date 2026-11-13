import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { renderInteractiveHtml } from "./src/html-renderer.mjs";

const IGNORED_DIRS = new Set(["node_modules", ".git", ".vscode", ".idea", "dist", "extension"]);

/**
 * Recursively finds `*.xspec.mdx` files in a workspace directory.
 * @param {string} workspaceRoot
 * @returns {Array<{ name: string, path: string, relPath: string, mtime: number, size: number }>}
 */
export function findWorkspaceXspecs(workspaceRoot) {
  if (!workspaceRoot || typeof workspaceRoot !== "string") {
    throw new TypeError("CRITICAL: workspaceRoot must be a non-empty string.");
  }
  if (!existsSync(workspaceRoot)) {
    throw new Error(`CRITICAL: Workspace directory does not exist: ${workspaceRoot}`);
  }

  /** @type {Array<{ name: string, path: string, relPath: string, mtime: number, size: number }>} */
  const results = [];

  /**
   * @param {string} dir
   * @param {number} depth
   */
  function walk(dir, depth = 0) {
    if (depth > 4 || !existsSync(dir)) return;
    try {
      const entries = readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        const fullPath = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (!IGNORED_DIRS.has(entry.name) && !entry.name.startsWith(".")) {
            walk(fullPath, depth + 1);
          }
        } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".xspec.mdx")) {
          try {
            const stat = statSync(fullPath);
            results.push({
              name: entry.name,
              path: fullPath,
              relPath: (relative(workspaceRoot, fullPath) || basename(fullPath)).replace(/\\/g, "/"),
              mtime: stat.mtimeMs,
              size: stat.size,
            });
          } catch {
            // Skip unreadable file entries
          }
        }
      }
    } catch {
      // Skip unreadable directories
    }
  }

  walk(workspaceRoot);
  return results.sort((a, b) => b.mtime - a.mtime);
}

/**
 * Resolves a requested relative `.xspec.mdx` path safely within `workspaceRoot`.
 * @param {string} workspaceRoot
 * @param {string | undefined} requestedRelPath
 * @returns {{ path: string, relPath: string } | null}
 */
export function resolveTargetXspec(workspaceRoot, requestedRelPath) {
  const all = findWorkspaceXspecs(workspaceRoot);
  if (all.length === 0) return null;
  if (typeof requestedRelPath === "string" && requestedRelPath.trim()) {
    const candidate = resolve(workspaceRoot, requestedRelPath.trim());
    const rootResolved = resolve(workspaceRoot);
    if (
      (candidate === rootResolved || candidate.startsWith(rootResolved + pathSep())) &&
      existsSync(candidate) &&
      statSync(candidate).isFile()
    ) {
      return {
        path: candidate,
        relPath: relative(rootResolved, candidate).replace(/\\/g, "/"),
      };
    }
  }
  return { path: all[0].path, relPath: all[0].relPath };
}

function pathSep() {
  return process.platform === "win32" ? "\\" : "/";
}

const isSidecar = Boolean(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT);
if (isSidecar) {
  const { Response, SidecarApp } = await import("sidecar_sdk");
  const app = new SidecarApp();

  const getWorkspace = (data) => {
    if (data?.workspaceUri) {
      try {
        const raw = String(data.workspaceUri).trim();
        const parsed = raw.startsWith("file:") ? fileURLToPath(raw) : raw;
        if (existsSync(parsed)) return parsed;
      } catch {
        // Fallback to cwd
      }
    }
    return process.cwd();
  };

  const renderSpecPage = (data) => {
    const ws = getWorkspace(data);
    const files = findWorkspaceXspecs(ws);
    const target = resolveTargetXspec(ws, data?.file);
    if (!target) {
      return new Response(
        `<!DOCTYPE html><html><head><meta charset="UTF-8" /><script src="/preload.js"></script></head><body style="font-family:system-ui;padding:24px;background:#0d1117;color:#e6edf3;">
          <h3 style="margin-top:0;">No .xspec.mdx files found</h3>
          <p style="color:#8b949e;">Workspace: <code>${ws}</code></p>
          <p style="color:#8b949e;">Create a <code>*.xspec.mdx</code> specification in your workspace to explore it here.</p>
        </body></html>`,
        { contentType: "text/html; charset=utf-8", headers: { "Cache-Control": "no-cache, no-store" } }
      );
    }

    const rawSource = readFileSync(target.path, "utf8");
    const html = renderInteractiveHtml(rawSource, {
      sidecarMode: true,
      activeFile: target.relPath,
      sidecarFiles: files.map((f) => f.relPath),
    });
    return new Response(html, {
      contentType: "text/html; charset=utf-8",
      headers: { "Cache-Control": "no-cache, no-store" },
    });
  };

  app.page("/", (data) => {
    if (data?.workspaceUri) {
      return renderSpecPage(data);
    }
    return new Response(
      `<!DOCTYPE html><html><head><meta charset="UTF-8" /><script src="/preload.js"></script></head><body style="font-family:system-ui;padding:24px;background:#0d1117;color:#e6edf3;">
        <div id="status" style="color:#8b949e;font-size:13px;">Loading workspace specifications…</div>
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
              const res = await fetchFn("/api/render?" + params.toString());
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
                '<h3 style="margin-top:0;color:#e6edf3;">Waiting for workspace…</h3><p style="color:#8b949e;">Open a folder containing <code>*.xspec.mdx</code> files to explore them here.</p>';
            }
          })();
        </script>
      </body></html>`,
      { contentType: "text/html; charset=utf-8", headers: { "Cache-Control": "no-cache, no-store" } }
    );
  });

  app.api("/api/render", (data) => renderSpecPage(data), "GET");

  app.api("/api/list", (data) => {
    const ws = getWorkspace(data);
    return { workspace: ws, files: findWorkspaceXspecs(ws) };
  }, "GET");

  app.api("/api/save", (data) => {
    const ws = getWorkspace(data);
    const target = resolveTargetXspec(ws, data?.file);
    if (!target || typeof data?.content !== "string") {
      return new Response(JSON.stringify({ error: "Invalid file or content" }), {
        contentType: "application/json",
        status: 400,
      });
    }
    writeFileSync(target.path, data.content, "utf8");
    return { ok: true, file: target.relPath };
  }, "POST");

  app.run();
}
