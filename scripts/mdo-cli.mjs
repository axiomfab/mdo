#!/usr/bin/env node
/**
 * CLI entrypoint for validating, materializing, compiling, and rendering `.mdo` and `.opt.md` documents.
 * Commands:
 *   validate <input.mdo|input.opt.md|dir> [--strict]
 *   solve <input.mdo|input.opt.md> [--min=<expr>|--max=<expr>] [--keep-selected] [--json]
 *   compile <input.mdo|input.opt.md> [output.md] [--allow-open]
 *   materialize <input.mdo|input.opt.md> [output.mdo|output.opt.md|output.md] [--ids=id1,id2]
 *   render-html <input.mdo|input.opt.md> <output.html>
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  parseMdoAst,
  materializeDecisions,
  compileToMarkdown,
} from "../src/compiler.mjs";
import { renderInteractiveHtml } from "../src/html-renderer.mjs";
import {
  compileMdoClauses,
  solveSatAssignment,
  optimizePbAssignment,
} from "../src/sat-solver.mjs";
import {
  assertSupportedMdoPath,
  discoverMdoFiles,
  isSupportedMdoPath,
  loadMdoFile,
} from "../src/file-loader.mjs";

const VALID_COMMANDS = new Set(["validate", "compile", "materialize", "render-html", "solve"]);

/**
 * Validates a single parsed MDO document string via the unified AST pipeline and returns a human-readable summary.
 * @param {string} rawSource
 * @param {string} [label]
 * @param {{ strict?: boolean }} [opts={}]
 * @returns {string}
 */
function formatValidationSummary(rawSource, label, opts = {}) {
  const { metadata, constraintGraph } = parseMdoAst(rawSource);
  const resolved = constraintGraph.resolved;
  if (opts.strict && (!resolved.isSatisfiable || resolved.conflicts.length > 0)) {
    const detail = resolved.conflicts.length > 0
      ? resolved.conflicts.join("; ")
      : "No valid completion exists for current selections.";
    throw new Error(`CRITICAL: Strict validation failed for '${metadata.title}': ${detail}`);
  }
  const total = Object.keys(metadata.decisions).length;
  const locked = Object.values(metadata.decisions).filter((d) => d.status === "locked").length;
  const prefix = label ? `VALID: '${metadata.title}' [${label}]` : `VALID: '${metadata.title}'`;
  const objSuffix = resolved.objectiveResult
    ? resolved.objectiveResult.optimal
      ? `, optimal ${resolved.objectiveResult.sense}=${resolved.objectiveResult.objectiveValue}`
      : `, objective ${resolved.objectiveResult.sense}=unsatisfiable`
    : "";
  return `${prefix} (${total} decisions, ${locked} locked, ${resolved.conflicts.length} conflicts${objSuffix})`;
}

/**
 * Executes the MDO CLI with injectable I/O streams for deterministic testing.
 * @param {string[]} argv
 * @param {{ stdout?: (msg: string) => void }} [io={}]
 * @returns {{ command: string, summary: string }}
 */
export function runCli(argv, io = {}) {
  if (!Array.isArray(argv) || argv.length < 2) {
    throw new Error(
      "CRITICAL: Usage: mdo-cli <validate|compile|materialize|render-html|solve> <input.mdo|input.opt.md> [output] [flags]"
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
      `CRITICAL: Unknown CLI command '${command}' (expected: validate, compile, materialize, render-html, solve).`
    );
  }
  if (typeof inputPath !== "string" || !inputPath.trim()) {
    throw new TypeError("CRITICAL: Input path must be a non-empty string.");
  }

  const flags = rest.filter((arg) => arg.startsWith("--"));
  const positional = rest.filter((arg) => !arg.startsWith("--"));

  if (command === "validate") {
    const strict = flags.includes("--strict");
    const resolvedInput = path.resolve(inputPath.trim());
    if (fs.existsSync(resolvedInput) && fs.statSync(resolvedInput).isDirectory()) {
      const docs = discoverMdoFiles(resolvedInput);
      if (docs.length === 0) {
        throw new Error(
          `CRITICAL: No .mdo or .opt.md documents found in directory: ${resolvedInput}`
        );
      }
      for (const doc of docs) {
        const { rawSource } = loadMdoFile(doc.path);
        writeOut(formatValidationSummary(rawSource, doc.relPath, { strict }));
      }
      return { command, summary: `VALIDATED ${docs.length} documents` };
    }

    const { rawSource } = loadMdoFile(inputPath);
    const summary = formatValidationSummary(rawSource, undefined, { strict });
    writeOut(summary);
    return { command, summary };
  }

  const { rawSource } = loadMdoFile(inputPath);

  if (command === "solve") {
    const { metadata } = parseMdoAst(rawSource);
    const minFlag = flags.find((f) => f.startsWith("--min="));
    const maxFlag = flags.find((f) => f.startsWith("--max="));
    if (minFlag && maxFlag) {
      throw new Error("CRITICAL: Cannot specify both '--min=' and '--max=' in 'solve'.");
    }
    const objectiveSpec = minFlag
      ? { sense: /** @type {"min"} */ ("min"), expr: minFlag.slice("--min=".length).trim() }
      : maxFlag
        ? { sense: /** @type {"max"} */ ("max"), expr: maxFlag.slice("--max=".length).trim() }
        : metadata.objective || null;

    const keepSelected = flags.includes("--keep-selected");
    /** @type {Record<string, string | null>} */
    const fixed = {};
    for (const [id, d] of Object.entries(metadata.decisions)) {
      if (d.status === "locked" && typeof d.selected === "string") {
        fixed[id] = d.selected;
      } else if (keepSelected && typeof d.selected === "string") {
        fixed[id] = d.selected;
      } else {
        fixed[id] = null;
      }
    }

    const asJson = flags.includes("--json");
    if (objectiveSpec) {
      const opt = optimizePbAssignment(metadata, objectiveSpec, fixed);
      if (!opt.satisfiable || !opt.assignment) {
        throw new Error("CRITICAL: No valid assignment satisfies all constraints.");
      }
      const summary = asJson
        ? JSON.stringify(opt)
        : `OPTIMAL (${opt.sense}=${opt.objectiveValue}): ${Object.entries(opt.assignment).map(([k, v]) => `${k}=${v}`).join(", ")}`;
      writeOut(summary);
      return { command, summary };
    }

    const { domainClauses, constraintRules, pbRules } = compileMdoClauses(metadata);
    const sat = solveSatAssignment(
      metadata.decisions,
      [...domainClauses, ...constraintRules.map((r) => r.literals), ...pbRules],
      fixed
    );
    if (!sat.satisfiable || !sat.assignment) {
      throw new Error("CRITICAL: No valid assignment satisfies all constraints.");
    }
    const summary = asJson
      ? JSON.stringify(sat)
      : `SOLVED: ${Object.entries(sat.assignment).map(([k, v]) => `${k}=${v}`).join(", ")}`;
    writeOut(summary);
    return { command, summary };
  }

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
        assertSupportedMdoPath(positional[0]);
      } else {
        const outLower = path.basename(positional[0].trim()).toLowerCase();
        if (!isSupportedMdoPath(positional[0]) && !outLower.endsWith(".md")) {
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
