// @ts-check
/**
 * Offset-based `.mdo` / `.opt.md` persistence module (`persistence.mjs`).
 * Applies surgical byte/character range edits computed from frontmatter offsets and
 * `mdast` `node.position` spans so unrelated comments, whitespace, and prose remain untouched.
 */

import { visit } from "unist-util-visit";
import { formatCommentsYamlBlock } from "./frontmatter.mjs";
import { computeConfidencePercentages, computePermutationConfidence, computeNumericConfidence } from "./schema.mjs";
import {
  parseConstraintExpr,
  parseNamedValueExpr,
  collectConstraintDecisionIds,
  isNumericDecision,
  isPermutationDecision,
  isCyclicPermutation,
  isValidPermutationSelection,
  getDefaultSuggestedPermutation,
  isNumericDecisionValueValid,
} from "./sat-solver.mjs";
import { resolveChoiceValue } from "./rehype-mdo.mjs";
import {
  evaluateWhenExpression,
  simplifyWhenExpression,
  simplifyNamedValueExpression,
  simplifyValueExpression,
  collectValueContributorDecisionIds,
  evaluateValueExpression,
} from "./when-evaluator.mjs";

/**
 * @typedef {import("mdast").Root} MdastRoot
 * @typedef {import("mdast").RootContent} MdastRootContent
 * @typedef {import("./ast-types.d.ts").DecisionNode} DecisionNode
 * @typedef {import("./ast-types.d.ts").ChoiceNode} ChoiceNode
 * @typedef {import("./ast-types.d.ts").WhenNode} WhenNode
 * @typedef {import("./ast-types.d.ts").ConstraintNode} ConstraintNode
 * @typedef {import("./ast-types.d.ts").ValueNode} ValueNode
 * @typedef {import("./ast-types.d.ts").PermutationNode} PermutationNode
 * @typedef {import("./ast-types.d.ts").PermutationItemNode} PermutationItemNode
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
 * Formats an option ID, permutation array, or nullable scalar for clean single-line YAML frontmatter replacement.
 * @param {string | number | boolean | string[] | null} value
 * @param {"select" | "boolean" | "integer" | "number" | "permutation"} [decisionType="select"]
 * @returns {string}
 */
function formatSelectedYamlScalar(value, decisionType = "select") {
  if (value === null) {
    return "null";
  }
  if (decisionType === "permutation" || Array.isArray(value)) {
    if (!Array.isArray(value)) {
      throw new TypeError("CRITICAL: Permutation 'selected' value must be an array of item IDs or null.");
    }
    return `[${value.map((item) => formatSelectedYamlScalar(item, "select")).join(", ")}]`;
  }
  if (decisionType === "boolean") {
    if (value === true || value === "true") {
      return "true";
    }
    if (value === false || value === "false") {
      return "false";
    }
  }
  if (decisionType === "integer" || decisionType === "number") {
    const num = Number(value);
    return String(Object.is(num, -0) ? 0 : num);
  }
  const strValue = String(value);
  if (/^[a-zA-Z0-9_-]+$/.test(strValue) && !RESERVED_YAML_WORDS.has(strValue.toLowerCase()) && !/^-?\d+(\.\d+)?$/.test(strValue)) {
    return strValue;
  }
  return JSON.stringify(strValue);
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
 * Splices an updated `selected` option, permutation array, or scalar number (or `null`) into frontmatter via exact offsets.
 * @param {string} rawSource
 * @param {string} decisionId
 * @param {string | number | boolean | string[] | null} selectedOptionId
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
  const ast = assertParsedAst(parsedAst, "spliceDecisionSelection");

  const decisionDef = ast.metadata.decisions[decisionId];
  if (!decisionDef) {
    throw new Error(`CRITICAL: Unknown decision '${decisionId}' in spliceDecisionSelection.`);
  }
  if (decisionDef.status === "locked") {
    throw new Error(`CRITICAL: Decision '${decisionId}' is locked and cannot change selection.`);
  }

  const decisionType = decisionDef.type ?? "select";
  /** @type {string | number | string[] | null} */
  let normalizedSelected;
  if (isPermutationDecision(decisionDef)) {
    if (selectedOptionId === null) {
      normalizedSelected = null;
    } else if (isValidPermutationSelection(decisionDef, selectedOptionId)) {
      normalizedSelected = [...selectedOptionId];
    } else {
      throw new Error(
        `CRITICAL: selectedOptionId for permutation decision '${decisionId}' must be null or a valid permutation of [${Object.keys(decisionDef.items || {}).join(", ")}].`
      );
    }
  } else if (isNumericDecision(decisionDef)) {
    if (selectedOptionId === null) {
      normalizedSelected = null;
    } else if (typeof selectedOptionId === "number" && Number.isFinite(selectedOptionId)) {
      if (!isNumericDecisionValueValid(decisionDef, selectedOptionId)) {
        throw new Error(
          `CRITICAL: Value '${selectedOptionId}' is outside allowed domain for decision '${decisionId}'.`
        );
      }
      normalizedSelected = Object.is(selectedOptionId, -0) ? 0 : selectedOptionId;
    } else {
      throw new TypeError(
        `CRITICAL: selectedOptionId for numeric decision '${decisionId}' must be null or a finite number.`
      );
    }
  } else {
    const isBoolean = decisionType === "boolean";
    const candidate =
      isBoolean && typeof selectedOptionId === "boolean"
        ? selectedOptionId
          ? "true"
          : "false"
        : selectedOptionId;
    if (candidate !== null && (typeof candidate !== "string" || !candidate.trim())) {
      throw new TypeError("CRITICAL: selectedOptionId must be null or a non-empty string.");
    }
    if (
      candidate !== null &&
      (!decisionDef.options || !Object.prototype.hasOwnProperty.call(decisionDef.options, candidate))
    ) {
      throw new Error(
        `CRITICAL: Option '${candidate}' does not exist on decision '${decisionId}'.`
      );
    }
    normalizedSelected = candidate;
  }

  const decOffsets = ast.frontmatterOffsets.decisions[decisionId];
  if (!decOffsets) {
    throw new Error(`CRITICAL: Missing frontmatter offsets for decision '${decisionId}'.`);
  }

  const formatted = formatSelectedYamlScalar(normalizedSelected, decisionType);
  const eol = ast.frontmatterOffsets.eol;
  const needsColonSpace =
    decOffsets.selected &&
    decOffsets.selected.startOffset > 0 &&
    rawSource[decOffsets.selected.startOffset - 1] === ":";
  /** @type {OffsetEdit} */
  const edit = decOffsets.selected
    ? {
        startOffset: decOffsets.selected.startOffset,
        endOffset: decOffsets.selected.endOffset,
        newText: needsColonSpace ? ` ${formatted}` : formatted,
      }
    : typeof decOffsets.inlineMapCloseOffset === "number"
      ? buildInlineMapInsertEdit(rawSource, decOffsets.inlineMapCloseOffset, [
          `selected: ${formatted}`,
        ])
      : {
          startOffset: decOffsets.statusLineEndOffset,
          endOffset: decOffsets.statusLineEndOffset,
          newText: `    selected: ${formatted}${eol}`,
        };

  const edits = [edit];
  return { output: applyOffsetEdits(rawSource, edits), edits };
}

/**
 * Builds an edit inserting `key: value` pairs right before the closing `}` of an inline
 * flow-map decision (e.g. `flag: { type: boolean, status: open }`).
 * @param {string} rawSource
 * @param {number} closeOffset Offset of the closing `}`.
 * @param {string[]} pairs Already formatted `key: value` strings.
 * @returns {OffsetEdit}
 */
function buildInlineMapInsertEdit(rawSource, closeOffset, pairs) {
  let insertAt = closeOffset;
  while (insertAt > 0 && (rawSource[insertAt - 1] === " " || rawSource[insertAt - 1] === "\t")) {
    insertAt -= 1;
  }
  const isEmptyMap = rawSource[insertAt - 1] === "{";
  const prefix = isEmptyMap ? " " : ", ";
  return { startOffset: insertAt, endOffset: insertAt, newText: `${prefix}${pairs.join(", ")}` };
}

/**
 * Helper building non-overlapping frontmatter edits for updating/inserting a decision's fields.
 * @param {string} rawSource
 * @param {DecisionFieldOffsets} decOffsets
 * @param {"\n" | "\r\n"} eol
 * @param {{ status?: "open" | "locked", selected?: string | number | string[] | null, rationale?: string }} fields
 * @param {"select" | "boolean" | "integer" | "number" | "permutation"} [decisionType="select"]
 * @returns {OffsetEdit[]}
 */
function buildDecisionFieldEdits(rawSource, decOffsets, eol, fields, decisionType = "select") {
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
    const formatted = formatSelectedYamlScalar(fields.selected, decisionType);
    if (decOffsets.selected) {
      const needsColonSpace =
        decOffsets.selected.startOffset > 0 &&
        rawSource[decOffsets.selected.startOffset - 1] === ":";
      edits.push({
        startOffset: decOffsets.selected.startOffset,
        endOffset: decOffsets.selected.endOffset,
        newText: needsColonSpace ? ` ${formatted}` : formatted,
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

  if (insertLines.length > 0 && typeof decOffsets.inlineMapCloseOffset === "number") {
    const pairs = insertLines.map((line) => line.trim());
    edits.push(buildInlineMapInsertEdit(rawSource, decOffsets.inlineMapCloseOffset, pairs));
  } else if (insertLines.length > 0) {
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
 * @param {{ parsedAst?: ParsedMdoAstResult, selected?: string | number | boolean | string[] | null, rationale?: string }} [options={}]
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

  const decisionType = decisionDef.type ?? "select";
  /** @type {string | number | string[] | null | undefined} */
  let normalizedSelected = undefined;
  if (options.selected !== undefined) {
    if (isPermutationDecision(decisionDef)) {
      if (options.selected === null) {
        normalizedSelected = null;
      } else if (isValidPermutationSelection(decisionDef, options.selected)) {
        normalizedSelected = [...options.selected];
      } else {
        throw new Error(
          `CRITICAL: options.selected for permutation decision '${decisionId}' must be null or a valid permutation.`
        );
      }
    } else if (isNumericDecision(decisionDef)) {
      if (options.selected === null) {
        normalizedSelected = null;
      } else if (typeof options.selected === "number" && Number.isFinite(options.selected)) {
        if (!isNumericDecisionValueValid(decisionDef, options.selected)) {
          throw new Error(
            `CRITICAL: Value '${options.selected}' is outside allowed domain for decision '${decisionId}'.`
          );
        }
        normalizedSelected = Object.is(options.selected, -0) ? 0 : options.selected;
      } else {
        throw new TypeError("CRITICAL: options.selected must be null or a finite number.");
      }
    } else {
      const isBoolean = decisionType === "boolean";
      const candidate =
        isBoolean && typeof options.selected === "boolean"
          ? options.selected
            ? "true"
            : "false"
          : options.selected;
      if (candidate !== null && (typeof candidate !== "string" || !candidate.trim())) {
        throw new TypeError("CRITICAL: options.selected must be null or a non-empty string.");
      }
      if (
        candidate !== null &&
        (!decisionDef.options || !Object.prototype.hasOwnProperty.call(decisionDef.options, candidate))
      ) {
        throw new Error(
          `CRITICAL: Option '${candidate}' does not exist on decision '${decisionId}'.`
        );
      }
      normalizedSelected = candidate;
    }
  }
  if (options.rationale !== undefined && typeof options.rationale !== "string") {
    throw new TypeError("CRITICAL: options.rationale must be a string.");
  }

  const effectiveSelected = normalizedSelected !== undefined ? normalizedSelected : decisionDef.selected;
  if (nextStatus === "locked" && (effectiveSelected === null || effectiveSelected === undefined)) {
    throw new Error(
      `CRITICAL: Cannot lock decision '${decisionId}' when no option is selected.`
    );
  }

  const decOffsets = ast.frontmatterOffsets.decisions[decisionId];
  if (!decOffsets) {
    throw new Error(`CRITICAL: Missing frontmatter offsets for decision '${decisionId}'.`);
  }

  const edits = buildDecisionFieldEdits(
    rawSource,
    decOffsets,
    ast.frontmatterOffsets.eol,
    {
      status: nextStatus,
      selected: normalizedSelected,
      rationale: options.rationale,
    },
    decisionType
  );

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
 * Computes outer (wrapper-tag-inclusive) and inner (content-only) byte/char spans for a paired MDO block node.
 * @param {string} rawSource
 * @param {WhenNode | PermutationNode | PermutationItemNode} node
 * @param {number} minFloor
 * @param {number} maxCeiling
 * @returns {{ outerStart: number, outerEnd: number, contentStart: number, contentEnd: number }}
 */
function computeInnerBlockSpan(rawSource, node, minFloor, maxCeiling) {
  const startOffset = node.position?.start?.offset;
  const endOffset = node.position?.end?.offset;
  if (typeof startOffset !== "number" || typeof endOffset !== "number") {
    throw new Error(`CRITICAL: Block node '${node.type}' is missing exact source offsets.`);
  }
  const openStart = startOffset;
  const openEnd = openStart + node.openRaw.length;
  const closeEnd = endOffset;
  const closeStart = closeEnd - node.closeRaw.length;

  const firstChildStart =
    node.children.length > 0 && typeof node.children[0].position?.start?.offset === "number"
      ? Math.min(closeStart, /** @type {number} */ (node.children[0].position.start.offset))
      : closeStart;

  const openSpan = computeLineAwareRemovalSpan(rawSource, openStart, openEnd, minFloor, firstChildStart);

  const lastChildEnd =
    node.children.length > 0 &&
    typeof node.children[node.children.length - 1].position?.end?.offset === "number"
      ? Math.max(
          openSpan.endOffset,
          /** @type {number} */ (node.children[node.children.length - 1].position?.end?.offset)
        )
      : openSpan.endOffset;

  const closeSpan = computeLineAwareRemovalSpan(rawSource, closeStart, closeEnd, lastChildEnd, maxCeiling);

  return {
    outerStart: openSpan.startOffset,
    outerEnd: closeSpan.endOffset,
    contentStart: openSpan.endOffset,
    contentEnd: closeSpan.startOffset,
  };
}

/**
 * Applies materialization edits collected inside a bounded `[sliceStart, sliceEnd)` substring.
 * @param {string} rawSource
 * @param {MdastRootContent[]} nodes
 * @param {Set<string>} targetSet
 * @param {ValidatedMdoMetadata} metadata
 * @param {ResolvedDecisionState} resolved
 * @param {number} sliceStart
 * @param {number} sliceEnd
 * @param {boolean} allowUndecided
 * @param {boolean} isFullyMaterialized
 * @param {Record<string, string | number | string[] | null>} fixedForMaterialization
 * @returns {string}
 */
function materializeBoundedSlice(
  rawSource,
  nodes,
  targetSet,
  metadata,
  resolved,
  sliceStart,
  sliceEnd,
  allowUndecided,
  isFullyMaterialized,
  fixedForMaterialization
) {
  const safeEnd = Math.max(sliceStart, sliceEnd);
  const baseSlice = rawSource.slice(sliceStart, safeEnd);
  if (nodes.length === 0) {
    return baseSlice;
  }
  /** @type {OffsetEdit[]} */
  const subEdits = [];
  collectBodyMaterializationEdits(
    rawSource,
    nodes,
    targetSet,
    metadata,
    resolved,
    sliceStart,
    safeEnd,
    subEdits,
    allowUndecided,
    isFullyMaterialized,
    fixedForMaterialization
  );
  if (subEdits.length === 0) {
    return baseSlice;
  }
  const shiftedEdits = subEdits.map((edit) => ({
    startOffset: edit.startOffset - sliceStart,
    endOffset: edit.endOffset - sliceStart,
    newText: edit.newText,
  }));
  return applyOffsetEdits(baseSlice, shiftedEdits);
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
 * @param {Record<string, string | number | string[] | null>} fixedForMaterialization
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
        if ((optId === null || optId === undefined) && !allowUndecided) {
          throw new Error(
            `CRITICAL: Cannot materialize decision '${child.id}' because no option is selected or implied.`
          );
        }
        const decDef = metadata.decisions[child.id];
        const isPerm = isPermutationDecision(decDef);
        const isNumeric = isNumericDecision(decDef);
        const eol = rawSource.includes("\r\n") ? "\r\n" : "\n";
        let newText;
        if (isPerm) {
          if (Array.isArray(optId) && decDef.items) {
            newText = optId
              .map((itemId, idx) => `${idx + 1}. ${decDef.items?.[itemId]?.label || itemId}`)
              .join(eol);
          } else {
            newText = `[OPEN: ${decDef.label || child.id}]`;
          }
        } else {
          newText =
            optId !== null && optId !== undefined
              ? isNumeric
                ? String(optId)
                : `**${/** @type {Record<string, import("./ast-types.d.ts").MdoOptionConfig>} */ (decDef.options)[String(optId)].label}**`
              : isNumeric
                ? `[OPEN: ${decDef.label || child.id}]`
                : `**[OPEN: ${decDef.label || child.id}]**`;
        }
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

    if (child.type === "value") {
      const startOffset = child.position?.start?.offset;
      const endOffset = child.position?.end?.offset;
      if (typeof startOffset !== "number" || typeof endOffset !== "number") {
        throw new Error(`CRITICAL: ValueNode '${child.expression}' is missing exact source offsets.`);
      }
      const ev = evaluateValueExpression(
        child.expression,
        metadata,
        resolved.effectiveSelections,
        child.format !== undefined ? { format: child.format } : undefined
      );
      const simp = isFullyMaterialized
        ? { result: "resolved", expression: null }
        : simplifyValueExpression(child.expression, metadata, fixedForMaterialization);

      if (simp.result === "resolved") {
        if (ev.status !== "resolved" && !allowUndecided) {
          throw new Error(
            `CRITICAL: Cannot materialize <Value>${child.expression}</Value> while referenced decisions [${ev.pendingDecisions.join(", ")}] remain undecided.`
          );
        }
        bodyEdits.push({ startOffset, endOffset, newText: ev.formatted });
        cursorFloor = Math.max(cursorFloor, endOffset);
      } else if (simp.result === "expr" && typeof simp.expression === "string") {
        const fmtAttr = child.format !== undefined ? ` format="${child.format}"` : "";
        const isSelfClosing = typeof child.raw === "string" && child.raw.trimEnd().endsWith("/>");
        const nextTag = isSelfClosing
          ? `<Value expr="${simp.expression}"${fmtAttr} />`
          : `<Value${fmtAttr}>${simp.expression}</Value>`;
        bodyEdits.push({ startOffset, endOffset, newText: nextTag });
        cursorFloor = Math.max(cursorFloor, endOffset);
      }
      continue;
    }

    if (child.type === "constraint") {
      if (child.source === "body") {
        const startOffset = child.position?.start?.offset;
        const endOffset = child.position?.end?.offset;
        if (typeof startOffset !== "number" || typeof endOffset !== "number") {
          throw new Error("CRITICAL: Body ConstraintNode is missing exact source offsets.");
        }
        if (isFullyMaterialized) {
          const span = computeLineAwareRemovalSpan(rawSource, startOffset, endOffset, cursorFloor, nextCeiling);
          bodyEdits.push({ startOffset: span.startOffset, endOffset: span.endOffset, newText: "" });
          cursorFloor = Math.max(cursorFloor, span.endOffset);
          continue;
        }
        const co = simplifyWhenExpression(child.expression, metadata, fixedForMaterialization);
        if (co.result === "false") {
          throw new Error(
            `CRITICAL: Cannot materialize decisions because constraint '${child.expression}' becomes unsatisfiable.`
          );
        }
        if (co.result === "true") {
          const span = computeLineAwareRemovalSpan(rawSource, startOffset, endOffset, cursorFloor, nextCeiling);
          bodyEdits.push({ startOffset: span.startOffset, endOffset: span.endOffset, newText: "" });
          cursorFloor = Math.max(cursorFloor, span.endOffset);
        } else if (co.result === "expr" && typeof co.expression === "string") {
          bodyEdits.push({
            startOffset,
            endOffset,
            newText: `<Constraint expr="${co.expression}" />`,
          });
          cursorFloor = Math.max(cursorFloor, endOffset);
        }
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

    if (child.type === "permutation") {
      const startOffset = child.position?.start?.offset;
      const endOffset = child.position?.end?.offset;
      if (typeof startOffset !== "number" || typeof endOffset !== "number") {
        throw new Error(`CRITICAL: PermutationNode '${child.id}' is missing exact source offsets.`);
      }

      if (!targetSet.has(child.id)) {
        const innerFloor = startOffset + child.openRaw.length;
        const innerCeiling = endOffset - child.closeRaw.length;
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

      const optId = resolved.effectiveSelections[child.id];
      if (!Array.isArray(optId) && !allowUndecided) {
        throw new Error(
          `CRITICAL: Cannot materialize permutation '${child.id}' because no order is selected or implied.`
        );
      }
      const decDef = metadata.decisions[child.id];
      const permBounds = resolved.permutationBounds?.[child.id];
      const emitOrder = Array.isArray(optId)
        ? optId
        : (permBounds?.suggestedOrder ?? getDefaultSuggestedPermutation(decDef));

      const permSpan = computeInnerBlockSpan(rawSource, child, cursorFloor, nextCeiling);
      const permChildren = /** @type {MdastRootContent[]} */ (child.children);
      /** @type {Array<{ node: PermutationItemNode, outerStart: number, outerEnd: number, content: string, childIndex: number }>} */
      const slots = [];
      let slotCursor = permSpan.contentStart;

      for (let cIdx = 0; cIdx < permChildren.length; cIdx += 1) {
        const permChild = permChildren[cIdx];
        if (permChild.type !== "permutationItem") {
          continue;
        }
        const itemCeiling = findNextStartOffset(permChildren, cIdx + 1, permSpan.contentEnd);
        const itemSpan = computeInnerBlockSpan(rawSource, permChild, slotCursor, itemCeiling);
        const itemContent = materializeBoundedSlice(
          rawSource,
          /** @type {MdastRootContent[]} */ (permChild.children),
          targetSet,
          metadata,
          resolved,
          itemSpan.contentStart,
          itemSpan.contentEnd,
          allowUndecided,
          isFullyMaterialized,
          fixedForMaterialization
        );
        slots.push({
          node: permChild,
          outerStart: itemSpan.outerStart,
          outerEnd: itemSpan.outerEnd,
          content: itemContent,
          childIndex: cIdx,
        });
        slotCursor = Math.max(slotCursor, itemSpan.outerEnd);
      }

      /** @type {Map<string, string>} */
      const itemContentById = new Map();
      for (const slot of slots) {
        itemContentById.set(slot.node.id, slot.content);
      }

      /** @type {string[]} */
      const gaps = [];
      for (let sIdx = 0; sIdx <= slots.length; sIdx += 1) {
        const gapStart = sIdx === 0 ? permSpan.contentStart : slots[sIdx - 1].outerEnd;
        const gapEnd = sIdx < slots.length ? slots[sIdx].outerStart : permSpan.contentEnd;
        const startChildIdx = sIdx === 0 ? 0 : slots[sIdx - 1].childIndex + 1;
        const endChildIdx = sIdx < slots.length ? slots[sIdx].childIndex : permChildren.length;
        const gapNodes = permChildren.slice(startChildIdx, endChildIdx);
        gaps.push(
          materializeBoundedSlice(
            rawSource,
            gapNodes,
            targetSet,
            metadata,
            resolved,
            gapStart,
            gapEnd,
            allowUndecided,
            isFullyMaterialized,
            fixedForMaterialization
          )
        );
      }

      const eol = rawSource.includes("\r\n") ? "\r\n" : "\n";
      /** @type {string[]} */
      const orderedPieces = [];
      for (let sIdx = 0; sIdx < gaps.length; sIdx += 1) {
        if (gaps[sIdx]) {
          orderedPieces.push(gaps[sIdx]);
        }
        if (sIdx < emitOrder.length) {
          const itemId = emitOrder[sIdx];
          const itemText = itemContentById.get(itemId);
          if (itemText === undefined) {
            throw new Error(
              `CRITICAL: <Permutation id="${child.id}"> is missing <Item id="${itemId}"> during materialization.`
            );
          }
          if (itemText) {
            orderedPieces.push(itemText);
          }
        }
      }

      let assembled = "";
      for (const piece of orderedPieces) {
        if (
          assembled.length > 0 &&
          !assembled.endsWith("\n") &&
          !piece.startsWith("\n") &&
          !piece.startsWith("\r")
        ) {
          assembled += eol;
        }
        assembled += piece;
      }

      bodyEdits.push({
        startOffset: permSpan.outerStart,
        endOffset: permSpan.outerEnd,
        newText: assembled,
      });
      cursorFloor = Math.max(cursorFloor, permSpan.outerEnd);
      continue;
    }

    if (child.type === "permutationItem") {
      const startOffset = child.position?.start?.offset;
      const endOffset = child.position?.end?.offset;
      if (typeof startOffset !== "number" || typeof endOffset !== "number") {
        throw new Error(`CRITICAL: PermutationItemNode '${child.id}' is missing exact source offsets.`);
      }
      const innerFloor = startOffset + child.openRaw.length;
      const innerCeiling = endOffset - child.closeRaw.length;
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
 * Formats an option's or numeric decision's `attributes` map into a compact `key: value` comma-separated summary string.
 * @param {{ attributes?: Record<string, import("./ast-types.d.ts").MdoAttributeValue> }} opt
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
 * Formats a `- **Rationale:**` bullet, indenting continuation lines of multiline rationale text
 * so they stay inside the list item instead of breaking out as top-level paragraphs.
 * @param {string} rationale
 * @param {string} eol
 * @returns {string}
 */
function formatRationaleBullet(rationale, eol) {
  const lines = rationale.trim().split(/\r?\n/);
  return `- **Rationale:** ${lines
    .map((line, idx) => (idx === 0 ? line : line.trim() ? `  ${line}` : ""))
    .join(eol)}`;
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
    if (optId === null || optId === undefined) {
      continue;
    }
    const statusLabel = dec.status === "locked" ? "Locked" : "Tentative";
    if (isPermutationDecision(dec)) {
      if (!Array.isArray(optId) || !dec.items) {
        continue;
      }
      const permItems = dec.items;
      const permConf = computePermutationConfidence(dec);
      const chosenSig = optId.join(",");
      const matchedPreset = permConf ? permConf.find((p) => p.order.join(",") === chosenSig) : undefined;
      const seqIds = isCyclicPermutation(dec) && optId.length > 0 ? [...optId, optId[0]] : optId;
      const headerSequence = seqIds.map((itemId) => permItems[itemId]?.label || itemId).join(" → ");
      const orderedLines = optId.map((itemId, idx) => {
        const itemDef = permItems[itemId];
        const itemLine = formatRejectedAlternativeLine(itemDef, undefined).replace(/^  - /, `  ${idx + 1}. `);
        return itemLine;
      });
      const permLines = [
        `### Decision — ${dec.label}: ${headerSequence}`,
        `- **Status:** ${statusLabel}`,
        ...(matchedPreset ? [`- **Confidence:** ${matchedPreset.percentage}%`] : []),
        ...(dec.rationale && dec.rationale.trim() ? [formatRationaleBullet(dec.rationale, eol)] : []),
        `- **Selected Order:**`,
        ...orderedLines,
      ];
      blocks.push(permLines.join(eol));
      continue;
    }
    if (isNumericDecision(dec)) {
      const numConf = computeNumericConfidence(dec);
      const matchedConf = numConf ? numConf.find((c) => c.value === optId) : undefined;
      const domainDesc = Array.isArray(dec.values)
        ? `[${dec.values.join(", ")}]`
        : dec.step !== undefined && dec.step !== 1
          ? `[${dec.min}, ${dec.max}] (step ${dec.step})`
          : `[${dec.min}, ${dec.max}]`;
      const chosenAttrs = formatOptionAttributesSummary(dec);
      const numLines = [
        `### Decision — ${dec.label}: ${String(optId)}`,
        `- **Status:** ${statusLabel}`,
        ...(matchedConf ? [`- **Confidence:** ${matchedConf.percentage}%`] : []),
        `- **Domain:** ${domainDesc}`,
        ...(chosenAttrs ? [`- **Attributes:** ${chosenAttrs}`] : []),
        ...(dec.rationale && dec.rationale.trim() ? [formatRationaleBullet(dec.rationale, eol)] : []),
      ];
      blocks.push(numLines.join(eol));
      continue;
    }
    const decOptions = /** @type {Record<string, import("./ast-types.d.ts").MdoOptionConfig>} */ (
      dec.options
    );
    const chosenKey = String(optId);
    const confidencePctMap = computeConfidencePercentages(
      /** @type {{ confidence?: Record<string, number>, options: Record<string, unknown> }} */ (dec)
    );
    const chosen = decOptions[chosenKey];
    const chosenPct = confidencePctMap ? confidencePctMap[chosenKey] : undefined;
    const chosenAttrs = formatOptionAttributesSummary(chosen);
    const rejected = Object.entries(decOptions)
      .filter(([k]) => k !== chosenKey)
      .map(([k, o]) => formatRejectedAlternativeLine(o, confidencePctMap ? confidencePctMap[k] : undefined));
    const lines = [
      `### Decision — ${dec.label}: ${chosen.label}`,
      `- **Status:** ${statusLabel}`,
      ...(typeof chosenPct === "number" ? [`- **Confidence:** ${chosenPct}%`] : []),
      ...(chosenAttrs ? [`- **Attributes:** ${chosenAttrs}`] : []),
      ...(dec.rationale && dec.rationale.trim() ? [formatRationaleBullet(dec.rationale, eol)] : []),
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
 *   appendDecisionRecords?: boolean,
 *   preserveFrontmatter?: boolean
 * }} [options={}]
 * When `preserveFrontmatter` is true and every remaining decision is materialized, the YAML
 * frontmatter is kept (with `decisions: {}`) so the document stays a valid `.mdo` file on disk.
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
      key !== "appendDecisionRecords" &&
      key !== "preserveFrontmatter"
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
  if (options.preserveFrontmatter !== undefined && typeof options.preserveFrontmatter !== "boolean") {
    throw new TypeError("CRITICAL: options.preserveFrontmatter must be a boolean.");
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
  const allDecisionsMaterialized = remainingIds.length === 0 && targetSet.size === allIds.length;
  const preserveFrontmatter = options.preserveFrontmatter === true;
  // When preserving frontmatter, the body is still fully materialized but the YAML header stays.
  const isFullyMaterialized = allDecisionsMaterialized && !preserveFrontmatter;
  const keepEmptyFrontmatter = allDecisionsMaterialized && preserveFrontmatter && targetSet.size > 0;

  if (targetSet.size > 0 && !resolved.isSatisfiable) {
    throw new Error(
      `CRITICAL: Cannot materialize decisions while SAT constraints conflict: ${resolved.conflicts.join("; ")}`
    );
  }
  if (!allowUndecided) {
    for (const id of materializedIds) {
      if (resolved.effectiveSelections[id] === null || resolved.effectiveSelections[id] === undefined) {
        throw new Error(
          `CRITICAL: Cannot materialize decision '${id}' because no option is selected or implied.`
        );
      }
    }
  }

  visit(tree, (node) => {
    if (
      node.type === "decision" ||
      node.type === "choice" ||
      node.type === "value" ||
      node.type === "permutation" ||
      node.type === "permutationItem"
    ) {
      if (typeof node.position?.start?.offset !== "number") {
        throw new Error(`CRITICAL: AST node '${node.type}' is missing source position offsets.`);
      }
    }
  });

  /** @type {OffsetEdit[]} */
  const edits = [];
  const eol = frontmatterOffsets.eol;

  /** @type {Record<string, string | number | string[] | null>} */
  const fixedForMaterialization = {};
  for (const id of allIds) {
    fixedForMaterialization[id] = targetSet.has(id)
      ? (resolved.effectiveSelections[id] ?? null)
      : null;
  }

  if (isFullyMaterialized) {
    let stripEnd = frontmatterOffsets.bodyStartOffset;
    while (
      stripEnd < rawSource.length &&
      (rawSource[stripEnd] === "\n" || rawSource[stripEnd] === "\r")
    ) {
      stripEnd += 1;
    }
    edits.push({ startOffset: 0, endOffset: stripEnd, newText: "" });
  } else if (keepEmptyFrontmatter) {
    const decisionsBlock = frontmatterOffsets.decisionsBlock;
    if (!decisionsBlock) {
      throw new Error("CRITICAL: Missing frontmatter offsets for the 'decisions' block.");
    }
    edits.push({
      startOffset: decisionsBlock.startOffset,
      endOffset: decisionsBlock.endOffset,
      newText: `decisions: {}${eol}`,
    });
    for (const block of [frontmatterOffsets.constraintsBlock, frontmatterOffsets.valuesBlock]) {
      if (block) {
        edits.push({ startOffset: block.startOffset, endOffset: block.endOffset, newText: "" });
      }
    }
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
      if (remDef.selected === null && impliedOpt !== null && impliedOpt !== undefined) {
        const remOffsets = frontmatterOffsets.decisions[remId];
        if (!remOffsets) {
          throw new Error(`CRITICAL: Missing frontmatter offsets for remaining decision '${remId}'.`);
        }
        edits.push(
          ...buildDecisionFieldEdits(
            rawSource,
            remOffsets,
            eol,
            {
              selected: impliedOpt,
            },
            remDef.type ?? "select"
          )
        );
      }
    }

    const constraintsBlock = frontmatterOffsets.constraintsBlock;
    const fmAstEntries = Array.isArray(constraintGraph?.astNodes)
      ? constraintGraph.astNodes.filter((n) => n.source === "frontmatter")
      : [];
    const fmConstraints =
      fmAstEntries.length > 0
        ? fmAstEntries.map((n) => n.expression)
        : frontmatterOffsets.constraintItems.length > 0
          ? metadata.constraints.slice(0, frontmatterOffsets.constraintItems.length)
          : metadata.constraints;
    if (constraintsBlock && fmConstraints.length > 0) {
      /** @type {Array<{ expr: string, nextExpr: string | null, index: number, action: "keep" | "replace" | "drop" }>} */
      const fmEvaluations = fmConstraints.map((expr, index) => {
        const co = simplifyWhenExpression(expr, metadata, fixedForMaterialization);
        if (co.result === "false") {
          throw new Error(
            `CRITICAL: Cannot materialize decisions because constraint '${expr}' becomes unsatisfiable.`
          );
        }
        if (co.result === "true") {
          return { expr, nextExpr: null, index, action: "drop" };
        }
        if (co.result === "expr" && typeof co.expression === "string") {
          return { expr, nextExpr: co.expression, index, action: "replace" };
        }
        return { expr, nextExpr: expr, index, action: "keep" };
      });
      const surviving = fmEvaluations.filter((item) => item.action !== "drop");
      const modified = fmEvaluations.filter((item) => item.action !== "keep");

      if (modified.length > 0) {
        if (surviving.length === 0) {
          edits.push({
            startOffset: constraintsBlock.startOffset,
            endOffset: constraintsBlock.endOffset,
            newText: "",
          });
        } else {
          const allMultiline =
            frontmatterOffsets.constraintItems.length === fmConstraints.length &&
            frontmatterOffsets.constraintItems.every((span) => rawSource[span.startOffset] !== "[");
          const isLineLevelList =
            allMultiline &&
            frontmatterOffsets.constraintItems.every(
              (span) =>
                span.startOffset >= constraintsBlock.startOffset &&
                rawSource.slice(span.startOffset, span.endOffset).trimStart().startsWith("-")
            );

          if (isLineLevelList) {
            for (const item of modified) {
              const span = frontmatterOffsets.constraintItems[item.index];
              if (item.action === "drop") {
                edits.push({
                  startOffset: span.startOffset,
                  endOffset: span.endOffset,
                  newText: "",
                });
              } else if (item.action === "replace" && typeof item.nextExpr === "string") {
                const rawItem = rawSource.slice(span.startOffset, span.endOffset);
                const indentMatch = /^[ \t]*/.exec(rawItem);
                const indent = indentMatch ? indentMatch[0] : "  ";
                const trailingEol = rawItem.endsWith("\r\n")
                  ? "\r\n"
                  : rawItem.endsWith("\n")
                    ? "\n"
                    : "";
                edits.push({
                  startOffset: span.startOffset,
                  endOffset: span.endOffset,
                  newText: `${indent}- ${JSON.stringify(item.nextExpr)}${trailingEol}`,
                });
              }
            }
          } else {
            const replacement =
              `constraints:${eol}` +
              surviving.map((item) => `  - ${JSON.stringify(item.nextExpr ?? item.expr)}`).join(eol) +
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

    const valuesBlock = frontmatterOffsets.valuesBlock;
    if (valuesBlock && metadata.values && Object.keys(metadata.values).length > 0) {
      let anyValueTouched = false;
      /** @type {Array<[string, string]>} */
      const nextValueEntries = [];
      for (const [valId, valExpr] of Object.entries(metadata.values)) {
        const valAst = parseNamedValueExpr(valExpr, metadata.decisions, metadata.values, valId);
        const refs = collectValueContributorDecisionIds(valAst, metadata.decisions);
        const touchesTarget = refs.some((id) => targetSet.has(id));
        if (!touchesTarget) {
          nextValueEntries.push([valId, valExpr]);
          continue;
        }
        anyValueTouched = true;
        const simplified = simplifyNamedValueExpression(valExpr, metadata, fixedForMaterialization, valId);
        if (simplified.result === "expr" && typeof simplified.expression === "string") {
          nextValueEntries.push([valId, simplified.expression]);
        }
      }
      if (anyValueTouched) {
        if (nextValueEntries.length === 0) {
          edits.push({
            startOffset: valuesBlock.startOffset,
            endOffset: valuesBlock.endOffset,
            newText: "",
          });
        } else {
          const replacement =
            `values:${eol}` +
            nextValueEntries.map(([k, v]) => `  ${k}: ${JSON.stringify(v)}`).join(eol) +
            eol;
          edits.push({
            startOffset: valuesBlock.startOffset,
            endOffset: valuesBlock.endOffset,
            newText: replacement,
          });
        }
      }
    }
  }

  if (targetSet.size > 0 || isFullyMaterialized) {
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
      allDecisionsMaterialized,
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
