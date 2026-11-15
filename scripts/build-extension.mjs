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

/**
 * Builds the minified browser/webview runtime bundle (`XspecRuntime` global) with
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
    globalName: "XspecRuntime",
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
 * Bundles self-contained `.mjs` modules and `browser-runtime.bundle.js` into `targetDir`
 * so packaged VSIX and sidecar deployments require zero `node_modules` at runtime.
 * @param {string} targetDir
 * @returns {void}
 */
export function bundleSourcesToDir(targetDir) {
  if (typeof targetDir !== "string" || !targetDir.trim()) {
    throw new TypeError("CRITICAL: bundleSourcesToDir requires a non-empty targetDir path.");
  }

  fs.rmSync(targetDir, { recursive: true, force: true });
  fs.mkdirSync(targetDir, { recursive: true });

  const runtimeBundle = buildBrowserRuntimeBundleCode();
  fs.writeFileSync(path.join(targetDir, "browser-runtime.bundle.js"), runtimeBundle, "utf8");

  const entryPoints = fs
    .readdirSync(SRC_DIR, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".mjs"))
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
 * Bundles `src/*.mjs` and `browser-runtime.bundle.js` into `extension/src/`.
 * @returns {void}
 */
export function syncExtensionSources() {
  bundleSourcesToDir(EXT_SRC_DIR);
}

/**
 * Builds `dist/xspec-editor.vsix` as a self-contained extension package.
 * @returns {{ vsixPath: string, version: string }}
 */
export function buildVsixPackage() {
  const pkg = JSON.parse(fs.readFileSync(path.join(EXT_DIR, "package.json"), "utf8"));
  syncExtensionSources();

  fs.mkdirSync(DIST_DIR, { recursive: true });
  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), "xspec-vsix-"));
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
    <Tags>xspec,mdo,markdown,specifications</Tags>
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

    if (process.platform === "win32") {
      const zipTemp = path.join(stageDir, `${pkg.name}.zip`);
      const psCmd = `Compress-Archive -Path '${stageDir}\\*' -DestinationPath '${zipTemp}' -Force`;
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
 * Installs the built `.vsix` into Antigravity IDE and/or VS Code when available.
 * @param {string} vsixPath
 * @returns {string[]} Installed target names
 */
export function installVsixToIdes(vsixPath) {
  /** @type {Array<{ name: string, bin: string, shell?: boolean }>} */
  const candidates = [];
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || "";
    const agyIde = path.join(localAppData, "Programs", "Antigravity", "Antigravity.exe");
    const vscodeCmd = path.join(localAppData, "Programs", "Microsoft VS Code", "bin", "code.cmd");
    if (fs.existsSync(agyIde)) candidates.push({ name: "Antigravity IDE", bin: agyIde });
    if (fs.existsSync(vscodeCmd)) candidates.push({ name: "VS Code", bin: vscodeCmd, shell: true });
  } else {
    candidates.push({ name: "Antigravity IDE", bin: "antigravity" });
    candidates.push({ name: "VS Code", bin: "code" });
  }

  /** @type {string[]} */
  const installed = [];
  for (const target of candidates) {
    try {
      if (target.shell) {
        execFileSync("cmd.exe", ["/c", target.bin, "--install-extension", vsixPath, "--force"], {
          stdio: "inherit"
        });
      } else {
        execFileSync(target.bin, ["--install-extension", vsixPath, "--force"], {
          stdio: "inherit"
        });
      }
      installed.push(target.name);
    } catch {
      // Skip IDEs that are not installed or not on PATH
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
        : "No supported IDE CLI found to auto-install; install dist/xspec-editor.vsix manually."
    );
  }
}
