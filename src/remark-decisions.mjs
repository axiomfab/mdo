// @ts-check
/**
 * Unified/remark plugin (`remark-decisions`) converting JSX-style MDO tags
 * (`<Decision />`, `<Choice />`, `<When>...</When>`, `<Constraint />`, `<Value>...</Value>`) and frontmatter
 * constraints into typed `mdast` nodes while preserving exact `node.position` offsets.
 */

import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import { remarkMathSafe } from "./remark-math-safe.mjs";
import { parseMdoDocumentWithOffsets } from "./frontmatter.mjs";
import { parseValueFormat } from "./when-evaluator.mjs";

/**
 * @typedef {import("unist").Point} UnistPoint
 * @typedef {import("unist").Position} UnistPosition
 * @typedef {import("mdast").Root} MdastRoot
 * @typedef {import("mdast").RootContent} MdastRootContent
 * @typedef {import("mdast").PhrasingContent} MdastPhrasingContent
 * @typedef {import("vfile").VFile} VFile
 * @typedef {import("./ast-types.d.ts").DecisionNode} DecisionNode
 * @typedef {import("./ast-types.d.ts").ChoiceNode} ChoiceNode
 * @typedef {import("./ast-types.d.ts").WhenNode} WhenNode
 * @typedef {import("./ast-types.d.ts").ConstraintNode} ConstraintNode
 * @typedef {import("./ast-types.d.ts").ValueNode} ValueNode
 * @typedef {import("./ast-types.d.ts").PermutationNode} PermutationNode
 * @typedef {import("./ast-types.d.ts").PermutationItemNode} PermutationItemNode
 * @typedef {import("./ast-types.d.ts").OffsetSpan} OffsetSpan
 */

/**
 * @typedef {{ kind: "tag", tagName: "Decision" | "Choice" | "When" | "Constraint" | "Value" | "Permutation" | "Item", isClosing: boolean, isSelfClosing: boolean, attrText: string, raw: string, position: UnistPosition }} TagSegment
 * @typedef {{ kind: "slice", value: string, startPoint: UnistPoint, position: UnistPosition }} SliceSegment
 * @typedef {TagSegment | SliceSegment} NodeSegment
 * @typedef {MdastRootContent | TagSegment} ExpandedChild
 */

const BLOCK_CONTAINERS = new Set(["root", "blockquote", "listItem", "footnoteDefinition"]);
const PHRASING_CONTAINERS = new Set([
  "paragraph",
  "heading",
  "emphasis",
  "strong",
  "delete",
  "link",
  "linkReference",
  "tableCell",
]);
const SKIP_NODE_TYPES = new Set(["code", "inlineCode", "yaml", "math", "inlineMath"]);
const MDO_TAG_HINT_RE = /<\/?(?:Decision|Choice|When|Constraint|Value|Permutation|Item)\b/;

const subMarkdownProcessor = unified().use(remarkParse).use(remarkGfm).use(remarkMathSafe);

/**
 * Checks whether a value is a non-null plain object.
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Computes line/column/offset at `relIndex` inside `text`, starting from `basePoint`.
 * @param {string} text
 * @param {number} relIndex
 * @param {UnistPoint} basePoint
 * @returns {UnistPoint}
 */
function pointAtRelativeIndex(text, relIndex, basePoint) {
  let newlines = 0;
  let lastNewlineIdx = -1;
  const limit = Math.min(relIndex, text.length);
  for (let i = 0; i < limit; i += 1) {
    if (text[i] === "\n") {
      newlines += 1;
      lastNewlineIdx = i;
    }
  }
  const baseOffset = typeof basePoint.offset === "number" ? basePoint.offset : 0;
  return {
    line: basePoint.line + newlines,
    column: newlines === 0 ? basePoint.column + limit : limit - lastNewlineIdx,
    offset: baseOffset + limit,
  };
}

/**
 * Builds a unist `Position` for `[startIdx, endIdx)` inside `text` anchored at `basePoint`.
 * @param {string} text
 * @param {number} startIdx
 * @param {number} endIdx
 * @param {UnistPoint} basePoint
 * @returns {UnistPosition}
 */
function spanPosition(text, startIdx, endIdx, basePoint) {
  return {
    start: pointAtRelativeIndex(text, startIdx, basePoint),
    end: pointAtRelativeIndex(text, endIdx, basePoint),
  };
}

/**
 * Converts a frontmatter `OffsetSpan` into a unist `Position`.
 * @param {string} rawSource
 * @param {OffsetSpan} span
 * @returns {UnistPosition}
 */
function offsetSpanToPosition(rawSource, span) {
  const start = pointAtRelativeIndex(rawSource, span.startOffset, {
    line: 1,
    column: 1,
    offset: 0,
  });
  const end = pointAtRelativeIndex(rawSource, span.endOffset, {
    line: 1,
    column: 1,
    offset: 0,
  });
  return { start, end };
}

/**
 * Shifts a unist `Point` produced by parsing a fragment at `sliceStartPoint`.
 * @param {UnistPoint} pt
 * @param {UnistPoint} sliceStartPoint
 * @returns {UnistPoint}
 */
function shiftPoint(pt, sliceStartPoint) {
  const baseOffset = typeof sliceStartPoint.offset === "number" ? sliceStartPoint.offset : 0;
  const localOffset = typeof pt.offset === "number" ? pt.offset : 0;
  return {
    line: sliceStartPoint.line + (pt.line - 1),
    column: pt.line === 1 ? sliceStartPoint.column + (pt.column - 1) : pt.column,
    offset: baseOffset + localOffset,
  };
}

/**
 * Recursively shifts all `position` coordinates inside a sub-parsed `mdast` tree.
 * @param {MdastRootContent} node
 * @param {UnistPoint} sliceStartPoint
 * @returns {void}
 */
function shiftNodePositions(node, sliceStartPoint) {
  if (node.position) {
    node.position = {
      start: shiftPoint(node.position.start, sliceStartPoint),
      end: shiftPoint(node.position.end, sliceStartPoint),
    };
  }
  if ("children" in node && Array.isArray(node.children)) {
    for (const child of node.children) {
      shiftNodePositions(/** @type {MdastRootContent} */ (child), sliceStartPoint);
    }
  }
}

/**
 * Parses JSX-style double-quoted string attributes (`key="value"`).
 * @param {string} attrString
 * @param {number} lineNumber
 * @param {string} tagName
 * @returns {Record<string, string>}
 */
function parseTagAttributes(attrString, lineNumber, tagName) {
  /** @type {Record<string, string>} */
  const attrs = {};
  let rest = attrString.trim();

  while (rest.length > 0) {
    const match = /^([a-zA-Z_][a-zA-Z0-9_-]*)\s*=\s*"([^"]*)"/.exec(rest);
    if (!match) {
      throw new Error(
        `CRITICAL: Body line ${lineNumber}: Invalid attribute syntax in <${tagName}> near '${rest.slice(0, 32)}' (use key="value").`
      );
    }
    const [, key, val] = match;
    if (Object.prototype.hasOwnProperty.call(attrs, key)) {
      throw new Error(
        `CRITICAL: Body line ${lineNumber}: Duplicate attribute '${key}' in <${tagName}>.`
      );
    }
    attrs[key] = val;
    rest = rest.slice(match[0].length).trim();
  }

  return attrs;
}

/**
 * Scans `value` into MDO tag tokens and intermediate slices while skipping code fences/backticks.
 * In block `html` nodes, inline `<Decision />`/`<Choice />`/`<Constraint />` embedded inside
 * Markdown text lines are left inside the slice so sub-parsing preserves surrounding paragraphs/lists.
 * @param {string} value
 * @param {UnistPoint} basePoint
 * @param {{ blockHtmlMode: boolean }} mode
 * @returns {NodeSegment[]}
 */
function scanSegments(value, basePoint, mode) {
  /** @type {NodeSegment[]} */
  const segments = [];
  let cursor = 0;
  let sliceStart = 0;
  /** @type {"none" | "split" | "inline"} */
  let valueSplitState = "none";

  const flushSlice = /** @param {number} endIdx */ (endIdx) => {
    if (endIdx > sliceStart) {
      segments.push({
        kind: "slice",
        value: value.slice(sliceStart, endIdx),
        startPoint: pointAtRelativeIndex(value, sliceStart, basePoint),
        position: spanPosition(value, sliceStart, endIdx, basePoint),
      });
    }
  };

  while (cursor < value.length) {
    if (mode.blockHtmlMode) {
      const atLineStart = cursor === 0 || value[cursor - 1] === "\n";
      if (atLineStart) {
        const fenceMatch = /^( {0,3})(`{3,}|~{3,})[^\n]*(?:\n|$)/.exec(value.slice(cursor));
        if (fenceMatch) {
          const fenceChars = fenceMatch[2];
          const fenceChar = fenceChars[0];
          const fenceLen = fenceChars.length;
          const searchIdx = cursor + fenceMatch[0].length;
          const closeRegex = new RegExp(
            `^ {0,3}${fenceChar}{${fenceLen},}[ \\t]*(?:\\r?\\n|$)`,
            "m"
          );
          const closeMatch = closeRegex.exec(value.slice(searchIdx));
          cursor = closeMatch
            ? searchIdx + closeMatch.index + closeMatch[0].length
            : value.length;
          continue;
        }
      }
    }

    if (value[cursor] === "`") {
      let tickCount = 1;
      while (cursor + tickCount < value.length && value[cursor + tickCount] === "`") {
        tickCount += 1;
      }
      const closer = "`".repeat(tickCount);
      const closeIdx = value.indexOf(closer, cursor + tickCount);
      cursor = closeIdx !== -1 ? closeIdx + tickCount : cursor + tickCount;
      continue;
    }

    // Skip LaTeX math spans (`$$...$$` and currency-safe `$...$`) so MDO tags inside math are ignored.
    if (value[cursor] === "$" && (cursor === 0 || value[cursor - 1] !== "\\")) {
      let dollarCount = 1;
      while (cursor + dollarCount < value.length && value[cursor + dollarCount] === "$") {
        dollarCount += 1;
      }
      if (dollarCount >= 2) {
        const closer = "$".repeat(dollarCount);
        const closeIdx = value.indexOf(closer, cursor + dollarCount);
        if (closeIdx !== -1) {
          cursor = closeIdx + dollarCount;
          continue;
        }
      } else {
        const prevCh = cursor > 0 ? value[cursor - 1] : "";
        const nextCh = cursor + 1 < value.length ? value[cursor + 1] : "";
        const prevIsDigit = prevCh >= "0" && prevCh <= "9";
        const nextIsSpace = !nextCh || nextCh === " " || nextCh === "\t" || nextCh === "\n" || nextCh === "\r";
        if (!prevIsDigit && !nextIsSpace) {
          let scan = cursor + 1;
          let matchedEnd = -1;
          while (scan < value.length) {
            const ch = value[scan];
            if (ch === "\\" && scan + 1 < value.length && (value[scan + 1] === "$" || value[scan + 1] === "\\")) {
              scan += 2;
              continue;
            }
            if (ch === "\n" && scan + 1 < value.length && value[scan + 1] === "\n") {
              break;
            }
            if (ch === "$") {
              const beforeClose = value[scan - 1];
              const afterClose = scan + 1 < value.length ? value[scan + 1] : "";
              const beforeIsSpace =
                beforeClose === " " || beforeClose === "\t" || beforeClose === "\n" || beforeClose === "\r";
              const afterIsDigit = afterClose >= "0" && afterClose <= "9";
              const afterIsDollar = afterClose === "$";
              if (!beforeIsSpace && !afterIsDigit && !afterIsDollar) {
                matchedEnd = scan + 1;
              }
              break;
            }
            scan += 1;
          }
          if (matchedEnd !== -1) {
            cursor = matchedEnd;
            continue;
          }
        }
      }
    }

    // Skip HTML comments (`<!-- ... -->`) so commented-out MDO tags are left untouched.
    if (value.startsWith("<!--", cursor)) {
      const closeIdx = value.indexOf("-->", cursor + 4);
      cursor = closeIdx !== -1 ? closeIdx + 3 : value.length;
      continue;
    }

    if (value[cursor] === "<") {
      const candidate = value.slice(cursor);
      const tagStartMatch = /^<(\/?)(Decision|Choice|When|Constraint|Value|Permutation|Item)\b/.exec(candidate);
      if (tagStartMatch) {
        const isClosing = tagStartMatch[1] === "/";
        const tagName = /** @type {"Decision" | "Choice" | "When" | "Constraint" | "Value" | "Permutation" | "Item"} */ (
          tagStartMatch[2]
        );
        const startPoint = pointAtRelativeIndex(value, cursor, basePoint);
        const lineNumber = startPoint.line;

        let idx = tagStartMatch[0].length;
        let inQuotes = false;
        let foundEnd = -1;
        while (idx < candidate.length) {
          const ch = candidate[idx];
          if (ch === '"') {
            inQuotes = !inQuotes;
          } else if (ch === ">" && !inQuotes) {
            foundEnd = idx;
            break;
          }
          idx += 1;
        }

        if (foundEnd === -1) {
          throw new Error(
            `CRITICAL: Body line ${lineNumber}: Unclosed <${tagStartMatch[1]}${tagName}> tag.`
          );
        }

        const endRel = cursor + foundEnd + 1;
        const rawTag = candidate.slice(0, foundEnd + 1);
        let inner = candidate.slice(tagStartMatch[0].length, foundEnd).trim();
        let isSelfClosing = false;
        if (!isClosing && inner.endsWith("/")) {
          isSelfClosing = true;
          inner = inner.slice(0, -1).trim();
        }

        // In block HTML mode, always split out paired block tags (When/Permutation/Item) or standalone tags occupying their own line
        // (and keep paired <Value>...</Value> splitting consistent across opening and closing tags).
        let shouldSplitHere = true;
        if (
          mode.blockHtmlMode &&
          tagName !== "When" &&
          tagName !== "Permutation" &&
          tagName !== "Item"
        ) {
          const prevChar = cursor > 0 ? value[cursor - 1] : "\n";
          const lineStartOk =
            prevChar === "\n" ||
            /^[ \t]*$/.test(value.slice(value.lastIndexOf("\n", cursor - 1) + 1, cursor));
          const afterTag = value.slice(endRel);
          const lineEndOk = /^[ \t]*(?:\r?\n|$)/.test(afterTag);
          const isStandaloneLine = lineStartOk && lineEndOk;

          if (tagName === "Value" && !isSelfClosing) {
            if (!isClosing) {
              shouldSplitHere = isStandaloneLine;
              valueSplitState = isStandaloneLine ? "split" : "inline";
            } else if (valueSplitState === "split") {
              shouldSplitHere = true;
              valueSplitState = "none";
            } else if (valueSplitState === "inline") {
              shouldSplitHere = false;
              valueSplitState = "none";
            } else {
              shouldSplitHere = isStandaloneLine;
            }
          } else {
            shouldSplitHere = isStandaloneLine;
          }
        }

        if (shouldSplitHere) {
          flushSlice(cursor);
          segments.push({
            kind: "tag",
            tagName,
            isClosing,
            isSelfClosing,
            attrText: inner,
            raw: rawTag,
            position: spanPosition(value, cursor, endRel, basePoint),
          });
          cursor = endRel;
          sliceStart = cursor;
          continue;
        }
      }
    }

    cursor += 1;
  }

  flushSlice(value.length);
  return segments;
}

/**
 * Validates an optional `format="..."` attribute on `<Value>` and returns the trimmed specifier.
 * @param {string} rawFormat
 * @param {number} lineNumber
 * @returns {string}
 */
function validateValueFormatAttr(rawFormat, lineNumber) {
  const trimmed = typeof rawFormat === "string" ? rawFormat.trim() : "";
  if (!trimmed) {
    throw new Error(
      `CRITICAL: Body line ${lineNumber}: <Value> attribute 'format' must be a non-empty format specifier (e.g., format="0.00").`
    );
  }
  try {
    parseValueFormat(trimmed);
  } catch (err) {
    const msg = err instanceof Error ? err.message.replace(/^CRITICAL:\s*/, "") : String(err);
    throw new Error(`CRITICAL: Body line ${lineNumber}: ${msg}`);
  }
  return trimmed;
}

/**
 * Converts a validated `TagSegment` (non-When) into an MDO `mdast` node.
 * @param {TagSegment} tag
 * @returns {DecisionNode | ChoiceNode | ConstraintNode | ValueNode}
 */
function buildSelfClosingTagNode(tag) {
  const lineNumber = tag.position.start.line;

  if (tag.tagName === "Decision") {
    if (tag.isClosing || !tag.isSelfClosing) {
      throw new Error(
        `CRITICAL: Body line ${lineNumber}: <Decision /> must be self-closing (e.g., <Decision id="lang" />).`
      );
    }
    const attrs = parseTagAttributes(tag.attrText, lineNumber, "Decision");
    const keys = Object.keys(attrs);
    if (keys.length !== 1 || typeof attrs.id !== "string" || !attrs.id.trim()) {
      throw new Error(
        `CRITICAL: Body line ${lineNumber}: <Decision /> requires exactly one attribute: id="<decisionId>".`
      );
    }
    return {
      type: "decision",
      id: attrs.id.trim(),
      raw: tag.raw,
      position: tag.position,
    };
  }

  if (tag.tagName === "Choice") {
    if (tag.isClosing || !tag.isSelfClosing) {
      throw new Error(
        `CRITICAL: Body line ${lineNumber}: <Choice /> must be self-closing (e.g., <Choice id="lang" />).`
      );
    }
    const attrs = parseTagAttributes(tag.attrText, lineNumber, "Choice");
    for (const key of Object.keys(attrs)) {
      if (key !== "id") {
        throw new Error(
          `CRITICAL: Body line ${lineNumber}: Unsupported attribute '${key}' on <Choice /> (allowed: id).`
        );
      }
    }
    if (typeof attrs.id !== "string" || !attrs.id.trim()) {
      throw new Error(
        `CRITICAL: Body line ${lineNumber}: <Choice /> requires non-empty id="<decisionId>".`
      );
    }
    return {
      type: "choice",
      id: attrs.id.trim(),
      raw: tag.raw,
      position: tag.position,
    };
  }

  if (tag.tagName === "Value") {
    if (tag.isClosing || !tag.isSelfClosing) {
      throw new Error(
        `CRITICAL: Body line ${lineNumber}: <Value /> must be self-closing (e.g., <Value expr="sum(cost_usd)" />) or paired (<Value>sum(cost_usd)</Value>).`
      );
    }
    const attrs = parseTagAttributes(tag.attrText, lineNumber, "Value");
    for (const key of Object.keys(attrs)) {
      if (key !== "expr" && key !== "format") {
        throw new Error(
          `CRITICAL: Body line ${lineNumber}: Unsupported attribute '${key}' on <Value /> (allowed: expr, format).`
        );
      }
    }
    if (typeof attrs.expr !== "string" || !attrs.expr.trim()) {
      throw new Error(
        `CRITICAL: Body line ${lineNumber}: Self-closing <Value /> requires a non-empty attribute: expr="<linearExpr>".`
      );
    }
    const format = attrs.format !== undefined ? validateValueFormatAttr(attrs.format, lineNumber) : undefined;
    return {
      type: "value",
      expression: attrs.expr.trim(),
      ...(format !== undefined ? { format } : {}),
      raw: tag.raw,
      position: tag.position,
    };
  }

  if (tag.isClosing || !tag.isSelfClosing) {
    throw new Error(
      `CRITICAL: Body line ${lineNumber}: <Constraint /> must be self-closing (e.g., <Constraint expr="lang == cpp => state_store == rocksdb" />).`
    );
  }
  const attrs = parseTagAttributes(tag.attrText, lineNumber, "Constraint");
  const keys = Object.keys(attrs);
  if (keys.length !== 1 || typeof attrs.expr !== "string" || !attrs.expr.trim()) {
    throw new Error(
      `CRITICAL: Body line ${lineNumber}: <Constraint /> requires exactly one non-empty attribute: expr="<booleanExpr>".`
    );
  }
  return {
    type: "constraint",
    expression: attrs.expr.trim(),
    source: "body",
    raw: tag.raw,
    position: tag.position,
  };
}

/**
 * Validates and constructs an open `WhenNode` from an opening `<When expr="...">` tag segment.
 * @param {TagSegment} tag
 * @returns {WhenNode}
 */
function buildOpeningWhenNode(tag) {
  const lineNumber = tag.position.start.line;
  const attrs = parseTagAttributes(tag.attrText, lineNumber, "When");
  for (const key of Object.keys(attrs)) {
    if (key !== "expr") {
      throw new Error(
        `CRITICAL: Body line ${lineNumber}: Unsupported attribute '${key}' on <When> (expected expr="<booleanExpr>").`
      );
    }
  }
  if (typeof attrs.expr !== "string" || !attrs.expr.trim()) {
    throw new Error(
      `CRITICAL: Body line ${lineNumber}: <When> requires a non-empty expr="<booleanExpr>" attribute.`
    );
  }

  return {
    type: "when",
    expression: attrs.expr.trim(),
    openRaw: tag.raw,
    closeRaw: "</When>",
    children: [],
    position: tag.position,
  };
}

/**
 * Validates and constructs an open `PermutationNode` from an opening `<Permutation id="...">` tag segment.
 * @param {TagSegment} tag
 * @returns {PermutationNode}
 */
function buildOpeningPermutationNode(tag) {
  const lineNumber = tag.position.start.line;
  const attrs = parseTagAttributes(tag.attrText, lineNumber, "Permutation");
  for (const key of Object.keys(attrs)) {
    if (key !== "id") {
      throw new Error(
        `CRITICAL: Body line ${lineNumber}: Unsupported attribute '${key}' on <Permutation> (expected id="<decisionId>").`
      );
    }
  }
  if (typeof attrs.id !== "string" || !attrs.id.trim()) {
    throw new Error(
      `CRITICAL: Body line ${lineNumber}: <Permutation> requires a non-empty id="<decisionId>" attribute.`
    );
  }

  return {
    type: "permutation",
    id: attrs.id.trim(),
    openRaw: tag.raw,
    closeRaw: "</Permutation>",
    children: [],
    position: tag.position,
  };
}

/**
 * Validates and constructs an open `PermutationItemNode` from an opening `<Item id="...">` tag segment.
 * @param {TagSegment} tag
 * @returns {PermutationItemNode}
 */
function buildOpeningPermutationItemNode(tag) {
  const lineNumber = tag.position.start.line;
  const attrs = parseTagAttributes(tag.attrText, lineNumber, "Item");
  for (const key of Object.keys(attrs)) {
    if (key !== "id") {
      throw new Error(
        `CRITICAL: Body line ${lineNumber}: Unsupported attribute '${key}' on <Item> (expected id="<itemId>").`
      );
    }
  }
  if (typeof attrs.id !== "string" || !attrs.id.trim()) {
    throw new Error(
      `CRITICAL: Body line ${lineNumber}: <Item> requires a non-empty id="<itemId>" attribute.`
    );
  }

  return {
    type: "permutationItem",
    id: attrs.id.trim(),
    openRaw: tag.raw,
    closeRaw: "</Item>",
    children: [],
    position: tag.position,
  };
}

/**
 * Expands a single `html` or `text` child node into typed segments and sub-parsed Markdown nodes.
 * @param {MdastRootContent} child
 * @param {boolean} isBlockContainer
 * @param {string} rawSource
 * @returns {ExpandedChild[]}
 */
/**
 * Builds a point/position remapper when CommonMark (`micromark`) stripped list-continuation
 * spaces or blockquote prefixes (`> `) from lines 2+ of `child.value`, causing `child.value`
 * to be shorter than `rawSource.slice(start.offset, end.offset)`.
 * @param {string} childValue
 * @param {UnistPosition} childPos
 * @param {string} rawSource
 * @returns {((pt: UnistPoint) => UnistPoint) | null}
 */
function buildLineOffsetRemapper(childValue, childPos, rawSource) {
  const startOff = childPos.start?.offset;
  const endOff = childPos.end?.offset;
  if (
    typeof startOff !== "number" ||
    typeof endOff !== "number" ||
    !rawSource ||
    endOff > rawSource.length
  ) {
    return null;
  }
  const rawSlice = rawSource.slice(startOff, endOff);
  if (rawSlice === childValue) {
    return null;
  }
  const rawLines = rawSlice.split("\n");
  const valLines = childValue.split("\n");
  if (rawLines.length !== valLines.length) {
    return null;
  }
  /** @type {number[]} */
  const rawLineStartOffsets = new Array(rawLines.length);
  /** @type {number[]} */
  const rawLineStartCols = new Array(rawLines.length);
  /** @type {number[]} */
  const prefixLens = new Array(rawLines.length);

  let runningOffset = startOff;
  for (let i = 0; i < rawLines.length; i += 1) {
    rawLineStartOffsets[i] = runningOffset;
    rawLineStartCols[i] = i === 0 ? childPos.start.column : 1;
    const rawNoCr = rawLines[i].endsWith("\r") ? rawLines[i].slice(0, -1) : rawLines[i];
    const valNoCr = valLines[i].endsWith("\r") ? valLines[i].slice(0, -1) : valLines[i];
    if (!rawNoCr.endsWith(valNoCr)) {
      return null;
    }
    prefixLens[i] = rawNoCr.length - valNoCr.length;
    runningOffset += rawLines[i].length + 1;
  }

  const baseLine = childPos.start.line;
  const baseCol = childPos.start.column;
  return (pt) => {
    const lineIdx = pt.line - baseLine;
    if (lineIdx < 0 || lineIdx >= rawLines.length) {
      return pt;
    }
    const colInVal = lineIdx === 0 ? pt.column - baseCol : pt.column - 1;
    return {
      line: pt.line,
      column: rawLineStartCols[lineIdx] + prefixLens[lineIdx] + colInVal,
      offset: rawLineStartOffsets[lineIdx] + prefixLens[lineIdx] + colInVal,
    };
  };
}

/**
 * Recursively applies a point remapper across an `mdast` node and its descendants.
 * @param {MdastRootContent} node
 * @param {(pt: UnistPoint) => UnistPoint} remapPoint
 * @returns {void}
 */
function remapNodePositions(node, remapPoint) {
  if (node.position) {
    node.position = {
      start: remapPoint(node.position.start),
      end: remapPoint(node.position.end),
    };
  }
  if ("children" in node && Array.isArray(node.children)) {
    for (const child of node.children) {
      remapNodePositions(/** @type {MdastRootContent} */ (child), remapPoint);
    }
  }
}

/**
 * @param {MdastRootContent} child
 * @param {boolean} isBlockContainer
 * @param {string} rawSource
 * @returns {ExpandedChild[]}
 */
function expandChildNode(child, isBlockContainer, rawSource) {
  if (child.type !== "html" && child.type !== "text") {
    return [child];
  }
  if (!MDO_TAG_HINT_RE.test(child.value)) {
    return [child];
  }
  if (!child.position) {
    throw new Error(`CRITICAL: Missing source position on '${child.type}' node.`);
  }

  const blockHtmlMode = isBlockContainer && child.type === "html";
  const remapPoint = buildLineOffsetRemapper(child.value, child.position, rawSource);
  const segments = scanSegments(child.value, child.position.start, { blockHtmlMode });
  if (!segments.some((seg) => seg.kind === "tag")) {
    // Only skip-zone content (HTML comments, code, math) matched the hint: keep the node verbatim.
    return [child];
  }
  /** @type {ExpandedChild[]} */
  const expanded = [];

  for (const seg of segments) {
    if (seg.kind === "tag") {
      if (remapPoint) {
        seg.position = {
          start: remapPoint(seg.position.start),
          end: remapPoint(seg.position.end),
        };
      }
      expanded.push(seg);
      continue;
    }
    if (blockHtmlMode) {
      if (!seg.value.trim()) {
        continue;
      }
      const subTree = /** @type {MdastRoot} */ (subMarkdownProcessor.parse(seg.value));
      for (const subChild of subTree.children) {
        shiftNodePositions(subChild, seg.startPoint);
        if (remapPoint) {
          remapNodePositions(subChild, remapPoint);
        }
        transformContainer(subChild, isChildBlockContainer(subChild.type), rawSource);
        expanded.push(subChild);
      }
    } else {
      const nextPos = remapPoint
        ? {
            start: remapPoint(seg.position.start),
            end: remapPoint(seg.position.end),
          }
        : seg.position;
      expanded.push({
        type: "text",
        value: seg.value,
        position: nextPos,
      });
    }
  }

  return expanded;
}

/**
 * Returns true if an mdast node holds block children.
 * @param {string} nodeType
 * @returns {boolean}
 */
function isChildBlockContainer(nodeType) {
  return BLOCK_CONTAINERS.has(nodeType);
}

/**
 * Recursively transforms a container node's `children` to parse MDO tags into `mdast` nodes.
 * @param {MdastRoot | MdastRootContent} container
 * @param {boolean} isBlockContainer
 * @returns {void}
 */
/**
 * Trims a line break immediately adjacent to a lifted block-boundary `<When>`/`</When>` tag.
 * @param {ExpandedChild} item
 * @param {"leading" | "trailing"} mode
 * @returns {ExpandedChild | null}
 */
function trimBoundaryTextItem(item, mode) {
  if ("kind" in item || item.type !== "text") {
    return item;
  }
  const re = mode === "trailing" ? /[ \t]*\r?\n[ \t]*$/ : /^[ \t]*\r?\n[ \t]*/;
  const match = re.exec(item.value);
  if (!match) {
    return item;
  }

  const nextValue =
    mode === "trailing"
      ? item.value.slice(0, item.value.length - match[0].length)
      : item.value.slice(match[0].length);
  if (!nextValue) {
    return null;
  }

  let nextPos = item.position;
  if (
    nextPos &&
    typeof nextPos.start.offset === "number" &&
    typeof nextPos.end.offset === "number" &&
    nextPos.end.offset - nextPos.start.offset === item.value.length
  ) {
    if (mode === "trailing") {
      nextPos = {
        start: nextPos.start,
        end: pointAtRelativeIndex(item.value, nextValue.length, nextPos.start),
      };
    } else {
      nextPos = {
        start: pointAtRelativeIndex(item.value, match[0].length, nextPos.start),
        end: nextPos.end,
      };
    }
  }

  return {
    type: "text",
    value: nextValue,
    position: nextPos,
  };
}

/**
 * Validates and narrows resolved paragraph children to strict mdast `PhrasingContent`.
 * @param {MdastRootContent[]} nodes
 * @returns {import("mdast").PhrasingContent[]}
 */
function toParagraphPhrasingChildren(nodes) {
  /** @type {import("mdast").PhrasingContent[]} */
  const phrasing = [];
  for (const node of nodes) {
    if (
      node.type === "text" ||
      node.type === "emphasis" ||
      node.type === "strong" ||
      node.type === "delete" ||
      node.type === "inlineCode" ||
      node.type === "inlineMath" ||
      node.type === "break" ||
      node.type === "html" ||
      node.type === "link" ||
      node.type === "image" ||
      node.type === "footnoteReference" ||
      node.type === "linkReference" ||
      node.type === "imageReference" ||
      node.type === "decision" ||
      node.type === "choice" ||
      node.type === "when" ||
      node.type === "constraint" ||
      node.type === "value"
    ) {
      phrasing.push(node);
      continue;
    }
    throw new Error(
      `CRITICAL: Unexpected block node '${node.type}' inside reconstructed paragraph.`
    );
  }
  return phrasing;
}

/**
 * Wraps a phrasing slice into a paragraph node, trimming boundary newlines if lifted tags bordered it.
 * @param {MdastRootContent} originalParagraph
 * @param {ExpandedChild[]} slice
 * @param {boolean} trimLeading
 * @param {boolean} trimTrailing
 * @param {string} rawSource
 * @returns {MdastRootContent | null}
 */
function buildParagraphSlice(originalParagraph, slice, trimLeading, trimTrailing, rawSource) {
  if (originalParagraph.type !== "paragraph") {
    return null;
  }
  /** @type {ExpandedChild[]} */
  const trimmed = [...slice];
  if (trimLeading && trimmed.length > 0) {
    const first = trimBoundaryTextItem(trimmed[0], "leading");
    if (first === null) {
      trimmed.shift();
    } else {
      trimmed[0] = first;
    }
  }
  if (trimTrailing && trimmed.length > 0) {
    const last = trimBoundaryTextItem(trimmed[trimmed.length - 1], "trailing");
    if (last === null) {
      trimmed.pop();
    } else {
      trimmed[trimmed.length - 1] = last;
    }
  }

  const hasMeaningfulContent = trimmed.some(
    (entry) => "kind" in entry || entry.type !== "text" || entry.value.trim().length > 0
  );
  if (!hasMeaningfulContent || trimmed.length === 0) {
    return null;
  }

  const resolvedChildren = toParagraphPhrasingChildren(
    resolveExpandedItems(trimmed, rawSource, { isBlockContainer: false })
  );
  if (resolvedChildren.length === 0) {
    return null;
  }
  const firstPos = resolvedChildren[0].position;
  const lastPos = resolvedChildren[resolvedChildren.length - 1].position;
  return {
    type: "paragraph",
    children: resolvedChildren,
    position:
      firstPos && lastPos
        ? { start: firstPos.start, end: lastPos.end }
        : originalParagraph.position,
  };
}

/**
 * Expands a `paragraph` inside a block container, lifting any unbalanced `<When>` / `</When>`
 * tags as well as all `<Permutation>` / `</Permutation>` / `<Item>` / `</Item>` block tags.
 * @param {MdastRootContent} paragraph
 * @param {string} rawSource
 * @returns {ExpandedChild[]}
 */
function expandParagraphForBlockContainer(paragraph, rawSource) {
  if (paragraph.type !== "paragraph" || !Array.isArray(paragraph.children)) {
    return [paragraph];
  }

  /** @type {ExpandedChild[]} */
  const items = [];
  for (const rawChild of paragraph.children) {
    const child = /** @type {MdastRootContent} */ (rawChild);
    if (!SKIP_NODE_TYPES.has(child.type)) {
      transformContainer(child, false, rawSource);
    }
    items.push(...expandChildNode(child, false, rawSource));
  }

  /** @type {number[]} */
  const openWhenIndices = [];
  /** @type {Set<number>} */
  const liftIndices = new Set();

  for (let idx = 0; idx < items.length; idx += 1) {
    const item = items[idx];
    if (!("kind" in item) || item.kind !== "tag") {
      continue;
    }
    if (item.tagName === "Permutation" || item.tagName === "Item") {
      liftIndices.add(idx);
      continue;
    }
    if (item.tagName !== "When" || item.isSelfClosing) {
      continue;
    }
    if (item.isClosing) {
      if (openWhenIndices.length > 0) {
        openWhenIndices.pop();
      } else {
        liftIndices.add(idx);
      }
    } else {
      openWhenIndices.push(idx);
    }
  }
  for (const unclosedIdx of openWhenIndices) {
    liftIndices.add(unclosedIdx);
  }

  if (liftIndices.size === 0) {
    paragraph.children = toParagraphPhrasingChildren(
      resolveExpandedItems(items, rawSource, { isBlockContainer: false })
    );
    return [paragraph];
  }

  /** @type {ExpandedChild[]} */
  const result = [];
  /** @type {ExpandedChild[]} */
  let currentSlice = [];
  let sawLeadingLift = false;

  for (let idx = 0; idx < items.length; idx += 1) {
    if (liftIndices.has(idx)) {
      const sliceNode = buildParagraphSlice(paragraph, currentSlice, sawLeadingLift, true, rawSource);
      if (sliceNode) {
        result.push(sliceNode);
      }
      currentSlice = [];
      sawLeadingLift = true;
      result.push(items[idx]);
    } else {
      currentSlice.push(items[idx]);
    }
  }

  const tailNode = buildParagraphSlice(paragraph, currentSlice, sawLeadingLift, false, rawSource);
  if (tailNode) {
    result.push(tailNode);
  }

  return result;
}

/**
 * Extracts fallback plain text from an mdast node inside `<Value>...</Value>` when offsets are unavailable.
 * @param {MdastRootContent} node
 * @returns {string}
 */
function extractFallbackValueText(node) {
  if ("value" in node && typeof node.value === "string") {
    return node.value;
  }
  if ("children" in node && Array.isArray(node.children)) {
    return node.children.map((c) => extractFallbackValueText(/** @type {MdastRootContent} */ (c))).join("");
  }
  return "";
}

/**
 * Resolves balanced `<When>...</When>`, `<Permutation>...</Permutation>`, `<Item>...</Item>`, `<Value>...</Value>`, and self-closing tags from an expanded item sequence.
 * @param {ExpandedChild[]} flat
 * @param {string} rawSource
 * @param {{ isBlockContainer?: boolean }} [context={}]
 * @returns {MdastRootContent[]}
 */
function resolveExpandedItems(flat, rawSource, context = {}) {
  const isBlockContainer = context.isBlockContainer === true;
  /** @type {MdastRootContent[]} */
  const output = [];
  /** @type {Array<{ kind: "when", node: WhenNode, lineNumber: number } | { kind: "permutation", node: PermutationNode, lineNumber: number } | { kind: "item", node: PermutationItemNode, lineNumber: number }>} */
  const blockStack = [];
  /** @type {{ tag: TagSegment, lineNumber: number, format: string | undefined, contentParts: string[] } | null} */
  let valueOpen = null;

  const targetList = () =>
    blockStack.length > 0 ? blockStack[blockStack.length - 1].node.children : output;

  for (const item of flat) {
    if (valueOpen !== null) {
      if ("kind" in item && item.kind === "tag") {
        const lineNumber = item.position.start.line;
        if (item.tagName === "Value" && item.isClosing) {
          if (item.attrText.length > 0) {
            throw new Error(
              `CRITICAL: Body line ${lineNumber}: Closing </Value> tag must not contain attributes.`
            );
          }
          const openStart = valueOpen.tag.position.start.offset;
          const openEnd = valueOpen.tag.position.end.offset;
          const closeStart = item.position.start.offset;
          const closeEnd = item.position.end.offset;
          const hasOffsets =
            typeof openStart === "number" &&
            typeof openEnd === "number" &&
            typeof closeStart === "number" &&
            typeof closeEnd === "number" &&
            rawSource.length >= closeEnd;
          const expr = hasOffsets
            ? rawSource.slice(openEnd, closeStart).trim()
            : valueOpen.contentParts.join("").trim();
          const raw = hasOffsets
            ? rawSource.slice(openStart, closeEnd)
            : `${valueOpen.tag.raw}${valueOpen.contentParts.join("")}${item.raw}`;
          if (!expr) {
            throw new Error(
              `CRITICAL: Body line ${valueOpen.lineNumber}: <Value>...</Value> must contain a non-empty expression.`
            );
          }
          targetList().push({
            type: "value",
            expression: expr,
            ...(valueOpen.format !== undefined ? { format: valueOpen.format } : {}),
            raw,
            position: {
              start: valueOpen.tag.position.start,
              end: item.position.end,
            },
          });
          valueOpen = null;
          continue;
        }
        throw new Error(
          `CRITICAL: Body line ${lineNumber}: Unexpected <${item.isClosing ? "/" : ""}${item.tagName}> inside <Value>...</Value> expression.`
        );
      }
      valueOpen.contentParts.push(extractFallbackValueText(/** @type {MdastRootContent} */ (item)));
      continue;
    }

    if ("kind" in item && item.kind === "tag") {
      const lineNumber = item.position.start.line;
      if (item.tagName === "Value") {
        if (item.isClosing) {
          throw new Error(
            `CRITICAL: Body line ${lineNumber}: Unexpected closing </Value> with no matching opening <Value>.`
          );
        }
        if (item.isSelfClosing) {
          targetList().push(buildSelfClosingTagNode(item));
          continue;
        }
        /** @type {string | undefined} */
        let format;
        if (item.attrText.length > 0) {
          const attrs = parseTagAttributes(item.attrText, lineNumber, "Value");
          for (const key of Object.keys(attrs)) {
            if (key !== "format") {
              throw new Error(
                `CRITICAL: Body line ${lineNumber}: Unsupported attribute '${key}' on opening <Value> (only optional format="..." is allowed; use <Value expr="..." /> for self-closing).`
              );
            }
          }
          if (attrs.format !== undefined) {
            format = validateValueFormatAttr(attrs.format, lineNumber);
          }
        }
        valueOpen = { tag: item, lineNumber, format, contentParts: [] };
        continue;
      }

      if (item.tagName === "Permutation") {
        if (!isBlockContainer) {
          throw new Error(
            `CRITICAL: Body line ${lineNumber}: <Permutation> must be used as a block-level tag.`
          );
        }
        if (item.isSelfClosing) {
          throw new Error(
            `CRITICAL: Body line ${lineNumber}: <Permutation> cannot be self-closing; wrap <Item> blocks with <Permutation id="...">...</Permutation>.`
          );
        }
        if (item.isClosing) {
          if (item.attrText.length > 0) {
            throw new Error(
              `CRITICAL: Body line ${lineNumber}: Closing </Permutation> tag must not contain attributes.`
            );
          }
          const top = blockStack[blockStack.length - 1];
          if (!top || top.kind !== "permutation") {
            throw new Error(
              `CRITICAL: Body line ${lineNumber}: Unexpected closing </Permutation> with no matching opening <Permutation>.`
            );
          }
          blockStack.pop();
          top.node.closeRaw = item.raw;
          if (top.node.position) {
            top.node.position = {
              start: top.node.position.start,
              end: item.position.end,
            };
          }
          targetList().push(top.node);
          continue;
        }

        if (blockStack.some((entry) => entry.kind === "permutation" || entry.kind === "item")) {
          throw new Error(
            `CRITICAL: Body line ${lineNumber}: <Permutation> cannot be nested inside another <Permutation> or <Item>.`
          );
        }
        const permNode = buildOpeningPermutationNode(item);
        blockStack.push({ kind: "permutation", node: permNode, lineNumber });
        continue;
      }

      if (item.tagName === "Item") {
        if (!isBlockContainer) {
          throw new Error(
            `CRITICAL: Body line ${lineNumber}: <Item> must be used as a block-level tag.`
          );
        }
        if (item.isSelfClosing) {
          throw new Error(
            `CRITICAL: Body line ${lineNumber}: <Item> cannot be self-closing; wrap item content with <Item id="...">...</Item>.`
          );
        }
        if (item.isClosing) {
          if (item.attrText.length > 0) {
            throw new Error(
              `CRITICAL: Body line ${lineNumber}: Closing </Item> tag must not contain attributes.`
            );
          }
          const top = blockStack[blockStack.length - 1];
          if (!top || top.kind !== "item") {
            throw new Error(
              `CRITICAL: Body line ${lineNumber}: Unexpected closing </Item> with no matching opening <Item>.`
            );
          }
          blockStack.pop();
          top.node.closeRaw = item.raw;
          if (top.node.position) {
            top.node.position = {
              start: top.node.position.start,
              end: item.position.end,
            };
          }
          targetList().push(top.node);
          continue;
        }

        const top = blockStack[blockStack.length - 1];
        if (!top || top.kind !== "permutation") {
          throw new Error(
            `CRITICAL: Body line ${lineNumber}: <Item> must be a direct child of <Permutation>.`
          );
        }
        const itemNode = buildOpeningPermutationItemNode(item);
        blockStack.push({ kind: "item", node: itemNode, lineNumber });
        continue;
      }

      if (item.tagName !== "When") {
        targetList().push(buildSelfClosingTagNode(item));
        continue;
      }

      if (item.isSelfClosing) {
        throw new Error(
          `CRITICAL: Body line ${lineNumber}: <When> cannot be self-closing; wrap conditional content with <When ...>...</When>.`
        );
      }
      if (item.isClosing) {
        if (item.attrText.length > 0) {
          throw new Error(
            `CRITICAL: Body line ${lineNumber}: Closing </When> tag must not contain attributes.`
          );
        }
        const top = blockStack[blockStack.length - 1];
        if (!top || top.kind !== "when") {
          throw new Error(
            `CRITICAL: Body line ${lineNumber}: Unexpected closing </When> with no matching opening <When>.`
          );
        }
        blockStack.pop();
        top.node.closeRaw = item.raw;
        if (top.node.position) {
          top.node.position = {
            start: top.node.position.start,
            end: item.position.end,
          };
        }
        targetList().push(top.node);
        continue;
      }

      const whenNode = buildOpeningWhenNode(item);
      blockStack.push({ kind: "when", node: whenNode, lineNumber });
      continue;
    }

    targetList().push(/** @type {MdastRootContent} */ (item));
  }

  if (valueOpen !== null) {
    throw new Error(
      `CRITICAL: Body line ${valueOpen.lineNumber}: Unclosed <Value> tag (missing </Value>).`
    );
  }

  if (blockStack.length > 0) {
    const unclosed = blockStack[blockStack.length - 1];
    if (unclosed.kind === "permutation") {
      throw new Error(
        `CRITICAL: Body line ${unclosed.lineNumber}: Unclosed <Permutation id="${unclosed.node.id}"> block (missing </Permutation>).`
      );
    }
    if (unclosed.kind === "item") {
      throw new Error(
        `CRITICAL: Body line ${unclosed.lineNumber}: Unclosed <Item id="${unclosed.node.id}"> block (missing </Item>).`
      );
    }
    throw new Error(
      `CRITICAL: Body line ${unclosed.lineNumber}: Unclosed <When expr="${unclosed.node.expression}"> block (missing </When>).`
    );
  }

  return output;
}

/**
 * Recursively parses MDO JSX tags inside container nodes while preserving skip zones.
 * @param {MdastRoot | MdastRootContent} container
 * @param {boolean} isBlockContainer
 * @param {string} rawSource
 * @returns {void}
 */
function transformContainer(container, isBlockContainer, rawSource) {
  if (SKIP_NODE_TYPES.has(container.type)) {
    return;
  }
  if (!("children" in container) || !Array.isArray(container.children)) {
    return;
  }

  /** @type {ExpandedChild[]} */
  const flat = [];
  for (const rawChild of container.children) {
    const child = /** @type {MdastRootContent} */ (rawChild);
    if (isBlockContainer && child.type === "paragraph") {
      flat.push(...expandParagraphForBlockContainer(child, rawSource));
      continue;
    }
    if (!SKIP_NODE_TYPES.has(child.type)) {
      transformContainer(child, isChildBlockContainer(child.type), rawSource);
    }
    const expanded = expandChildNode(child, isBlockContainer, rawSource);
    flat.push(...expanded);
  }

  container.children = /** @type {never} */ (
    resolveExpandedItems(flat, rawSource, { isBlockContainer })
  );
}

/**
 * Checks whether `nodeType` is a container traversed for MDO syntax.
 * @param {string} nodeType
 * @returns {boolean}
 */
export function isSupportedContainerType(nodeType) {
  return BLOCK_CONTAINERS.has(nodeType) || PHRASING_CONTAINERS.has(nodeType);
}

/**
 * Unified/remark plugin transforming JSX-style MDO tags and frontmatter constraints into typed `mdast` nodes.
 * @param {Record<string, unknown>} [options={}]
 * @returns {(tree: MdastRoot, file: VFile) => void}
 */
/**
 * Shifts all `position` byte/character offsets in `node` and its descendants by `delta`
 * (used when `micromark` strips a leading `\uFEFF` UTF-8 BOM so body offsets stay aligned with `rawSource`).
 * @param {MdastRoot | MdastRootContent} node
 * @param {number} delta
 * @returns {void}
 */
function shiftTreeOffsetsForBom(node, delta) {
  if (node.position) {
    if (typeof node.position.start?.offset === "number") {
      node.position.start = {
        ...node.position.start,
        ...(node.position.start.line === 1
          ? { column: node.position.start.column + delta }
          : {}),
        offset: node.position.start.offset + delta,
      };
    }
    if (typeof node.position.end?.offset === "number") {
      node.position.end = {
        ...node.position.end,
        ...(node.position.end.line === 1
          ? { column: node.position.end.column + delta }
          : {}),
        offset: node.position.end.offset + delta,
      };
    }
  }
  if ("children" in node && Array.isArray(node.children)) {
    for (const child of node.children) {
      shiftTreeOffsetsForBom(/** @type {MdastRootContent} */ (child), delta);
    }
  }
}

/**
 * @param {Record<string, unknown>} [options={}]
 * @returns {(tree: MdastRoot, file: VFile) => void}
 */
export function remarkDecisions(options = {}) {
  if (!isPlainObject(options)) {
    throw new TypeError("CRITICAL: remarkDecisions options must be a plain object.");
  }

  return function transformer(tree, file) {
    if (!tree || tree.type !== "root" || !Array.isArray(tree.children)) {
      throw new TypeError("CRITICAL: remarkDecisions expected a valid mdast Root tree.");
    }

    const rawSource = typeof file?.value === "string" ? file.value : String(file ?? "");
    const firstChild = tree.children[0];
    if (rawSource.charCodeAt(0) === 0xfeff && firstChild?.position?.start?.offset === 0) {
      shiftTreeOffsetsForBom(tree, 1);
    }
    if (firstChild && firstChild.type === "yaml" && rawSource.trim()) {
      const parsed = parseMdoDocumentWithOffsets(rawSource);
      if (file && isPlainObject(file.data)) {
        file.data.mdoFrontmatterOffsets = parsed.offsets;
      }

      const rawConstraints = parsed.metadata.constraints;
      if (Array.isArray(rawConstraints) && rawConstraints.length > 0) {
        /** @type {ConstraintNode[]} */
        const fmConstraintNodes = [];
        for (let i = 0; i < rawConstraints.length; i += 1) {
          const expr = rawConstraints[i];
          if (typeof expr === "string" && expr.trim()) {
            const span = parsed.offsets.constraintItems[i];
            fmConstraintNodes.push({
              type: "constraint",
              expression: expr.trim(),
              source: "frontmatter",
              raw: span ? rawSource.slice(span.startOffset, span.endOffset) : expr.trim(),
              ...(span ? { position: offsetSpanToPosition(rawSource, span) } : {}),
            });
          }
        }
        if (fmConstraintNodes.length > 0) {
          tree.children.splice(1, 0, ...fmConstraintNodes);
        }
      }
    }

    transformContainer(tree, true, rawSource);
  };
}

export default remarkDecisions;
