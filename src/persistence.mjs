// @ts-check
/**
 * Offset-based `.mdo` / `.opt.md` persistence module (`persistence.mjs`).
 * Applies surgical byte/character range edits computed from frontmatter offsets and
 * `mdast` `node.position` spans so unrelated comments, whitespace, and prose remain untouched.
 */

import { visit } from "unist-util-visit";
import { formatCommentsYamlBlock } from "./frontmatter.mjs";
import { computeConfidencePercentages } from "./schema.mjs";
import {
  parseConstraintExpr,
  parseLinearExpr,
  collectConstraintDecisionIds,
  normalizeLinearAst,
} from "./sat-solver.mjs";
import { resolveChoiceValue } from "./rehype-mdo.mjs";
import { evaluateWhenExpression, simplifyWhenExpression } from "./when-evaluator.mjs";

/**
 * @typedef {import("mdast").Root} MdastRoot
 * @typedef {import("mdast").RootContent} MdastRootContent
 * @typedef {import("./ast-types.d.ts").DecisionNode} DecisionNode
 * @typedef {import("./ast-types.d.ts").ChoiceNode} ChoiceNode
 * @typedef {import("./ast-types.d.ts").WhenNode} WhenNode
 * @typedef {import("./ast-types.d.ts").ConstraintNode} ConstraintNode
 * @typedef {import("./ast-types.d.ts").OffsetEdit} OffsetEdit
 * @typedef {import("./ast-types.d.ts").ParsedMdoAstResult} ParsedMdoAstResult
 * @typedef {import("./ast-types.d.ts").ValidatedMdoMetadata} ValidatedMdoMetadata
 * @typedef {import("./ast-types.d.ts").ResolvedDecisionState} ResolvedDecisionState
 * @typedef {import("./ast-types.d.ts").MdoCommentEntry} MdoCommentEntry
 * @typedef {import("./ast-types.d.ts").DecisionFieldOffsets} DecisionFieldOffsets
 * @typedef {import("./ast-types.d.ts").MaterializeResult} MaterializeResult
 */

const RESERVED_YAML_WORDS = new Set(["true", "false", "null", "yes", "no", "on", "off", "~"]);

/**
 * Checks whether a value is a non-null plain object.
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Type guard verifying a `ParsedMdoAstResult` structure before offset splicing.
 * @param {unknown} value
 * @returns {value is ParsedMdoAstResult}
 */
function isParsedAstResult(value) {
  return (
    isPlainObject(value) &&
    isPlainObject(value.tree) &&
    isPlainObject(value.metadata) &&
    isPlainObject(value.frontmatterOffsets) &&
    isPlainObject(value.constraintGraph)
  );
}

/**
 * Validates and narrows a `ParsedMdoAstResult` structure before offset splicing.
 * @param {unknown} parsedAst
 * @param {string} caller
 * @returns {ParsedMdoAstResult}
 */
function assertParsedAst(parsedAst, caller) {
  if (!isParsedAstResult(parsedAst)) {
    throw new TypeError(`CRITICAL: ${caller} requires a valid ParsedMdoAstResult.`);
  }
  return parsedAst;
}

/**
 * Formats an option ID or nullable scalar for clean single-line YAML frontmatter replacement.
 * @param {string | null} value
 * @returns {string}
 */
function formatSelectedYamlScalar(value) {
  if (value === null) {
    return "null";
  }
  if (/^[a-zA-Z0-9_-]+$/.test(value) && !RESERVED_YAML_WORDS.has(value.toLowerCase()) && !/^-?\d+(\.\d+)?$/.test(value)) {
    return value;
  }
  return JSON.stringify(value);
}

/**
 * Applies a set of non-overlapping character offset edits to `rawSource`.
 * @param {string} rawSource
 * @param {OffsetEdit[]} edits
 * @returns {string}
 */
export function applyOffsetEdits(rawSource, edits) {
  if (typeof rawSource !== "string") {
    throw new TypeError("CRITICAL: applyOffsetEdits requires rawSource to be a string.");
  }
  if (!Array.isArray(edits)) {
    throw new TypeError("CRITICAL: applyOffsetEdits requires edits to be an array.");
  }

  if (edits.length === 0) {
    return rawSource;
  }

  /** @type {OffsetEdit[]} */
  const validated = edits.map((edit, idx) => {
    if (!isPlainObject(edit)) {
      throw new TypeError(`CRITICAL: OffsetEdit at index ${idx} must be a plain object.`);
    }
    const { startOffset, endOffset, newText } = edit;
    if (
      typeof startOffset !== "number" ||
      !Number.isInteger(startOffset) ||
      startOffset < 0
    ) {
      throw new RangeError(`CRITICAL: OffsetEdit[${idx}].startOffset must be a non-negative integer.`);
    }
    if (
      typeof endOffset !== "number" ||
      !Number.isInteger(endOffset) ||
      endOffset < startOffset ||
      endOffset > rawSource.length
    ) {
      throw new RangeError(
        `CRITICAL: OffsetEdit[${idx}] range [${startOffset}, ${endOffset}) exceeds source length ${rawSource.length}.`
      );
    }
    if (typeof newText !== "string") {
      throw new TypeError(`CRITICAL: OffsetEdit[${idx}].newText must be a string.`);
    }
    return { startOffset, endOffset, newText };
  });

  const sortedDesc = [...validated].sort((a, b) => {
    if (b.startOffset !== a.startOffset) {
      return b.startOffset - a.startOffset;
    }
    return b.endOffset - a.endOffset;
  });

  // Check ascending non-overlap invariant for clearer diagnostics
  const sortedAsc = [...sortedDesc].reverse();
  for (let i = 1; i < sortedAsc.length; i += 1) {
    const prev = sortedAsc[i - 1];
    const curr = sortedAsc[i];
    if (curr.startOffset < prev.endOffset) {
      throw new Error(
        `CRITICAL: Overlapping OffsetEdit ranges [${prev.startOffset}, ${prev.endOffset}) and [${curr.startOffset}, ${curr.endOffset}).`
      );
    }
    if (
      prev.startOffset === prev.endOffset &&
      curr.startOffset === curr.endOffset &&
      prev.startOffset === curr.startOffset
    ) {
      throw new Error(
        `CRITICAL: Duplicate zero-width OffsetEdit at offset ${curr.startOffset}.`
      );
    }
  }

  let result = rawSource;
  for (const edit of sortedDesc) {
    result = result.slice(0, edit.startOffset) + edit.newText + result.slice(edit.endOffset);
  }
  return result;
}

/**
 * Splices an updated `selected` option (or `null`) into frontmatter via exact offsets.
 * @param {string} rawSource
 * @param {string} decisionId
 * @param {string | null} selectedOptionId
 * @param {ParsedMdoAstResult} parsedAst
 * @returns {{ output: string, edits: OffsetEdit[] }}
 */
export function spliceDecisionSelection(rawSource, decisionId, selectedOptionId, parsedAst) {
  if (typeof rawSource !== "string" || !rawSource) {
    throw new TypeError("CRITICAL: spliceDecisionSelection requires a non-empty rawSource string.");
  }
  if (typeof decisionId !== "string" || !decisionId.trim()) {
    throw new TypeError("CRITICAL: spliceDecisionSelection requires a non-empty decisionId.");
  }
  if (selectedOptionId !== null && (typeof selectedOptionId !== "string" || !selectedOptionId.trim())) {
    throw new TypeError("CRITICAL: selectedOptionId must be null or a non-empty string.");
  }
  const ast = assertParsedAst(parsedAst, "spliceDecisionSelection");

  const decisionDef = ast.metadata.decisions[decisionId];
  if (!decisionDef) {
    throw new Error(`CRITICAL: Unknown decision '${decisionId}' in spliceDecisionSelection.`);
  }
  if (decisionDef.status === "locked") {
    throw new Error(`CRITICAL: Decision '${decisionId}' is locked and cannot change selection.`);
  }
  if (
    selectedOptionId !== null &&
    !Object.prototype.hasOwnProperty.call(decisionDef.options, selectedOptionId)
  ) {
    throw new Error(
      `CRITICAL: Option '${selectedOptionId}' does not exist on decision '${decisionId}'.`
    );
  }

  const decOffsets = ast.frontmatterOffsets.decisions[decisionId];
  if (!decOffsets) {
    throw new Error(`CRITICAL: Missing frontmatter offsets for decision '${decisionId}'.`);
  }

  const formatted = formatSelectedYamlScalar(selectedOptionId);
  const eol = ast.frontmatterOffsets.eol;
  /** @type {OffsetEdit} */
  const edit = decOffsets.selected
    ? {
        startOffset: decOffsets.selected.startOffset,
        endOffset: decOffsets.selected.endOffset,
        newText: formatted,
      }
    : {
        startOffset: decOffsets.statusLineEndOffset,
        endOffset: decOffsets.statusLineEndOffset,
        newText: `    selected: ${formatted}${eol}`,
      };

  const edits = [edit];
  return { output: applyOffsetEdits(rawSource, edits), edits };
}

/**
 * Helper building non-overlapping frontmatter edits for updating/inserting a decision's fields.
 * @param {DecisionFieldOffsets} decOffsets
 * @param {"\n" | "\r\n"} eol
 * @param {{ status?: "open" | "locked", selected?: string | null, rationale?: string }} fields
 * @returns {OffsetEdit[]}
 */
function buildDecisionFieldEdits(decOffsets, eol, fields) {
  /** @type {OffsetEdit[]} */
  const edits = [];
  /** @type {string[]} */
  const insertLines = [];

  if (fields.status !== undefined) {
    if (decOffsets.status) {
      edits.push({
        startOffset: decOffsets.status.startOffset,
        endOffset: decOffsets.status.endOffset,
        newText: fields.status,
      });
    } else {
      insertLines.push(`    status: ${fields.status}${eol}`);
    }
  }

  if (fields.selected !== undefined) {
    const formatted = formatSelectedYamlScalar(fields.selected);
    if (decOffsets.selected) {
      edits.push({
        startOffset: decOffsets.selected.startOffset,
        endOffset: decOffsets.selected.endOffset,
        newText: formatted,
      });
    } else {
      insertLines.push(`    selected: ${formatted}${eol}`);
    }
  }

  if (fields.rationale !== undefined) {
    const formattedRationale = JSON.stringify(fields.rationale);
    if (decOffsets.rationale) {
      edits.push({
        startOffset: decOffsets.rationale.startOffset,
        endOffset: decOffsets.rationale.endOffset,
        newText: formattedRationale,
      });
    } else {
      insertLines.push(`    rationale: ${formattedRationale}${eol}`);
    }
  }

  if (insertLines.length > 0) {
    edits.push({
      startOffset: decOffsets.statusLineEndOffset,
      endOffset: decOffsets.statusLineEndOffset,
      newText: insertLines.join(""),
    });
  }

  return edits;
}

/**
 * Splices updated `status` ("open" | "locked"), and optional `selected` / `rationale`, into frontmatter.
 * @param {string} rawSource
 * @param {string} decisionId
 * @param {"open" | "locked"} nextStatus
 * @param {{ parsedAst?: ParsedMdoAstResult, selected?: string | null, rationale?: string }} [options={}]
 * @returns {{ output: string, edits: OffsetEdit[] }}
 */
export function spliceDecisionStatus(rawSource, decisionId, nextStatus, options = {}) {
  if (typeof rawSource !== "string" || !rawSource) {
    throw new TypeError("CRITICAL: spliceDecisionStatus requires a non-empty rawSource string.");
  }
  if (typeof decisionId !== "string" || !decisionId.trim()) {
    throw new TypeError("CRITICAL: spliceDecisionStatus requires a non-empty decisionId.");
  }
  if (nextStatus !== "open" && nextStatus !== "locked") {
    throw new TypeError("CRITICAL: nextStatus must be 'open' or 'locked'.");
  }
  if (!isPlainObject(options)) {
    throw new TypeError("CRITICAL: spliceDecisionStatus options must be a plain object.");
  }
  for (const key of Object.keys(options)) {
    if (key !== "parsedAst" && key !== "selected" && key !== "rationale") {
      throw new TypeError(`CRITICAL: Unknown option '${key}' in spliceDecisionStatus.`);
    }
  }

  const ast = assertParsedAst(options.parsedAst, "spliceDecisionStatus");
  const decisionDef = ast.metadata.decisions[decisionId];
  if (!decisionDef) {
    throw new Error(`CRITICAL: Unknown decision '${decisionId}' in spliceDecisionStatus.`);
  }

  if (options.selected !== undefined) {
    if (options.selected !== null && (typeof options.selected !== "string" || !options.selected.trim())) {
      throw new TypeError("CRITICAL: options.selected must be null or a non-empty string.");
    }
    if (
      options.selected !== null &&
      !Object.prototype.hasOwnProperty.call(decisionDef.options, options.selected)
    ) {
      throw new Error(
        `CRITICAL: Option '${options.selected}' does not exist on decision '${decisionId}'.`
      );
    }
  }
  if (options.rationale !== undefined && typeof options.rationale !== "string") {
    throw new TypeError("CRITICAL: options.rationale must be a string.");
  }

  const effectiveSelected = options.selected !== undefined ? options.selected : decisionDef.selected;
  if (nextStatus === "locked" && effectiveSelected === null) {
    throw new Error(
      `CRITICAL: Cannot lock decision '${decisionId}' when no option is selected.`
    );
  }

  const decOffsets = ast.frontmatterOffsets.decisions[decisionId];
  if (!decOffsets) {
    throw new Error(`CRITICAL: Missing frontmatter offsets for decision '${decisionId}'.`);
  }

  const edits = buildDecisionFieldEdits(decOffsets, ast.frontmatterOffsets.eol, {
    status: nextStatus,
    selected: options.selected,
    rationale: options.rationale,
  });

  return { output: applyOffsetEdits(rawSource, edits), edits };
}

/**
 * Validates comment list items before serializing into frontmatter.
 * @param {MdoCommentEntry[]} comments
 * @returns {Array<Record<string, unknown>>}
 */
function validateCommentEntries(comments) {
  if (!Array.isArray(comments)) {
    throw new TypeError("CRITICAL: comments must be an array.");
  }
  return comments.map((entry, idx) => {
    if (!isPlainObject(entry)) {
      throw new TypeError(`CRITICAL: comments[${idx}] must be a plain object.`);
    }
    if (typeof entry.id !== "string" || !entry.id.trim()) {
      throw new TypeError(`CRITICAL: comments[${idx}].id must be a non-empty string.`);
    }
    if (typeof entry.target !== "string" || !entry.target.trim()) {
      throw new TypeError(`CRITICAL: comments[${idx}].target must be a non-empty string.`);
    }
    if (typeof entry.text !== "string" || !entry.text.trim()) {
      throw new TypeError(`CRITICAL: comments[${idx}].text must be a non-empty string.`);
    }
    if (typeof entry.resolved !== "boolean") {
      throw new TypeError(`CRITICAL: comments[${idx}].resolved must be a boolean.`);
    }
    return {
      id: entry.id.trim(),
      target: entry.target.trim(),
      text: entry.text,
      resolved: entry.resolved,
      ...(entry.quote !== undefined ? { quote: String(entry.quote) } : {}),
      ...(entry.author !== undefined ? { author: String(entry.author) } : {}),
      ...(entry.created_at !== undefined ? { created_at: String(entry.created_at) } : {}),
    };
  });
}

/**
 * Splices updated `comments` into frontmatter while leaving all other lines untouched.
 * @param {string} rawSource
 * @param {MdoCommentEntry[]} comments
 * @param {ParsedMdoAstResult} parsedAst
 * @returns {{ output: string, edits: OffsetEdit[] }}
 */
export function spliceCommentsUpdate(rawSource, comments, parsedAst) {
  if (typeof rawSource !== "string" || !rawSource) {
    throw new TypeError("CRITICAL: spliceCommentsUpdate requires a non-empty rawSource string.");
  }
  const ast = assertParsedAst(parsedAst, "spliceCommentsUpdate");
  const normalizedComments = validateCommentEntries(comments);
  const blockText = formatCommentsYamlBlock(normalizedComments, ast.frontmatterOffsets.eol);

  const existingBlock = ast.frontmatterOffsets.commentsBlock;
  /** @type {OffsetEdit[]} */
  const edits = [];

  if (existingBlock) {
    edits.push({
      startOffset: existingBlock.startOffset,
      endOffset: existingBlock.endOffset,
      newText: blockText,
    });
  } else if (blockText.length > 0) {
    const insertAt = ast.frontmatterOffsets.closingFenceStartOffset;
    edits.push({
      startOffset: insertAt,
      endOffset: insertAt,
      newText: blockText,
    });
  }

  return { output: applyOffsetEdits(rawSource, edits), edits };
}

/**
 * Checks whether a constraint expression references at least one materialized decision ID.
 * @param {string} expr
 * @param {ValidatedMdoMetadata} metadata
 * @param {Set<string>} targetSet
 * @returns {boolean}
 */
function constraintReferencesMaterializedDecision(expr, metadata, targetSet) {
  const ast = parseConstraintExpr(expr, metadata.decisions);
  for (const id of collectConstraintDecisionIds(ast)) {
    if (targetSet.has(id)) {
      return true;
    }
  }
  return false;
}

/**
 * Cofactors a linear objective AST against materialized decisions and serializes the residual expression.
 * Returns `null` when no remaining decision terms survive.
 * @param {string} expr
 * @param {ValidatedMdoMetadata} metadata
 * @param {Set<string>} targetSet
 * @param {Record<string, string | null>} effectiveSelections
 * @returns {{ changed: boolean, newExpr: string | null }}
 */
function cofactorObjectiveForMaterialization(expr, metadata, targetSet, effectiveSelections) {
  const { ast } = parseLinearExpr(expr, metadata.decisions);
  const refs = collectConstraintDecisionIds(ast);
  if (!refs.some((id) => targetSet.has(id))) {
    return { changed: false, newExpr: expr };
  }

  /**
   * @param {Record<string, unknown>} node
   * @returns {Record<string, unknown>}
   */
  function cofactorBool(node) {
    if (
      isPlainObject(node.attrMeta) &&
      node.attrMeta.kind === "attr_ref" &&
      !targetSet.has(String(node.attrMeta.decisionId))
    ) {
      return {
        type: "attr_ref_term",
        decisionId: String(node.attrMeta.decisionId),
        attribute: String(node.attrMeta.attribute),
      };
    }
    if (node.type === "const" || node.type === "number") return node;
    if (node.type === "atom") {
      const decId = String(node.decisionId);
      if (!targetSet.has(decId)) return node;
      return { type: "const", value: effectiveSelections[decId] === String(node.optionId) };
    }
    if (node.type === "not") {
      const c = cofactorBool(/** @type {Record<string, unknown>} */ (node.child));
      if (c.type === "const") return { type: "const", value: !c.value };
      return { type: "not", child: c };
    }
    if (node.type === "linear_neg") {
      const c = cofactorBool(/** @type {Record<string, unknown>} */ (node.child));
      if (c.type === "const") return { type: "number", value: c.value ? -1 : 0 };
      return { type: "linear_neg", child: c };
    }
    if (node.type === "linear_add" || node.type === "linear_sub" || node.type === "linear_mul") {
      const l = cofactorBool(/** @type {Record<string, unknown>} */ (node.left));
      const r = cofactorBool(/** @type {Record<string, unknown>} */ (node.right));
      return {
        type: node.type,
        left: l.type === "const" ? { type: "number", value: l.value ? 1 : 0 } : l,
        right: r.type === "const" ? { type: "number", value: r.value ? 1 : 0 } : r,
      };
    }
    const l = cofactorBool(/** @type {Record<string, unknown>} */ (node.left));
    const r = cofactorBool(/** @type {Record<string, unknown>} */ (node.right));
    if (node.type === "and") {
      if ((l.type === "const" && !l.value) || (r.type === "const" && !r.value)) return { type: "const", value: false };
      if (l.type === "const" && l.value) return r;
      if (r.type === "const" && r.value) return l;
    } else if (node.type === "or") {
      if ((l.type === "const" && l.value) || (r.type === "const" && r.value)) return { type: "const", value: true };
      if (l.type === "const" && !l.value) return r;
      if (r.type === "const" && !r.value) return l;
    }
    return { type: node.type, left: l, right: r };
  }

  /**
   * @param {Record<string, unknown>} node
   * @returns {string}
   */
  function fmtBool(node) {
    if (node.type === "atom") return `${String(node.decisionId)} == ${String(node.optionId)}`;
    if (node.type === "not") {
      const c = /** @type {Record<string, unknown>} */ (node.child);
      if (c.type === "atom") return `${String(c.decisionId)} != ${String(c.optionId)}`;
      return `!(${fmtBool(c)})`;
    }
    /** @type {Record<string, string>} */
    const syms = { and: "&&", or: "||", implies: "=>", iff: "<=>" };
    const sym = syms[String(node.type)] || String(node.type);
    return `${fmtBool(/** @type {Record<string, unknown>} */ (node.left))} ${sym} ${fmtBool(/** @type {Record<string, unknown>} */ (node.right))}`;
  }

  const cofactored = cofactorBool(ast);
  const normalized = normalizeLinearAst(
    cofactored.type === "const" ? { type: "number", value: cofactored.value ? 1 : 0 } : cofactored
  );

  // Filter any terms whose expr collapsed to boolean const (folding them into constant)
  let constant = normalized.constant;
  /** @type {Array<{ coeff: number, expr: Record<string, unknown> }>} */
  const keptTerms = [];
  for (const t of normalized.terms) {
    if (t.expr.type === "const") {
      if (t.expr.value) constant += t.coeff;
    } else {
      keptTerms.push(t);
    }
  }

  if (keptTerms.length === 0) {
    return { changed: true, newExpr: null };
  }

  /** @type {string[]} */
  const parts = [];
  if (constant !== 0) {
    parts.push(String(constant));
  }
  for (const t of keptTerms) {
    const absCoeff = Math.abs(t.coeff);
    const termBody =
      t.expr.type === "attr_ref_term"
        ? `${String(t.expr.decisionId)}.${String(t.expr.attribute)}`
        : `(${fmtBool(t.expr)})`;
    const termStr = absCoeff === 1 ? termBody : `${absCoeff} * ${termBody}`;
    if (parts.length === 0) {
      parts.push(t.coeff < 0 ? `-${termStr}` : termStr);
    } else {
      parts.push(t.coeff < 0 ? `- ${termStr}` : `+ ${termStr}`);
    }
  }
  return { changed: true, newExpr: parts.join(" ") };
}

/**
 * Expands a single-tag deletion span to consume its own whole-line indentation and single newline
 * when the tag stands alone on a line, bounded strictly by `[minFloor, maxCeiling]`.
 * @param {string} rawSource
 * @param {number} tagStart
 * @param {number} tagEnd
 * @param {number} minFloor
 * @param {number} maxCeiling
 * @returns {{ startOffset: number, endOffset: number }}
 */
function computeLineAwareRemovalSpan(rawSource, tagStart, tagEnd, minFloor, maxCeiling) {
  let lineStart = tagStart;
  while (lineStart > minFloor && (rawSource[lineStart - 1] === " " || rawSource[lineStart - 1] === "\t")) {
    lineStart -= 1;
  }
  const precededByLineBreak = lineStart === 0 || rawSource[lineStart - 1] === "\n";

  let afterEnd = tagEnd;
  while (afterEnd < maxCeiling && (rawSource[afterEnd] === " " || rawSource[afterEnd] === "\t")) {
    afterEnd += 1;
  }

  let eolLen = 0;
  if (afterEnd + 1 < maxCeiling && rawSource[afterEnd] === "\r" && rawSource[afterEnd + 1] === "\n") {
    eolLen = 2;
  } else if (afterEnd < maxCeiling && rawSource[afterEnd] === "\n") {
    eolLen = 1;
  } else if (afterEnd === rawSource.length && afterEnd <= maxCeiling) {
    // At EOF with nothing after the tag on its own line
    return precededByLineBreak ? { startOffset: lineStart, endOffset: afterEnd } : { startOffset: tagStart, endOffset: tagEnd };
  }

  if (precededByLineBreak && lineStart >= minFloor && eolLen > 0) {
    return { startOffset: lineStart, endOffset: afterEnd + eolLen };
  }

  return { startOffset: tagStart, endOffset: tagEnd };
}

/**
 * Finds the nearest valid `start.offset` among subsequent sibling mdast nodes, bounded by `maxCeiling`.
 * @param {Array<MdastRootContent>} children
 * @param {number} startIndex
 * @param {number} maxCeiling
 * @returns {number}
 */
function findNextStartOffset(children, startIndex, maxCeiling) {
  for (let j = startIndex; j < children.length; j += 1) {
    const startOffset = children[j].position?.start?.offset;
    if (typeof startOffset === "number") {
      return Math.min(maxCeiling, startOffset);
    }
  }
  return maxCeiling;
}

/**
 * Walks an mdast container's children to collect exact body offset edits for selective materialization.
 * @param {string} rawSource
 * @param {Array<MdastRootContent>} children
 * @param {Set<string>} targetSet
 * @param {ValidatedMdoMetadata} metadata
 * @param {ResolvedDecisionState} resolved
 * @param {number} minFloor
 * @param {number} maxCeiling
 * @param {OffsetEdit[]} bodyEdits
 * @param {boolean} allowUndecided
 * @param {boolean} isFullyMaterialized
 * @param {Record<string, string | null>} fixedForMaterialization
 * @returns {void}
 */
function collectBodyMaterializationEdits(
  rawSource,
  children,
  targetSet,
  metadata,
  resolved,
  minFloor,
  maxCeiling,
  bodyEdits,
  allowUndecided,
  isFullyMaterialized,
  fixedForMaterialization
) {
  let cursorFloor = minFloor;

  for (let i = 0; i < children.length; i += 1) {
    const child = children[i];
    const nextCeiling = findNextStartOffset(children, i + 1, maxCeiling);

    if (child.type === "decision") {
      if (targetSet.has(child.id)) {
        const startOffset = child.position?.start?.offset;
        const endOffset = child.position?.end?.offset;
        if (typeof startOffset !== "number" || typeof endOffset !== "number") {
          throw new Error(`CRITICAL: DecisionNode '${child.id}' is missing exact source offsets.`);
        }
        const optId = resolved.effectiveSelections[child.id];
        if (!optId && !allowUndecided) {
          throw new Error(
            `CRITICAL: Cannot materialize decision '${child.id}' because no option is selected or implied.`
          );
        }
        const decDef = metadata.decisions[child.id];
        const newText = optId
          ? `**${decDef.options[optId].label}**`
          : `**[OPEN: ${decDef.label || child.id}]**`;
        bodyEdits.push({ startOffset, endOffset, newText });
        cursorFloor = Math.max(cursorFloor, endOffset);
      }
      continue;
    }

    if (child.type === "choice") {
      if (targetSet.has(child.id)) {
        const startOffset = child.position?.start?.offset;
        const endOffset = child.position?.end?.offset;
        if (typeof startOffset !== "number" || typeof endOffset !== "number") {
          throw new Error(`CRITICAL: ChoiceNode '${child.id}' is missing exact source offsets.`);
        }
        const value = resolveChoiceValue(child, metadata, resolved);
        if (value === null && !allowUndecided) {
          throw new Error(
            `CRITICAL: Cannot materialize Choice '${child.id}' while '${child.id}' is undecided.`
          );
        }
        const decDef = metadata.decisions[child.id];
        const newText = value !== null ? value : `[TBD: ${decDef.label || child.id}]`;
        bodyEdits.push({ startOffset, endOffset, newText });
        cursorFloor = Math.max(cursorFloor, endOffset);
      }
      continue;
    }

    if (child.type === "constraint") {
      if (child.source === "body" && constraintReferencesMaterializedDecision(child.expression, metadata, targetSet)) {
        const startOffset = child.position?.start?.offset;
        const endOffset = child.position?.end?.offset;
        if (typeof startOffset !== "number" || typeof endOffset !== "number") {
          throw new Error("CRITICAL: Body ConstraintNode is missing exact source offsets.");
        }
        const span = computeLineAwareRemovalSpan(rawSource, startOffset, endOffset, cursorFloor, nextCeiling);
        bodyEdits.push({ startOffset: span.startOffset, endOffset: span.endOffset, newText: "" });
        cursorFloor = Math.max(cursorFloor, span.endOffset);
      }
      continue;
    }

    if (child.type === "when") {
      const startOffset = child.position?.start?.offset;
      const endOffset = child.position?.end?.offset;
      if (typeof startOffset !== "number" || typeof endOffset !== "number") {
        throw new Error(`CRITICAL: WhenNode for '${child.expression}' is missing exact source offsets.`);
      }

      if (isFullyMaterialized) {
        const ev = evaluateWhenExpression(child.expression, metadata, resolved.effectiveSelections);
        if (ev.status !== "true") {
          const span = computeLineAwareRemovalSpan(rawSource, startOffset, endOffset, cursorFloor, nextCeiling);
          bodyEdits.push({ startOffset: span.startOffset, endOffset: span.endOffset, newText: "" });
          cursorFloor = Math.max(cursorFloor, span.endOffset);
          continue;
        }

        const openStart = startOffset;
        const openEnd = openStart + child.openRaw.length;
        const closeEnd = endOffset;
        const closeStart = closeEnd - child.closeRaw.length;

        const firstChildStart =
          child.children.length > 0 && typeof child.children[0].position?.start?.offset === "number"
            ? Math.min(closeStart, /** @type {number} */ (child.children[0].position.start.offset))
            : closeStart;

        const openSpan = computeLineAwareRemovalSpan(rawSource, openStart, openEnd, cursorFloor, firstChildStart);
        bodyEdits.push({ startOffset: openSpan.startOffset, endOffset: openSpan.endOffset, newText: "" });

        collectBodyMaterializationEdits(
          rawSource,
          /** @type {MdastRootContent[]} */ (child.children),
          targetSet,
          metadata,
          resolved,
          openSpan.endOffset,
          closeStart,
          bodyEdits,
          allowUndecided,
          isFullyMaterialized,
          fixedForMaterialization
        );

        const lastChildEnd =
          child.children.length > 0 &&
          typeof child.children[child.children.length - 1].position?.end?.offset === "number"
            ? Math.max(
                openSpan.endOffset,
                /** @type {number} */ (child.children[child.children.length - 1].position?.end?.offset)
              )
            : openSpan.endOffset;

        const closeSpan = computeLineAwareRemovalSpan(rawSource, closeStart, closeEnd, lastChildEnd, nextCeiling);
        bodyEdits.push({ startOffset: closeSpan.startOffset, endOffset: closeSpan.endOffset, newText: "" });
        cursorFloor = Math.max(cursorFloor, closeSpan.endOffset);
        continue;
      }

      const simplified = simplifyWhenExpression(
        child.expression,
        metadata,
        fixedForMaterialization
      );
      if (simplified.result === "false") {
        const span = computeLineAwareRemovalSpan(rawSource, startOffset, endOffset, cursorFloor, nextCeiling);
        bodyEdits.push({ startOffset: span.startOffset, endOffset: span.endOffset, newText: "" });
        cursorFloor = Math.max(cursorFloor, span.endOffset);
        continue;
      }

      if (simplified.result === "true") {
        const openStart = startOffset;
        const openEnd = openStart + child.openRaw.length;
        const closeEnd = endOffset;
        const closeStart = closeEnd - child.closeRaw.length;

        const firstChildStart =
          child.children.length > 0 && typeof child.children[0].position?.start?.offset === "number"
            ? Math.min(closeStart, /** @type {number} */ (child.children[0].position.start.offset))
            : closeStart;

        const openSpan = computeLineAwareRemovalSpan(rawSource, openStart, openEnd, cursorFloor, firstChildStart);
        bodyEdits.push({ startOffset: openSpan.startOffset, endOffset: openSpan.endOffset, newText: "" });

        collectBodyMaterializationEdits(
          rawSource,
          /** @type {MdastRootContent[]} */ (child.children),
          targetSet,
          metadata,
          resolved,
          openSpan.endOffset,
          closeStart,
          bodyEdits,
          allowUndecided,
          isFullyMaterialized,
          fixedForMaterialization
        );

        const lastChildEnd =
          child.children.length > 0 &&
          typeof child.children[child.children.length - 1].position?.end?.offset === "number"
            ? Math.max(
                openSpan.endOffset,
                /** @type {number} */ (child.children[child.children.length - 1].position?.end?.offset)
              )
            : openSpan.endOffset;

        const closeSpan = computeLineAwareRemovalSpan(rawSource, closeStart, closeEnd, lastChildEnd, nextCeiling);
        bodyEdits.push({ startOffset: closeSpan.startOffset, endOffset: closeSpan.endOffset, newText: "" });
        cursorFloor = Math.max(cursorFloor, closeSpan.endOffset);
        continue;
      }

      const innerFloor = startOffset + child.openRaw.length;
      const innerCeiling = endOffset - child.closeRaw.length;
      if (simplified.result === "expr" && typeof simplified.expression === "string") {
        bodyEdits.push({
          startOffset,
          endOffset: innerFloor,
          newText: `<When expr="${simplified.expression}">`,
        });
      }
      collectBodyMaterializationEdits(
        rawSource,
        /** @type {MdastRootContent[]} */ (child.children),
        targetSet,
        metadata,
        resolved,
        innerFloor,
        innerCeiling,
        bodyEdits,
        allowUndecided,
        isFullyMaterialized,
        fixedForMaterialization
      );
      cursorFloor = Math.max(cursorFloor, endOffset);
      continue;
    }

    if ("children" in child && Array.isArray(child.children)) {
      const cStart = child.position?.start?.offset ?? cursorFloor;
      const cEnd = child.position?.end?.offset ?? nextCeiling;
      collectBodyMaterializationEdits(
        rawSource,
        /** @type {MdastRootContent[]} */ (child.children),
        targetSet,
        metadata,
        resolved,
        Math.max(cursorFloor, cStart),
        Math.min(nextCeiling, cEnd),
        bodyEdits,
        allowUndecided,
        isFullyMaterialized,
        fixedForMaterialization
      );
    }
  }
}

/**
 * Formats an option's `attributes` map into a compact `key: value` comma-separated summary string.
 * @param {import("./ast-types.d.ts").MdoOptionConfig} opt
 * @returns {string}
 */
function formatOptionAttributesSummary(opt) {
  if (!isPlainObject(opt.attributes)) {
    return "";
  }
  const entries = Object.entries(opt.attributes);
  if (entries.length === 0) {
    return "";
  }
  return entries.map(([key, val]) => `${key}: ${String(val)}`).join(", ");
}

/**
 * Formats a rejected alternative bullet line for the Decision Records appendix using whichever descriptive
 * fields (`confidence`, `attributes`, `pros`, `cons`, `details`, `summary`) are defined on the option.
 * @param {import("./ast-types.d.ts").MdoOptionConfig} opt
 * @param {number | undefined} pct
 * @returns {string}
 */
function formatRejectedAlternativeLine(opt, pct) {
  /** @type {string[]} */
  const parts = [];
  if (typeof pct === "number") {
    parts.push(`Confidence: ${pct}%`);
  }
  const attrSummary = formatOptionAttributesSummary(opt);
  if (attrSummary) {
    parts.push(`Attributes: ${attrSummary}`);
  }
  if (opt.pros.length > 0) {
    parts.push(`Pros: ${opt.pros.join("; ")}`);
  }
  if (opt.cons.length > 0) {
    parts.push(`Cons: ${opt.cons.join("; ")}`);
  }
  if (opt.details.length > 0) {
    parts.push(`Details: ${opt.details.join("; ")}`);
  }
  if (parts.length === 0 && opt.summary) {
    parts.push(opt.summary);
  }
  return parts.length > 0 ? `  - **${opt.label}**: ${parts.join(" | ")}` : `  - **${opt.label}**`;
}

/**
 * Formats the Decision Records appendix appended after materialization.
 * @param {ValidatedMdoMetadata} metadata
 * @param {ResolvedDecisionState} resolved
 * @param {string[]} materializedIds
 * @param {"\n" | "\r\n"} eol
 * @returns {string}
 */
function buildDecisionRecordsSection(metadata, resolved, materializedIds, eol) {
  /** @type {string[]} */
  const blocks = [];
  for (const id of materializedIds) {
    const dec = metadata.decisions[id];
    const optId = resolved.effectiveSelections[id];
    if (!optId) {
      continue;
    }
    const confidencePctMap = computeConfidencePercentages(dec);
    const chosen = dec.options[optId];
    const chosenPct = confidencePctMap ? confidencePctMap[optId] : undefined;
    const chosenAttrs = formatOptionAttributesSummary(chosen);
    const rejected = Object.entries(dec.options)
      .filter(([k]) => k !== optId)
      .map(([k, o]) => formatRejectedAlternativeLine(o, confidencePctMap ? confidencePctMap[k] : undefined));
    const statusLabel = dec.status === "locked" ? "Locked" : "Tentative";
    const lines = [
      `### Decision — ${dec.label}: ${chosen.label}`,
      `- **Status:** ${statusLabel}`,
      ...(typeof chosenPct === "number" ? [`- **Confidence:** ${chosenPct}%`] : []),
      ...(chosenAttrs ? [`- **Attributes:** ${chosenAttrs}`] : []),
      ...(dec.rationale && dec.rationale.trim() ? [`- **Rationale:** ${dec.rationale.trim()}`] : []),
      ...(chosen.summary ? [`- **Summary:** ${chosen.summary}`] : []),
      ...(chosen.details.length > 0 ? [`- **Details:** ${chosen.details.join("; ")}`] : []),
      ...(chosen.pros.length > 0 ? [`- **Accepted Pros:** ${chosen.pros.join("; ")}`] : []),
      ...(chosen.cons.length > 0 ? [`- **Accepted Trade-offs:** ${chosen.cons.join("; ")}`] : []),
      ...(rejected.length > 0 ? ["- **Rejected Alternatives:**", ...rejected] : []),
    ];
    blocks.push(lines.join(eol));
  }
  if (blocks.length === 0) {
    return "";
  }
  return `${eol}---${eol}${eol}## Decision Records${eol}${eol}${blocks.join(eol + eol)}${eol}`;
}

/**
 * Splices selective or full materialization edits across YAML frontmatter and Markdown AST nodes.
 * @param {string} rawSource
 * @param {{
 *   parsedAst?: ParsedMdoAstResult,
 *   decisions?: string[],
 *   decisionIds?: string[],
 *   onlyLocked?: boolean,
 *   allowUndecided?: boolean,
 *   appendDecisionRecords?: boolean
 * }} [options={}]
 * @returns {MaterializeResult}
 */
export function spliceMaterializeDecisions(rawSource, options = {}) {
  if (typeof rawSource !== "string" || !rawSource) {
    throw new TypeError("CRITICAL: spliceMaterializeDecisions requires a non-empty rawSource string.");
  }
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    throw new TypeError("CRITICAL: spliceMaterializeDecisions options must be a plain object.");
  }
  for (const key of Object.keys(options)) {
    if (
      key !== "parsedAst" &&
      key !== "decisions" &&
      key !== "decisionIds" &&
      key !== "onlyLocked" &&
      key !== "allowUndecided" &&
      key !== "appendDecisionRecords"
    ) {
      throw new TypeError(`CRITICAL: Unknown option '${key}' in spliceMaterializeDecisions.`);
    }
  }
  if (options.decisions !== undefined && options.decisionIds !== undefined) {
    throw new TypeError("CRITICAL: Pass either 'decisionIds' or 'decisions', not both.");
  }
  if (options.onlyLocked !== undefined && typeof options.onlyLocked !== "boolean") {
    throw new TypeError("CRITICAL: options.onlyLocked must be a boolean.");
  }
  if (options.allowUndecided !== undefined && typeof options.allowUndecided !== "boolean") {
    throw new TypeError("CRITICAL: options.allowUndecided must be a boolean.");
  }
  if (options.appendDecisionRecords !== undefined && typeof options.appendDecisionRecords !== "boolean") {
    throw new TypeError("CRITICAL: options.appendDecisionRecords must be a boolean.");
  }

  const ast = assertParsedAst(options.parsedAst, "spliceMaterializeDecisions");
  const { metadata, constraintGraph, frontmatterOffsets, tree } = ast;
  const { resolved } = constraintGraph;
  const allIds = Object.keys(metadata.decisions);
  const explicitIds = options.decisionIds !== undefined ? options.decisionIds : options.decisions;
  const allowUndecided = options.allowUndecided === true;

  /** @type {string[]} */
  let materializedIds;
  if (explicitIds !== undefined) {
    if (!Array.isArray(explicitIds) || explicitIds.length === 0) {
      throw new TypeError("CRITICAL: decisionIds must be a non-empty array of decision IDs.");
    }
    /** @type {Set<string>} */
    const seen = new Set();
    materializedIds = [];
    for (const id of explicitIds) {
      if (typeof id !== "string" || !id.trim()) {
        throw new TypeError("CRITICAL: decisionIds entries must be non-empty strings.");
      }
      if (!Object.prototype.hasOwnProperty.call(metadata.decisions, id)) {
        throw new Error(`CRITICAL: Cannot materialize unknown decision '${id}'.`);
      }
      if (!seen.has(id)) {
        seen.add(id);
        materializedIds.push(id);
      }
    }
  } else if (options.onlyLocked !== false) {
    materializedIds = allIds.filter((id) => metadata.decisions[id].status === "locked");
  } else {
    materializedIds = [...allIds];
  }

  const targetSet = new Set(materializedIds);
  const remainingIds = allIds.filter((id) => !targetSet.has(id));
  const isFullyMaterialized = remainingIds.length === 0 && targetSet.size === allIds.length;

  if (targetSet.size > 0 && !resolved.isSatisfiable) {
    throw new Error(
      `CRITICAL: Cannot materialize decisions while SAT constraints conflict: ${resolved.conflicts.join("; ")}`
    );
  }
  if (!allowUndecided) {
    for (const id of materializedIds) {
      if (!resolved.effectiveSelections[id]) {
        throw new Error(
          `CRITICAL: Cannot materialize decision '${id}' because no option is selected or implied.`
        );
      }
    }
  }

  visit(tree, (node) => {
    if (node.type === "decision" || node.type === "choice") {
      if (typeof node.position?.start?.offset !== "number") {
        throw new Error(`CRITICAL: AST node '${node.type}' is missing source position offsets.`);
      }
    }
  });

  /** @type {OffsetEdit[]} */
  const edits = [];
  const eol = frontmatterOffsets.eol;

  if (isFullyMaterialized) {
    let stripEnd = frontmatterOffsets.bodyStartOffset;
    while (
      stripEnd < rawSource.length &&
      (rawSource[stripEnd] === "\n" || rawSource[stripEnd] === "\r")
    ) {
      stripEnd += 1;
    }
    edits.push({ startOffset: 0, endOffset: stripEnd, newText: "" });
  } else if (targetSet.size > 0) {
    for (const id of materializedIds) {
      const decOffsets = frontmatterOffsets.decisions[id];
      if (!decOffsets) {
        throw new Error(`CRITICAL: Missing frontmatter offsets for decision '${id}'.`);
      }
      edits.push({
        startOffset: decOffsets.block.startOffset,
        endOffset: decOffsets.block.endOffset,
        newText: "",
      });
    }

    for (const remId of remainingIds) {
      const remDef = metadata.decisions[remId];
      const impliedOpt = resolved.effectiveSelections[remId];
      if (remDef.selected === null && impliedOpt !== null) {
        const remOffsets = frontmatterOffsets.decisions[remId];
        if (!remOffsets) {
          throw new Error(`CRITICAL: Missing frontmatter offsets for remaining decision '${remId}'.`);
        }
        edits.push(
          ...buildDecisionFieldEdits(remOffsets, eol, {
            selected: impliedOpt,
          })
        );
      }
    }

    const constraintsBlock = frontmatterOffsets.constraintsBlock;
    if (constraintsBlock && metadata.constraints.length > 0) {
      /** @type {Array<{ expr: string, index: number, drop: boolean }>} */
      const fmEvaluations = metadata.constraints.map((expr, index) => ({
        expr,
        index,
        drop: constraintReferencesMaterializedDecision(expr, metadata, targetSet),
      }));
      const kept = fmEvaluations.filter((item) => !item.drop);
      const dropped = fmEvaluations.filter((item) => item.drop);

      if (dropped.length > 0) {
        if (kept.length === 0) {
          edits.push({
            startOffset: constraintsBlock.startOffset,
            endOffset: constraintsBlock.endOffset,
            newText: "",
          });
        } else {
          const allMultiline =
            frontmatterOffsets.constraintItems.length === metadata.constraints.length &&
            frontmatterOffsets.constraintItems.every((span) => rawSource[span.startOffset] !== "[");
          const isLineLevelList =
            allMultiline &&
            frontmatterOffsets.constraintItems.every(
              (span) =>
                span.startOffset >= constraintsBlock.startOffset &&
                rawSource.slice(span.startOffset, span.endOffset).trimStart().startsWith("-")
            );

          if (isLineLevelList) {
            for (const item of dropped) {
              const span = frontmatterOffsets.constraintItems[item.index];
              edits.push({
                startOffset: span.startOffset,
                endOffset: span.endOffset,
                newText: "",
              });
            }
          } else {
            const replacement =
              `constraints:${eol}` +
              kept.map((item) => `  - ${JSON.stringify(item.expr)}`).join(eol) +
              eol;
            edits.push({
              startOffset: constraintsBlock.startOffset,
              endOffset: constraintsBlock.endOffset,
              newText: replacement,
            });
          }
        }
      }
    }

    const objectiveBlock = frontmatterOffsets.objectiveBlock;
    if (objectiveBlock && metadata.objective) {
      const cofactoredObj = cofactorObjectiveForMaterialization(
        metadata.objective.expr,
        metadata,
        targetSet,
        resolved.effectiveSelections
      );
      if (cofactoredObj.changed) {
        if (cofactoredObj.newExpr === null) {
          edits.push({
            startOffset: objectiveBlock.startOffset,
            endOffset: objectiveBlock.endOffset,
            newText: "",
          });
        } else {
          const keyName = metadata.objective.sense === "min" ? "minimize" : "maximize";
          edits.push({
            startOffset: objectiveBlock.startOffset,
            endOffset: objectiveBlock.endOffset,
            newText: `objective:${eol}  ${keyName}: ${JSON.stringify(cofactoredObj.newExpr)}${eol}`,
          });
        }
      }
    }
  }

  if (targetSet.size > 0) {
    /** @type {Record<string, string | null>} */
    const fixedForMaterialization = {};
    for (const id of allIds) {
      fixedForMaterialization[id] = targetSet.has(id)
        ? (resolved.effectiveSelections[id] ?? null)
        : null;
    }
    collectBodyMaterializationEdits(
      rawSource,
      tree.children,
      targetSet,
      metadata,
      resolved,
      frontmatterOffsets.bodyStartOffset,
      rawSource.length,
      edits,
      allowUndecided,
      isFullyMaterialized,
      fixedForMaterialization
    );
  }

  const shouldAppendRecords = isFullyMaterialized ? options.appendDecisionRecords !== false : options.appendDecisionRecords === true;
  if (shouldAppendRecords) {
    const decisionRecordsSection = buildDecisionRecordsSection(metadata, resolved, materializedIds, eol);
    if (decisionRecordsSection) {
      const leadingGap = rawSource.endsWith("\n") ? "" : eol;
      edits.push({
        startOffset: rawSource.length,
        endOffset: rawSource.length,
        newText: leadingGap + decisionRecordsSection,
      });
    }
  }

  const output = applyOffsetEdits(rawSource, edits);
  return {
    output,
    edits,
    materializedIds,
    remainingIds,
    isFullyMaterialized,
  };
}

export default applyOffsetEdits;
