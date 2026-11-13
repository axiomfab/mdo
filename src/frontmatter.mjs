/**
 * Strict, zero-dependency YAML-subset frontmatter parser and serializer for .xspec.mdx files.
 * Supports nested maps, string arrays (`- item` and `["a", "b"]`), empty collections (`[]`, `{}`),
 * quoted/unquoted strings, booleans, numbers, and null values. Fails fast on malformed syntax.
 */

/**
 * @typedef {Object} ParsedXspecDocument
 * @property {Record<string, unknown>} metadata
 * @property {string} body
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
 * Parses a scalar YAML token into a JavaScript primitive or empty collection.
 * @param {string} rawValue
 * @param {number} lineNumber
 * @returns {string | number | boolean | null | Array<string> | Record<string, unknown>}
 */
function parseScalar(rawValue, lineNumber) {
  const trimmed = rawValue.trim();
  if (trimmed === "null" || trimmed === "~") {
    return null;
  }
  if (trimmed === "true") {
    return true;
  }
  if (trimmed === "false") {
    return false;
  }
  if (trimmed === "[]") {
    return [];
  }
  if (trimmed === "{}") {
    return {};
  }

  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) {
      return [];
    }
    const parts = splitInlineArray(inner, lineNumber);
    return parts.map((part) => {
      const parsed = parseScalar(part, lineNumber);
      if (typeof parsed !== "string") {
        throw new Error(
          `CRITICAL: Frontmatter line ${lineNumber}: Inline array elements must be strings.`
        );
      }
      return parsed;
    });
  }

  if (trimmed.startsWith('"')) {
    if (trimmed.length < 2 || !trimmed.endsWith('"')) {
      throw new Error(
        `CRITICAL: Frontmatter line ${lineNumber}: Unterminated double-quoted string.`
      );
    }
    try {
      return JSON.parse(trimmed);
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
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }

  if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
    return Number(trimmed);
  }

  if (trimmed.includes(": ")) {
    throw new Error(
      `CRITICAL: Frontmatter line ${lineNumber}: Unquoted string contains ': '; wrap value in double quotes.`
    );
  }

  return trimmed;
}

/**
 * Splits a comma-separated inline YAML array while respecting quotes.
 * @param {string} inner
 * @param {number} lineNumber
 * @returns {string[]}
 */
function splitInlineArray(inner, lineNumber) {
  /** @type {string[]} */
  const items = [];
  let current = "";
  /** @type {'"' | "'" | null} */
  let quote = null;
  let escaped = false;

  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote === '"') {
      current += ch;
      escaped = true;
      continue;
    }
    if ((ch === '"' || ch === "'") && quote === null) {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === quote) {
      quote = null;
      current += ch;
      continue;
    }
    if (ch === "," && quote === null) {
      if (!current.trim()) {
        throw new Error(
          `CRITICAL: Frontmatter line ${lineNumber}: Empty item in inline array.`
        );
      }
      items.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }

  if (quote !== null) {
    throw new Error(
      `CRITICAL: Frontmatter line ${lineNumber}: Unterminated quote in inline array.`
    );
  }
  if (!current.trim()) {
    throw new Error(
      `CRITICAL: Frontmatter line ${lineNumber}: Trailing comma or empty item in inline array.`
    );
  }
  items.push(current.trim());
  return items;
}

/**
 * Tokenizes non-empty, non-comment YAML lines with indentation metadata.
 * @param {string} yamlText
 * @returns {Array<{ indent: number, text: string, lineNumber: number }>}
 */
function preprocessYamlLines(yamlText) {
  const rawLines = yamlText.split("\n");
  /** @type {Array<{ indent: number, text: string, lineNumber: number }>} */
  const result = [];

  for (let idx = 0; idx < rawLines.length; idx += 1) {
    const lineNumber = idx + 2; // Account for opening '---' at line 1
    const rawLine = rawLines[idx];
    if (rawLine.includes("\t")) {
      throw new Error(
        `CRITICAL: Frontmatter line ${lineNumber}: Tabs are forbidden in YAML frontmatter; use spaces.`
      );
    }
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    const leadingSpaces = rawLine.length - rawLine.trimStart().length;
    if (leadingSpaces % 2 !== 0) {
      throw new Error(
        `CRITICAL: Frontmatter line ${lineNumber}: Indentation must be a multiple of 2 spaces (found ${leadingSpaces}).`
      );
    }
    result.push({ indent: leadingSpaces, text: trimmed, lineNumber });
  }

  return result;
}

/**
 * Recursively parses a block starting at `state.index` with expected `expectedIndent`.
 * @param {Array<{ indent: number, text: string, lineNumber: number }>} lines
 * @param {{ index: number }} state
 * @param {number} expectedIndent
 * @returns {Record<string, unknown> | Array<unknown>}
 */
function parseYamlBlock(lines, state, expectedIndent) {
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
      const itemText = current.text.slice(1).trim();
      if (!itemText) {
        throw new Error(
          `CRITICAL: Frontmatter line ${current.lineNumber}: Empty list item is not supported; provide a scalar value.`
        );
      }
      list.push(parseScalar(itemText, current.lineNumber));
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

    const colonIndex = current.text.indexOf(":");
    if (colonIndex <= 0) {
      throw new Error(
        `CRITICAL: Frontmatter line ${current.lineNumber}: Expected 'key: value' entry.`
      );
    }

    const rawKey = current.text.slice(0, colonIndex).trim();
    if (!/^[a-zA-Z0-9_-]+$/.test(rawKey)) {
      throw new Error(
        `CRITICAL: Frontmatter line ${current.lineNumber}: Invalid mapping key '${rawKey}'.`
      );
    }
    if (Object.prototype.hasOwnProperty.call(map, rawKey)) {
      throw new Error(
        `CRITICAL: Frontmatter line ${current.lineNumber}: Duplicate key '${rawKey}'.`
      );
    }

    const remainder = current.text.slice(colonIndex + 1).trim();
    state.index += 1;

    if (remainder.length > 0) {
      map[rawKey] = parseScalar(remainder, current.lineNumber);
    } else {
      const next = lines[state.index];
      if (!next || next.indent <= expectedIndent) {
        throw new Error(
          `CRITICAL: Frontmatter line ${current.lineNumber}: Key '${rawKey}:' has no value or nested block (use '{}' or '[]' if intentionally empty).`
        );
      }
      map[rawKey] = parseYamlBlock(lines, state, expectedIndent + 2);
    }
  }

  return map;
}

/**
 * Parses a raw `.xspec.mdx` document into structured frontmatter metadata and Markdown body.
 * @param {string} rawSource
 * @returns {ParsedXspecDocument}
 */
export function parseXspecDocument(rawSource) {
  if (typeof rawSource !== "string" || !rawSource.trim()) {
    throw new TypeError("CRITICAL: rawSource must be a non-empty string.");
  }

  const normalized = rawSource.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    throw new Error(
      "CRITICAL: .xspec.mdx document must start with a '---' YAML frontmatter fence on line 1."
    );
  }

  const closingMatch = /\n---(?:\n|$)/.exec(normalized.slice(3));
  if (!closingMatch) {
    throw new Error(
      "CRITICAL: .xspec.mdx frontmatter is missing its closing '---' fence."
    );
  }

  const yamlContent = normalized.slice(4, 3 + closingMatch.index);
  const bodyStart = 3 + closingMatch.index + closingMatch[0].length;
  const body = normalized.slice(bodyStart);

  const lines = preprocessYamlLines(yamlContent);
  if (lines.length === 0) {
    throw new Error("CRITICAL: .xspec.mdx frontmatter cannot be empty.");
  }

  const state = { index: 0 };
  const parsed = parseYamlBlock(lines, state, 0);
  if (!isPlainObject(parsed)) {
    throw new Error("CRITICAL: .xspec.mdx frontmatter root must be a key-value mapping.");
  }

  return { metadata: parsed, body };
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
 * Serializes metadata and Markdown body back into a formatted `.xspec.mdx` string.
 * @param {Record<string, unknown>} metadata
 * @param {string} body
 * @returns {string}
 */
export function serializeXspecDocument(metadata, body) {
  if (!isPlainObject(metadata)) {
    throw new TypeError("CRITICAL: metadata must be a non-null plain object.");
  }
  if (typeof body !== "string") {
    throw new TypeError("CRITICAL: body must be a string.");
  }
  if (Object.keys(metadata).length === 0) {
    throw new Error("CRITICAL: metadata cannot be empty when serializing .xspec.mdx.");
  }

  const yamlLines = serializeYamlMap(metadata, 0);
  const cleanBody = body.replace(/\r\n/g, "\n").replace(/^\n+/, "");
  return `---\n${yamlLines.join("\n")}\n---\n\n${cleanBody}`;
}
