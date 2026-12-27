// @ts-check
/**
 * AST-backed `.mdo` / `.opt.md` compiler (`compiler.mjs`).
 * Replaces legacy regex/token scanning with `unified` + `remark-parse` +
 * `remark-frontmatter` + `remark-gfm` + `remarkDecisions` + `remarkConstraintGraph`
 * and offset-based splicing via `persistence.mjs`.
 */

import { VFile } from "vfile";
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkFrontmatter from "remark-frontmatter";
import remarkGfm from "remark-gfm";
import { remarkMathSafe } from "./remark-math-safe.mjs";
import { remarkDecisions } from "./remark-decisions.mjs";
import { remarkConstraintGraph } from "./remark-constraint-graph.mjs";
import { serializeMdoDocument } from "./frontmatter.mjs";
import { validateMdoMetadata } from "./schema.mjs";
import { spliceMaterializeDecisions } from "./persistence.mjs";

/**
 * @typedef {import("mdast").Root} MdastRoot
 * @typedef {import("./ast-types.d.ts").ParsedMdoAstResult} ParsedMdoAstResult
 * @typedef {import("./ast-types.d.ts").ValidatedMdoMetadata} ValidatedMdoMetadata
 * @typedef {import("./ast-types.d.ts").MaterializeResult} MaterializeResult
 */

/**
 * Checks whether a value is a non-null plain object.
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Checks whether an object looks like MDO frontmatter metadata (`decisions` map).
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isMetadataObject(value) {
  return isPlainObject(value) && isPlainObject(value.decisions);
}

/**
 * Parses a full `.mdo` / `.opt.md` document into a validated `mdast` tree,
 * constraint graph, and exact source offsets.
 * @param {string} rawSource
 * @param {{ overrides?: Record<string, string | number | boolean | string[] | null> }} [options={}]
 * @returns {ParsedMdoAstResult}
 */
export function parseMdoAst(rawSource, options = {}) {
  if (typeof rawSource !== "string" || !rawSource.trim()) {
    throw new TypeError("CRITICAL: parseMdoAst requires a non-empty rawSource string.");
  }
  if (!isPlainObject(options)) {
    throw new TypeError("CRITICAL: parseMdoAst options must be a plain object.");
  }
  for (const key of Object.keys(options)) {
    if (key !== "overrides") {
      throw new TypeError(`CRITICAL: Unknown option '${key}' in parseMdoAst.`);
    }
  }
  if (options.overrides !== undefined && !isPlainObject(options.overrides)) {
    throw new TypeError("CRITICAL: parseMdoAst options.overrides must be a plain object.");
  }

  const file = new VFile(rawSource);
  const processor = unified()
    .use(remarkParse)
    .use(remarkFrontmatter, ["yaml"])
    .use(remarkGfm)
    .use(remarkMathSafe)
    .use(remarkDecisions)
    .use(remarkConstraintGraph, {
      ...(options.overrides !== undefined ? { overrides: options.overrides } : {}),
    });

  const parsedTree = processor.parse(file);
  const transformedTree = /** @type {MdastRoot} */ (processor.runSync(parsedTree, file));

  const metadata = file.data.mdoMetadata;
  const constraintGraph = file.data.mdoConstraintGraph;
  const frontmatterOffsets = file.data.mdoFrontmatterOffsets;
  if (!metadata || !constraintGraph || !frontmatterOffsets) {
    throw new Error("CRITICAL: parseMdoAst failed to attach complete MDO graph metadata to VFile.");
  }

  return {
    tree: transformedTree,
    file,
    metadata,
    constraintGraph,
    frontmatterOffsets,
  };
}

/**
 * Validates Markdown body syntax, decision/choice/when/constraint references,
 * and returns the transformed `mdast` Root tree with exact line/column/offset positions.
 * @param {string} body
 * @param {ValidatedMdoMetadata} metadata
 * @param {{ overrides?: Record<string, string | number | boolean | string[] | null> }} [options={}]
 * @returns {MdastRoot}
 */
export function validateMdoBody(body, metadata, options = {}) {
  if (typeof body !== "string") {
    throw new TypeError("CRITICAL: validateMdoBody requires body to be a string.");
  }
  if (!isPlainObject(metadata)) {
    throw new TypeError("CRITICAL: validateMdoBody requires a metadata object.");
  }
  if (!isPlainObject(options)) {
    throw new TypeError("CRITICAL: validateMdoBody options must be a plain object.");
  }
  for (const key of Object.keys(options)) {
    if (key !== "overrides") {
      throw new TypeError(`CRITICAL: Unknown option '${key}' in validateMdoBody.`);
    }
  }

  const validatedMeta = /** @type {ValidatedMdoMetadata} */ (validateMdoMetadata(metadata));
  const file = new VFile(body);
  const processor = unified()
    .use(remarkParse)
    .use(remarkGfm)
    .use(remarkMathSafe)
    .use(remarkDecisions)
    .use(remarkConstraintGraph, {
      metadata: validatedMeta,
      ...(options.overrides !== undefined ? { overrides: options.overrides } : {}),
    });

  const parsedTree = processor.parse(file);
  return /** @type {MdastRoot} */ (processor.runSync(parsedTree, file));
}

/**
 * Normalizes `(rawSource, options)` vs legacy `(body, metadata, options)` arguments.
 * @param {string} sourceOrBody
 * @param {unknown} [secondArg]
 * @param {unknown} [thirdArg]
 * @returns {{
 *   rawSource: string,
 *   options: {
 *     decisions?: string[],
 *     decisionIds?: string[],
 *     onlyLocked?: boolean,
 *     requireAllSelected?: boolean,
 *     appendDecisionRecords?: boolean,
 *     overrides?: Record<string, string | number | boolean | string[] | null>
 *   }
 * }}
 */
function normalizeSourceAndOptions(sourceOrBody, secondArg, thirdArg) {
  if (typeof sourceOrBody !== "string" || !sourceOrBody.trim()) {
    throw new TypeError("CRITICAL: Compiler input must be a non-empty string.");
  }

  if (isMetadataObject(secondArg)) {
    const validatedMeta = validateMdoMetadata(secondArg);
    const opts = thirdArg === undefined ? {} : thirdArg;
    if (!isPlainObject(opts)) {
      throw new TypeError("CRITICAL: options must be a plain object.");
    }
    const rawSource = serializeMdoDocument(validatedMeta, sourceOrBody);
    return {
      rawSource,
      options: /** @type {{ decisions?: string[], decisionIds?: string[], onlyLocked?: boolean, requireAllSelected?: boolean, appendDecisionRecords?: boolean, overrides?: Record<string, string | number | boolean | string[] | null> }} */ (
        opts
      ),
    };
  }

  if (secondArg !== undefined && !isPlainObject(secondArg)) {
    throw new TypeError("CRITICAL: options must be a plain object.");
  }
  if (thirdArg !== undefined) {
    throw new TypeError("CRITICAL: Unexpected third argument when calling with rawSource.");
  }

  return {
    rawSource: sourceOrBody,
    options: /** @type {{ decisions?: string[], decisionIds?: string[], onlyLocked?: boolean, requireAllSelected?: boolean, appendDecisionRecords?: boolean, overrides?: Record<string, string | number | boolean | string[] | null> }} */ (
      secondArg || {}
    ),
  };
}

/**
 * Materializes selected (or locked) decisions in an `.mdo` / `.opt.md` document via AST offset splicing.
 * Supports `(rawSource, options = {})` or `(body, metadata, options = {})`.
 * @param {string} sourceOrBody
 * @param {unknown} [secondArg]
 * @param {unknown} [thirdArg]
 * @returns {MaterializeResult}
 */
export function materializeDecisions(sourceOrBody, secondArg, thirdArg) {
  const { rawSource, options } = normalizeSourceAndOptions(sourceOrBody, secondArg, thirdArg);
  for (const key of Object.keys(options)) {
    if (
      key !== "decisions" &&
      key !== "decisionIds" &&
      key !== "onlyLocked" &&
      key !== "appendDecisionRecords" &&
      key !== "overrides"
    ) {
      throw new TypeError(`CRITICAL: Unknown option '${key}' in materializeDecisions.`);
    }
  }

  const parsedAst = parseMdoAst(
    rawSource,
    options.overrides !== undefined ? { overrides: options.overrides } : {}
  );
  const onlyLocked =
    options.onlyLocked !== undefined
      ? options.onlyLocked
      : options.decisionIds === undefined && options.decisions === undefined;

  return spliceMaterializeDecisions(rawSource, {
    parsedAst,
    ...(options.decisionIds !== undefined ? { decisionIds: options.decisionIds } : {}),
    ...(options.decisions !== undefined ? { decisions: options.decisions } : {}),
    onlyLocked,
    ...(options.appendDecisionRecords !== undefined
      ? { appendDecisionRecords: options.appendDecisionRecords }
      : {}),
  });
}

/**
 * Compiles a resolved `.mdo` / `.opt.md` document into clean static Markdown (`.md`).
 * Supports `(rawSource, options = {})` or `(body, metadata, options = {})`.
 * @param {string} sourceOrBody
 * @param {unknown} [secondArg]
 * @param {unknown} [thirdArg]
 * @returns {string}
 */
export function compileToMarkdown(sourceOrBody, secondArg, thirdArg) {
  const { rawSource, options } = normalizeSourceAndOptions(sourceOrBody, secondArg, thirdArg);
  for (const key of Object.keys(options)) {
    if (
      key !== "decisions" &&
      key !== "decisionIds" &&
      key !== "requireAllSelected" &&
      key !== "appendDecisionRecords" &&
      key !== "overrides"
    ) {
      throw new TypeError(`CRITICAL: Unknown option '${key}' in compileToMarkdown.`);
    }
  }
  if (options.requireAllSelected !== undefined && typeof options.requireAllSelected !== "boolean") {
    throw new TypeError("CRITICAL: options.requireAllSelected must be a boolean.");
  }

  const parsedAst = parseMdoAst(
    rawSource,
    options.overrides !== undefined ? { overrides: options.overrides } : {}
  );
  const allIds = Object.keys(parsedAst.metadata.decisions);
  const explicitIds = options.decisionIds !== undefined ? options.decisionIds : options.decisions;
  const targetIds = explicitIds ?? allIds;

  if (options.requireAllSelected !== false) {
    const unselected = targetIds.filter(
      (id) =>
        parsedAst.constraintGraph.resolved.effectiveSelections[id] === null ||
        parsedAst.constraintGraph.resolved.effectiveSelections[id] === undefined
    );
    if (unselected.length > 0) {
      throw new Error(
        `CRITICAL: Cannot compile to Markdown while decisions remain unselected: [${unselected.join(", ")}].`
      );
    }
  }

  // A valid zero-decision document (`decisions: {}`) has nothing to select; materialize it fully
  // (strip frontmatter, evaluate constant body tags) instead of passing an empty `decisionIds`.
  const isZeroDecisionDoc = explicitIds === undefined && allIds.length === 0;
  const result = spliceMaterializeDecisions(rawSource, {
    parsedAst,
    ...(isZeroDecisionDoc ? { onlyLocked: false } : { decisionIds: targetIds }),
    allowUndecided: options.requireAllSelected === false,
    ...(options.appendDecisionRecords !== undefined
      ? { appendDecisionRecords: options.appendDecisionRecords }
      : {}),
  });
  return result.output;
}

export default parseMdoAst;
