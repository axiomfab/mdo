import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const SRC_DIR = path.join(ROOT_DIR, "src");
const EXT_DIR = path.join(ROOT_DIR, "extension");
const EXT_SRC_DIR = path.join(EXT_DIR, "src");
const DIST_DIR = path.join(ROOT_DIR, "dist");

export const LEGACY_EXTENSION_IDS = Object.freeze(["axiomfab.xspec-editor"]);
const LEGACY_VSIX_FILENAME = "xspec-editor.vsix";

/**
 * Checks whether a value is a non-null plain object.
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validates optional runtime bundle override options for bundler helpers.
 * @param {unknown} options
 * @param {string} callerName
 * @returns {{ runtimeBundleCode?: string }}
 */
function validateRuntimeBundleOptions(options, callerName) {
  if (!isPlainObject(options)) {
    throw new TypeError(`CRITICAL: ${callerName} options must be a plain object.`);
  }
  for (const key of Object.keys(options)) {
    if (key !== "runtimeBundleCode") {
      throw new TypeError(`CRITICAL: Unknown option '${key}' in ${callerName}.`);
    }
  }
  if (options.runtimeBundleCode !== undefined) {
    if (typeof options.runtimeBundleCode !== "string" || !options.runtimeBundleCode.trim()) {
      throw new TypeError(
        "CRITICAL: options.runtimeBundleCode must be a non-empty string when provided."
      );
    }
  }
  return /** @type {{ runtimeBundleCode?: string }} */ (options);
}

/**
 * Builds the minified browser/webview runtime bundle (`MdoRuntime` global) with
 * pure-JS `decode-named-character-reference` resolution so it runs in both DOM and `node:vm`.
 * @returns {string}
 */
export function buildBrowserRuntimeBundleCode() {
  const entryPath = path.join(SRC_DIR, "browser-runtime-entry.mjs");
  const decodePath = fileURLToPath(import.meta.resolve("decode-named-character-reference"));
  const result = esbuild.buildSync({
    entryPoints: [entryPath],
    bundle: true,
    write: false,
    format: "iife",
    globalName: "MdoRuntime",
    platform: "browser",
    target: ["es2020"],
    minify: true,
    alias: {
      "decode-named-character-reference": decodePath,
    },
  });
  return result.outputFiles[0].text.replace(/<\/script/gi, "<\\/script");
}

/**
 * Builds the minified browser MCP Apps SDK bundle (`MdoMcpAppSdk` global) for `mcpAppMode`.
 * @returns {string}
 */
export function buildMcpAppRuntimeBundleCode() {
  const entryPath = path.join(SRC_DIR, "mcp-app-runtime-entry.mjs");
  const result = esbuild.buildSync({
    entryPoints: [entryPath],
    bundle: true,
    write: false,
    format: "iife",
    globalName: "MdoMcpAppSdk",
    platform: "browser",
    target: ["es2020"],
    minify: true,
  });
  return result.outputFiles[0].text.replace(/<\/script/gi, "<\\/script");
}

/**
 * Removes all entries inside `dirPath` without removing `dirPath` itself so Windows handles
 * held on parent working directories never trigger `EPERM` / `EBUSY`.
 * @param {string} dirPath
 * @returns {void}
 */
export function clearDirectoryEntries(dirPath) {
  if (typeof dirPath !== "string" || !dirPath.trim()) {
    throw new TypeError("CRITICAL: clearDirectoryEntries requires a non-empty dirPath.");
  }
  const resolved = path.resolve(dirPath.trim());
  if (!fs.existsSync(resolved)) {
    fs.mkdirSync(resolved, { recursive: true });
    return;
  }
  for (const entry of fs.readdirSync(resolved, { withFileTypes: true })) {
    const fullPath = path.join(resolved, entry.name);
    if (entry.isDirectory()) {
      clearDirectoryEntries(fullPath);
      try {
        fs.rmdirSync(fullPath);
      } catch (err) {
        const code = err && typeof err === "object" && "code" in err ? err.code : "";
        if (code !== "EPERM" && code !== "EBUSY" && code !== "ENOTEMPTY") {
          throw err;
        }
      }
    } else {
      fs.rmSync(fullPath, { force: true });
    }
  }
}

/**
 * Bundles self-contained `.mjs` modules and `browser-runtime.bundle.js` into `targetDir`
 * so packaged VSIX deployments require zero `node_modules` at runtime.
 * @param {string} targetDir
 * @param {{ runtimeBundleCode?: string }} [options={}]
 * @returns {void}
 */
export function bundleSourcesToDir(targetDir, options = {}) {
  if (typeof targetDir !== "string" || !targetDir.trim()) {
    throw new TypeError("CRITICAL: bundleSourcesToDir requires a non-empty targetDir path.");
  }
  const validatedOptions = validateRuntimeBundleOptions(options, "bundleSourcesToDir");

  clearDirectoryEntries(targetDir);

  const runtimeBundle = validatedOptions.runtimeBundleCode ?? buildBrowserRuntimeBundleCode();
  fs.writeFileSync(path.join(targetDir, "browser-runtime.bundle.js"), runtimeBundle, "utf8");

  const entryPoints = fs
    .readdirSync(SRC_DIR, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isFile() &&
        entry.name.endsWith(".mjs") &&
        entry.name !== "mcp-server.mjs" &&
        entry.name !== "mcp-app-runtime-entry.mjs"
    )
    .map((entry) => path.join(SRC_DIR, entry.name));

  esbuild.buildSync({
    entryPoints,
    outdir: targetDir,
    bundle: true,
    splitting: true,
    chunkNames: "chunks/[name]-[hash]",
    outExtension: { ".js": ".mjs" },
    format: "esm",
    platform: "node",
    target: ["node20"],
    external: ["esbuild"],
  });
}

/**
 * Bundles `scripts/mdo-cli.mjs` and `browser-runtime.bundle.js` into `targetDir`
 * so the installed global skill validator/CLI executes in any workspace with zero `node_modules`.
 * @param {string} targetDir
 * @param {{ runtimeBundleCode?: string }} [options={}]
 * @returns {string} Path to the bundled `mdo-cli.mjs` entrypoint
 */
export function bundleSkillCliToDir(targetDir, options = {}) {
  if (typeof targetDir !== "string" || !targetDir.trim()) {
    throw new TypeError("CRITICAL: bundleSkillCliToDir requires a non-empty targetDir path.");
  }
  const validatedOptions = validateRuntimeBundleOptions(options, "bundleSkillCliToDir");
  const resolvedTargetDir = path.resolve(targetDir.trim());
  clearDirectoryEntries(resolvedTargetDir);

  const runtimeBundle = validatedOptions.runtimeBundleCode ?? buildBrowserRuntimeBundleCode();
  fs.writeFileSync(
    path.join(resolvedTargetDir, "browser-runtime.bundle.js"),
    runtimeBundle,
    "utf8"
  );

  const outCliPath = path.join(resolvedTargetDir, "mdo-cli.mjs");
  esbuild.buildSync({
    entryPoints: [path.join(ROOT_DIR, "scripts", "mdo-cli.mjs")],
    outfile: outCliPath,
    bundle: true,
    format: "esm",
    platform: "node",
    target: ["node20"],
    external: ["esbuild"],
  });
  fs.chmodSync(outCliPath, 0o755);
  return outCliPath;
}

/**
 * Bundles `src/mcp-server.mjs`, `browser-runtime.bundle.js`, and `mcp-app-runtime.bundle.js`
 * into `targetDir` so the installed Antigravity MCP App server executes with zero `node_modules`.
 * @param {string} targetDir
 * @param {{ runtimeBundleCode?: string, mcpAppRuntimeBundleCode?: string }} [options={}]
 * @returns {string} Path to the bundled `server.mjs` entrypoint
 */
export function bundleMcpServerToDir(targetDir, options = {}) {
  if (typeof targetDir !== "string" || !targetDir.trim()) {
    throw new TypeError("CRITICAL: bundleMcpServerToDir requires a non-empty targetDir path.");
  }
  if (!isPlainObject(options)) {
    throw new TypeError("CRITICAL: bundleMcpServerToDir options must be a plain object.");
  }
  for (const key of Object.keys(options)) {
    if (key !== "runtimeBundleCode" && key !== "mcpAppRuntimeBundleCode") {
      throw new TypeError(`CRITICAL: Unknown option '${key}' in bundleMcpServerToDir.`);
    }
  }
  const resolvedTargetDir = path.resolve(targetDir.trim());
  clearDirectoryEntries(resolvedTargetDir);

  const runtimeBundle =
    typeof options.runtimeBundleCode === "string" && options.runtimeBundleCode.trim()
      ? options.runtimeBundleCode
      : buildBrowserRuntimeBundleCode();
  const mcpAppRuntimeBundle =
    typeof options.mcpAppRuntimeBundleCode === "string" && options.mcpAppRuntimeBundleCode.trim()
      ? options.mcpAppRuntimeBundleCode
      : buildMcpAppRuntimeBundleCode();

  fs.writeFileSync(
    path.join(resolvedTargetDir, "browser-runtime.bundle.js"),
    runtimeBundle,
    "utf8"
  );
  fs.writeFileSync(
    path.join(resolvedTargetDir, "mcp-app-runtime.bundle.js"),
    mcpAppRuntimeBundle,
    "utf8"
  );

  const outServerPath = path.join(resolvedTargetDir, "server.mjs");
  esbuild.buildSync({
    entryPoints: [path.join(SRC_DIR, "mcp-server.mjs")],
    outfile: outServerPath,
    bundle: true,
    format: "esm",
    platform: "node",
    target: ["node20"],
    external: ["esbuild"],
    banner: {
      js: 'import { createRequire as __mdoCreateRequire } from "node:module"; const require = __mdoCreateRequire(import.meta.url);',
    },
  });
  fs.chmodSync(outServerPath, 0o755);
  return outServerPath;
}

/**
 * Bundles `src/*.mjs` and `browser-runtime.bundle.js` into `extension/src/`.
 * @returns {void}
 */
export function syncExtensionSources() {
  bundleSourcesToDir(EXT_SRC_DIR);
}

/**
 * Builds `dist/mdo-editor.vsix` as a self-contained extension package and cleans stale legacy VSIX output.
 * @returns {{ vsixPath: string, version: string }}
 */
export function buildVsixPackage() {
  const pkg = JSON.parse(fs.readFileSync(path.join(EXT_DIR, "package.json"), "utf8"));
  syncExtensionSources();

  fs.mkdirSync(DIST_DIR, { recursive: true });
  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), "mdo-vsix-"));
  const stageExtDir = path.join(stageDir, "extension");

  try {
    fs.cpSync(EXT_DIR, stageExtDir, { recursive: true });

    const contentTypes = `<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension=".json" ContentType="application/json" />
  <Default Extension=".js" ContentType="application/javascript" />
  <Default Extension=".mjs" ContentType="application/javascript" />
  <Default Extension=".vsixmanifest" ContentType="text/xml" />
</Types>
`;
    const manifest = `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011">
  <Metadata>
    <Identity Language="en-US" Id="${pkg.name}" Version="${pkg.version}" Publisher="${pkg.publisher}" />
    <DisplayName>${pkg.displayName}</DisplayName>
    <Description xml:space="preserve">${pkg.description}</Description>
    <Tags>mdo,opt.md,markdown,decisions</Tags>
    <Categories>Other</Categories>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="${pkg.engines.vscode}" />
      <Property Id="Microsoft.VisualStudio.Services.Links.GitHub" Value="${pkg.repository.url}" />
    </Properties>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code" />
  </Installation>
  <Dependencies />
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
  </Assets>
</PackageManifest>
`;

    fs.writeFileSync(path.join(stageDir, "[Content_Types].xml"), contentTypes, "utf8");
    fs.writeFileSync(path.join(stageDir, "extension.vsixmanifest"), manifest, "utf8");

    const vsixPath = path.join(DIST_DIR, `${pkg.name}.vsix`);
    fs.rmSync(vsixPath, { force: true });
    fs.rmSync(path.join(DIST_DIR, LEGACY_VSIX_FILENAME), { force: true });

    if (process.platform === "win32") {
      const zipTemp = path.join(stageDir, `${pkg.name}.zip`);
      const psCmd =
        `Get-ChildItem -LiteralPath ${quotePowerShellLiteral(stageDir)} | ` +
        `Compress-Archive -DestinationPath ${quotePowerShellLiteral(zipTemp)} -Force`;
      execFileSync("powershell.exe", ["-NoProfile", "-Command", psCmd], { stdio: "inherit" });
      fs.copyFileSync(zipTemp, vsixPath);
    } else {
      execFileSync("zip", ["-r", "-q", vsixPath, "."], { cwd: stageDir, stdio: "inherit" });
    }

    return { vsixPath, version: pkg.version };
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
}

/**
 * Resolves default Antigravity IDE, VS Code, Cursor, and Windsurf CLI targets for the given platform.
 * @param {string} platform
 * @param {string} localAppData
 * @returns {Array<{ name: string, bin: string, shell?: boolean }>}
 */
export function resolveDefaultIdeCandidates(platform, localAppData) {
  /** @type {Array<{ name: string, bin: string, shell?: boolean }>} */
  const candidates = [];
  if (platform === "win32") {
    const winCandidates = [
      {
        name: "Antigravity IDE",
        bin: path.join(localAppData, "Programs", "Antigravity IDE", "bin", "antigravity-ide.cmd"),
      },
      {
        name: "VS Code",
        bin: path.join(localAppData, "Programs", "Microsoft VS Code", "bin", "code.cmd"),
      },
      {
        name: "Cursor",
        bin: path.join(localAppData, "Programs", "cursor", "resources", "app", "bin", "cursor.cmd"),
      },
      {
        name: "Windsurf",
        bin: path.join(localAppData, "Programs", "Windsurf", "bin", "windsurf.cmd"),
      },
    ];
    for (const candidate of winCandidates) {
      if (fs.existsSync(candidate.bin)) {
        candidates.push({ name: candidate.name, bin: candidate.bin, shell: true });
      }
    }
    return candidates;
  }
  candidates.push({ name: "Antigravity IDE", bin: "antigravity-ide" });
  candidates.push({ name: "VS Code", bin: "code" });
  candidates.push({ name: "Cursor", bin: "cursor" });
  candidates.push({ name: "Windsurf", bin: "windsurf" });
  return candidates;
}

/**
 * Quotes a string as a PowerShell single-quoted literal (embedded `'` doubled).
 * @param {string} value
 * @returns {string}
 */
export function quotePowerShellLiteral(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

/**
 * Builds a `cmd.exe /d /s /c` command string where every token is double-quoted, so paths
 * containing spaces or `&`, `|`, `(`, `)`, `^` metacharacters (e.g. `C:\\Users\\Jane & Co`) are
 * passed literally. With `/s`, cmd.exe strips only the outermost pair of quotes.
 * @param {string[]} tokens
 * @returns {string}
 */
export function buildCmdExeCommandLine(tokens) {
  const quoted = tokens.map((token) => {
    const str = String(token);
    if (/["\r\n]/.test(str)) {
      throw new Error(`CRITICAL: Refusing to pass argument containing quotes or newlines to cmd.exe: ${str}`);
    }
    return `"${str}"`;
  });
  return `"${quoted.join(" ")}"`;
}

/**
 * Executes an IDE CLI command via direct binary or `cmd.exe /c` shell wrapper on Windows.
 * @param {typeof execFileSync} execCommand
 * @param {{ name: string, bin: string, shell?: boolean }} target
 * @param {string[]} ideArgs
 * @param {"inherit" | "ignore"} stdio
 * @returns {void}
 */
function runIdeCli(execCommand, target, ideArgs, stdio) {
  if (target.shell) {
    execCommand("cmd.exe", ["/d", "/s", "/c", buildCmdExeCommandLine([target.bin, ...ideArgs])], {
      stdio,
      windowsVerbatimArguments: true,
    });
  } else {
    execCommand(target.bin, ideArgs, { stdio });
  }
}

/**
 * Installs the built `.vsix` into Antigravity IDE and/or VS Code when available,
 * and uninstalls any legacy extension IDs listed in `legacyExtensionIds`.
 * @param {string} vsixPath
 * @param {{
 *   candidates?: Array<{ name: string, bin: string, shell?: boolean }>,
 *   execCommand?: typeof execFileSync,
 *   platform?: string,
 *   localAppData?: string,
 *   legacyExtensionIds?: string[]
 * }} [options={}]
 * @returns {string[]} Installed target names
 */
export function installVsixToIdes(vsixPath, options = {}) {
  if (typeof vsixPath !== "string" || !vsixPath.trim()) {
    throw new TypeError("CRITICAL: vsixPath must be a non-empty string.");
  }
  if (!isPlainObject(options)) {
    throw new TypeError("CRITICAL: installVsixToIdes options must be a plain object.");
  }
  for (const key of Object.keys(options)) {
    if (
      key !== "candidates" &&
      key !== "execCommand" &&
      key !== "platform" &&
      key !== "localAppData" &&
      key !== "legacyExtensionIds"
    ) {
      throw new TypeError(`CRITICAL: Unknown option '${key}' in installVsixToIdes.`);
    }
  }
  if (options.candidates !== undefined && !Array.isArray(options.candidates)) {
    throw new TypeError("CRITICAL: options.candidates must be an array when provided.");
  }
  if (options.execCommand !== undefined && typeof options.execCommand !== "function") {
    throw new TypeError("CRITICAL: options.execCommand must be a function when provided.");
  }
  if (options.platform !== undefined && (typeof options.platform !== "string" || !options.platform.trim())) {
    throw new TypeError("CRITICAL: options.platform must be a non-empty string when provided.");
  }
  if (options.localAppData !== undefined && typeof options.localAppData !== "string") {
    throw new TypeError("CRITICAL: options.localAppData must be a string when provided.");
  }
  if (options.legacyExtensionIds !== undefined) {
    if (
      !Array.isArray(options.legacyExtensionIds) ||
      options.legacyExtensionIds.some((id) => typeof id !== "string" || !id.trim())
    ) {
      throw new TypeError(
        "CRITICAL: options.legacyExtensionIds must be an array of non-empty extension ID strings."
      );
    }
  }

  const resolvedVsix = path.resolve(vsixPath.trim());
  if (!fs.existsSync(resolvedVsix) || !fs.statSync(resolvedVsix).isFile()) {
    throw new Error(`CRITICAL: VSIX package does not exist: ${resolvedVsix}`);
  }

  const platform = options.platform ?? process.platform;
  const localAppData = options.localAppData ?? (process.env.LOCALAPPDATA || "");
  const execCommand = options.execCommand ?? execFileSync;
  const candidates = options.candidates ?? resolveDefaultIdeCandidates(platform, localAppData);
  const legacyIds = (options.legacyExtensionIds ?? Array.from(LEGACY_EXTENSION_IDS)).map((id) =>
    id.trim()
  );

  /** @type {string[]} */
  const installed = [];
  for (let i = 0; i < candidates.length; i += 1) {
    const target = candidates[i];
    if (
      !isPlainObject(target) ||
      typeof target.name !== "string" ||
      !target.name.trim() ||
      typeof target.bin !== "string" ||
      !target.bin.trim()
    ) {
      throw new TypeError(`CRITICAL: candidates[${i}] must have non-empty string 'name' and 'bin'.`);
    }
    try {
      runIdeCli(execCommand, target, ["--install-extension", resolvedVsix, "--force"], "inherit");
      installed.push(target.name);
      for (const legacyId of legacyIds) {
        try {
          runIdeCli(execCommand, target, ["--uninstall-extension", legacyId], "ignore");
        } catch {
          // Ignore when legacy extension ID is not installed
        }
      }
    } catch (err) {
      const code = err && typeof err === "object" && "code" in err ? err.code : undefined;
      if (code !== "ENOENT") {
        console.warn(
          `[mdo] Skipping ${target.name} VSIX install (${err instanceof Error ? err.message : String(err)})`
        );
      }
    }
  }
  return installed;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const shouldInstall = process.argv.includes("--install");
  const { vsixPath, version } = buildVsixPackage();
  console.log(`Built ${path.relative(ROOT_DIR, vsixPath)} (v${version})`);
  if (shouldInstall) {
    const installed = installVsixToIdes(vsixPath);
    console.log(
      installed.length > 0
        ? `Installed extension into: ${installed.join(", ")}`
        : "No supported IDE CLI found to auto-install; install dist/mdo-editor.vsix manually."
    );
  }
}
