// @ts-check
/**
 * Strict YAML-subset frontmatter parser and serializer for `.mdo` and `.opt.md` files
 * with exact raw-source byte/character offset tracking for lossless round-trip persistence.
 */

/**
 * @typedef {import("./ast-types.d.ts").OffsetSpan} OffsetSpan
 * @typedef {import("./ast-types.d.ts").DecisionFieldOffsets} DecisionFieldOffsets
 * @typedef {import("./ast-types.d.ts").MdoFrontmatterOffsets} MdoFrontmatterOffsets
 * @typedef {{ indent: number, text: string, lineNumber: number, lineStartOffset: number, contentEndOffset: number, lineEndOffset: number, trimmedStartOffset: number, trimmedEndOffset: number }} YamlLineToken
 */

/**
 * @typedef {Object} ParsedMdoDocument
 * @property {Record<string, unknown>} metadata
 * @property {string} body
 */

/**
 * @typedef {Object} ParsedMdoDocumentWithOffsets
 * @property {Record<string, unknown>} metadata
 * @property {string} body
 * @property {string} rawBody
 * @property {MdoFrontmatterOffsets} offsets
 */

/**
 * Normalizes a YAML mapping key, stripping matching outer single or double quotes when present
 * and validating that the resulting identifier matches `/^[a-zA-Z0-9_-]+$/`.
 * @param {string} rawKey
 * @param {number} lineNumber
 * @param {string} [context="mapping key"]
 * @returns {string}
 */
function parseMappingKey(rawKey, lineNumber, context = "mapping key") {
  const unquoted =
    rawKey.length >= 2 &&
    ((rawKey.startsWith('"') && rawKey.endsWith('"')) ||
      (rawKey.startsWith("'") && rawKey.endsWith("'")))
      ? rawKey.slice(1, -1)
      : rawKey;
  if (!/^[a-zA-Z0-9_-]+$/.test(unquoted)) {
    throw new Error(
      `CRITICAL: Frontmatter line ${lineNumber}: Invalid ${context} '${rawKey}'.`
    );
  }
  return unquoted;
}

/**
 * Checks whether a value is a non-null plain object.
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Counts 1-based line number at `offset` in `rawSource`.
 * @param {string} rawSource
 * @param {number} offset
 * @returns {number}
 */
function lineNumberAtOffset(rawSource, offset) {
  let line = 1;
  for (let i = 0; i < offset && i < rawSource.length; i += 1) {
    if (rawSource[i] === "\n") {
      line += 1;
    }
  }
  return line;
}

/**
 * Splits a comma-separated inline YAML array while respecting quotes and tracking offsets.
 * @param {string} inner
 * @param {number} lineNumber
 * @param {number} innerBaseOffset
 * @returns {Array<{ text: string, startOffset: number, endOffset: number }>}
 */
function splitInlineArray(inner, lineNumber, innerBaseOffset) {
  /** @type {Array<{ text: string, startOffset: number, endOffset: number }>} */
  const items = [];
  let segStart = 0;
  /** @type {'"' | "'" | null} */
  let quote = null;
  let escaped = false;
  let bracketDepth = 0;

  const pushSegment = /** @param {number} endIdx */ (endIdx) => {
    const rawSeg = inner.slice(segStart, endIdx);
    const trimmed = rawSeg.trim();
    if (!trimmed) {
      return false;
    }
    const leadWs = rawSeg.length - rawSeg.trimStart().length;
    const trailWs = rawSeg.length - rawSeg.trimEnd().length;
    items.push({
      text: trimmed,
      startOffset: innerBaseOffset + segStart + leadWs,
      endOffset: innerBaseOffset + endIdx - trailWs,
    });
    return true;
  };

  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote === '"') {
      escaped = true;
      continue;
    }
    if ((ch === '"' || ch === "'") && quote === null) {
      quote = ch;
      continue;
    }
    if (ch === quote) {
      quote = null;
      continue;
    }
    if (quote === null) {
      if (ch === "[" || ch === "{") {
        bracketDepth += 1;
        continue;
      }
      if (ch === "]" || ch === "}") {
        bracketDepth = Math.max(0, bracketDepth - 1);
        continue;
      }
    }
    if (ch === "," && quote === null && bracketDepth === 0) {
      if (!pushSegment(i)) {
        throw new Error(
          `CRITICAL: Frontmatter line ${lineNumber}: Empty item in inline array.`
        );
      }
      segStart = i + 1;
    }
  }

  if (quote !== null) {
    throw new Error(
      `CRITICAL: Frontmatter line ${lineNumber}: Unterminated quote in inline array.`
    );
  }
  if (!pushSegment(inner.length)) {
    throw new Error(
      `CRITICAL: Frontmatter line ${lineNumber}: Trailing comma or empty item in inline array.`
    );
  }
  return items;
}

/**
 * Parses a scalar YAML token into a JavaScript primitive or empty collection.
 * @param {string} rawValue
 * @param {number} lineNumber
 * @param {number} [valueStartOffset=0]
 * @returns {{ value: string | number | boolean | null | Array<string | number> | Record<string, unknown>, inlineItemSpans: OffsetSpan[], inlineFieldSpans?: Record<string, OffsetSpan>, inlineMapCloseOffset?: number }}
 */
function parseScalarWithSpans(rawValue, lineNumber, valueStartOffset = 0) {
  const trimmed = rawValue.trim();
  const leadWs = rawValue.length - rawValue.trimStart().length;
  const trimmedStart = valueStartOffset + leadWs;

  if (trimmed === "null" || trimmed === "~") {
    return { value: null, inlineItemSpans: [] };
  }
  if (trimmed === "true") {
    return { value: true, inlineItemSpans: [] };
  }
  if (trimmed === "false") {
    return { value: false, inlineItemSpans: [] };
  }
  if (trimmed === "[]") {
    return { value: [], inlineItemSpans: [] };
  }
  if (trimmed === "{}") {
    return { value: {}, inlineItemSpans: [] };
  }

  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    const innerRaw = trimmed.slice(1, -1);
    if (!innerRaw.trim()) {
      return { value: {}, inlineItemSpans: [] };
    }
    const parts = splitInlineArray(innerRaw, lineNumber, trimmedStart + 1);
    /** @type {Record<string, unknown>} */
    const obj = {};
    /** @type {Record<string, OffsetSpan>} */
    const inlineFieldSpans = {};
    for (const part of parts) {
      const colonIdx = part.text.indexOf(":");
      if (colonIdx <= 0) {
        throw new Error(
          `CRITICAL: Frontmatter line ${lineNumber}: Inline mapping entry must use 'key: value'.`
        );
      }
      const rawPropKey = part.text.slice(0, colonIdx).trim();
      const propKey = parseMappingKey(rawPropKey, lineNumber, "inline mapping key");
      if (Object.prototype.hasOwnProperty.call(obj, propKey)) {
        throw new Error(
          `CRITICAL: Frontmatter line ${lineNumber}: Duplicate inline mapping key '${propKey}'.`
        );
      }
      const afterColon = part.text.slice(colonIdx + 1);
      const valRaw = afterColon.trim();
      if (!valRaw) {
        throw new Error(
          `CRITICAL: Frontmatter line ${lineNumber}: Missing value for inline mapping key '${propKey}'.`
        );
      }
      if (valRaw.startsWith("[") || valRaw.startsWith("{")) {
        throw new Error(
          `CRITICAL: Frontmatter line ${lineNumber}: Inline mapping values must be scalars.`
        );
      }
      const parsed = parseScalarWithSpans(valRaw, lineNumber, part.startOffset + colonIdx + 1);
      if (typeof parsed.value === "object" && parsed.value !== null) {
        throw new Error(
          `CRITICAL: Frontmatter line ${lineNumber}: Inline mapping values must be scalars.`
        );
      }
      obj[propKey] = parsed.value;
      const valueStartOffset =
        part.startOffset + colonIdx + 1 + (afterColon.length - afterColon.trimStart().length);
      inlineFieldSpans[propKey] = {
        startOffset: valueStartOffset,
        endOffset: valueStartOffset + valRaw.length,
        startLine: lineNumber,
        endLine: lineNumber,
      };
    }
    return {
      value: obj,
      inlineItemSpans: [],
      inlineFieldSpans,
      inlineMapCloseOffset: trimmedStart + trimmed.length - 1,
    };
  }

  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const innerRaw = trimmed.slice(1, -1);
    if (!innerRaw.trim()) {
      return { value: [], inlineItemSpans: [] };
    }
    const parts = splitInlineArray(innerRaw, lineNumber, trimmedStart + 1);
    /** @type {Array<string | number>} */
    const arr = [];
    /** @type {OffsetSpan[]} */
    const spans = [];
    for (const part of parts) {
      if (part.text.startsWith("[") || part.text.startsWith("{")) {
        throw new Error(
          `CRITICAL: Frontmatter line ${lineNumber}: Inline array elements must be string or number scalars.`
        );
      }
      const parsed = parseScalarWithSpans(part.text, lineNumber, part.startOffset);
      if (typeof parsed.value !== "string" && typeof parsed.value !== "number") {
        throw new Error(
          `CRITICAL: Frontmatter line ${lineNumber}: Inline array elements must be strings or numbers.`
        );
      }
      arr.push(parsed.value);
      spans.push({
        startOffset: part.startOffset,
        endOffset: part.endOffset,
        startLine: lineNumber,
        endLine: lineNumber,
      });
    }
    return { value: arr, inlineItemSpans: spans };
  }

  if (trimmed.startsWith('"')) {
    if (trimmed.length < 2 || !trimmed.endsWith('"')) {
      throw new Error(
        `CRITICAL: Frontmatter line ${lineNumber}: Unterminated double-quoted string.`
      );
    }
    try {
      return { value: JSON.parse(trimmed), inlineItemSpans: [] };
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(
        `CRITICAL: Frontmatter line ${lineNumber}: Invalid double-quoted string (${detail}).`
      );
    }
  }

  if (trimmed.startsWith("'")) {
    if (trimmed.length < 2 || !trimmed.endsWith("'")) {
      throw new Error(
        `CRITICAL: Frontmatter line ${lineNumber}: Unterminated single-quoted string.`
      );
    }
    return { value: trimmed.slice(1, -1).replace(/''/g, "'"), inlineItemSpans: [] };
  }

  if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
    return { value: Number(trimmed), inlineItemSpans: [] };
  }

  if (trimmed.includes(": ")) {
    throw new Error(
      `CRITICAL: Frontmatter line ${lineNumber}: Unquoted string contains ': '; wrap value in double quotes.`
    );
  }

  return { value: trimmed, inlineItemSpans: [] };
}

/**
 * Tokenizes non-empty, non-comment YAML lines directly against `rawSource` so offsets remain exact for LF and CRLF.
 * @param {string} rawSource
 * @param {number} yamlStartOffset
 * @param {number} yamlEndOffset
 * @returns {YamlLineToken[]}
 */
function preprocessYamlLines(rawSource, yamlStartOffset, yamlEndOffset) {
  /** @type {YamlLineToken[]} */
  const result = [];
  let pos = yamlStartOffset;
  let lineNumber = 2; // Line 1 is opening '---'

  while (pos < yamlEndOffset) {
    const nlIdx = rawSource.indexOf("\n", pos);
    const hasNewline = nlIdx !== -1;
    const lineEndOffset = hasNewline ? nlIdx + 1 : yamlEndOffset;
    const rawSegmentEnd = hasNewline ? Math.min(nlIdx, yamlEndOffset) : yamlEndOffset;
    const contentEndOffset =
      rawSegmentEnd > pos && rawSource[rawSegmentEnd - 1] === "\r"
        ? rawSegmentEnd - 1
        : rawSegmentEnd;

    const rawLine = rawSource.slice(pos, contentEndOffset);
    if (rawLine.includes("\t")) {
      throw new Error(
        `CRITICAL: Frontmatter line ${lineNumber}: Tabs are forbidden in YAML frontmatter; use spaces.`
      );
    }

    const trimmed = rawLine.trim();
    if (trimmed && !trimmed.startsWith("#")) {
      const leadingSpaces = rawLine.length - rawLine.trimStart().length;
      if (leadingSpaces % 2 !== 0) {
        throw new Error(
          `CRITICAL: Frontmatter line ${lineNumber}: Indentation must be a multiple of 2 spaces (found ${leadingSpaces}).`
        );
      }
      const trailingSpaces = rawLine.length - rawLine.trimEnd().length;
      result.push({
        indent: leadingSpaces,
        text: trimmed,
        lineNumber,
        lineStartOffset: pos,
        contentEndOffset,
        lineEndOffset,
        trimmedStartOffset: pos + leadingSpaces,
        trimmedEndOffset: contentEndOffset - trailingSpaces,
      });
    }

    if (!hasNewline || lineEndOffset > yamlEndOffset) {
      break;
    }
    pos = lineEndOffset;
    lineNumber += 1;
  }

  return result;
}

/**
 * Finds the exact start and end offsets of a scalar/inline value after `key:` on a YAML line.
 * @param {string} rawSource
 * @param {YamlLineToken} line
 * @param {number} colonRelativeIdx
 * @returns {{ startOffset: number, endOffset: number, rawSlice: string }}
 */
function extractValueSpan(rawSource, line, colonRelativeIdx) {
  let startOffset = line.trimmedStartOffset + colonRelativeIdx + 1;
  while (startOffset < line.trimmedEndOffset && rawSource[startOffset] === " ") {
    startOffset += 1;
  }

  let endOffset = line.trimmedEndOffset;
  /** @type {'"' | "'" | null} */
  let quote = null;
  let escaped = false;

  for (let i = startOffset; i < line.trimmedEndOffset; i += 1) {
    const ch = rawSource[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote === '"') {
      escaped = true;
      continue;
    }
    if ((ch === '"' || ch === "'") && quote === null) {
      quote = ch;
      continue;
    }
    if (ch === quote) {
      quote = null;
      continue;
    }
    if (
      quote === null &&
      ch === "#" &&
      (i === startOffset || rawSource[i - 1] === " ")
    ) {
      endOffset = i;
      break;
    }
  }

  while (endOffset > startOffset && rawSource[endOffset - 1] === " ") {
    endOffset -= 1;
  }

  return {
    startOffset,
    endOffset,
    rawSlice: rawSource.slice(startOffset, endOffset),
  };
}

/**
 * Parses a single `key: value` mapping entry (and optional nested block) into `targetMap`.
 * @param {string} rawSource
 * @param {YamlLineToken[]} lines
 * @param {{ index: number, lastConsumedIdx: number }} state
 * @param {number} expectedIndent
 * @param {Record<string, unknown>} targetMap
 * @param {string[]} path
 * @param {MdoFrontmatterOffsets} offsets
 * @param {YamlLineToken} entryLine
 * @param {number} textBaseOffset
 * @returns {void}
 */
function parseMappingEntryFromLine(
  rawSource,
  lines,
  state,
  expectedIndent,
  targetMap,
  path,
  offsets,
  entryLine,
  textBaseOffset
) {
  const entryText = rawSource.slice(textBaseOffset, entryLine.trimmedEndOffset);
  const colonIndex = entryText.indexOf(":");
  if (colonIndex <= 0) {
    throw new Error(
      `CRITICAL: Frontmatter line ${entryLine.lineNumber}: Expected 'key: value' entry.`
    );
  }

  const rawKey = entryText.slice(0, colonIndex).trim();
  const key = parseMappingKey(rawKey, entryLine.lineNumber, "mapping key");
  if (Object.prototype.hasOwnProperty.call(targetMap, key)) {
    throw new Error(
      `CRITICAL: Frontmatter line ${entryLine.lineNumber}: Duplicate key '${key}'.`
    );
  }

  const entryStartIdx = state.index;
  state.index += 1;
  state.lastConsumedIdx = Math.max(state.lastConsumedIdx, entryStartIdx);

  const colonRelativeToTrimmed = textBaseOffset - entryLine.trimmedStartOffset + colonIndex;
  const valSpan = extractValueSpan(rawSource, entryLine, colonRelativeToTrimmed);
  const childPath = [...path, key];

  if (valSpan.rawSlice.length > 0) {
    const parsedScalar = parseScalarWithSpans(
      valSpan.rawSlice,
      entryLine.lineNumber,
      valSpan.startOffset
    );
    targetMap[key] = parsedScalar.value;

    const scalarOffsetSpan = {
      startOffset: valSpan.startOffset,
      endOffset: valSpan.endOffset,
      startLine: entryLine.lineNumber,
      endLine: entryLine.lineNumber,
    };

    if (childPath.length === 1 && key === "constraints") {
      offsets.constraintsBlock = {
        startOffset: entryLine.lineStartOffset,
        endOffset: entryLine.lineEndOffset,
        startLine: entryLine.lineNumber,
        endLine: entryLine.lineNumber,
      };
      offsets.constraintItems.push(...parsedScalar.inlineItemSpans);
    } else if (childPath.length === 1 && key === "values") {
      offsets.valuesBlock = {
        startOffset: entryLine.lineStartOffset,
        endOffset: entryLine.lineEndOffset,
        startLine: entryLine.lineNumber,
        endLine: entryLine.lineNumber,
      };
    } else if (childPath.length === 1 && key === "comments") {
      offsets.commentsBlock = {
        startOffset: entryLine.lineStartOffset,
        endOffset: entryLine.lineEndOffset,
        startLine: entryLine.lineNumber,
        endLine: entryLine.lineNumber,
      };
    } else if (
      childPath.length === 2 &&
      childPath[0] === "decisions" &&
      parsedScalar.value !== null &&
      typeof parsedScalar.value === "object" &&
      !Array.isArray(parsedScalar.value) &&
      typeof parsedScalar.inlineMapCloseOffset === "number"
    ) {
      // Inline flow-map decision: `id: { type: boolean, status: open, selected: null }`.
      const fieldSpans = parsedScalar.inlineFieldSpans || {};
      /** @type {DecisionFieldOffsets} */
      const inlineDecOffsets = {
        block: {
          startOffset: entryLine.lineStartOffset,
          endOffset: entryLine.lineEndOffset,
          startLine: entryLine.lineNumber,
          endLine: entryLine.lineNumber,
        },
        statusLineEndOffset: entryLine.lineEndOffset,
        inlineMapCloseOffset: parsedScalar.inlineMapCloseOffset,
      };
      if (fieldSpans.status) inlineDecOffsets.status = fieldSpans.status;
      if (fieldSpans.selected) inlineDecOffsets.selected = fieldSpans.selected;
      if (fieldSpans.rationale) inlineDecOffsets.rationale = fieldSpans.rationale;
      offsets.decisions[childPath[1]] = inlineDecOffsets;
    } else if (childPath.length === 3 && childPath[0] === "decisions") {
      const decId = childPath[1];
      const decOffsets = offsets.decisions[decId];
      if (decOffsets) {
        if (key === "status") {
          decOffsets.status = scalarOffsetSpan;
          decOffsets.statusLineEndOffset = entryLine.lineEndOffset;
        } else if (key === "selected") {
          decOffsets.selected = scalarOffsetSpan;
        } else if (key === "rationale") {
          decOffsets.rationale = scalarOffsetSpan;
        }
      }
    }
    return;
  }

  const next = lines[state.index];
  if (!next || next.indent <= expectedIndent) {
    throw new Error(
      `CRITICAL: Frontmatter line ${entryLine.lineNumber}: Key '${key}:' has no value or nested block (use '{}' or '[]' if intentionally empty).`
    );
  }

  if (childPath.length === 2 && childPath[0] === "decisions") {
    offsets.decisions[childPath[1]] = {
      block: {
        startOffset: entryLine.lineStartOffset,
        endOffset: entryLine.lineEndOffset,
        startLine: entryLine.lineNumber,
        endLine: entryLine.lineNumber,
      },
      statusLineEndOffset: entryLine.lineEndOffset,
    };
  }

  targetMap[key] = parseYamlBlock(
    rawSource,
    lines,
    state,
    expectedIndent + 2,
    childPath,
    offsets
  );

  const lastLine = lines[state.lastConsumedIdx];
  const blockSpan = {
    startOffset: entryLine.lineStartOffset,
    endOffset: lastLine.lineEndOffset,
    startLine: entryLine.lineNumber,
    endLine: lastLine.lineNumber,
  };

  if (childPath.length === 1 && key === "decisions") {
    offsets.decisionsBlock = blockSpan;
  } else if (childPath.length === 2 && childPath[0] === "decisions") {
    offsets.decisions[childPath[1]].block = blockSpan;
  } else if (childPath.length === 3 && childPath[0] === "decisions" && key === "selected") {
    const decOffsets = offsets.decisions[childPath[1]];
    if (decOffsets) {
      const colonPos = textBaseOffset + colonIndex;
      decOffsets.selected = {
        startOffset: colonPos + 1,
        endOffset: lastLine.contentEndOffset,
        startLine: entryLine.lineNumber,
        endLine: lastLine.lineNumber,
      };
    }
  } else if (childPath.length === 1 && key === "constraints") {
    offsets.constraintsBlock = blockSpan;
  } else if (childPath.length === 1 && key === "values") {
    offsets.valuesBlock = blockSpan;
  } else if (childPath.length === 1 && key === "comments") {
    offsets.commentsBlock = blockSpan;
  }
}

/**
 * Recursively parses a YAML mapping or list block starting at `state.index`.
 * @param {string} rawSource
 * @param {YamlLineToken[]} lines
 * @param {{ index: number, lastConsumedIdx: number }} state
 * @param {number} expectedIndent
 * @param {string[]} path
 * @param {MdoFrontmatterOffsets} offsets
 * @returns {Record<string, unknown> | Array<unknown>}
 */
function parseYamlBlock(rawSource, lines, state, expectedIndent, path, offsets) {
  const first = lines[state.index];
  if (!first || first.indent !== expectedIndent) {
    const ln = first ? first.lineNumber : 1;
    throw new Error(
      `CRITICAL: Frontmatter line ${ln}: Unexpected indentation (expected ${expectedIndent} spaces).`
    );
  }

  if (first.text.startsWith("- ") || first.text === "-") {
    /** @type {Array<unknown>} */
    const list = [];
    while (state.index < lines.length) {
      const current = lines[state.index];
      if (current.indent < expectedIndent) {
        break;
      }
      if (current.indent > expectedIndent) {
        throw new Error(
          `CRITICAL: Frontmatter line ${current.lineNumber}: Unexpected nested indentation inside list.`
        );
      }
      if (!current.text.startsWith("- ") && current.text !== "-") {
        throw new Error(
          `CRITICAL: Frontmatter line ${current.lineNumber}: Cannot mix mapping keys and list items at the same indentation.`
        );
      }

      const itemSpan = extractValueSpan(rawSource, current, 0);
      const itemText = itemSpan.rawSlice;
      if (!itemText) {
        state.index += 1;
        state.lastConsumedIdx = Math.max(state.lastConsumedIdx, state.index - 1);
        const next = lines[state.index];
        if (!next || next.indent <= expectedIndent) {
          throw new Error(
            `CRITICAL: Frontmatter line ${current.lineNumber}: Empty list item is not supported; provide a scalar value.`
          );
        }
        list.push(parseYamlBlock(rawSource, lines, state, next.indent, path, offsets));
        continue;
      }

      if (itemText.startsWith("{") && itemText.endsWith("}")) {
        try {
          list.push(JSON.parse(itemText));
        } catch {
          try {
            const parsedInlineObj = parseScalarWithSpans(
              itemText,
              current.lineNumber,
              itemSpan.startOffset
            );
            if (!isPlainObject(parsedInlineObj.value)) {
              throw new Error("Expected a plain object.");
            }
            list.push(parsedInlineObj.value);
          } catch (err) {
            const detail = err instanceof Error ? err.message : String(err);
            throw new Error(
              `CRITICAL: Frontmatter line ${current.lineNumber}: Invalid inline object in list (${detail}).`
            );
          }
        }
        state.lastConsumedIdx = Math.max(state.lastConsumedIdx, state.index);
        state.index += 1;
        continue;
      }

      const isInlineMapItem =
        !itemText.startsWith('"') &&
        !itemText.startsWith("'") &&
        !itemText.startsWith("[") &&
        /^[a-zA-Z0-9_-]+\s*:/.test(itemText);

      if (isInlineMapItem) {
        /** @type {Record<string, unknown>} */
        const itemObj = {};
        const dashRel = current.text.indexOf("-");
        let keyStartOffset = current.trimmedStartOffset + dashRel + 1;
        while (keyStartOffset < current.trimmedEndOffset && rawSource[keyStartOffset] === " ") {
          keyStartOffset += 1;
        }
        parseMappingEntryFromLine(
          rawSource,
          lines,
          state,
          expectedIndent,
          itemObj,
          path,
          offsets,
          current,
          keyStartOffset
        );
        while (state.index < lines.length) {
          const sibling = lines[state.index];
          if (sibling.indent <= expectedIndent || sibling.text.startsWith("- ")) {
            break;
          }
          if (sibling.indent !== expectedIndent + 2) {
            throw new Error(
              `CRITICAL: Frontmatter line ${sibling.lineNumber}: Unexpected indentation inside list item mapping (expected ${expectedIndent + 2} spaces).`
            );
          }
          parseMappingEntryFromLine(
            rawSource,
            lines,
            state,
            expectedIndent + 2,
            itemObj,
            path,
            offsets,
            sibling,
            sibling.trimmedStartOffset
          );
        }
        list.push(itemObj);
        continue;
      }

      const dashPos = rawSource.indexOf("-", current.trimmedStartOffset);
      const itemParsed = parseScalarWithSpans(itemText, current.lineNumber, dashPos + 2);
      list.push(itemParsed.value);
      if (path.length === 1 && path[0] === "constraints") {
        offsets.constraintItems.push({
          startOffset: current.lineStartOffset,
          endOffset: current.lineEndOffset,
          startLine: current.lineNumber,
          endLine: current.lineNumber,
        });
      }
      state.lastConsumedIdx = Math.max(state.lastConsumedIdx, state.index);
      state.index += 1;
    }
    return list;
  }

  /** @type {Record<string, unknown>} */
  const map = {};
  while (state.index < lines.length) {
    const current = lines[state.index];
    if (current.indent < expectedIndent) {
      break;
    }
    if (current.indent > expectedIndent) {
      throw new Error(
        `CRITICAL: Frontmatter line ${current.lineNumber}: Unexpected indentation (expected ${expectedIndent} spaces, got ${current.indent}).`
      );
    }
    if (current.text.startsWith("- ") || current.text === "-") {
      throw new Error(
        `CRITICAL: Frontmatter line ${current.lineNumber}: Unexpected list item inside mapping without a parent key.`
      );
    }

    parseMappingEntryFromLine(
      rawSource,
      lines,
      state,
      expectedIndent,
      map,
      path,
      offsets,
      current,
      current.trimmedStartOffset
    );
  }

  return map;
}

/**
 * Parses a raw `.mdo` or `.opt.md` document into structured metadata, body, and exact raw source offsets.
 * @param {string} rawSource
 * @returns {ParsedMdoDocumentWithOffsets}
 */
export function parseMdoDocumentWithOffsets(rawSource) {
  if (typeof rawSource !== "string" || !rawSource.trim()) {
    throw new TypeError("CRITICAL: rawSource must be a non-empty string.");
  }

  const bomLen = rawSource.startsWith("\uFEFF") ? 1 : 0;
  /** @type {"\n" | "\r\n"} */
  const eol = rawSource.includes("\r\n") ? "\r\n" : "\n";
  const openMatch = /^---[ \t]*\r?\n/.exec(rawSource.slice(bomLen));
  if (!openMatch) {
    throw new Error(
      "CRITICAL: .mdo document must start with a '---' YAML frontmatter fence on line 1."
    );
  }

  const yamlStartOffset = bomLen + openMatch[0].length;
  const searchBase = bomLen + 3;
  const closingMatch = /\r?\n---[ \t]*(?:\r?\n|$)/.exec(rawSource.slice(searchBase));
  if (!closingMatch) {
    throw new Error(
      "CRITICAL: .mdo frontmatter is missing its closing '---' fence."
    );
  }

  const yamlEndOffset = searchBase + closingMatch.index;
  const leadingEolLen = closingMatch[0].startsWith("\r\n") ? 2 : 1;
  const closingFenceStartOffset = yamlEndOffset + leadingEolLen;
  const bodyStartOffset = searchBase + closingMatch.index + closingMatch[0].length;
  const closingFenceLine = lineNumberAtOffset(rawSource, closingFenceStartOffset);

  /** @type {MdoFrontmatterOffsets} */
  const offsets = {
    fence: {
      startOffset: bomLen,
      endOffset: bodyStartOffset,
      startLine: 1,
      endLine: closingFenceLine,
    },
    bodyStartOffset,
    eol,
    decisions: {},
    constraintItems: [],
    closingFenceStartOffset,
  };

  if (yamlEndOffset <= yamlStartOffset) {
    throw new Error("CRITICAL: .mdo frontmatter cannot be empty.");
  }

  const lines = preprocessYamlLines(rawSource, yamlStartOffset, yamlEndOffset);
  if (lines.length === 0) {
    throw new Error("CRITICAL: .mdo frontmatter cannot be empty.");
  }

  const state = { index: 0, lastConsumedIdx: 0 };
  const parsed = parseYamlBlock(rawSource, lines, state, 0, [], offsets);
  if (!isPlainObject(parsed)) {
    throw new Error("CRITICAL: .mdo frontmatter root must be a key-value mapping.");
  }

  const rawBody = rawSource.slice(bodyStartOffset);
  const body = rawBody.replace(/\r\n/g, "\n");
  return { metadata: parsed, body, rawBody, offsets };
}

/**
 * Parses a raw `.mdo` or `.opt.md` document into structured frontmatter metadata and Markdown body.
 * @param {string} rawSource
 * @returns {ParsedMdoDocument}
 */
export function parseMdoDocument(rawSource) {
  const { metadata, body } = parseMdoDocumentWithOffsets(rawSource);
  return { metadata, body };
}

/**
 * Serializes a scalar value into safe YAML syntax.
 * @param {string | number | boolean | null} value
 * @returns {string}
 */
function formatScalar(value) {
  if (value === null) {
    return "null";
  }
  if (typeof value === "boolean" || typeof value === "number") {
    return String(value);
  }
  if (typeof value === "string") {
    return JSON.stringify(value);
  }
  throw new TypeError(`CRITICAL: Unsupported YAML scalar type: ${typeof value}.`);
}

/**
 * Recursively serializes an object or array into canonical 2-space indented YAML lines.
 * @param {Record<string, unknown>} obj
 * @param {number} indent
 * @returns {string[]}
 */
function serializeYamlMap(obj, indent) {
  const pad = " ".repeat(indent);
  /** @type {string[]} */
  const out = [];

  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined) {
      continue;
    }
    if (!/^[a-zA-Z0-9_-]+$/.test(key)) {
      throw new Error(`CRITICAL: Invalid frontmatter key '${key}' during serialization.`);
    }

    if (
      value === null ||
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean"
    ) {
      out.push(`${pad}${key}: ${formatScalar(value)}`);
    } else if (Array.isArray(value)) {
      if (value.length === 0) {
        out.push(`${pad}${key}: []`);
      } else {
        out.push(`${pad}${key}:`);
        const itemPad = " ".repeat(indent + 2);
        for (const item of value) {
          if (
            item === null ||
            typeof item === "string" ||
            typeof item === "number" ||
            typeof item === "boolean"
          ) {
            out.push(`${itemPad}- ${formatScalar(item)}`);
          } else if ((key === "comments" || key === "confidence") && isPlainObject(item)) {
            const entries = Object.entries(item).filter(([, v]) => v !== undefined);
            if (entries.length === 0) {
              throw new TypeError(`CRITICAL: '${key}' item cannot be an empty object.`);
            }
            const formatEntryVal = (/** @type {unknown} */ entryVal) => {
              if (Array.isArray(entryVal)) {
                return `[${entryVal.map((el) => formatScalar(/** @type {string | number | boolean | null} */ (el))).join(", ")}]`;
              }
              return formatScalar(/** @type {string | number | boolean | null} */ (entryVal));
            };
            const [firstKey, firstVal] = entries[0];
            out.push(`${itemPad}- ${firstKey}: ${formatEntryVal(firstVal)}`);
            const subPad = " ".repeat(indent + 4);
            for (let idx = 1; idx < entries.length; idx += 1) {
              const [subKey, subVal] = entries[idx];
              out.push(`${subPad}${subKey}: ${formatEntryVal(subVal)}`);
            }
          } else {
            throw new TypeError(
              `CRITICAL: Array key '${key}' contains non-scalar element; only scalar arrays are supported in frontmatter.`
            );
          }
        }
      }
    } else if (isPlainObject(value)) {
      const keys = Object.keys(value).filter((k) => value[k] !== undefined);
      if (keys.length === 0) {
        out.push(`${pad}${key}: {}`);
      } else {
        out.push(`${pad}${key}:`);
        out.push(...serializeYamlMap(value, indent + 2));
      }
    } else {
      throw new TypeError(`CRITICAL: Unsupported value type for key '${key}'.`);
    }
  }

  return out;
}

/**
 * Formats an array of review comment entries into canonical YAML lines under `comments:`.
 * @param {Array<Record<string, unknown>>} comments
 * @param {"\n" | "\r\n"} [eol="\n"]
 * @returns {string}
 */
export function formatCommentsYamlBlock(comments, eol = "\n") {
  if (!Array.isArray(comments)) {
    throw new TypeError("CRITICAL: comments must be an array.");
  }
  if (eol !== "\n" && eol !== "\r\n") {
    throw new TypeError("CRITICAL: eol must be '\\n' or '\\r\\n'.");
  }
  for (const entry of comments) {
    if (!isPlainObject(entry) || Object.keys(entry).length === 0) {
      throw new TypeError("CRITICAL: Each comment entry must be a non-empty plain object.");
    }
  }
  if (comments.length === 0) {
    return "";
  }
  return serializeYamlMap({ comments }, 0).join(eol) + eol;
}

/**
 * Serializes metadata and Markdown body back into a formatted `.mdo` / `.opt.md` string.
 * @param {Record<string, unknown>} metadata
 * @param {string} body
 * @returns {string}
 */
export function serializeMdoDocument(metadata, body) {
  if (!isPlainObject(metadata)) {
    throw new TypeError("CRITICAL: metadata must be a non-null plain object.");
  }
  if (typeof body !== "string") {
    throw new TypeError("CRITICAL: body must be a string.");
  }
  if (Object.keys(metadata).length === 0) {
    throw new Error("CRITICAL: metadata cannot be empty when serializing .mdo.");
  }

  const yamlLines = serializeYamlMap(metadata, 0);
  const cleanBody = body.replace(/\r\n/g, "\n").replace(/^\n+/, "");
  return `---\n${yamlLines.join("\n")}\n---\n\n${cleanBody}`;
}
