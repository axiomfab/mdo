import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

/**
 * Checks whether a value is a non-null plain object.
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Resolves the Git `hooks/` directory for both standard repositories (`.git/` directory)
 * and linked Git worktrees (`.git` file pointing to `gitdir:` with `commondir`).
 * @param {string} repoDir
 * @param {{ hooksDir?: string }} [options={}]
 * @returns {string}
 */
export function resolveGitHooksDir(repoDir, options = {}) {
  if (typeof repoDir !== "string" || !repoDir.trim()) {
    throw new TypeError("CRITICAL: repoDir must be a non-empty string.");
  }
  if (!isPlainObject(options)) {
    throw new TypeError("CRITICAL: resolveGitHooksDir options must be a plain object.");
  }
  for (const key of Object.keys(options)) {
    if (key !== "hooksDir") {
      throw new TypeError(`CRITICAL: Unknown option '${key}' in resolveGitHooksDir.`);
    }
  }
  if (options.hooksDir !== undefined) {
    if (typeof options.hooksDir !== "string" || !options.hooksDir.trim()) {
      throw new TypeError("CRITICAL: options.hooksDir must be a non-empty string when provided.");
    }
    return path.resolve(options.hooksDir.trim());
  }

  const resolvedRepoDir = path.resolve(repoDir.trim());
  if (!fs.existsSync(resolvedRepoDir) || !fs.statSync(resolvedRepoDir).isDirectory()) {
    throw new Error(`CRITICAL: Repository directory does not exist: ${resolvedRepoDir}`);
  }

  const dotGitPath = path.join(resolvedRepoDir, ".git");
  if (!fs.existsSync(dotGitPath)) {
    throw new Error(`CRITICAL: No .git directory or worktree gitfile found at ${resolvedRepoDir}`);
  }

  const stat = fs.statSync(dotGitPath);
  if (stat.isDirectory()) {
    return path.join(dotGitPath, "hooks");
  }

  if (stat.isFile()) {
    const content = fs.readFileSync(dotGitPath, "utf8");
    const match = /^gitdir:\s*(.+)$/m.exec(content);
    if (!match || !match[1].trim()) {
      throw new Error(`CRITICAL: Malformed .git worktree gitfile at ${dotGitPath}`);
    }
    const rawGitDir = match[1].trim();
    const resolvedGitDir = path.isAbsolute(rawGitDir)
      ? rawGitDir
      : path.resolve(resolvedRepoDir, rawGitDir);

    const commonDirFile = path.join(resolvedGitDir, "commondir");
    if (fs.existsSync(commonDirFile) && fs.statSync(commonDirFile).isFile()) {
      const rawCommonDir = fs.readFileSync(commonDirFile, "utf8").trim();
      if (!rawCommonDir) {
        throw new Error(`CRITICAL: Empty commondir file at ${commonDirFile}`);
      }
      const resolvedCommonDir = path.isAbsolute(rawCommonDir)
        ? rawCommonDir
        : path.resolve(resolvedGitDir, rawCommonDir);
      return path.join(resolvedCommonDir, "hooks");
    }

    return path.join(resolvedGitDir, "hooks");
  }

  throw new Error(`CRITICAL: Unsupported .git entry type at ${dotGitPath}`);
}

/**
 * Builds the shared shell snippet that ensures `node_modules` exists and runs
 * `scripts/install-all.mjs --from-hook`.
 * @param {string} reasonMessage
 * @returns {string[]}
 */
function buildHookInstallBody(reasonMessage) {
  return [
    `  echo "${reasonMessage}"`,
    '  if [ ! -d "node_modules" ]; then',
    "    npm ci --no-audit --no-fund",
    "  fi",
    "  node scripts/install-all.mjs --from-hook",
  ];
}

/**
 * Generates a POSIX branch-guarded hook script (`post-commit` or `post-merge`)
 * that updates the Antigravity plugin and IDE Custom Editor when `HEAD` is `main`.
 * @param {string} reasonMessage
 * @returns {string}
 */
function buildMainBranchHookScript(reasonMessage) {
  return [
    "#!/bin/sh",
    "BRANCH=$(git rev-parse --abbrev-ref HEAD)",
    'if [ "$BRANCH" = "main" ]; then',
    ...buildHookInstallBody(reasonMessage),
    "fi",
    "",
  ].join("\n");
}

/**
 * Generates the POSIX `post-commit` hook script that updates both the Antigravity plugin
 * and the VS Code / Antigravity IDE Custom Editor on commits to `main`.
 * @returns {string}
 */
export function buildPostCommitHookScript() {
  return buildMainBranchHookScript(
    "[mdo] Updating Antigravity plugin and VS Code Custom Editor after commit to main..."
  );
}

/**
 * Generates the POSIX `post-merge` hook script that updates both the Antigravity plugin
 * and the VS Code / Antigravity IDE Custom Editor after merges/pulls onto `main`.
 * @returns {string}
 */
export function buildPostMergeHookScript() {
  return buildMainBranchHookScript(
    "[mdo] Updating Antigravity plugin and VS Code Custom Editor after merge to main..."
  );
}

/**
 * Generates the POSIX `pre-push` hook script that updates both the Antigravity plugin
 * and the VS Code / Antigravity IDE Custom Editor when pushing `refs/heads/main`.
 * @returns {string}
 */
export function buildPrePushHookScript() {
  return [
    "#!/bin/sh",
    'ZERO_SHA="0000000000000000000000000000000000000000"',
    "PUSHING_MAIN=0",
    "while read -r local_ref local_sha remote_ref remote_sha; do",
    '  if [ "$remote_ref" = "refs/heads/main" ] && [ "$local_sha" != "$ZERO_SHA" ]; then',
    "    PUSHING_MAIN=1",
    "  fi",
    "done",
    'if [ "$PUSHING_MAIN" -eq 1 ]; then',
    ...buildHookInstallBody(
      "[mdo] Updating Antigravity plugin and VS Code Custom Editor before pushing to main..."
    ),
    "fi",
    "",
  ].join("\n");
}

/**
 * Writes the executable `post-commit`, `post-merge`, and `pre-push` hooks into the
 * resolved Git hooks directory.
 * @param {{ repoDir?: string, hooksDir?: string }} [options={}]
 * @returns {{ hookPath: string, hookPaths: string[], hooksDir: string }}
 */
export function installGitHooks(options = {}) {
  if (!isPlainObject(options)) {
    throw new TypeError("CRITICAL: installGitHooks options must be a plain object.");
  }
  for (const key of Object.keys(options)) {
    if (key !== "repoDir" && key !== "hooksDir") {
      throw new TypeError(`CRITICAL: Unknown option '${key}' in installGitHooks.`);
    }
  }

  const repoDir = options.repoDir !== undefined ? options.repoDir : ROOT_DIR;
  const hooksDir = resolveGitHooksDir(
    repoDir,
    options.hooksDir !== undefined ? { hooksDir: options.hooksDir } : {}
  );

  const hooks = [
    ["post-commit", buildPostCommitHookScript()],
    ["post-merge", buildPostMergeHookScript()],
    ["pre-push", buildPrePushHookScript()],
  ];

  fs.mkdirSync(hooksDir, { recursive: true });
  const hookPaths = hooks.map(([name, script]) => {
    const targetPath = path.join(hooksDir, name);
    fs.writeFileSync(targetPath, script, { encoding: "utf8", mode: 0o755 });
    return targetPath;
  });

  return { hookPath: hookPaths[0], hookPaths, hooksDir };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { hookPaths } = installGitHooks();
  console.log(`Installed git hooks:\n${hookPaths.map((p) => `- ${p}`).join("\n")}`);
}
