#!/usr/bin/env node
/**
 * CLI entrypoint for validating, materializing, compiling, and rendering `.mdo` and `.opt.md` specifications.
 * Commands:
 *   validate <input.mdo|input.opt.md|dir>
 *   compile <input.mdo|input.opt.md> [output.md] [--allow-open]
 *   materialize <input.mdo|input.opt.md> [output.mdo|output.opt.md|output.md] [--ids=id1,id2]
 *   render-html <input.mdo|input.opt.md> <output.html>
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  parseXspecAst,
  materializeDecisions,
  compileToMarkdown,
} from "../src/compiler.mjs";
import { renderInteractiveHtml } from "../src/html-renderer.mjs";
import {
  assertSupportedSpecPath,
  discoverSpecFiles,
  isSupportedSpecPath,
  loadSpecFile,
} from "../src/file-loader.mjs";

const VALID_COMMANDS = new Set(["validate", "compile", "materialize", "render-html"]);

/**
 * Validates a single parsed specification string via the unified AST pipeline and returns a human-readable summary.
 * @param {string} rawSource
 * @param {string} [label]
 * @returns {string}
 */
function formatValidationSummary(rawSource, label) {
  const { metadata, constraintGraph } = parseXspecAst(rawSource);
  const resolved = constraintGraph.resolved;
  const total = Object.keys(metadata.decisions).length;
  const locked = Object.values(metadata.decisions).filter((d) => d.status === "locked").length;
  const prefix = label ? `VALID: '${metadata.title}' [${label}]` : `VALID: '${metadata.title}'`;
  return `${prefix} (${total} decisions, ${locked} locked, ${resolved.conflicts.length} conflicts)`;
}

/**
 * Executes the xspec CLI with injectable I/O streams for deterministic testing.
 * @param {string[]} argv
 * @param {{ stdout?: (msg: string) => void }} [io={}]
 * @returns {{ command: string, summary: string }}
 */
export function runCli(argv, io = {}) {
  if (!Array.isArray(argv) || argv.length < 2) {
    throw new Error(
      "CRITICAL: Usage: xspec-cli <validate|compile|materialize|render-html> <input.mdo|input.opt.md> [output] [flags]"
    );
  }
  if (typeof io !== "object" || io === null || Array.isArray(io)) {
    throw new TypeError("CRITICAL: io must be a non-null plain object.");
  }
  const writeOut = io.stdout !== undefined ? io.stdout : (msg) => process.stdout.write(`${msg}\n`);
  if (typeof writeOut !== "function") {
    throw new TypeError("CRITICAL: io.stdout must be a function when provided.");
  }

  const [command, inputPath, ...rest] = argv;
  if (typeof command !== "string" || !command.trim()) {
    throw new TypeError("CRITICAL: CLI command must be a non-empty string.");
  }
  if (!VALID_COMMANDS.has(command)) {
    throw new Error(
      `CRITICAL: Unknown CLI command '${command}' (expected: validate, compile, materialize, render-html).`
    );
  }
  if (typeof inputPath !== "string" || !inputPath.trim()) {
    throw new TypeError("CRITICAL: Input path must be a non-empty string.");
  }

  const flags = rest.filter((arg) => arg.startsWith("--"));
  const positional = rest.filter((arg) => !arg.startsWith("--"));

  if (command === "validate") {
    const resolvedInput = path.resolve(inputPath.trim());
    if (fs.existsSync(resolvedInput) && fs.statSync(resolvedInput).isDirectory()) {
      const specs = discoverSpecFiles(resolvedInput);
      if (specs.length === 0) {
        throw new Error(
          `CRITICAL: No .mdo or .opt.md specification files found in directory: ${resolvedInput}`
        );
      }
      for (const spec of specs) {
        const { rawSource } = loadSpecFile(spec.path);
        writeOut(formatValidationSummary(rawSource, spec.relPath));
      }
      return { command, summary: `VALIDATED ${specs.length} specifications` };
    }

    const { rawSource } = loadSpecFile(inputPath);
    const summary = formatValidationSummary(rawSource);
    writeOut(summary);
    return { command, summary };
  }

  const { rawSource } = loadSpecFile(inputPath);

  if (command === "compile") {
    const allowOpen = flags.includes("--allow-open");
    const markdown = compileToMarkdown(rawSource, { requireAllSelected: !allowOpen });
    if (positional[0]) {
      const outPath = path.resolve(positional[0]);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, markdown, "utf8");
      const summary = `Compiled Markdown written to ${outPath}`;
      writeOut(summary);
      return { command, summary };
    }
    writeOut(markdown);
    return { command, summary: "Compiled Markdown written to stdout" };
  }

  if (command === "materialize") {
    const idsFlag = flags.find((f) => f.startsWith("--ids="));
    const decisionIds = idsFlag
      ? idsFlag
          .slice("--ids=".length)
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;
    const result = materializeDecisions(
      rawSource,
      decisionIds ? { decisionIds } : {}
    );
    if (positional[0]) {
      if (!result.isFullyMaterialized) {
        assertSupportedSpecPath(positional[0]);
      } else {
        const outLower = path.basename(positional[0].trim()).toLowerCase();
        if (!isSupportedSpecPath(positional[0]) && !outLower.endsWith(".md")) {
          throw new Error(
            `CRITICAL: Output path '${positional[0]}' must use .md, .mdo, or .opt.md when fully materialized.`
          );
        }
      }
      const outPath = path.resolve(positional[0]);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, result.output, "utf8");
      const summary = `Materialized [${result.materializedIds.join(", ")}] -> ${outPath} (fullyMaterialized=${result.isFullyMaterialized})`;
      writeOut(summary);
      return { command, summary };
    }
    writeOut(result.output);
    return { command, summary: `Materialized ${result.materializedIds.length} decisions` };
  }

  if (!positional[0]) {
    throw new Error("CRITICAL: 'render-html' requires an explicit <output.html> file path.");
  }
  const html = renderInteractiveHtml(rawSource, {
    activeFile: path.basename(inputPath.trim()),
  });
  const outPath = path.resolve(positional[0]);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, html, "utf8");
  const summary = `Rendered interactive HTML explorer to ${outPath}`;
  writeOut(summary);
  return { command, summary };
}

/**
 * Checks whether `currentFilePath` is the directly invoked Node CLI entrypoint.
 * @param {string} currentFilePath
 * @returns {boolean}
 */
export function isDirectExecution(currentFilePath) {
  if (typeof currentFilePath !== "string" || !currentFilePath.trim()) {
    throw new TypeError("CRITICAL: currentFilePath must be a non-empty string.");
  }
  const entryArg = process.argv[1];
  if (!entryArg) {
    return false;
  }
  if (path.resolve(entryArg) === currentFilePath) {
    return true;
  }
  try {
    return fs.existsSync(entryArg) && fs.realpathSync(entryArg) === fs.realpathSync(currentFilePath);
  } catch {
    return false;
  }
}

const currentFilePath = fileURLToPath(import.meta.url);
if (isDirectExecution(currentFilePath)) {
  runCli(process.argv.slice(2));
}
