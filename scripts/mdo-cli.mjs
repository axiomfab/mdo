#!/usr/bin/env node
/**
 * CLI entrypoint for validating, inspecting, solving, materializing, compiling, and rendering `.mdo` and `.opt.md` documents.
 * Commands:
 *   validate <input.mdo|input.opt.md|dir> [--strict]
 *   stats <input.mdo|input.opt.md> [--json] [--max-count=100000] [--respect-locked]
 *   solve <input.mdo|input.opt.md> [--keep-selected] [--ignore-locked] [--sample=<K>] [--seed=<N>] [--json]
 *   compile <input.mdo|input.opt.md> [output.md|outputDir] [--allow-open] [--sample=<K>] [--seed=<N>] [--ignore-locked] [--keep-selected]
 *   materialize <input.mdo|input.opt.md> [output.mdo|output.opt.md|output.md] [--ids=id1,id2]
 *   render-html <input.mdo|input.opt.md> <output.html>
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { visit } from "unist-util-visit";
import {
  parseMdoAst,
  materializeDecisions,
  compileToMarkdown,
} from "../src/compiler.mjs";
import { renderInteractiveHtml } from "../src/html-renderer.mjs";
import {
  compileMdoClauses,
  solveSatAssignment,
  checkStrictPhiViability,
  computeDesignSpaceCrossProduct,
  countSatSolutions,
  sampleSatAssignments,
} from "../src/sat-solver.mjs";
import {
  assertSupportedMdoPath,
  discoverMdoFiles,
  isSupportedMdoPath,
  loadMdoFile,
} from "../src/file-loader.mjs";

const VALID_COMMANDS = new Set(["validate", "stats", "compile", "materialize", "render-html", "solve"]);

/**
 * Flags accepted by each command. Entries ending in `=` take an inline value (`--seed=7`).
 * @type {Record<string, readonly string[]>}
 */
const COMMAND_FLAGS = {
  validate: ["--strict"],
  stats: ["--json", "--respect-locked", "--max-count="],
  solve: ["--keep-selected", "--ignore-locked", "--json", "--sample=", "--seed="],
  compile: ["--sample=", "--keep-selected", "--ignore-locked", "--seed=", "--allow-open"],
  materialize: ["--ids="],
  "render-html": [],
};

/**
 * Rejects unknown or misspelled flags (e.g. `--strcit`) instead of silently ignoring them.
 * @param {string} command
 * @param {string[]} flags
 * @returns {void}
 */
function assertKnownFlags(command, flags) {
  const allowed = COMMAND_FLAGS[command] || [];
  for (const flag of flags) {
    const ok = allowed.some((spec) => (spec.endsWith("=") ? flag.startsWith(spec) : flag === spec));
    if (!ok) {
      const name = flag.includes("=") ? flag.slice(0, flag.indexOf("=")) : flag;
      const hint = allowed.length > 0 ? ` (allowed: ${allowed.map((spec) => (spec.endsWith("=") ? `${spec}<value>` : spec)).join(", ")})` : " (this command takes no flags)";
      throw new Error(`CRITICAL: Unknown flag '${name}' for command '${command}'${hint}.`);
    }
  }
}

/**
 * Collects all `<When expr="...">` guard entries with 1-based line numbers from a parsed mdast tree.
 * @param {import("mdast").Root} tree
 * @returns {Array<{ expression: string, line?: number }>}
 */
function collectWhenGuardsFromTree(tree) {
  /** @type {Array<{ expression: string, line?: number }>} */
  const guards = [];
  visit(tree, "when", (node) => {
    const whenNode = /** @type {import("../src/ast-types.d.ts").WhenNode} */ (node);
    const line = whenNode.position?.start?.line;
    guards.push({
      expression: whenNode.expression,
      ...(typeof line === "number" ? { line } : {}),
    });
  });
  return guards;
}

/**
 * Parses an optional `--<name>=<int>` flag, validating integer range bounds.
 * @param {string[]} flags
 * @param {string} prefix
 * @param {{ min?: number, defaultValue?: number }} [opts={}]
 * @returns {number | undefined}
 */
function parseIntFlag(flags, prefix, opts = {}) {
  const raw = flags.find((f) => f.startsWith(prefix));
  if (raw === undefined) {
    return opts.defaultValue;
  }
  const valueStr = raw.slice(prefix.length).trim();
  if (!/^-?\d+$/.test(valueStr)) {
    throw new Error(`CRITICAL: Invalid integer value '${valueStr}' for flag '${prefix.slice(0, -1)}'.`);
  }
  const parsed = Number(valueStr);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`CRITICAL: Integer value '${valueStr}' out of safe range for flag '${prefix.slice(0, -1)}'.`);
  }
  if (opts.min !== undefined && parsed < opts.min) {
    throw new Error(`CRITICAL: Flag '${prefix.slice(0, -1)}' must be >= ${opts.min} (got ${parsed}).`);
  }
  return parsed;
}

/**
 * Formats a complete assignment record as a compact `k=v` string.
 * @param {Record<string, string | number | string[]>} assignment
 * @returns {string}
 */
function formatAssignment(assignment) {
  return Object.entries(assignment)
    .map(([k, v]) => `${k}=${Array.isArray(v) ? `[${v.join(",")}]` : v}`)
    .join(", ");
}

/**
 * Builds the `fixedSelections` map for `solve` / batch `compile` according to `--ignore-locked` and `--keep-selected`.
 * @param {Record<string, any>} decisions
 * @param {{ ignoreLocked?: boolean, keepSelected?: boolean }} opts
 * @returns {Record<string, string | number | string[] | null>}
 */
function buildFixedSelections(decisions, opts) {
  /** @type {Record<string, string | number | string[] | null>} */
  const fixed = {};
  for (const [id, d] of Object.entries(decisions)) {
    if (!opts.ignoreLocked && d.status === "locked" && d.selected !== null && d.selected !== undefined) {
      fixed[id] = d.selected;
    } else if (opts.keepSelected && d.selected !== null && d.selected !== undefined) {
      fixed[id] = d.selected;
    } else {
      fixed[id] = null;
    }
  }
  return fixed;
}

/**
 * Validates a single parsed MDO document string via the unified AST pipeline and returns a human-readable summary.
 * @param {string} rawSource
 * @param {string} [label]
 * @param {{ strict?: boolean }} [opts={}]
 * @returns {string}
 */
function formatValidationSummary(rawSource, label, opts = {}) {
  const { tree, metadata, constraintGraph } = parseMdoAst(rawSource);
  const resolved = constraintGraph.resolved;
  if (opts.strict && (!resolved.isSatisfiable || resolved.conflicts.length > 0)) {
    const detail = resolved.conflicts.length > 0
      ? resolved.conflicts.join("; ")
      : "No valid completion exists for current selections.";
    throw new Error(`CRITICAL: Strict validation failed for '${metadata.title}': ${detail}`);
  }
  if (opts.strict) {
    const whenGuards = collectWhenGuardsFromTree(tree);
    const viability = checkStrictPhiViability(metadata, whenGuards, { failFast: true });
    if (!viability.ok && viability.violations.length > 0) {
      throw new Error(
        `CRITICAL: Strict validation failed for '${metadata.title}': ${viability.violations[0].message}`
      );
    }
  }
  const total = Object.keys(metadata.decisions).length;
  const locked = Object.values(metadata.decisions).filter((d) => d.status === "locked").length;
  const prefix = label ? `VALID: '${metadata.title}' [${label}]` : `VALID: '${metadata.title}'`;
  return `${prefix} (${total} decisions, ${locked} locked, ${resolved.conflicts.length} conflicts)`;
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
      "CRITICAL: Usage: mdo-cli <validate|stats|compile|materialize|render-html|solve> <input.mdo|input.opt.md> [output] [flags]"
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
      `CRITICAL: Unknown CLI command '${command}' (expected: validate, stats, compile, materialize, render-html, solve).`
    );
  }
  if (typeof inputPath !== "string" || !inputPath.trim()) {
    throw new TypeError("CRITICAL: Input path must be a non-empty string.");
  }

  const flags = rest.filter((arg) => arg.startsWith("--"));
  const positional = rest.filter((arg) => !arg.startsWith("--"));
  assertKnownFlags(command, flags);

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

  if (command === "stats") {
    const { metadata, constraintGraph } = parseMdoAst(rawSource);
    const asJson = flags.includes("--json");
    const respectLocked = flags.includes("--respect-locked");
    const maxCount = /** @type {number} */ (
      parseIntFlag(flags, "--max-count=", { min: 1, defaultValue: 100_000 })
    );

    const crossProduct = computeDesignSpaceCrossProduct(metadata.decisions);
    const feasibleCount = countSatSolutions(metadata, { maxCount });
    const pruningRatio =
      crossProduct.crossProductSize > 0
        ? feasibleCount.count / crossProduct.crossProductSize
        : 0;

    /** @type {{ count: number, exact: boolean } | undefined} */
    let lockedFeasibleCount;
    /** @type {number | undefined} */
    let lockedPruningRatio;
    if (respectLocked) {
      const lockedFixed = buildFixedSelections(metadata.decisions, {
        ignoreLocked: false,
        keepSelected: false,
      });
      lockedFeasibleCount = countSatSolutions(metadata, {
        fixedSelections: lockedFixed,
        maxCount,
      });
      lockedPruningRatio =
        crossProduct.crossProductSize > 0
          ? lockedFeasibleCount.count / crossProduct.crossProductSize
          : 0;
    }

    const decisionCount = Object.keys(metadata.decisions).length;
    const lockedCount = Object.values(metadata.decisions).filter((d) => d.status === "locked").length;
    const payload = {
      title: metadata.title,
      decisionCount,
      lockedCount,
      constraintCount: constraintGraph.expressions.length,
      crossProductSize: crossProduct.crossProductSize,
      crossProductSizeExact: crossProduct.crossProductSizeExact,
      isSafeInteger: crossProduct.isSafeInteger,
      decisionDomainSizes: crossProduct.decisionDomainSizes,
      feasibleCount,
      pruningRatio,
      ...(respectLocked ? { lockedFeasibleCount, lockedPruningRatio } : {}),
    };

    const summary = asJson
      ? JSON.stringify(payload)
      : `STATS: '${metadata.title}' (decisions=${decisionCount}, crossProduct=${crossProduct.crossProductSizeExact}, feasible=${feasibleCount.count}${feasibleCount.exact ? "" : "+"}, pruningRatio=${pruningRatio.toFixed(6)}${respectLocked && lockedFeasibleCount ? `, lockedFeasible=${lockedFeasibleCount.count}${lockedFeasibleCount.exact ? "" : "+"}` : ""})`;
    writeOut(summary);
    return { command, summary };
  }

  if (command === "solve") {
    const { metadata } = parseMdoAst(rawSource);
    const keepSelected = flags.includes("--keep-selected");
    const ignoreLocked = flags.includes("--ignore-locked");
    const asJson = flags.includes("--json");
    const sampleCount = parseIntFlag(flags, "--sample=", { min: 1 });
    const seed = parseIntFlag(flags, "--seed=", { defaultValue: 42 });
    const fixed = buildFixedSelections(metadata.decisions, { ignoreLocked, keepSelected });

    if (sampleCount !== undefined) {
      const assignments = sampleSatAssignments(metadata, {
        count: sampleCount,
        fixedSelections: fixed,
        seed,
      });
      if (assignments.length === 0) {
        throw new Error("CRITICAL: No valid assignment satisfies all constraints.");
      }
      const summary = asJson
        ? JSON.stringify({
            satisfiable: true,
            requested: sampleCount,
            count: assignments.length,
            exhaustive: assignments.length < sampleCount,
            assignments,
          })
        : assignments
            .map((a, idx) => `SOLVED [${idx + 1}/${assignments.length}]: ${formatAssignment(a)}`)
            .join("\n");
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
      : `SOLVED: ${formatAssignment(sat.assignment)}`;
    writeOut(summary);
    return { command, summary };
  }

  if (command === "compile") {
    const sampleCount = parseIntFlag(flags, "--sample=", { min: 1 });
    if (sampleCount !== undefined) {
      if (!positional[0]) {
        throw new Error(
          "CRITICAL: 'compile --sample=<K>' requires an explicit <outputDir> directory path."
        );
      }
      const outDir = path.resolve(positional[0]);
      if (fs.existsSync(outDir) && !fs.statSync(outDir).isDirectory()) {
        throw new Error(
          `CRITICAL: Output path '${positional[0]}' must be a directory when using --sample.`
        );
      }
      const { metadata } = parseMdoAst(rawSource);
      const keepSelected = flags.includes("--keep-selected");
      const ignoreLocked = flags.includes("--ignore-locked");
      const seed = parseIntFlag(flags, "--seed=", { defaultValue: 42 });
      const fixed = buildFixedSelections(metadata.decisions, { ignoreLocked, keepSelected });

      const assignments = sampleSatAssignments(metadata, {
        count: sampleCount,
        fixedSelections: fixed,
        seed,
      });
      if (assignments.length === 0) {
        throw new Error("CRITICAL: No valid assignment satisfies all constraints.");
      }

      fs.mkdirSync(outDir, { recursive: true });
      const baseName = path.basename(inputPath.trim());
      const stem = baseName.replace(/(\.opt\.md|\.mdo)$/i, "") || "variant";
      const padWidth = Math.max(3, String(assignments.length).length);

      for (let i = 0; i < assignments.length; i += 1) {
        const markdown = compileToMarkdown(rawSource, {
          overrides: assignments[i],
          requireAllSelected: true,
        });
        const idxStr = String(i + 1).padStart(padWidth, "0");
        fs.writeFileSync(path.join(outDir, `${stem}-${idxStr}.md`), markdown, "utf8");
      }

      const summary = `Compiled ${assignments.length} distinct Markdown variants to ${outDir}`;
      writeOut(summary);
      return { command, summary };
    }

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
