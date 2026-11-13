/**
 * AST parser, validator, progressive materializer, and Markdown/ADR compiler for .xspec.mdx.
 * Supports <Decision id="..." />, <Choice id="..." field="..." />, and <When decision="..." is|in|not="...">...</When>.
 * Ignores tag-like tokens inside Markdown code fences and inline code spans so C++/Java generics never break parsing.
 */

import { parseXspecDocument, serializeXspecDocument } from "./frontmatter.mjs";
import { validateXspecMetadata, resolveDecisionState } from "./schema.mjs";

/**
 * @typedef {Object} TextAstNode
 * @property {"text"} type
 * @property {string} value
 */

/**
 * @typedef {Object} DecisionAstNode
 * @property {"decision"} type
 * @property {string} id
 * @property {string} raw
 */

/**
 * @typedef {Object} ChoiceAstNode
 * @property {"choice"} type
 * @property {string} id
 * @property {string} field
 * @property {string} raw
 */

/**
 * @typedef {Object} WhenAstNode
 * @property {"when"} type
 * @property {string} decision
 * @property {"is" | "in" | "not"} operator
 * @property {string[]} values
 * @property {string} openRaw
 * @property {XspecAstNode[]} children
 */

/**
 * @typedef {TextAstNode | DecisionAstNode | ChoiceAstNode | WhenAstNode} XspecAstNode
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
 * Computes 1-based line number at a string index.
 * @param {string} source
 * @param {number} offset
 * @returns {number}
 */
function lineAtOffset(source, offset) {
  let line = 1;
  for (let i = 0; i < offset && i < source.length; i += 1) {
    if (source[i] === "\n") {
      line += 1;
    }
  }
  return line;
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
 * Scans body text into top-level tokens while skipping fenced code blocks and inline backticks.
 * @param {string} body
 * @returns {Array<{ kind: "text", value: string, offset: number } | { kind: "tag", tagName: string, isClosing: boolean, isSelfClosing: boolean, attrText: string, raw: string, offset: number }>}
 */
function tokenizeBody(body) {
  /** @type {Array<{ kind: "text", value: string, offset: number } | { kind: "tag", tagName: string, isClosing: boolean, isSelfClosing: boolean, attrText: string, raw: string, offset: number }>} */
  const tokens = [];
  let cursor = 0;
  let textStart = 0;

  const flushText = (endIdx) => {
    if (endIdx > textStart) {
      tokens.push({
        kind: "text",
        value: body.slice(textStart, endIdx),
        offset: textStart,
      });
    }
  };

  while (cursor < body.length) {
    // Detect fenced code blocks at start of line (``` or ~~~)
    const atLineStart = cursor === 0 || body[cursor - 1] === "\n";
    if (atLineStart) {
      const fenceMatch = /^( {0,3})(`{3,}|~{3,})[^\n]*(?:\n|$)/.exec(body.slice(cursor));
      if (fenceMatch) {
        const fenceChars = fenceMatch[2];
        const fenceChar = fenceChars[0];
        const fenceLen = fenceChars.length;
        let searchIdx = cursor + fenceMatch[0].length;
        const closeRegex = new RegExp(
          `^ {0,3}${fenceChar}{${fenceLen},}[ \\t]*(?:\\n|$)`,
          "m"
        );
        const closeMatch = closeRegex.exec(body.slice(searchIdx));
        if (closeMatch) {
          cursor = searchIdx + closeMatch.index + closeMatch[0].length;
          continue;
        } else {
          cursor = body.length;
          break;
        }
      }
    }

    // Detect inline backtick code spans
    if (body[cursor] === "`") {
      let tickCount = 1;
      while (cursor + tickCount < body.length && body[cursor + tickCount] === "`") {
        tickCount += 1;
      }
      const closer = "`".repeat(tickCount);
      const closeIdx = body.indexOf(closer, cursor + tickCount);
      if (closeIdx !== -1) {
        cursor = closeIdx + tickCount;
        continue;
      }
      cursor += tickCount;
      continue;
    }

    // Detect xspec JSX tags: Decision, Choice, When
    if (body[cursor] === "<") {
      const candidate = body.slice(cursor);
      const tagStartMatch = /^<(\/?)(Decision|Choice|When)\b/.exec(candidate);
      if (tagStartMatch) {
        const lineNumber = lineAtOffset(body, cursor);
        // Scan until closing '>' outside double quotes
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
            `CRITICAL: Body line ${lineNumber}: Unclosed <${tagStartMatch[1]}${tagStartMatch[2]}> tag.`
          );
        }

        const rawTag = candidate.slice(0, foundEnd + 1);
        const isClosing = tagStartMatch[1] === "/";
        const tagName = tagStartMatch[2];
        let inner = candidate.slice(tagStartMatch[0].length, foundEnd).trim();
        let isSelfClosing = false;
        if (!isClosing && inner.endsWith("/")) {
          isSelfClosing = true;
          inner = inner.slice(0, -1).trim();
        }

        flushText(cursor);
        tokens.push({
          kind: "tag",
          tagName,
          isClosing,
          isSelfClosing,
          attrText: inner,
          raw: rawTag,
          offset: cursor,
        });
        cursor += rawTag.length;
        textStart = cursor;
        continue;
      }
    }

    cursor += 1;
  }

  flushText(body.length);
  return tokens;
}

/**
 * Validates all `.xspec.mdx` tags in `body` against `metadata` and returns a structured AST.
 * @param {string} body
 * @param {import("./schema.mjs").ValidatedXspecMetadata} metadata
 * @returns {XspecAstNode[]}
 */
export function validateXspecBody(body, metadata) {
  if (typeof body !== "string") {
    throw new TypeError("CRITICAL: body must be a string.");
  }
  const validatedMeta = validateXspecMetadata(metadata);
  const tokens = tokenizeBody(body);

  /** @type {XspecAstNode[]} */
  const rootNodes = [];
  /** @type {Array<{ node: WhenAstNode, lineNumber: number }>} */
  const stack = [];

  const currentChildren = () =>
    stack.length > 0 ? stack[stack.length - 1].node.children : rootNodes;

  for (const token of tokens) {
    if (token.kind === "text") {
      currentChildren().push({ type: "text", value: token.value });
      continue;
    }

    const lineNumber = lineAtOffset(body, token.offset);

    if (token.tagName === "Decision") {
      if (token.isClosing || !token.isSelfClosing) {
        throw new Error(
          `CRITICAL: Body line ${lineNumber}: <Decision /> must be self-closing (e.g., <Decision id="lang" />).`
        );
      }
      const attrs = parseTagAttributes(token.attrText, lineNumber, "Decision");
      const allowedKeys = Object.keys(attrs);
      if (allowedKeys.length !== 1 || typeof attrs.id !== "string" || !attrs.id.trim()) {
        throw new Error(
          `CRITICAL: Body line ${lineNumber}: <Decision /> requires exactly one attribute: id="<decisionId>".`
        );
      }
      if (!Object.prototype.hasOwnProperty.call(validatedMeta.decisions, attrs.id)) {
        throw new Error(
          `CRITICAL: Body line ${lineNumber}: <Decision id="${attrs.id}" /> references unknown decision '${attrs.id}'.`
        );
      }
      currentChildren().push({
        type: "decision",
        id: attrs.id,
        raw: token.raw,
      });
      continue;
    }

    if (token.tagName === "Choice") {
      if (token.isClosing || !token.isSelfClosing) {
        throw new Error(
          `CRITICAL: Body line ${lineNumber}: <Choice /> must be self-closing (e.g., <Choice id="lang" />).`
        );
      }
      const attrs = parseTagAttributes(token.attrText, lineNumber, "Choice");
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
      const decisionSpec = validatedMeta.decisions[attrs.id];
      if (!decisionSpec) {
        throw new Error(
          `CRITICAL: Body line ${lineNumber}: <Choice id="${attrs.id}" /> references unknown decision '${attrs.id}'.`
        );
      }
      const field = attrs.field !== undefined ? attrs.field.trim() : "label";
      if (!field) {
        throw new Error(
          `CRITICAL: Body line ${lineNumber}: <Choice /> attribute 'field' cannot be empty.`
        );
      }
      if (field !== "label") {
        for (const [optId, optSpec] of Object.entries(decisionSpec.options)) {
          if (field === "summary") {
            if (!optSpec.summary) {
              throw new Error(
                `CRITICAL: Body line ${lineNumber}: <Choice id="${attrs.id}" field="summary" /> requires 'summary' on option '${optId}'.`
              );
            }
          } else if (!Object.prototype.hasOwnProperty.call(optSpec.tokens, field)) {
            throw new Error(
              `CRITICAL: Body line ${lineNumber}: <Choice id="${attrs.id}" field="${field}" /> requires token '${field}' on every option of '${attrs.id}' (missing on '${optId}').`
            );
          }
        }
      }
      currentChildren().push({
        type: "choice",
        id: attrs.id,
        field,
        raw: token.raw,
      });
      continue;
    }

    if (token.tagName === "When") {
      if (token.isSelfClosing) {
        throw new Error(
          `CRITICAL: Body line ${lineNumber}: <When> cannot be self-closing; wrap conditional content with <When ...>...</When>.`
        );
      }
      if (token.isClosing) {
        if (token.attrText.length > 0) {
          throw new Error(
            `CRITICAL: Body line ${lineNumber}: Closing </When> tag must not contain attributes.`
          );
        }
        if (stack.length === 0) {
          throw new Error(
            `CRITICAL: Body line ${lineNumber}: Unexpected closing </When> with no matching opening <When>.`
          );
        }
        const completed = stack.pop();
        if (completed) {
          currentChildren().push(completed.node);
        }
        continue;
      }

      const attrs = parseTagAttributes(token.attrText, lineNumber, "When");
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
      const decisionSpec = validatedMeta.decisions[attrs.decision];
      if (!decisionSpec) {
        throw new Error(
          `CRITICAL: Body line ${lineNumber}: <When decision="${attrs.decision}"> references unknown decision '${attrs.decision}'.`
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

      for (const optId of rawValues) {
        if (!Object.prototype.hasOwnProperty.call(decisionSpec.options, optId)) {
          throw new Error(
            `CRITICAL: Body line ${lineNumber}: <When decision="${attrs.decision}"> references unknown option '${optId}'.`
          );
        }
      }

      /** @type {WhenAstNode} */
      const whenNode = {
        type: "when",
        decision: attrs.decision,
        operator,
        values: rawValues,
        openRaw: token.raw,
        children: [],
      };
      stack.push({ node: whenNode, lineNumber });
    }
  }

  if (stack.length > 0) {
    const unclosed = stack[stack.length - 1];
    throw new Error(
      `CRITICAL: Body line ${unclosed.lineNumber}: Unclosed <When decision="${unclosed.node.decision}"> block (missing </When>).`
    );
  }

  return rootNodes;
}

/**
 * Evaluates whether a `<When>` condition holds for an active option ID.
 * @param {WhenAstNode} node
 * @param {string | null} selectedOptionId
 * @returns {boolean}
 */
function matchesWhenCondition(node, selectedOptionId) {
  if (!selectedOptionId) {
    return false;
  }
  if (node.operator === "is") {
    return selectedOptionId === node.values[0];
  }
  if (node.operator === "in") {
    return node.values.includes(selectedOptionId);
  }
  return !node.values.includes(selectedOptionId);
}

/**
 * Resolves a `<Choice />` value for a selected option.
 * @param {import("./schema.mjs").XspecDecisionSpec} decisionSpec
 * @param {string | null} selectedOptId
 * @param {string} field
 * @returns {string}
 */
function resolveChoiceValue(decisionSpec, selectedOptId, field) {
  if (!selectedOptId) {
    return `[TBD: ${decisionSpec.label}]`;
  }
  const opt = decisionSpec.options[selectedOptId];
  if (field === "label") {
    return opt.label;
  }
  if (field === "summary") {
    return opt.summary;
  }
  return opt.tokens[field];
}

/**
 * Formats an Architecture Decision Record (ADR) section for a set of resolved decisions.
 * @param {string[]} decisionIds
 * @param {import("./schema.mjs").ValidatedXspecMetadata} metadata
 * @param {Record<string, string | null>} effectiveSelections
 * @returns {string}
 */
function buildAdrSection(decisionIds, metadata, effectiveSelections) {
  /** @type {string[]} */
  const blocks = [];

  for (const id of decisionIds) {
    const decision = metadata.decisions[id];
    const selectedId = effectiveSelections[id];
    if (!selectedId) {
      continue;
    }
    const chosen = decision.options[selectedId];
    const rejectedEntries = Object.entries(decision.options)
      .filter(([optId]) => optId !== selectedId)
      .map(([, opt]) => `- **${opt.label}**: Pros: ${opt.pros.join("; ")} | Cons: ${opt.cons.join("; ")}`);

    const lines = [
      `### ADR — ${decision.label}: ${chosen.label}`,
      `- **Status:** ${decision.status === "locked" ? "Locked" : "Selected"}`,
      ...(decision.rationale.trim() ? [`- **Rationale:** ${decision.rationale.trim()}`] : []),
      `- **Accepted Pros:** ${chosen.pros.join("; ")}`,
      `- **Accepted Trade-offs (Cons):** ${chosen.cons.join("; ")}`,
      ...(rejectedEntries.length > 0
        ? [`- **Rejected Alternatives:**`, ...rejectedEntries.map((r) => `  ${r}`)]
        : []),
    ];
    blocks.push(lines.join("\n"));
  }

  return blocks.join("\n\n");
}

/**
 * Renders AST nodes while resolving only the decisions in `targetSet` and preserving others as `.xspec.mdx`.
 * @param {XspecAstNode[]} nodes
 * @param {Set<string>} targetSet
 * @param {import("./schema.mjs").ValidatedXspecMetadata} metadata
 * @param {Record<string, string | null>} effectiveSelections
 * @returns {string}
 */
function renderAstSelective(nodes, targetSet, metadata, effectiveSelections) {
  /** @type {string[]} */
  const parts = [];

  for (const node of nodes) {
    if (node.type === "text") {
      parts.push(node.value);
      continue;
    }

    if (node.type === "decision") {
      if (!targetSet.has(node.id)) {
        parts.push(node.raw);
        continue;
      }
      const decision = metadata.decisions[node.id];
      const selectedId = effectiveSelections[node.id];
      if (!selectedId) {
        parts.push(`**[OPEN: ${decision.label}]**`);
      } else {
        const chosen = decision.options[selectedId];
        parts.push(`**${chosen.label}**`);
      }
      continue;
    }

    if (node.type === "choice") {
      if (!targetSet.has(node.id)) {
        parts.push(node.raw);
        continue;
      }
      const decision = metadata.decisions[node.id];
      parts.push(resolveChoiceValue(decision, effectiveSelections[node.id], node.field));
      continue;
    }

    if (node.type === "when") {
      if (!targetSet.has(node.decision)) {
        const inner = renderAstSelective(
          node.children,
          targetSet,
          metadata,
          effectiveSelections
        );
        parts.push(`${node.openRaw}${inner}</When>`);
        continue;
      }
      if (matchesWhenCondition(node, effectiveSelections[node.decision])) {
        const inner = renderAstSelective(
          node.children,
          targetSet,
          metadata,
          effectiveSelections
        );
        parts.push(inner.replace(/^\n/, "").replace(/\n$/, ""));
      }
    }
  }

  return parts.join("").replace(/\n{3,}/g, "\n\n");
}

/**
 * Progressively materializes locked (or specified) decisions in a `.xspec.mdx` document.
 * Leaves remaining open decisions intact in `.xspec.mdx`, or emits pure `.md` once all decisions are materialized.
 * @param {string} rawSource
 * @param {{ decisionIds?: string[], includeAdr?: boolean }} [options={}]
 * @returns {{ output: string, materializedIds: string[], remainingIds: string[], isFullyMaterialized: boolean }}
 */
export function materializeDecisions(rawSource, options = {}) {
  if (!isPlainObject(options)) {
    throw new TypeError("CRITICAL: options must be a plain object.");
  }
  if (options.includeAdr !== undefined && typeof options.includeAdr !== "boolean") {
    throw new TypeError("CRITICAL: options.includeAdr must be a boolean when provided.");
  }

  const { metadata: rawMeta, body } = parseXspecDocument(rawSource);
  const metadata = validateXspecMetadata(rawMeta);
  const ast = validateXspecBody(body, metadata);
  const resolved = resolveDecisionState(metadata);

  if (resolved.conflicts.length > 0) {
    throw new Error(
      `CRITICAL: Cannot materialize decisions while constraint conflicts exist: ${resolved.conflicts
        .map((c) => c.message)
        .join(" ")}`
    );
  }

  /** @type {string[]} */
  let targetIds;
  if (options.decisionIds !== undefined) {
    if (!Array.isArray(options.decisionIds) || options.decisionIds.length === 0) {
      throw new TypeError(
        "CRITICAL: options.decisionIds must be a non-empty array of decision ID strings when provided."
      );
    }
    targetIds = options.decisionIds.map((id, idx) => {
      if (typeof id !== "string" || !id.trim()) {
        throw new TypeError(`CRITICAL: options.decisionIds[${idx}] must be a non-empty string.`);
      }
      if (!Object.prototype.hasOwnProperty.call(metadata.decisions, id)) {
        throw new Error(
          `CRITICAL: Cannot materialize unknown decision '${id}'.`
        );
      }
      if (!resolved.effectiveSelections[id]) {
        throw new Error(
          `CRITICAL: Cannot materialize decision '${id}' because no option is selected.`
        );
      }
      return id;
    });
  } else {
    targetIds = Object.entries(metadata.decisions)
      .filter(([, d]) => d.status === "locked")
      .map(([id]) => id);
  }

  const targetSet = new Set(targetIds);
  const includeAdr = options.includeAdr !== false;
  let updatedBody = renderAstSelective(
    ast,
    targetSet,
    metadata,
    resolved.effectiveSelections
  ).trim();

  if (includeAdr && targetIds.length > 0) {
    const adrContent = buildAdrSection(targetIds, metadata, resolved.effectiveSelections);
    if (adrContent) {
      const adrHeading = "## Architecture Decision Records";
      if (updatedBody.includes(adrHeading)) {
        updatedBody = `${updatedBody}\n\n${adrContent}`;
      } else {
        updatedBody = `${updatedBody}\n\n---\n\n${adrHeading}\n\n${adrContent}`;
      }
    }
  }

  /** @type {Record<string, unknown>} */
  const remainingDecisions = {};
  for (const [id, decision] of Object.entries(metadata.decisions)) {
    if (targetSet.has(id)) {
      continue;
    }
    /** @type {Record<string, unknown>} */
    const cleanedOptions = {};
    for (const [optId, opt] of Object.entries(decision.options)) {
      /** @type {Record<string, string>} */
      const nextImplies = {};
      for (const [targetId, targetOpt] of Object.entries(opt.implies)) {
        if (!targetSet.has(targetId)) {
          nextImplies[targetId] = targetOpt;
        }
      }
      /** @type {Record<string, string[]>} */
      const nextDisables = {};
      for (const [targetId, disabledOpts] of Object.entries(opt.disables)) {
        if (!targetSet.has(targetId)) {
          nextDisables[targetId] = disabledOpts;
        }
      }

      /** @type {Record<string, unknown>} */
      const serializedOpt = {
        label: opt.label,
        ...(opt.summary ? { summary: opt.summary } : {}),
        pros: opt.pros,
        cons: opt.cons,
        ...(Object.keys(opt.tokens).length > 0 ? { tokens: opt.tokens } : {}),
        ...(Object.keys(nextImplies).length > 0 ? { implies: nextImplies } : {}),
        ...(Object.keys(nextDisables).length > 0 ? { disables: nextDisables } : {}),
      };
      cleanedOptions[optId] = serializedOpt;
    }

    // Persist any auto-implied selection if its source was just materialized
    const nextSelected =
      decision.selected !== null ? decision.selected : resolved.effectiveSelections[id];

    remainingDecisions[id] = {
      label: decision.label,
      category: decision.category,
      status: decision.status,
      selected: nextSelected,
      rationale: decision.rationale,
      options: cleanedOptions,
    };
  }

  const remainingIds = Object.keys(remainingDecisions);
  if (remainingIds.length === 0) {
    return {
      output: `${updatedBody}\n`,
      materializedIds: targetIds,
      remainingIds: [],
      isFullyMaterialized: true,
    };
  }

  const nextDoc = serializeXspecDocument(
    {
      title: metadata.title,
      version: metadata.version,
      decisions: remainingDecisions,
    },
    `${updatedBody}\n`
  );

  return {
    output: nextDoc,
    materializedIds: targetIds,
    remainingIds,
    isFullyMaterialized: false,
  };
}

/**
 * Compiles an entire `.xspec.mdx` specification into plain Markdown (`.md`).
 * @param {string} rawSource
 * @param {{ overrides?: Record<string, string | null>, requireAllSelected?: boolean, includeAdr?: boolean }} [options={}]
 * @returns {string}
 */
export function compileToMarkdown(rawSource, options = {}) {
  if (!isPlainObject(options)) {
    throw new TypeError("CRITICAL: options must be a plain object.");
  }
  if (options.overrides !== undefined && !isPlainObject(options.overrides)) {
    throw new TypeError("CRITICAL: options.overrides must be a plain object when provided.");
  }
  if (
    options.requireAllSelected !== undefined &&
    typeof options.requireAllSelected !== "boolean"
  ) {
    throw new TypeError(
      "CRITICAL: options.requireAllSelected must be a boolean when provided."
    );
  }
  if (options.includeAdr !== undefined && typeof options.includeAdr !== "boolean") {
    throw new TypeError("CRITICAL: options.includeAdr must be a boolean when provided.");
  }

  const { metadata: rawMeta, body } = parseXspecDocument(rawSource);
  const metadata = validateXspecMetadata(rawMeta);
  const ast = validateXspecBody(body, metadata);
  const resolved = resolveDecisionState(
    metadata,
    /** @type {Record<string, string | null>} */ (options.overrides || {})
  );

  if (resolved.conflicts.length > 0) {
    throw new Error(
      `CRITICAL: Cannot compile specification with active constraint conflicts: ${resolved.conflicts
        .map((c) => c.message)
        .join(" ")}`
    );
  }

  const requireAllSelected = options.requireAllSelected !== false;
  const allDecisionIds = Object.keys(metadata.decisions);

  if (requireAllSelected) {
    const missing = allDecisionIds.filter((id) => !resolved.effectiveSelections[id]);
    if (missing.length > 0) {
      throw new Error(
        `CRITICAL: Cannot compile to strict Markdown while decisions remain unselected: [${missing.join(", ")}].`
      );
    }
  }

  const allSet = new Set(allDecisionIds);
  let compiledBody = renderAstSelective(
    ast,
    allSet,
    metadata,
    resolved.effectiveSelections
  ).trim();

  if (options.includeAdr !== false && allDecisionIds.length > 0) {
    const adrSection = buildAdrSection(
      allDecisionIds,
      metadata,
      resolved.effectiveSelections
    );
    if (adrSection) {
      const adrHeading = "## Architecture Decision Records";
      if (compiledBody.includes(adrHeading)) {
        compiledBody = `${compiledBody}\n\n${adrSection}`;
      } else {
        compiledBody = `${compiledBody}\n\n---\n\n${adrHeading}\n\n${adrSection}`;
      }
    }
  }

  return `${compiledBody}\n`;
}
