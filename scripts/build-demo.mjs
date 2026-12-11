#!/usr/bin/env node
/**
 * Builds the static, 100% client-side MDO interactive demo site for GitHub Pages (`dist-demo/`).
 * Preloads all curated examples from `examples/` into a single self-contained `index.html`
 * with zero external CDN dependencies, an example switcher, and local file/drag-and-drop support.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseMdoAst } from "../src/compiler.mjs";
import { discoverMdoFiles } from "../src/file-loader.mjs";
import { renderInteractiveHtml } from "../src/html-renderer.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(__dirname, "..");
const DEFAULT_REPO_URL = "https://github.com/axiomfab/mdo";

/** Preferred display order for curated examples; any additional files sort alphabetically after these. */
export const CURATED_EXAMPLE_ORDER = [
  "telemetry-engine.mdo",
  "italy-trip.mdo",
  "omelette-recipe.mdo",
  "morning-routine.mdo",
  "pcb-sensor-node.mdo",
  "radio-show.mdo",
  "release-pipeline.mdo",
  "architecture-brief.mdo",
  "starter-template.opt.md",
];

/**
 * Loads, validates, and sorts all `.mdo` / `.opt.md` examples from `examplesDir`.
 * @param {string} examplesDir
 * @returns {Array<{ fileName: string, title: string, rawSource: string }>}
 */
export function loadDemoExamples(examplesDir) {
  if (typeof examplesDir !== "string" || !examplesDir.trim()) {
    throw new TypeError("CRITICAL: examplesDir must be a non-empty string.");
  }
  const absDir = path.resolve(examplesDir);
  if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) {
    throw new Error(`CRITICAL: Examples directory not found: '${absDir}'.`);
  }

  const discovered = discoverMdoFiles(absDir);
  if (discovered.length === 0) {
    throw new Error(`CRITICAL: No .mdo or .opt.md files found in '${absDir}'.`);
  }

  const orderIndex = new Map(CURATED_EXAMPLE_ORDER.map((name, idx) => [name.toLowerCase(), idx]));
  const items = discovered.map((entry) => {
    const fileName = entry.relPath.replace(/\\/g, "/");
    const rawSource = fs.readFileSync(entry.path, "utf8");
    const { metadata } = parseMdoAst(rawSource);
    return {
      fileName,
      title: metadata.title,
      rawSource,
    };
  });

  items.sort((a, b) => {
    const ai = orderIndex.has(a.fileName.toLowerCase()) ? /** @type {number} */ (orderIndex.get(a.fileName.toLowerCase())) : Number.MAX_SAFE_INTEGER;
    const bi = orderIndex.has(b.fileName.toLowerCase()) ? /** @type {number} */ (orderIndex.get(b.fileName.toLowerCase())) : Number.MAX_SAFE_INTEGER;
    if (ai !== bi) return ai - bi;
    return a.fileName.localeCompare(b.fileName);
  });

  return items;
}

/**
 * Builds the static interactive demo site (`index.html` + `.nojekyll`) into `outDir`.
 * @param {{
 *   repoRoot?: string,
 *   examplesDir?: string,
 *   outDir?: string,
 *   defaultExample?: string,
 *   repoUrl?: string
 * }} [options={}]
 * @returns {{
 *   outDir: string,
 *   indexPath: string,
 *   nojekyllPath: string,
 *   examples: Array<{ fileName: string, title: string }>,
 *   primaryExample: string,
 *   bytes: number
 * }}
 */
export function buildDemoSite(options = {}) {
  const repoRoot = path.resolve(options.repoRoot || DEFAULT_REPO_ROOT);
  const examplesDir = path.resolve(options.examplesDir || path.join(repoRoot, "examples"));
  const outDir = path.resolve(options.outDir || path.join(repoRoot, "dist-demo"));
  const repoUrl = options.repoUrl !== undefined ? options.repoUrl : DEFAULT_REPO_URL;

  const examples = loadDemoExamples(examplesDir);
  let primary = examples[0];
  if (typeof options.defaultExample === "string" && options.defaultExample.trim()) {
    const needle = options.defaultExample.trim().toLowerCase();
    const found = examples.find((ex) => ex.fileName.toLowerCase() === needle);
    if (!found) {
      throw new Error(`CRITICAL: Requested defaultExample '${options.defaultExample}' was not found in '${examplesDir}'.`);
    }
    primary = found;
  }

  const html = renderInteractiveHtml(primary.rawSource, {
    activeFile: primary.fileName,
    examples,
    ...(repoUrl ? { repoUrl } : {}),
  });

  fs.mkdirSync(outDir, { recursive: true });
  const indexPath = path.join(outDir, "index.html");
  const nojekyllPath = path.join(outDir, ".nojekyll");
  fs.writeFileSync(indexPath, html, "utf8");
  fs.writeFileSync(nojekyllPath, "", "utf8");

  return {
    outDir,
    indexPath,
    nojekyllPath,
    examples: examples.map(({ fileName, title }) => ({ fileName, title })),
    primaryExample: primary.fileName,
    bytes: Buffer.byteLength(html, "utf8"),
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const outArg = process.argv.find((arg) => arg.startsWith("--out="));
  const outDir = outArg ? outArg.slice("--out=".length) : undefined;
  const result = buildDemoSite(outDir ? { outDir } : {});
  const kb = (result.bytes / 1024).toFixed(1);
  console.log(`Built MDO interactive demo -> ${result.indexPath} (${kb} KB, ${result.examples.length} examples, default: ${result.primaryExample})`);
}
