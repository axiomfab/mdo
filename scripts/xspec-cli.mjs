#!/usr/bin/env node
/**
 * CLI entrypoint for validating, materializing, compiling, and rendering .xspec.mdx specifications.
 * Commands:
 *   validate <input.xspec.mdx>
 *   compile <input.xspec.mdx> [output.md] [--allow-open]
 *   materialize <input.xspec.mdx> [output.xspec.mdx] [--ids=id1,id2]
 *   render-html <input.xspec.mdx> <output.html>
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseXspecDocument } from "../src/frontmatter.mjs";
import { validateXspecMetadata, resolveDecisionState } from "../src/schema.mjs";
import {
  validateXspecBody,
  materializeDecisions,
  compileToMarkdown,
} from "../src/compiler.mjs";
import { renderInteractiveHtml } from "../src/html-renderer.mjs";

/**
 * Executes the xspec CLI with injectable I/O streams for deterministic testing.
 * @param {string[]} argv
 * @param {{ stdout?: (msg: string) => void }} [io={}]
 * @returns {{ command: string, summary: string }}
 */
export function runCli(argv, io = {}) {
  if (!Array.isArray(argv) || argv.length < 2) {
    throw new Error(
      "CRITICAL: Usage: xspec-cli <validate|compile|materialize|render-html> <input.xspec.mdx> [output] [flags]"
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
  if (typeof inputPath !== "string" || !inputPath.trim()) {
    throw new TypeError("CRITICAL: Input path must be a non-empty string.");
  }

  const resolvedInput = path.resolve(inputPath);
  if (!fs.existsSync(resolvedInput)) {
    throw new Error(`CRITICAL: Input specification file does not exist: ${resolvedInput}`);
  }
  const rawSource = fs.readFileSync(resolvedInput, "utf8");

  const flags = rest.filter((arg) => arg.startsWith("--"));
  const positional = rest.filter((arg) => !arg.startsWith("--"));

  if (command === "validate") {
    const { metadata: rawMeta, body } = parseXspecDocument(rawSource);
    const metadata = validateXspecMetadata(rawMeta);
    validateXspecBody(body, metadata);
    const resolved = resolveDecisionState(metadata);
    const total = Object.keys(metadata.decisions).length;
    const locked = Object.values(metadata.decisions).filter((d) => d.status === "locked").length;
    const summary = `VALID: '${metadata.title}' (${total} decisions, ${locked} locked, ${resolved.conflicts.length} conflicts)`;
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

  if (command === "render-html") {
    if (!positional[0]) {
      throw new Error("CRITICAL: 'render-html' requires an explicit <output.html> file path.");
    }
    const html = renderInteractiveHtml(rawSource);
    const outPath = path.resolve(positional[0]);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, html, "utf8");
    const summary = `Rendered interactive HTML explorer to ${outPath}`;
    writeOut(summary);
    return { command, summary };
  }

  throw new Error(
    `CRITICAL: Unknown CLI command '${command}' (expected: validate, compile, materialize, render-html).`
  );
}

const currentFilePath = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === currentFilePath) {
  runCli(process.argv.slice(2));
}
