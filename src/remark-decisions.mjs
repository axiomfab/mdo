// @ts-check
/**
 * Unified/remark plugin (`remark-decisions`) converting JSX-style xspec tags
 * (`<Decision />`, `<Choice />`, `<When>...</When>`, `<Constraint />`) and frontmatter
 * constraints into typed `mdast` nodes while preserving exact `node.position` offsets.
 */

import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import { parseXspecDocumentWithOffsets } from "./frontmatter.mjs";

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
 * @typedef {import("./ast-types.d.ts").OffsetSpan} OffsetSpan
 */

/**
 * @typedef {{ kind: "tag", tagName: "Decision" | "Choice" | "When" | "Constraint", isClosing: boolean, isSelfClosing: boolean, attrText: string, raw: string, position: UnistPosition }} TagSegment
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
const SKIP_NODE_TYPES = new Set(["code", "inlineCode", "yaml"]);
const XSPEC_TAG_HINT_RE = /<\/?(?:Decision|Choice|When|Constraint)\b/;

const subMarkdownProcessor = unified().use(remarkParse).use(remarkGfm);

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
 * Scans `value` into xspec tag tokens and intermediate slices while skipping code fences/backticks.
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

    if (value[cursor] === "<") {
      const candidate = value.slice(cursor);
      const tagStartMatch = /^<(\/?)(Decision|Choice|When|Constraint)\b/.exec(candidate);
      if (tagStartMatch) {
        const isClosing = tagStartMatch[1] === "/";
        const tagName = /** @type {"Decision" | "Choice" | "When" | "Constraint"} */ (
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
        // In block HTML mode, only split out When tags OR standalone tags occupying their own line
        let shouldSplitHere = true;
        if (mode.blockHtmlMode && tagName !== "When") {
          const prevChar = cursor > 0 ? value[cursor - 1] : "\n";
          const lineStartOk =
            prevChar === "\n" ||
            /^[ \t]*$/.test(value.slice(value.lastIndexOf("\n", cursor - 1) + 1, cursor));
          const afterTag = value.slice(endRel);
          const lineEndOk = /^[ \t]*(?:\r?\n|$)/.test(afterTag);
          shouldSplitHere = lineStartOk && lineEndOk;
        }

        if (shouldSplitHere) {
          const rawTag = candidate.slice(0, foundEnd + 1);
          let inner = candidate.slice(tagStartMatch[0].length, foundEnd).trim();
          let isSelfClosing = false;
          if (!isClosing && inner.endsWith("/")) {
            isSelfClosing = true;
            inner = inner.slice(0, -1).trim();
          }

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
 * Converts a validated `TagSegment` (non-When) into an xspec `mdast` node.
 * @param {TagSegment} tag
 * @returns {DecisionNode | ChoiceNode | ConstraintNode}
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
      if (key !== "id" && key !== "field") {
        throw new Error(
          `CRITICAL: Body line ${lineNumber}: Unsupported attribute '${key}' on <Choice /> (allowed: id, field).`
        );
      }
    }
    if (typeof attrs.id !== "string" || !attrs.id.trim()) {
      throw new Error(
        `CRITICAL: Body line ${lineNumber}: <Choice /> requires non-empty id="<decisionId>".`
      );
    }
    const field = attrs.field !== undefined ? attrs.field.trim() : "label";
    if (!field) {
      throw new Error(
        `CRITICAL: Body line ${lineNumber}: <Choice /> attribute 'field' cannot be empty.`
      );
    }
    return {
      type: "choice",
      id: attrs.id.trim(),
      field,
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
 * Validates and constructs an open `WhenNode` from an opening `<When ...>` tag segment.
 * @param {TagSegment} tag
 * @returns {WhenNode}
 */
function buildOpeningWhenNode(tag) {
  const lineNumber = tag.position.start.line;
  const attrs = parseTagAttributes(tag.attrText, lineNumber, "When");
  for (const key of Object.keys(attrs)) {
    if (key !== "decision" && key !== "is" && key !== "in" && key !== "not") {
      throw new Error(
        `CRITICAL: Body line ${lineNumber}: Unsupported attribute '${key}' on <When> (allowed: decision, is, in, not).`
      );
    }
  }
  if (typeof attrs.decision !== "string" || !attrs.decision.trim()) {
    throw new Error(
      `CRITICAL: Body line ${lineNumber}: <When> requires decision="<decisionId>".`
    );
  }

  const operators = /** @type {Array<"is" | "in" | "not">} */ (
    ["is", "in", "not"].filter((op) => Object.prototype.hasOwnProperty.call(attrs, op))
  );
  if (operators.length !== 1) {
    throw new Error(
      `CRITICAL: Body line ${lineNumber}: <When> must specify exactly one matcher attribute ('is', 'in', or 'not').`
    );
  }

  const operator = operators[0];
  const rawValues = attrs[operator]
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  if (operator === "is" && rawValues.length !== 1) {
    throw new Error(
      `CRITICAL: Body line ${lineNumber}: <When is="..."> must specify a single option ID (use in="a,b" for multiple).`
    );
  }
  if (operator === "in" && rawValues.length < 2) {
    throw new Error(
      `CRITICAL: Body line ${lineNumber}: <When in="..."> must specify at least 2 comma-separated option IDs.`
    );
  }
  if (operator === "not" && rawValues.length < 1) {
    throw new Error(
      `CRITICAL: Body line ${lineNumber}: <When not="..."> must specify at least 1 option ID.`
    );
  }

  return {
    type: "when",
    decision: attrs.decision.trim(),
    operator,
    values: rawValues,
    openRaw: tag.raw,
    closeRaw: "</When>",
    children: [],
    position: tag.position,
  };
}

/**
 * Expands a single `html` or `text` child node into typed segments and sub-parsed Markdown nodes.
 * @param {MdastRootContent} child
 * @param {boolean} isBlockContainer
 * @returns {ExpandedChild[]}
 */
function expandChildNode(child, isBlockContainer) {
  if (child.type !== "html" && child.type !== "text") {
    return [child];
  }
  if (!XSPEC_TAG_HINT_RE.test(child.value)) {
    return [child];
  }
  if (!child.position) {
    throw new Error(`CRITICAL: Missing source position on '${child.type}' node.`);
  }

  const blockHtmlMode = isBlockContainer && child.type === "html";
  const segments = scanSegments(child.value, child.position.start, { blockHtmlMode });
  /** @type {ExpandedChild[]} */
  const expanded = [];

  for (const seg of segments) {
    if (seg.kind === "tag") {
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
        transformContainer(subChild, isChildBlockContainer(subChild.type));
        expanded.push(subChild);
      }
    } else {
      expanded.push({
        type: "text",
        value: seg.value,
        position: seg.position,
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
 * Recursively transforms a container node's `children` to parse xspec tags into `mdast` nodes.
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
      node.type === "constraint"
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
 * @returns {MdastRootContent | null}
 */
function buildParagraphSlice(originalParagraph, slice, trimLeading, trimTrailing) {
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

  const resolvedChildren = toParagraphPhrasingChildren(resolveExpandedItems(trimmed));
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
 * tags (CommonMark absorbs `</When>` into a preceding paragraph when no blank line precedes it).
 * @param {MdastRootContent} paragraph
 * @returns {ExpandedChild[]}
 */
function expandParagraphForBlockContainer(paragraph) {
  if (paragraph.type !== "paragraph" || !Array.isArray(paragraph.children)) {
    return [paragraph];
  }

  /** @type {ExpandedChild[]} */
  const items = [];
  for (const rawChild of paragraph.children) {
    const child = /** @type {MdastRootContent} */ (rawChild);
    if (!SKIP_NODE_TYPES.has(child.type)) {
      transformContainer(child, false);
    }
    items.push(...expandChildNode(child, false));
  }

  /** @type {number[]} */
  const openWhenIndices = [];
  /** @type {Set<number>} */
  const liftIndices = new Set();

  for (let idx = 0; idx < items.length; idx += 1) {
    const item = items[idx];
    if (!("kind" in item) || item.kind !== "tag" || item.tagName !== "When" || item.isSelfClosing) {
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
    paragraph.children = toParagraphPhrasingChildren(resolveExpandedItems(items));
    return [paragraph];
  }

  /** @type {ExpandedChild[]} */
  const result = [];
  /** @type {ExpandedChild[]} */
  let currentSlice = [];
  let sawLeadingLift = false;

  for (let idx = 0; idx < items.length; idx += 1) {
    if (liftIndices.has(idx)) {
      const sliceNode = buildParagraphSlice(paragraph, currentSlice, sawLeadingLift, true);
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

  const tailNode = buildParagraphSlice(paragraph, currentSlice, sawLeadingLift, false);
  if (tailNode) {
    result.push(tailNode);
  }

  return result;
}

/**
 * Resolves balanced `<When>...</When>` blocks and self-closing tags from an expanded item sequence.
 * @param {ExpandedChild[]} flat
 * @returns {MdastRootContent[]}
 */
function resolveExpandedItems(flat) {
  /** @type {MdastRootContent[]} */
  const output = [];
  /** @type {Array<{ node: WhenNode, lineNumber: number }>} */
  const whenStack = [];

  const targetList = () =>
    whenStack.length > 0 ? whenStack[whenStack.length - 1].node.children : output;

  for (const item of flat) {
    if ("kind" in item && item.kind === "tag") {
      const lineNumber = item.position.start.line;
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
        if (whenStack.length === 0) {
          throw new Error(
            `CRITICAL: Body line ${lineNumber}: Unexpected closing </When> with no matching opening <When>.`
          );
        }
        const completed = whenStack.pop();
        if (completed) {
          completed.node.closeRaw = item.raw;
          if (completed.node.position) {
            completed.node.position = {
              start: completed.node.position.start,
              end: item.position.end,
            };
          }
          targetList().push(completed.node);
        }
        continue;
      }

      const whenNode = buildOpeningWhenNode(item);
      whenStack.push({ node: whenNode, lineNumber });
      continue;
    }

    targetList().push(/** @type {MdastRootContent} */ (item));
  }

  if (whenStack.length > 0) {
    const unclosed = whenStack[whenStack.length - 1];
    throw new Error(
      `CRITICAL: Body line ${unclosed.lineNumber}: Unclosed <When decision="${unclosed.node.decision}"> block (missing </When>).`
    );
  }

  return output;
}

/**
 * Recursively parses xspec JSX tags inside container nodes while preserving skip zones.
 * @param {MdastRoot | MdastRootContent} container
 * @param {boolean} isBlockContainer
 * @returns {void}
 */
function transformContainer(container, isBlockContainer) {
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
      flat.push(...expandParagraphForBlockContainer(child));
      continue;
    }
    if (!SKIP_NODE_TYPES.has(child.type)) {
      transformContainer(child, isChildBlockContainer(child.type));
    }
    const expanded = expandChildNode(child, isBlockContainer);
    flat.push(...expanded);
  }

  container.children = /** @type {never} */ (resolveExpandedItems(flat));
}

/**
 * Checks whether `nodeType` is a container traversed for xspec syntax.
 * @param {string} nodeType
 * @returns {boolean}
 */
export function isSupportedContainerType(nodeType) {
  return BLOCK_CONTAINERS.has(nodeType) || PHRASING_CONTAINERS.has(nodeType);
}

/**
 * Unified/remark plugin transforming JSX-style xspec tags and frontmatter constraints into typed `mdast` nodes.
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
    if (firstChild && firstChild.type === "yaml" && rawSource.trim()) {
      const parsed = parseXspecDocumentWithOffsets(rawSource);
      if (file && isPlainObject(file.data)) {
        file.data.xspecFrontmatterOffsets = parsed.offsets;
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

    transformContainer(tree, true);
  };
}

export default remarkDecisions;
