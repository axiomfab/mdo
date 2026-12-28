// @ts-check
/**
 * Unified `mdast` -> `hast` renderer bridge (`rehype-mdo`) translating custom MDO
 * AST nodes (`decision`, `choice`, `when`, `constraint`) into pure-HAST interactive elements
 * and semantic HTML via `remark-rehype` + `rehype-stringify` without `allowDangerousHtml`.
 */

import { unified } from "unified";
import remarkRehype from "remark-rehype";
import rehypeStringify from "rehype-stringify";
import { computePermutationConfidence } from "./schema.mjs";
import {
  parseConstraintExpr,
  isNumericDecision,
  isPermutationDecision,
  isCyclicPermutation,
  getDefaultSuggestedPermutation,
  getNumericDomainInfo,
  getAdjacentNumericValue,
} from "./sat-solver.mjs";
import {
  evaluateWhenExpression,
  analyzeWhenBranchGroup,
  evaluateValueExpression,
  collectExpressionDecisionIds,
} from "./when-evaluator.mjs";
import { renderLatexToHast } from "./remark-math-safe.mjs";

/**
 * @typedef {import("mdast").Root} MdastRoot
 * @typedef {import("hast").Root} HastRoot
 * @typedef {import("hast").Element} HastElement
 * @typedef {import("hast").ElementContent} HastElementContent
 * @typedef {import("hast").Properties} HastProperties
 * @typedef {import("remark-rehype").Options} RemarkRehypeOptions
 * @typedef {NonNullable<RemarkRehypeOptions["handlers"]>} RemarkRehypeHandlers
 * @typedef {NonNullable<RemarkRehypeHandlers["blockquote"]>} RemarkRehypeHandler
 * @typedef {Parameters<RemarkRehypeHandler>[0]} MdastToHastState
 * @typedef {import("./ast-types.d.ts").DecisionNode} DecisionNode
 * @typedef {import("./ast-types.d.ts").ChoiceNode} ChoiceNode
 * @typedef {import("./ast-types.d.ts").WhenNode} WhenNode
 * @typedef {import("./ast-types.d.ts").ConstraintNode} ConstraintNode
 * @typedef {import("./ast-types.d.ts").ValueNode} ValueNode
 * @typedef {import("./ast-types.d.ts").PermutationNode} PermutationNode
 * @typedef {import("./ast-types.d.ts").PermutationItemNode} PermutationItemNode
 * @typedef {import("./ast-types.d.ts").ValidatedMdoMetadata} ValidatedMdoMetadata
 * @typedef {import("./ast-types.d.ts").ResolvedDecisionState} ResolvedDecisionState
 * @typedef {import("./ast-types.d.ts").HastRenderOptions} HastRenderOptions
 */

const BLOCK_MDAST_TYPES = new Set([
  "paragraph",
  "heading",
  "list",
  "listItem",
  "blockquote",
  "code",
  "table",
  "thematicBreak",
  "constraint",
  "permutation",
  "permutationItem",
  "footnoteDefinition",
  "html",
  "math",
]);

/**
 * Checks whether a value is a non-null plain object.
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Returns `map[key]` only when `key` is an own property (so IDs like `constructor` never
 * resolve to `Object.prototype` members).
 * @param {unknown} map
 * @param {string} key
 * @returns {any}
 */
function ownValue(map, key) {
  return isPlainObject(map) && Object.prototype.hasOwnProperty.call(map, key) ? map[key] : undefined;
}

/**
 * Normalizes a HAST `className` property into an array of unique class tokens.
 * @param {unknown} existing
 * @returns {string[]}
 */
function normalizeClassList(existing) {
  if (Array.isArray(existing)) {
    return existing.filter((item) => typeof item === "string" && item.length > 0);
  }
  if (typeof existing === "string") {
    return existing.split(/\s+/).filter(Boolean);
  }
  return [];
}

/**
 * Appends CSS classes to a HAST element without duplicating entries.
 * @param {HastElement} element
 * @param {string[]} classes
 * @returns {void}
 */
function addElementClasses(element, classes) {
  if (!element.properties) {
    element.properties = {};
  }
  const current = new Set(normalizeClassList(element.properties.className));
  for (const cls of classes) {
    if (cls) {
      current.add(cls);
    }
  }
  element.properties.className = Array.from(current);
}

/**
 * Checks recursively whether a `WhenNode` contains block-level markdown children.
 * @param {WhenNode} whenNode
 * @returns {boolean}
 */
function hasBlockChildren(whenNode) {
  for (const child of whenNode.children) {
    if (BLOCK_MDAST_TYPES.has(child.type)) {
      return true;
    }
    if (child.type === "when" && hasBlockChildren(child)) {
      return true;
    }
  }
  return false;
}

/**
 * Type guard verifying a `ValidatedMdoMetadata` object.
 * @param {unknown} value
 * @returns {value is ValidatedMdoMetadata}
 */
function isValidatedMetadata(value) {
  return isPlainObject(value) && isPlainObject(value.decisions);
}

/**
 * Type guard verifying a `ResolvedDecisionState` object.
 * @param {unknown} value
 * @returns {value is ResolvedDecisionState}
 */
function isResolvedDecisionState(value) {
  return isPlainObject(value) && isPlainObject(value.effectiveSelections);
}

/**
 * Validates and extracts a `ValidatedMdoMetadata` object.
 * @param {unknown} metadata
 * @param {string} caller
 * @returns {ValidatedMdoMetadata}
 */
function assertMetadata(metadata, caller) {
  if (!isValidatedMetadata(metadata)) {
    throw new TypeError(`CRITICAL: ${caller} requires a valid MDO metadata object with 'decisions'.`);
  }
  return metadata;
}

/**
 * Builds a normalized selection map from `resolved.effectiveSelections` or raw `metadata.decisions`.
 * @param {ValidatedMdoMetadata} metadata
 * @param {ResolvedDecisionState | undefined} [resolved]
 * @returns {Record<string, string | number | string[] | null>}
 */
function buildEffectiveSelections(metadata, resolved) {
  /** @type {Record<string, string | number | string[] | null>} */
  const selections = {};
  for (const [id, decDef] of Object.entries(metadata.decisions)) {
    if (resolved && Object.prototype.hasOwnProperty.call(resolved.effectiveSelections, id)) {
      const val = resolved.effectiveSelections[id];
      selections[id] = Array.isArray(val) ? [...val] : (val ?? null);
    } else {
      const val = decDef.selected;
      selections[id] = Array.isArray(val) ? [...val] : (val ?? null);
    }
  }
  return selections;
}

/**
 * Renders a boolean `<When expr="...">` formula as structured `<span class="mdo-formula">` HAST nodes
 * with `.mdo-formula-atom` parameter boxes, relational operators, logical connectors, and parentheses.
 * @param {string} expr
 * @param {ValidatedMdoMetadata["decisions"]} decisions
 * @param {Record<string, string>} [values]
 * @returns {HastElement}
 */
export function renderFormulaHast(expr, decisions, values) {
  if (typeof expr !== "string" || !expr.trim()) {
    throw new TypeError("CRITICAL: renderFormulaHast requires a non-empty formula string.");
  }
  if (!isPlainObject(decisions)) {
    throw new TypeError("CRITICAL: renderFormulaHast requires a decisions map.");
  }

  const ast = parseConstraintExpr(expr.trim(), decisions, values);

  /**
   * @param {string} decId
   * @param {string} optId
   * @param {boolean} negated
   * @returns {HastElement}
   */
  function buildAtomElement(decId, optId, negated) {
    const decDef = ownValue(decisions, decId);
    const isBoolDecision = isPlainObject(decDef) && decDef.type === "boolean";
    const optDef = decDef && isPlainObject(decDef.options) ? ownValue(decDef.options, optId) : null;
    const decLabel =
      decDef && typeof decDef.label === "string" && decDef.label.trim()
        ? decDef.label.trim()
        : decId;
    const optLabel =
      isPlainObject(optDef) && typeof optDef.label === "string" && optDef.label.trim()
        ? optDef.label.trim()
        : optId;
    const isBoolTrue = (optId === "true") !== negated;
    const isNegated = isBoolDecision ? !isBoolTrue : negated;
    const displayLabel = isBoolDecision ? decLabel : optLabel;
    const titleText = isBoolDecision
      ? `${decLabel} = ${isBoolTrue ? "true" : "false"}`
      : `${decLabel} ${negated ? "≠" : "="} ${optLabel}`;
    return {
      type: "element",
      tagName: "span",
      properties: {
        className: isNegated ? ["mdo-formula-atom", "mdo-formula-atom-neg"] : ["mdo-formula-atom"],
        title: titleText,
        dataDecisionId: decId,
        dataOptionId: optId,
      },
      children: [
        {
          type: "element",
          tagName: "span",
          properties: { className: ["mdo-formula-val"] },
          children: [{ type: "text", value: displayLabel }],
        },
      ],
    };
  }

  /**
   * @param {string} text
   * @returns {HastElement}
   */
  function buildOpElement(text) {
    return {
      type: "element",
      tagName: "span",
      properties: { className: ["mdo-formula-op"] },
      children: [{ type: "text", value: text }],
    };
  }

  /**
   * @param {"(" | ")"} paren
   * @returns {HastElement}
   */
  function buildParenElement(paren) {
    return {
      type: "element",
      tagName: "span",
      properties: { className: ["mdo-formula-paren"] },
      children: [{ type: "text", value: paren }],
    };
  }

  /**
   * @param {string} text
   * @returns {HastElement}
   */
  function buildNumElement(text) {
    return {
      type: "element",
      tagName: "span",
      properties: { className: ["mdo-formula-num"] },
      children: [{ type: "text", value: text }],
    };
  }

  /**
   * @param {string} label
   * @param {string} title
   * @param {string | null} [decId=null]
   * @returns {HastElement}
   */
  function buildAttrElement(label, title, decId = null) {
    return {
      type: "element",
      tagName: "span",
      properties: {
        className: ["mdo-formula-atom", "mdo-formula-attr"],
        title,
        ...(decId ? { dataDecisionId: decId } : {}),
      },
      children: [
        {
          type: "element",
          tagName: "span",
          properties: { className: ["mdo-formula-val"] },
          children: [{ type: "text", value: label }],
        },
      ],
    };
  }

  /** @type {Record<string, string>} */
  const binaryOpSymbols = {
    and: "and",
    or: "or",
    implies: "⇒",
    iff: "⇔",
  };

  /** @type {Record<string, string>} */
  const pbOpSymbols = {
    "<=": "≤",
    "<": "<",
    ">=": "≥",
    ">": ">",
    "==": "=",
    "!=": "≠",
  };

  /**
   * @param {Record<string, unknown>} n
   * @returns {boolean}
   */
  function isAtomicOrderLinear(n) {
    return (
      isPlainObject(n.orderMeta) &&
      (n.orderMeta.kind === "item_pos" || n.orderMeta.kind === "item_attr")
    );
  }

  /**
   * @param {Record<string, unknown>} node
   * @returns {HastElementContent[]}
   */
  function renderAstTokens(node) {
    if (isPlainObject(node.valueMeta) && typeof node.valueMeta.name === "string") {
      const name = node.valueMeta.name;
      const rawExpr = typeof node.valueMeta.expression === "string" ? node.valueMeta.expression : name;
      return [buildAttrElement(name, `${name} = ${rawExpr}`, null)];
    }
    if (isPlainObject(node.orderMeta)) {
      const decId = String(node.orderMeta.decisionId);
      const decDef = ownValue(decisions, decId);
      const decLabel =
        decDef && typeof decDef.label === "string" && decDef.label.trim()
          ? decDef.label.trim()
          : decId;
      if (node.orderMeta.kind === "precedence" || node.orderMeta.kind === "transition") {
        const lId = String(node.orderMeta.leftItemId);
        const rId = String(node.orderMeta.rightItemId);
        const opWord = String(node.orderMeta.operator);
        const lItem = decDef && isPlainObject(decDef.items) ? ownValue(decDef.items, lId) : null;
        const rItem = decDef && isPlainObject(decDef.items) ? ownValue(decDef.items, rId) : null;
        const lLabel =
          isPlainObject(lItem) && typeof lItem.label === "string" && lItem.label.trim()
            ? lItem.label.trim()
            : lId;
        const rLabel =
          isPlainObject(rItem) && typeof rItem.label === "string" && rItem.label.trim()
            ? rItem.label.trim()
            : rId;
        return [
          buildAttrElement(lLabel, `${decLabel}: ${lLabel}`, decId),
          { type: "text", value: " " },
          buildOpElement(opWord),
          { type: "text", value: " " },
          buildAttrElement(rLabel, `${decLabel}: ${rLabel}`, decId),
        ];
      }
      if (node.orderMeta.kind === "item_pos") {
        const itemId = String(node.orderMeta.itemId);
        const itemDef = decDef && isPlainObject(decDef.items) ? ownValue(decDef.items, itemId) : null;
        const itemLabel =
          isPlainObject(itemDef) && typeof itemDef.label === "string" && itemDef.label.trim()
            ? itemDef.label.trim()
            : itemId;
        return [buildAttrElement(`${itemLabel} (pos)`, `${decLabel}: ${itemLabel} (pos)`, decId)];
      }
      if (node.orderMeta.kind === "item_attr") {
        const itemId = String(node.orderMeta.itemId);
        const attr = String(node.orderMeta.attribute);
        const itemDef = decDef && isPlainObject(decDef.items) ? ownValue(decDef.items, itemId) : null;
        const itemLabel =
          isPlainObject(itemDef) && typeof itemDef.label === "string" && itemDef.label.trim()
            ? itemDef.label.trim()
            : itemId;
        return [buildAttrElement(`${itemLabel}.${attr}`, `${decLabel}: ${itemLabel}.${attr}`, decId)];
      }
    }
    if (isPlainObject(node.attrMeta)) {
      if (node.attrMeta.kind === "attr_ref") {
        const decId = String(node.attrMeta.decisionId);
        const attr = String(node.attrMeta.attribute);
        const decDef = ownValue(decisions, decId);
        const decLabel =
          decDef && typeof decDef.label === "string" && decDef.label.trim()
            ? decDef.label.trim()
            : decId;
        return [buildAttrElement(`${decLabel}.${attr}`, `${decLabel}.${attr}`, decId)];
      }
      if (node.attrMeta.kind === "attr_sum") {
        const label = `sum(${String(node.attrMeta.attribute)})`;
        return [buildAttrElement(label, label, null)];
      }
    }
    if (node.type === "number") {
      return [buildNumElement(String(node.value))];
    }
    if (node.type === "num_var") {
      const decId = String(node.decisionId);
      const decDef = ownValue(decisions, decId);
      const decLabel =
        decDef && typeof decDef.label === "string" && decDef.label.trim()
          ? decDef.label.trim()
          : decId;
      return [buildAttrElement(decLabel, decLabel, decId)];
    }
    if (node.type === "atom") {
      return [buildAtomElement(String(node.decisionId), String(node.optionId), false)];
    }
    if (node.type === "not") {
      const child = isPlainObject(node.child) ? node.child : null;
      if (!child) {
        throw new Error("CRITICAL: Invalid 'not' AST node in renderFormulaHast.");
      }
      if (child.type === "atom" && !isPlainObject(child.valueMeta)) {
        return [buildAtomElement(String(child.decisionId), String(child.optionId), true)];
      }
      return [
        buildOpElement("not"),
        { type: "text", value: " " },
        buildParenElement("("),
        ...renderAstTokens(child),
        buildParenElement(")"),
      ];
    }
    if (node.type === "linear_neg") {
      const child = isPlainObject(node.child) ? node.child : null;
      if (!child) {
        throw new Error("CRITICAL: Invalid 'linear_neg' AST node in renderFormulaHast.");
      }
      const needsParens =
        child.type !== "number" &&
        child.type !== "num_var" &&
        !isPlainObject(child.valueMeta) &&
        !isPlainObject(child.attrMeta) &&
        !isAtomicOrderLinear(child) &&
        child.type !== "linear_mul";
      return needsParens
        ? [buildOpElement("-"), buildParenElement("("), ...renderAstTokens(child), buildParenElement(")")]
        : [buildOpElement("-"), ...renderAstTokens(child)];
    }
    if (node.type === "linear_mul") {
      if (!isPlainObject(node.left) || !isPlainObject(node.right)) {
        throw new Error("CRITICAL: Invalid 'linear_mul' AST node in renderFormulaHast.");
      }
      if (node.implicitUnitCoeff === true) {
        return renderAstTokens(node.right);
      }
      const lAtomic =
        node.left.type === "number" ||
        node.left.type === "num_var" ||
        isPlainObject(node.left.valueMeta) ||
        isPlainObject(node.left.attrMeta) ||
        isAtomicOrderLinear(node.left);
      const rAtomic =
        node.right.type === "number" ||
        node.right.type === "num_var" ||
        isPlainObject(node.right.valueMeta) ||
        isPlainObject(node.right.attrMeta) ||
        isAtomicOrderLinear(node.right);
      const left = lAtomic
        ? renderAstTokens(node.left)
        : [buildParenElement("("), ...renderAstTokens(node.left), buildParenElement(")")];
      const right = rAtomic
        ? renderAstTokens(node.right)
        : [buildParenElement("("), ...renderAstTokens(node.right), buildParenElement(")")];
      return [
        ...left,
        { type: "text", value: " " },
        buildOpElement("×"),
        { type: "text", value: " " },
        ...right,
      ];
    }
    if (node.type === "linear_div") {
      if (!isPlainObject(node.left) || !isPlainObject(node.right)) {
        throw new Error("CRITICAL: Invalid 'linear_div' AST node in renderFormulaHast.");
      }
      const lAtomic =
        node.left.type === "number" ||
        node.left.type === "num_var" ||
        isPlainObject(node.left.valueMeta) ||
        isPlainObject(node.left.attrMeta) ||
        isAtomicOrderLinear(node.left) ||
        node.left.type === "linear_mul" ||
        node.left.type === "linear_div";
      const rAtomic =
        node.right.type === "number" ||
        node.right.type === "num_var" ||
        isPlainObject(node.right.valueMeta) ||
        isPlainObject(node.right.attrMeta) ||
        isAtomicOrderLinear(node.right);
      const left = lAtomic
        ? renderAstTokens(node.left)
        : [buildParenElement("("), ...renderAstTokens(node.left), buildParenElement(")")];
      const right = rAtomic
        ? renderAstTokens(node.right)
        : [buildParenElement("("), ...renderAstTokens(node.right), buildParenElement(")")];
      return [
        ...left,
        { type: "text", value: " " },
        buildOpElement("÷"),
        { type: "text", value: " " },
        ...right,
      ];
    }
    if (node.type === "linear_add" || node.type === "linear_sub") {
      if (!isPlainObject(node.left) || !isPlainObject(node.right)) {
        throw new Error(`CRITICAL: Invalid '${node.type}' AST node in renderFormulaHast.`);
      }
      const opSym = node.type === "linear_add" ? "+" : "-";
      const needRParens =
        node.type === "linear_sub" &&
        !isPlainObject(node.right.valueMeta) &&
        !isPlainObject(node.right.attrMeta) &&
        !isAtomicOrderLinear(node.right) &&
        (node.right.type === "linear_add" || node.right.type === "linear_sub");
      const rightTokens = needRParens
        ? [buildParenElement("("), ...renderAstTokens(node.right), buildParenElement(")")]
        : renderAstTokens(node.right);
      return [
        ...renderAstTokens(node.left),
        { type: "text", value: " " },
        buildOpElement(opSym),
        { type: "text", value: " " },
        ...rightTokens,
      ];
    }
    if (node.type === "pb") {
      if (!isPlainObject(node.left) || !isPlainObject(node.right)) {
        throw new Error("CRITICAL: Invalid 'pb' AST node in renderFormulaHast.");
      }
      const pbSym = pbOpSymbols[String(node.operator)] || String(node.operator);
      return [
        ...renderAstTokens(node.left),
        { type: "text", value: " " },
        buildOpElement(pbSym),
        { type: "text", value: " " },
        ...renderAstTokens(node.right),
      ];
    }

    const nodeType = String(node.type);
    const opWord = binaryOpSymbols[nodeType];
    if (!opWord || !isPlainObject(node.left) || !isPlainObject(node.right)) {
      throw new Error(`CRITICAL: Unexpected AST node type '${nodeType}' in renderFormulaHast.`);
    }

    /**
     * @param {Record<string, unknown>} sideNode
     * @returns {HastElementContent[]}
     */
    function formatSide(sideNode) {
      const sideType = String(sideNode.type);
      const isBinary =
        sideType !== "atom" &&
        sideType !== "not" &&
        sideType !== "pb" &&
        sideType !== "perm_transition" &&
        sideType !== "number";
      const needsParens =
        isBinary && (sideType !== nodeType || nodeType === "implies" || nodeType === "iff");
      const tokens = renderAstTokens(sideNode);
      return needsParens ? [buildParenElement("("), ...tokens, buildParenElement(")")] : tokens;
    }

    return [
      ...formatSide(node.left),
      { type: "text", value: " " },
      buildOpElement(opWord),
      { type: "text", value: " " },
      ...formatSide(node.right),
    ];
  }

  return {
    type: "element",
    tagName: "span",
    properties: { className: ["mdo-formula"] },
    children: renderAstTokens(ast),
  };
}

/**
 * Renders a boolean expression into an HTML string using `renderFormulaHast` and `rehype-stringify`.
 * @param {string} expr
 * @param {ValidatedMdoMetadata["decisions"]} decisions
 * @param {Record<string, string>} [values]
 * @returns {string}
 */
export function renderFormulaHtml(expr, decisions, values) {
  const formulaEl = renderFormulaHast(expr, decisions, values);
  const serializer = unified().use(rehypeStringify);
  return String(serializer.stringify({ type: "root", children: [formulaEl] }));
}

/**
 * Evaluates whether a `<When expr="...">` node evaluates strictly to `true` under SAT + current selections.
 * @param {WhenNode} node
 * @param {ValidatedMdoMetadata} metadata
 * @param {ResolvedDecisionState | undefined} [resolved]
 * @returns {boolean}
 */
export function matchesWhenCondition(node, metadata, resolved) {
  if (!node || node.type !== "when" || typeof node.expression !== "string" || !node.expression.trim()) {
    throw new TypeError("CRITICAL: matchesWhenCondition requires a valid WhenNode.");
  }
  const validatedMeta = assertMetadata(metadata, "matchesWhenCondition");
  if (resolved !== undefined && !isResolvedDecisionState(resolved)) {
    throw new TypeError("CRITICAL: matchesWhenCondition received an invalid resolved state object.");
  }

  const selections = buildEffectiveSelections(validatedMeta, resolved);
  return evaluateWhenExpression(node.expression, validatedMeta, selections).status === "true";
}

/**
 * Resolves the display string for a `<Choice>` node, or `null` if the referenced decision is undecided.
 * @param {ChoiceNode} node
 * @param {ValidatedMdoMetadata} metadata
 * @param {ResolvedDecisionState | undefined} [resolved]
 * @returns {string | null}
 */
export function resolveChoiceValue(node, metadata, resolved) {
  if (!node || node.type !== "choice") {
    throw new TypeError("CRITICAL: resolveChoiceValue requires a valid ChoiceNode.");
  }
  const validatedMeta = assertMetadata(metadata, "resolveChoiceValue");
  if (resolved !== undefined && !isResolvedDecisionState(resolved)) {
    throw new TypeError("CRITICAL: resolveChoiceValue received an invalid resolved state object.");
  }

  const decisionDef = ownValue(validatedMeta.decisions, node.id);
  if (!decisionDef) {
    throw new Error(`CRITICAL: Unknown decision '${node.id}' referenced by ChoiceNode.`);
  }

  const selectedId =
    resolved && Object.prototype.hasOwnProperty.call(resolved.effectiveSelections, node.id)
      ? resolved.effectiveSelections[node.id]
      : decisionDef.selected;

  if (selectedId === null || selectedId === undefined || selectedId === "") {
    return null;
  }

  if (isPermutationDecision(decisionDef)) {
    if (!Array.isArray(selectedId) || !decisionDef.items) {
      return null;
    }
    const seqIds =
      isCyclicPermutation(decisionDef) && selectedId.length > 0
        ? [...selectedId, selectedId[0]]
        : selectedId;
    return seqIds
      .map((itemId) => decisionDef.items?.[itemId]?.label || itemId)
      .join(" → ");
  }

  if (isNumericDecision(decisionDef)) {
    return String(selectedId);
  }

  const optionDef = decisionDef.options ? decisionDef.options[String(selectedId)] : undefined;
  if (!optionDef) {
    throw new Error(
      `CRITICAL: Selected option '${String(selectedId)}' does not exist on decision '${node.id}'.`
    );
  }

  return optionDef.label;
}

/**
 * Creates a pure-HAST conflict alert SVG icon `<span class="mdo-conflict-icon" title="Constraint conflict">`.
 * @returns {HastElement}
 */
function buildConflictIconElement() {
  return {
    type: "element",
    tagName: "span",
    properties: {
      className: ["mdo-conflict-icon"],
      ariaHidden: "true",
      title: "Constraint conflict",
    },
    children: [
      {
        type: "element",
        tagName: "svg",
        properties: {
          xmlns: "http://www.w3.org/2000/svg",
          width: "12",
          height: "12",
          viewBox: "0 0 16 16",
          fill: "none",
          stroke: "currentColor",
          strokeWidth: "1.7",
          strokeLinecap: "round",
          strokeLinejoin: "round",
          ariaHidden: "true",
        },
        children: [
          {
            type: "element",
            tagName: "circle",
            properties: { cx: "8", cy: "8", r: "6" },
            children: [],
          },
          {
            type: "element",
            tagName: "path",
            properties: { d: "M8 5v3.5" },
            children: [],
          },
          {
            type: "element",
            tagName: "circle",
            properties: { cx: "8", cy: "11.2", r: "0.6", fill: "currentColor" },
            children: [],
          },
        ],
      },
    ],
  };
}

/**
 * Creates a pure-HAST monochrome stroke SVG icon on a `16x16` grid.
 * @param {string[]} pathDefs
 * @param {string} [size="11"]
 * @param {string} [strokeWidth="1.7"]
 * @returns {HastElement}
 */
function buildStrokeSvg16(pathDefs, size = "11", strokeWidth = "1.7") {
  return {
    type: "element",
    tagName: "svg",
    properties: {
      xmlns: "http://www.w3.org/2000/svg",
      width: size,
      height: size,
      viewBox: "0 0 16 16",
      fill: "none",
      stroke: "currentColor",
      strokeWidth,
      strokeLinecap: "round",
      strokeLinejoin: "round",
      ariaHidden: "true",
    },
    children: pathDefs.map((d) => ({
      type: "element",
      tagName: "path",
      properties: { d },
      children: [],
    })),
  };
}

/**
 * Creates a pure-HAST monochrome 6-dot grip SVG icon on a `16x16` grid.
 * @returns {HastElement}
 */
function buildGripSvg16() {
  const coords = [
    ["5.5", "3.5"],
    ["10.5", "3.5"],
    ["5.5", "8"],
    ["10.5", "8"],
    ["5.5", "12.5"],
    ["10.5", "12.5"],
  ];
  return {
    type: "element",
    tagName: "svg",
    properties: {
      xmlns: "http://www.w3.org/2000/svg",
      width: "12",
      height: "12",
      viewBox: "0 0 16 16",
      fill: "currentColor",
      ariaHidden: "true",
    },
    children: coords.map(([cx, cy]) => ({
      type: "element",
      tagName: "circle",
      properties: { cx, cy, r: "1.1" },
      children: [],
    })),
  };
}

/**
 * Creates a pure-HAST monochrome three-dots (`⋯`) SVG icon on a `16x16` grid.
 * @returns {HastElement}
 */
function buildMenuDotsSvg16() {
  return {
    type: "element",
    tagName: "svg",
    properties: {
      xmlns: "http://www.w3.org/2000/svg",
      width: "12",
      height: "12",
      viewBox: "0 0 16 16",
      fill: "currentColor",
      ariaHidden: "true",
    },
    children: ["3.5", "8", "12.5"].map((cx) => ({
      type: "element",
      tagName: "circle",
      properties: { cx, cy: "8", r: "1.25" },
      children: [],
    })),
  };
}

/**
 * Creates a pure-HAST padlock icon `<span class="mdo-lock-icon" aria-label="Locked">` without raw HTML strings.
 * @returns {HastElement}
 */
function buildLockIconElement() {
  return {
    type: "element",
    tagName: "span",
    properties: {
      className: ["mdo-lock-icon"],
      ariaLabel: "Locked",
      title: "Decision Locked (Read-Only)",
    },
    children: [
      {
        type: "element",
        tagName: "svg",
        properties: {
          xmlns: "http://www.w3.org/2000/svg",
          width: "11",
          height: "11",
          viewBox: "0 0 24 24",
          fill: "none",
          stroke: "currentColor",
          strokeWidth: "2.5",
          strokeLinecap: "round",
          strokeLinejoin: "round",
          ariaHidden: "true",
        },
        children: [
          {
            type: "element",
            tagName: "rect",
            properties: { x: "3", y: "11", width: "18", height: "11", rx: "2", ry: "2" },
            children: [],
          },
          {
            type: "element",
            tagName: "path",
            properties: { d: "M7 11V7a5 5 0 0 1 10 0v4" },
            children: [],
          },
        ],
      },
    ],
  };
}

export const IMPLIED_ICON_SVG = '<span class="mdo-implied-icon mdo-opt-implied-sym" aria-hidden="true"><svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 10 20 15 15 20"></polyline><path d="M4 4v7a4 4 0 0 0 4 4h12"></path></svg></span>';

/**
 * Creates a pure-HAST implication arrow icon `<span class="mdo-implied-icon" title="Implied by constraints">` without raw HTML strings.
 * @returns {HastElement}
 */
export function buildImpliedIconElement() {
  return {
    type: "element",
    tagName: "span",
    properties: {
      className: ["mdo-implied-icon"],
      ariaLabel: "Implied by constraints",
      title: "Implied by constraints",
    },
    children: [
      {
        type: "element",
        tagName: "svg",
        properties: {
          xmlns: "http://www.w3.org/2000/svg",
          width: "12",
          height: "12",
          viewBox: "0 0 24 24",
          fill: "none",
          stroke: "currentColor",
          strokeWidth: "2.25",
          strokeLinecap: "round",
          strokeLinejoin: "round",
          ariaHidden: "true",
        },
        children: [
          {
            type: "element",
            tagName: "polyline",
            properties: { points: "15 10 20 15 15 20" },
            children: [],
          },
          {
            type: "element",
            tagName: "path",
            properties: { d: "M4 4v7a4 4 0 0 0 4 4h12" },
            children: [],
          },
        ],
      },
    ],
  };
}

/**
 * Creates `remark-rehype` custom node handlers for `decision`, `choice`, `when`, and `constraint`.
 * @param {HastRenderOptions} context
 * @returns {RemarkRehypeHandlers}
 */
export function createMdoToHastHandlers(context) {
  if (typeof context !== "object" || context === null || Array.isArray(context)) {
    throw new TypeError("CRITICAL: createMdoToHastHandlers requires an options context object.");
  }
  const metadata = assertMetadata(context.metadata, "createMdoToHastHandlers");
  if (context.resolved !== undefined && !isResolvedDecisionState(context.resolved)) {
    throw new TypeError("CRITICAL: createMdoToHastHandlers received invalid resolved state.");
  }
  /** @type {ResolvedDecisionState | undefined} */
  const resolved = context.resolved;
  if (context.materializedSet !== undefined && !(context.materializedSet instanceof Set)) {
    throw new TypeError("CRITICAL: options.materializedSet must be a Set when provided.");
  }
  /** @type {Set<string>} */
  const materializedSet = context.materializedSet ?? new Set();
  if (
    context.collapsedPermutations !== undefined &&
    !(context.collapsedPermutations instanceof Set)
  ) {
    throw new TypeError("CRITICAL: options.collapsedPermutations must be a Set when provided.");
  }
  /** @type {Set<string>} */
  const collapsedPermutations = context.collapsedPermutations ?? new Set();
  const highlightReactive = context.highlightReactive === true;
  const includeInactiveWhen = context.includeInactiveWhen === true;
  const effectiveSelections = buildEffectiveSelections(metadata, resolved);
  let inlineWhenSeq = 0;
  let blockWhenSeq = 0;

  /**
   * Maps a `DecisionNode` into `<mdo-decision>` wrapping either materialized text or an interactive pill.
   * @param {MdastToHastState} state
   * @param {unknown} rawNode
   * @returns {HastElement}
   */
  function handleDecision(state, rawNode) {
    const node = /** @type {DecisionNode} */ (rawNode);
    const decisionDef = ownValue(metadata.decisions, node.id);
    if (!decisionDef) {
      throw new Error(`CRITICAL: Unknown decision '${node.id}' during HAST rendering.`);
    }

    const isPerm = isPermutationDecision(decisionDef);
    const isNumeric = isNumericDecision(decisionDef);
    const effectiveId = resolved
      ? (resolved.effectiveSelections[node.id] ?? null)
      : (decisionDef.selected ?? null);
    const selectedOption =
      !isPerm && !isNumeric && typeof effectiveId === "string" && decisionDef.options
        ? ownValue(decisionDef.options, effectiveId)
        : undefined;
    const isLocked = decisionDef.status === "locked";
    const isMaterialized = materializedSet.has(node.id);
    const hasImplied = Boolean(
      (resolved?.impliedSelections?.[node.id] !== null &&
        resolved?.impliedSelections?.[node.id] !== undefined) ||
        (resolved?.impliedBy?.[node.id]?.length && decisionDef.selected === null) ||
        (resolved &&
          !resolved.impliedSelections &&
          effectiveId !== null &&
          decisionDef.selected === null)
    );
    const conflicts = resolved?.decisionConflicts?.[node.id] ?? [];
    const hasConflict = conflicts.length > 0;

    if (isMaterialized) {
      if (isPerm) {
        const permItems = decisionDef.items || {};
        const permOrder = Array.isArray(effectiveId) ? effectiveId : null;
        /** @type {HastElementContent[]} */
        const matLines = permOrder
          ? permOrder.map((itemId, idx) => ({
              type: "element",
              tagName: "span",
              properties: { className: ["mdo-perm-mat-line"] },
              children: [{ type: "text", value: `${idx + 1}. ${permItems[itemId]?.label || itemId}` }],
            }))
          : [{ type: "text", value: `[OPEN: ${decisionDef.label || node.id}]` }];
        /** @type {HastElement} */
        const matPermEl = {
          type: "element",
          tagName: "mdo-decision",
          properties: {
            className: ["mdo-decision", "mdo-decision-permutation", "mdo-decision-materialized"],
            dataDecisionId: node.id,
            dataMaterialized: "true",
            dataSelected: permOrder ? permOrder.join(",") : "",
          },
          children: [
            {
              type: "element",
              tagName: "button",
              properties: {
                type: "button",
                className: ["mdo-materialized-value", "mdo-materialized-permutation"],
                dataDecisionId: node.id,
                dataUnmaterialize: node.id,
                title: "Materialized to Markdown ordered list (click to re-open)",
              },
              children: matLines,
            },
          ],
        };
        state.patch(node, matPermEl);
        return matPermEl;
      }

      const resolvedLabel = isNumeric
        ? effectiveId !== null
          ? String(effectiveId)
          : decisionDef.label || node.id
        : selectedOption
          ? selectedOption.label
          : decisionDef.label || node.id;
      /** @type {HastElement} */
      const el = {
        type: "element",
        tagName: "mdo-decision",
        properties: {
          className: ["mdo-decision", "mdo-decision-materialized"],
          dataDecisionId: node.id,
          dataMaterialized: "true",
          dataSelected: effectiveId !== null ? String(effectiveId) : "",
        },
        children: [
          {
            type: "element",
            tagName: "button",
            properties: {
              type: "button",
              className: ["mdo-materialized-value"],
              dataDecisionId: node.id,
              dataUnmaterialize: node.id,
              title: "Materialized to Markdown (click to re-open)",
            },
            children: [{ type: "text", value: resolvedLabel }],
          },
        ],
      };
      state.patch(node, el);
      return el;
    }

    const displayName = decisionDef.label || node.id;

    if (isPerm) {
      const permItems = decisionDef.items || {};
      const isCyclic = isCyclicPermutation(decisionDef);
      const effectiveOrder = Array.isArray(effectiveId) ? effectiveId : null;
      const permBounds = resolved?.permutationBounds?.[node.id];
      const displayOrder =
        effectiveOrder ??
        permBounds?.suggestedOrder ??
        getDefaultSuggestedPermutation(decisionDef);
      const isUndecided = effectiveOrder === null;
      const activeSig = effectiveOrder ? effectiveOrder.join(",") : "";

      /** @type {string[]} */
      const cardClasses = ["mdo-perm-card"];
      if (isCyclic) {
        cardClasses.push("mdo-perm-card-cyclic");
      }
      if (hasConflict) {
        cardClasses.push("mdo-perm-card-conflict");
      } else if (isLocked) {
        cardClasses.push("mdo-perm-card-locked");
      } else if (hasImplied) {
        cardClasses.push("mdo-perm-card-implied");
      } else if (!isUndecided) {
        cardClasses.push("mdo-perm-card-selected");
      } else {
        cardClasses.push("mdo-perm-card-undecided");
      }

      /** @type {HastElementContent[]} */
      const headerLeftChildren = [];
      if (isCyclic) {
        headerLeftChildren.push({
          type: "element",
          tagName: "span",
          properties: {
            className: ["mdo-perm-cyclic-badge"],
            title: "Cyclic permutation (wraps last item back to #1)",
          },
          children: [{ type: "text", value: "↻ Cyclic" }],
        });
      }
      if (hasConflict) {
        headerLeftChildren.push(buildConflictIconElement());
      } else if (isLocked) {
        headerLeftChildren.push(buildLockIconElement());
      } else if (hasImplied) {
        headerLeftChildren.push(buildImpliedIconElement());
      }
      const stateHintText = hasConflict
        ? "Conflict"
        : isLocked
          ? "Locked"
          : hasImplied
            ? "Implied"
            : isUndecided
              ? "Suggested — drag to reorder"
              : "Selected";
      headerLeftChildren.push({
        type: "element",
        tagName: "span",
        properties: { className: ["mdo-perm-status-badge"] },
        children: [{ type: "text", value: stateHintText }],
      });

      /** @type {HastElementContent[]} */
      const headerRightChildren = [];
      if (isUndecided && !isLocked) {
        headerRightChildren.push({
          type: "element",
          tagName: "button",
          properties: {
            type: "button",
            className: ["mdo-btn", "mdo-perm-confirm-btn"],
            dataDecisionId: node.id,
            dataPermConfirm: node.id,
            dataPermOrder: displayOrder.join(","),
            title: "Commit this item order",
          },
          children: [{ type: "text", value: "Confirm" }],
        });
      }
      headerRightChildren.push({
        type: "element",
        tagName: "button",
        properties: {
          type: "button",
          className: ["mdo-boolean-menu-btn", "mdo-perm-menu-btn"],
          dataDecisionId: node.id,
          dataDecisionTrigger: node.id,
          dataDecisionMenuTrigger: node.id,
          dataDecisionType: "permutation",
          ariaHasPopup: "dialog",
          ariaExpanded: "false",
          ariaLabel: `Options for ${displayName}`,
          title: "Presets, Lock, Reset & Comment",
        },
        children: [{ type: "text", value: "⋯" }],
      });

      const rowPinnedFlags = displayOrder.map((id, i) => {
        const p = i + 1;
        const pSlot = permBounds?.pinnedPositions?.[id];
        const vSlots = permBounds?.viablePositions?.[id];
        const inf = !isUndecided && Array.isArray(vSlots) && !vSlots.includes(p);
        return !inf && typeof pSlot === "number" && pSlot === p;
      });

      /** @type {HastElementContent[]} */
      const rowElements = displayOrder.map((itemId, idx) => {
        const pos = idx + 1;
        const itemDef = permItems[itemId] || { label: itemId, summary: "" };
        const pinnedSlot = permBounds?.pinnedPositions?.[itemId];
        const viableSlots = permBounds?.viablePositions?.[itemId];
        const isRowInfeasible =
          !isUndecided && Array.isArray(viableSlots) && !viableSlots.includes(pos);
        const isRowPinned = !isRowInfeasible && typeof pinnedSlot === "number" && pinnedSlot === pos;
        const isDeclaredPin = Number.isInteger(itemDef.pinned) && itemDef.pinned === pos;
        const hasMovableAbove = rowPinnedFlags.slice(0, idx).some((f) => !f);
        const hasMovableBelow = rowPinnedFlags.slice(idx + 1).some((f) => !f);

        /** @type {string[]} */
        const rowClasses = ["mdo-perm-row"];
        if (isRowInfeasible) {
          rowClasses.push("mdo-perm-row-conflict");
        } else if (isRowPinned) {
          rowClasses.push("mdo-perm-row-pinned");
        }

        /** @type {HastElementContent[]} */
        const rowLeft = [];
        if (!isLocked && !isRowPinned) {
          rowLeft.push({
            type: "element",
            tagName: "span",
            properties: {
              className: ["mdo-perm-grip"],
              ariaHidden: "true",
              title: "Drag to reorder",
            },
            children: [{ type: "text", value: "⋮⋮" }],
          });
        } else if (!isLocked && isRowPinned) {
          rowLeft.push({
            type: "element",
            tagName: "span",
            properties: {
              className: ["mdo-perm-pin-icon"],
              ariaHidden: "true",
              title: isDeclaredPin
                ? `Pinned to position #${pos}`
                : `Forced to position #${pos} by constraints`,
            },
            children: [buildLockIconElement()],
          });
        }
        rowLeft.push({
          type: "element",
          tagName: "span",
          properties: { className: ["mdo-perm-index"] },
          children: [{ type: "text", value: `${pos}.` }],
        });
        rowLeft.push({
          type: "element",
          tagName: "span",
          properties: { className: ["mdo-perm-item-label"] },
          children: [{ type: "text", value: itemDef.label }],
        });

        /** @type {HastElementContent[]} */
        const rowRight = [];
        if (isRowInfeasible) {
          rowRight.push(buildConflictIconElement());
        } else if (isRowPinned && !isLocked) {
          rowRight.push({
            type: "element",
            tagName: "span",
            properties: {
              className: ["mdo-perm-pin-badge"],
              title: isDeclaredPin
                ? `Pinned to position #${pos}`
                : `Forced to position #${pos} by constraints`,
            },
            children: [
              isDeclaredPin ? buildLockIconElement() : buildImpliedIconElement(),
              { type: "text", value: `#${pos}` },
            ],
          });
        } else if (
          highlightReactive &&
          permBounds &&
          Array.isArray(viableSlots) &&
          viableSlots.length < displayOrder.length
        ) {
          const lo = permBounds.minPos[itemId];
          const hi = permBounds.maxPos[itemId];
          rowRight.push({
            type: "element",
            tagName: "span",
            properties: {
              className: ["mdo-perm-bounds-badge"],
              title: `Feasible positions: ${viableSlots.join(", ")}`,
            },
            children: [{ type: "text", value: lo === hi ? `#${lo}` : `#${lo}–${hi}` }],
          });
        }
        if (!isLocked && !isRowPinned) {
          rowRight.push({
            type: "element",
            tagName: "span",
            properties: { className: ["mdo-perm-move-group"] },
            children: [
              {
                type: "element",
                tagName: "button",
                properties: {
                  type: "button",
                  className: ["mdo-stepper-btn", "mdo-perm-move-btn"],
                  dataDecisionId: node.id,
                  dataPermMove: "up",
                  dataPermIndex: String(idx),
                  ariaLabel: `Move ${itemDef.label} up`,
                  title: !hasMovableAbove ? "Already first" : `Move ${itemDef.label} up`,
                  ...(!hasMovableAbove ? { disabled: true } : {}),
                },
                children: [buildStrokeSvg16(["m4.5 9.5 3.5-3.5 3.5 3.5"], "10", "1.8")],
              },
              {
                type: "element",
                tagName: "button",
                properties: {
                  type: "button",
                  className: ["mdo-stepper-btn", "mdo-perm-move-btn"],
                  dataDecisionId: node.id,
                  dataPermMove: "down",
                  dataPermIndex: String(idx),
                  ariaLabel: `Move ${itemDef.label} down`,
                  title: !hasMovableBelow ? "Already last" : `Move ${itemDef.label} down`,
                  ...(!hasMovableBelow ? { disabled: true } : {}),
                },
                children: [buildStrokeSvg16(["m4.5 6.5 3.5 3.5 3.5-3.5"], "10", "1.8")],
              },
            ],
          });
        }

        return {
          type: "element",
          tagName: "span",
          properties: {
            className: rowClasses,
            role: "listitem",
            draggable: isLocked || isRowPinned ? "false" : "true",
            ...(isRowPinned ? { dataPermPinned: "true" } : {}),
            dataPermRow: node.id,
            dataPermItem: itemId,
            dataPermIndex: String(idx),
          },
          children: [
            {
              type: "element",
              tagName: "span",
              properties: { className: ["mdo-perm-row-left"] },
              children: rowLeft,
            },
            {
              type: "element",
              tagName: "span",
              properties: { className: ["mdo-perm-row-right"] },
              children: rowRight,
            },
          ],
        };
      });

      /** @type {HastElementContent[]} */
      const cardChildren = [
        {
          type: "element",
          tagName: "span",
          properties: { className: ["mdo-perm-header"] },
          children: [
            {
              type: "element",
              tagName: "span",
              properties: { className: ["mdo-perm-header-left"] },
              children: headerLeftChildren,
            },
            {
              type: "element",
              tagName: "span",
              properties: { className: ["mdo-perm-header-right"] },
              children: headerRightChildren,
            },
          ],
        },
        {
          type: "element",
          tagName: "span",
          properties: {
            className: ["mdo-perm-list"],
            role: "list",
            dataPermList: node.id,
          },
          children: rowElements,
        },
      ];

      /** @type {HastElement} */
      const permEl = {
        type: "element",
        tagName: "mdo-decision",
        properties: {
          className: ["mdo-decision", "mdo-decision-permutation"],
          dataDecisionId: node.id,
          dataDecisionType: "permutation",
          ...(isCyclic ? { dataCyclic: "true" } : {}),
          dataStatus: decisionDef.status,
          dataSelected: activeSig,
          dataDisplayedOrder: displayOrder.join(","),
          dataImplied: hasImplied ? "true" : "false",
        },
        children: [
          {
            type: "element",
            tagName: "span",
            properties: {
              className: cardClasses,
              dataDecisionId: node.id,
            },
            children: cardChildren,
          },
        ],
      };
      state.patch(node, permEl);
      return permEl;
    }

    if (isNumeric) {
      const dom = getNumericDomainInfo(decisionDef);
      const bounds = resolved?.numericBounds?.[node.id] ?? { min: dom.min, max: dom.max };
      const feasibleMin = bounds.min;
      const feasibleMax = bounds.max;
      const boundsLabel = `[${feasibleMin}, ${feasibleMax}]`;
      const numType = decisionDef.type === "number" ? "number" : "integer";
      const curNum = typeof effectiveId === "number" ? effectiveId : null;
      const prevVal = isLocked ? null : getAdjacentNumericValue(decisionDef, curNum, -1, bounds);
      const nextVal = isLocked ? null : getAdjacentNumericValue(decisionDef, curNum, 1, bounds);

      /** @type {string[]} */
      const numPillClasses = ["mdo-decision-pill", "mdo-numeric-pill"];
      if (hasConflict) {
        numPillClasses.push("mdo-pill-conflict");
      } else if (isLocked) {
        numPillClasses.push("mdo-pill-locked");
      } else if (hasImplied) {
        numPillClasses.push("mdo-pill-implied");
      } else if (curNum !== null) {
        numPillClasses.push("mdo-pill-open");
      } else {
        numPillClasses.push("mdo-pill-undecided");
      }

      /** @type {HastElementContent[]} */
      const groupChildren = [];
      if (!isLocked) {
        groupChildren.push({
          type: "element",
          tagName: "button",
          properties: {
            type: "button",
            className: ["mdo-stepper-btn", "mdo-stepper-dec"],
            dataDecisionId: node.id,
            dataNumericStep: "dec",
            ariaLabel: `Decrease ${displayName}`,
            title: prevVal !== null ? `Step down to ${prevVal}` : `At minimum (${feasibleMin})`,
            ...(prevVal === null ? { disabled: true } : {}),
          },
          children: [buildStrokeSvg16(["M3.5 8h9"], "10", "1.9")],
        });
      }

      /** @type {HastElementContent[]} */
      const numBtnChildren = [];
      if (hasConflict) {
        numBtnChildren.push(buildConflictIconElement());
      }
      if (isLocked) {
        numBtnChildren.push(buildLockIconElement());
      } else if (hasImplied && curNum !== null) {
        numBtnChildren.push(buildImpliedIconElement());
      }
      if (curNum === null) {
        numBtnChildren.push({
          type: "element",
          tagName: "span",
          properties: { className: ["mdo-pill-title"] },
          children: [{ type: "text", value: `${displayName}?` }],
        });
      } else {
        numBtnChildren.push({
          type: "element",
          tagName: "span",
          properties: {
            className: ["mdo-pill-value", "mdo-numeric-value"],
          },
          children: [
            {
              type: "text",
              value: String(curNum),
            },
          ],
        });
      }

      groupChildren.push({
        type: "element",
        tagName: "button",
        properties: {
          type: "button",
          className: ["mdo-numeric-trigger"],
          dataDecisionId: node.id,
          dataDecisionTrigger: node.id,
          dataDecisionType: numType,
          dataStatus: decisionDef.status,
          dataSelected: curNum !== null ? String(curNum) : "",
          dataImplied: hasImplied ? "true" : "false",
          dataFeasibleMin: String(feasibleMin),
          dataFeasibleMax: String(feasibleMax),
          ariaHasPopup: "dialog",
          ariaExpanded: "false",
          title: isLocked
            ? `Locked numeric decision (${curNum}) — click for options`
            : `Adjust ${displayName} via slider or stepper (feasible ${boundsLabel})`,
        },
        children: numBtnChildren,
      });

      if (!isLocked) {
        groupChildren.push({
          type: "element",
          tagName: "button",
          properties: {
            type: "button",
            className: ["mdo-stepper-btn", "mdo-stepper-inc"],
            dataDecisionId: node.id,
            dataNumericStep: "inc",
            ariaLabel: `Increase ${displayName}`,
            title: nextVal !== null ? `Step up to ${nextVal}` : `At maximum (${feasibleMax})`,
            ...(nextVal === null ? { disabled: true } : {}),
          },
          children: [buildStrokeSvg16(["M3.5 8h9", "M8 3.5v9"], "10", "1.9")],
        });
      }

      /** @type {HastElement} */
      const numEl = {
        type: "element",
        tagName: "mdo-decision",
        properties: {
          className: ["mdo-decision", "mdo-decision-numeric"],
          dataDecisionId: node.id,
          dataDecisionType: numType,
          dataStatus: decisionDef.status,
          dataSelected: curNum !== null ? String(curNum) : "",
          dataImplied: hasImplied ? "true" : "false",
          dataMin: String(dom.min),
          dataMax: String(dom.max),
          dataFeasibleMin: String(feasibleMin),
          dataFeasibleMax: String(feasibleMax),
        },
        children: [
          {
            type: "element",
            tagName: "span",
            properties: {
              className: numPillClasses,
              dataDecisionId: node.id,
            },
            children: groupChildren,
          },
        ],
      };
      state.patch(node, numEl);
      return numEl;
    }

    const isBoolean = decisionDef.type === "boolean";

    if (isBoolean) {
      const boolStateClass =
        effectiveId === "true"
          ? "mdo-boolean-true"
          : effectiveId === "false"
            ? "mdo-boolean-false"
            : "mdo-boolean-undecided";
      /** @type {string[]} */
      const boolPillClasses = ["mdo-decision-pill", "mdo-boolean-pill", boolStateClass];
      if (hasConflict) {
        boolPillClasses.push("mdo-pill-conflict");
      } else if (isLocked) {
        boolPillClasses.push("mdo-pill-locked");
      } else if (hasImplied) {
        boolPillClasses.push("mdo-pill-implied");
      } else if (effectiveId === "true") {
        boolPillClasses.push("mdo-pill-open");
      } else if (effectiveId === "false") {
        boolPillClasses.push("mdo-pill-boolean-false");
      } else {
        boolPillClasses.push("mdo-pill-undecided");
      }

      const ariaChecked = effectiveId === "true" ? "true" : effectiveId === "false" ? "false" : "mixed";
      /** @type {HastElementContent[]} */
      const boolBtnChildren = [];
      if (hasConflict) {
        boolBtnChildren.push(buildConflictIconElement());
      }
      if (isLocked) {
        boolBtnChildren.push(buildLockIconElement());
      } else if (hasImplied) {
        boolBtnChildren.push(buildImpliedIconElement());
      }
      boolBtnChildren.push({
        type: "element",
        tagName: "span",
        properties: { className: ["mdo-pill-title"] },
        children: [
          {
            type: "text",
            value: boolStateClass === "mdo-boolean-undecided" ? `${displayName}?` : displayName,
          },
        ],
      });

      /** @type {HastElement} */
      const boolEl = {
        type: "element",
        tagName: "mdo-decision",
        properties: {
          className: ["mdo-decision", "mdo-decision-boolean"],
          dataDecisionId: node.id,
          dataDecisionType: "boolean",
          dataStatus: decisionDef.status,
          dataSelected: effectiveId ?? "",
          dataImplied: hasImplied ? "true" : "false",
        },
        children: [
          {
            type: "element",
            tagName: "button",
            properties: {
              type: "button",
              role: "checkbox",
              ariaChecked,
              className: boolPillClasses,
              dataDecisionId: node.id,
              dataDecisionTrigger: node.id,
              dataDecisionType: "boolean",
              dataStatus: decisionDef.status,
              dataSelected: effectiveId ?? "",
              dataImplied: hasImplied ? "true" : "false",
              title: isLocked
                ? "Locked boolean decision (click for options)"
                : "Click to cycle: undecided → true → false",
            },
            children: boolBtnChildren,
          },
          {
            type: "element",
            tagName: "button",
            properties: {
              type: "button",
              className: ["mdo-boolean-menu-btn"],
              dataDecisionId: node.id,
              dataDecisionMenuTrigger: node.id,
              ariaHasPopup: "listbox",
              ariaExpanded: "false",
              ariaLabel: `More options for ${displayName}`,
              title: "Options, lock, comment & details",
            },
            children: [buildStrokeSvg16(["m4.5 6 3.5 3.5L11.5 6"], "11", "1.6")],
          },
        ],
      };
      state.patch(node, boolEl);
      return boolEl;
    }

    /** @type {string[]} */
    const pillClasses = ["mdo-decision-pill"];
    if (hasConflict) {
      pillClasses.push("mdo-pill-conflict");
    } else if (isLocked) {
      pillClasses.push("mdo-pill-locked");
    } else if (hasImplied) {
      pillClasses.push("mdo-pill-implied");
    } else if (effectiveId) {
      pillClasses.push("mdo-pill-open");
    } else {
      pillClasses.push("mdo-pill-undecided");
    }

    /** @type {HastElementContent[]} */
    const buttonChildren = [];
    if (hasConflict) {
      buttonChildren.push(buildConflictIconElement());
    }
    if (isLocked) {
      buttonChildren.push(buildLockIconElement());
    } else if (hasImplied && selectedOption) {
      buttonChildren.push(buildImpliedIconElement());
    }
    if (selectedOption) {
      buttonChildren.push({
        type: "element",
        tagName: "span",
        properties: { className: ["mdo-pill-value"] },
        children: [
          {
            type: "text",
            value: selectedOption.label,
          },
        ],
      });
    } else {
      buttonChildren.push({
        type: "element",
        tagName: "span",
        properties: { className: ["mdo-pill-title"] },
        children: [{ type: "text", value: `${displayName}?` }],
      });
    }

    /** @type {HastElement} */
    const el = {
      type: "element",
      tagName: "mdo-decision",
      properties: {
        className: ["mdo-decision"],
        dataDecisionId: node.id,
        dataStatus: decisionDef.status,
        dataSelected: effectiveId ?? "",
      },
      children: [
        {
          type: "element",
          tagName: "button",
          properties: {
            type: "button",
            className: pillClasses,
            dataDecisionId: node.id,
            dataDecisionTrigger: node.id,
            dataStatus: decisionDef.status,
            dataSelected: effectiveId ?? "",
            ariaHasPopup: "listbox",
            ariaExpanded: "false",
          },
          children: buttonChildren,
        },
      ],
    };
    state.patch(node, el);
    return el;
  }

  /**
   * Maps a `ChoiceNode` into `<mdo-choice>` containing either its resolved value or pending placeholder.
   * @param {MdastToHastState} state
   * @param {unknown} rawNode
   * @returns {HastElement}
   */
  function handleChoice(state, rawNode) {
    const node = /** @type {ChoiceNode} */ (rawNode);
    const decisionDef = ownValue(metadata.decisions, node.id);
    if (!decisionDef) {
      throw new Error(`CRITICAL: Unknown decision '${node.id}' during Choice HAST rendering.`);
    }

    const resolvedText = resolveChoiceValue(node, metadata, resolved);
    const isMaterialized = materializedSet.has(node.id);
    const isResolved = resolvedText !== null;

    if (isMaterialized) {
      /** @type {HastElement} */
      const el = {
        type: "element",
        tagName: "mdo-choice",
        properties: {
          className: ["mdo-choice", "mdo-choice-materialized"],
          dataChoiceId: node.id,
          dataMaterialized: "true",
        },
        children: [{ type: "text", value: resolvedText ?? `[${node.id}]` }],
      };
      state.patch(node, el);
      return el;
    }

    /** @type {string[]} */
    const badgeClasses = [
      "mdo-choice-chip",
      isResolved ? "mdo-choice-resolved" : "mdo-choice-pending",
    ];
    if (highlightReactive) {
      badgeClasses.push("mdo-reactive-highlight");
    }

    /** @type {HastElement} */
    const el = {
      type: "element",
      tagName: "mdo-choice",
      properties: {
        className: ["mdo-choice"],
        dataChoiceId: node.id,
        dataResolved: isResolved ? "true" : "false",
      },
      children: [
        {
          type: "element",
          tagName: "button",
          properties: {
            type: "button",
            className: badgeClasses,
            dataDecisionId: node.id,
            title: `Bound to ${decisionDef.label || node.id}`,
          },
          children: [{ type: "text", value: resolvedText ?? `[${node.id}]` }],
        },
      ],
    };
    state.patch(node, el);
    return el;
  }

  /**
   * Maps a `WhenNode` into `<mdo-when>` using SAT 3-valued evaluation (`true` / `false` / `unknown`).
   * Contingent (`unknown`) blocks emit markers that `groupContingentWhenBlocks` groups via SAT.
   * @param {MdastToHastState} state
   * @param {unknown} rawNode
   * @returns {HastElement | undefined}
   */
  function handleWhen(state, rawNode) {
    const node = /** @type {WhenNode} */ (rawNode);
    const ev = evaluateWhenExpression(node.expression, metadata, effectiveSelections);
    if (ev.status === "false" && !includeInactiveWhen) {
      return undefined;
    }

    const isBlock = hasBlockChildren(node);
    const layout = isBlock ? "block" : "inline";

    if (ev.status === "unknown" && !includeInactiveWhen) {
      const residualExpr = ev.residualExpression || node.expression;
      const residualReadable = ev.residualReadable || ev.readable;
      const children = /** @type {HastElementContent[]} */ (state.all(node));
      if (!isBlock) {
        const inlineId = `when-inline-${inlineWhenSeq++}`;
        /** @type {HastElement} */
        const el = {
          type: "element",
          tagName: "mdo-when",
          properties: {
            className: ["mdo-when", "mdo-when-inline", "mdo-when-contingent-inline"],
            dataExpression: node.expression,
            dataResidualExpression: residualExpr,
            dataStatus: "unknown",
            dataLayout: "inline",
          },
          children: [
            {
              type: "element",
              tagName: "button",
              properties: {
                type: "button",
                className: ["mdo-when-inline-badge"],
                dataWhenPeekToggle: inlineId,
                dataDecisionIds: (() => {
                  try {
                    const ids = collectExpressionDecisionIds(parseConstraintExpr(residualExpr, metadata.decisions, metadata.values));
                    return ids.length > 0 ? ids.join(",") : undefined;
                  } catch {
                    return undefined;
                  }
                })(),
                ariaExpanded: "false",
                title: "Conditional inline text (undecided) — click to peek",
              },
              children: [
                {
                  type: "element",
                  tagName: "span",
                  properties: { className: ["mdo-when-inline-prefix"] },
                  children: [{ type: "text", value: "? if " }],
                },
                renderFormulaHast(residualExpr, metadata.decisions, metadata.values),
              ],
            },
            {
              type: "element",
              tagName: "span",
              properties: {
                className: ["mdo-when-inline-preview", "hidden"],
                dataWhenPeekPanel: inlineId,
              },
              children,
            },
          ],
        };
        state.patch(node, el);
        return el;
      }

      const blockId = `when-block-${blockWhenSeq++}`;
      /** @type {HastElement} */
      const el = {
        type: "element",
        tagName: "mdo-when",
        properties: {
          className: ["mdo-when", "mdo-when-block", "mdo-when-contingent"],
          dataWhenId: blockId,
          dataExpression: node.expression,
          dataResidualExpression: residualExpr,
          dataReadable: residualReadable,
          dataStatus: "unknown",
          dataLayout: "block",
        },
        children,
      };
      state.patch(node, el);
      return el;
    }

    const isActive = ev.status === "true";
    /** @type {string[]} */
    const classes = [
      "mdo-when",
      isBlock ? "mdo-when-block" : "mdo-when-inline",
      isActive ? "mdo-when-active" : "mdo-when-inactive",
    ];
    if (highlightReactive && isActive) {
      classes.push("mdo-when-reactive");
    }

    const children = /** @type {HastElementContent[]} */ (state.all(node));
    /** @type {HastElement} */
    const el = {
      type: "element",
      tagName: "mdo-when",
      properties: {
        className: classes,
        dataExpression: node.expression,
        dataStatus: ev.status,
        dataActive: isActive ? "true" : "false",
        dataLayout: layout,
        dataReactiveLabel: `When ${ev.readable}`,
      },
      children,
    };
    state.patch(node, el);
    return el;
  }

  /**
   * Maps a `ConstraintNode` into a hidden `<mdo-constraint>` metadata element in HAST.
   * @param {MdastToHastState} state
   * @param {unknown} rawNode
   * @returns {HastElement}
   */
  function handleConstraint(state, rawNode) {
    const node = /** @type {ConstraintNode} */ (rawNode);
    /** @type {HastElement} */
    const el = {
      type: "element",
      tagName: "mdo-constraint",
      properties: {
        className: ["mdo-constraint"],
        dataExpression: node.expression,
        dataSource: node.source,
        hidden: true,
      },
      children: [],
    };
    state.patch(node, el);
    return el;
  }

  /**
   * Maps a `ValueNode` into `<mdo-value>` displaying the live evaluated scalar or range.
   * @param {MdastToHastState} state
   * @param {unknown} rawNode
   * @returns {HastElement}
   */
  function handleValue(state, rawNode) {
    const node = /** @type {ValueNode} */ (rawNode);
    const ev = evaluateValueExpression(
      node.expression,
      metadata,
      effectiveSelections,
      node.format !== undefined ? { format: node.format } : undefined
    );
    const isResolved = ev.status === "resolved";
    const isMaterialized =
      isResolved &&
      materializedSet.size > 0 &&
      ev.referencedDecisions.every((id) => materializedSet.has(id));

    if (isMaterialized) {
      /** @type {HastElement} */
      const el = {
        type: "element",
        tagName: "mdo-value",
        properties: {
          className: ["mdo-value", "mdo-value-materialized"],
          dataExpression: node.expression,
          ...(node.format !== undefined ? { dataFormat: node.format } : {}),
          dataMaterialized: "true",
          dataValue: String(ev.value),
        },
        children: [{ type: "text", value: ev.formatted }],
      };
      state.patch(node, el);
      return el;
    }

    /** @type {string[]} */
    const badgeClasses = [
      "mdo-value-chip",
      isResolved ? "mdo-value-resolved" : "mdo-value-range",
    ];
    if (highlightReactive) {
      badgeClasses.push("mdo-reactive-highlight");
    }

    /** @type {HastElement} */
    const el = {
      type: "element",
      tagName: "mdo-value",
      properties: {
        className: ["mdo-value"],
        dataExpression: node.expression,
        ...(node.format !== undefined ? { dataFormat: node.format } : {}),
        dataStatus: ev.status,
        dataValue: isResolved ? String(ev.value) : "",
        dataMin: String(ev.min),
        dataMax: String(ev.max),
      },
      children: [
        {
          type: "element",
          tagName: "span",
          properties: {
            className: badgeClasses,
            title: `${node.expression}: ${ev.formatted}`,
            dataExpression: node.expression,
          },
          children: [{ type: "text", value: ev.formatted }],
        },
      ],
    };
    state.patch(node, el);
    return el;
  }

  /**
   * Maps a `PermutationNode` (`<Permutation>...</Permutation>`) into reorderable Option A `<mdo-perm-item>` blocks
   * with per-element floating controls (no top container header) and stationary intervening prose.
   * @param {MdastToHastState} state
   * @param {unknown} rawNode
   * @returns {HastElement}
   */
  function handlePermutation(state, rawNode) {
    const node = /** @type {PermutationNode} */ (rawNode);
    const decisionDef = ownValue(metadata.decisions, node.id);
    if (!decisionDef || !isPermutationDecision(decisionDef)) {
      throw new Error(`CRITICAL: Unknown or non-permutation decision '${node.id}' during HAST rendering.`);
    }

    const permItems = decisionDef.items || {};
    const isCyclic = isCyclicPermutation(decisionDef);
    const effectiveId = resolved
      ? (resolved.effectiveSelections[node.id] ?? null)
      : (decisionDef.selected ?? null);
    const effectiveOrder = Array.isArray(effectiveId) ? effectiveId : null;
    const permBounds = resolved?.permutationBounds?.[node.id];
    const displayOrder =
      effectiveOrder ??
      permBounds?.suggestedOrder ??
      getDefaultSuggestedPermutation(decisionDef);
    const isUndecided = effectiveOrder === null;
    const isLocked = decisionDef.status === "locked";
    const isMaterialized = materializedSet.has(node.id);
    const isCollapsed = collapsedPermutations.has(node.id);
    const hasImplied = Boolean(
      (resolved?.impliedSelections?.[node.id] !== null &&
        resolved?.impliedSelections?.[node.id] !== undefined) ||
        (resolved?.impliedBy?.[node.id]?.length && decisionDef.selected === null) ||
        (resolved &&
          !resolved.impliedSelections &&
          effectiveId !== null &&
          decisionDef.selected === null)
    );
    const conflicts = resolved?.decisionConflicts?.[node.id] ?? [];
    const hasConflict = conflicts.length > 0;
    const displayName = decisionDef.label || node.id;
    const activeSig = effectiveOrder ? effectiveOrder.join(",") : "";

    /** @type {Map<string, PermutationItemNode>} */
    const itemNodeMap = new Map();
    for (const child of node.children) {
      if (child.type === "permutationItem") {
        itemNodeMap.set(child.id, child);
      }
    }

    /**
     * Converts a single mdast node inside `<Permutation>` into HAST elements.
     * @param {import("mdast").RootContent | import("mdast").PhrasingContent} mdNode
     * @returns {HastElementContent[]}
     */
    const convertChild = (mdNode) => {
      const converted = state.one(/** @type {any} */ (mdNode), /** @type {any} */ (node));
      if (Array.isArray(converted)) {
        return /** @type {HastElementContent[]} */ (converted);
      }
      return converted ? [/** @type {HastElementContent} */ (converted)] : [];
    };

    if (isMaterialized) {
      /** @type {HastElementContent[]} */
      const matChildren = [];
      let slotIdx = 0;
      for (const child of node.children) {
        if (child.type === "permutationItem") {
          const itemId = displayOrder[slotIdx];
          slotIdx += 1;
          const targetItem = itemId ? itemNodeMap.get(itemId) : undefined;
          if (targetItem) {
            matChildren.push(.../** @type {HastElementContent[]} */ (state.all(targetItem)));
          }
        } else {
          matChildren.push(...convertChild(child));
        }
      }
      matChildren.push({
        type: "element",
        tagName: "button",
        properties: {
          type: "button",
          className: ["mdo-materialized-value", "mdo-perm-block-unmaterialize"],
          dataDecisionId: node.id,
          dataUnmaterialize: node.id,
          title: "Materialized body order (click to re-open)",
        },
        children: [{ type: "text", value: `Re-open ${displayName}` }],
      });

      /** @type {HastElement} */
      const matEl = {
        type: "element",
        tagName: "mdo-permutation",
        properties: {
          className: ["mdo-permutation", "mdo-permutation-materialized"],
          dataDecisionId: node.id,
          dataDecisionType: "permutation",
          dataPermMode: "block",
          ...(isCyclic ? { dataCyclic: "true" } : {}),
          dataMaterialized: "true",
          dataSelected: displayOrder.join(","),
        },
        children: matChildren,
      };
      state.patch(node, matEl);
      return matEl;
    }

    const railStateClass = hasConflict
      ? "mdo-perm-block-item-conflict"
      : isLocked
        ? "mdo-perm-block-item-locked"
        : hasImplied
          ? "mdo-perm-block-item-implied"
          : !isUndecided
            ? "mdo-perm-block-item-selected"
            : "mdo-perm-block-item-undecided";

    /** @type {HastElementContent[]} */
    const outChildren = [];
    /** @type {HastElementContent[]} */
    let pendingSepHast = [];
    let sepSeq = 0;
    let slotIdx = 0;
    const blockPinnedFlags = displayOrder.map((id, i) => {
      const p = i + 1;
      const pSlot = permBounds?.pinnedPositions?.[id];
      const vSlots = permBounds?.viablePositions?.[id];
      const inf = !isUndecided && Array.isArray(vSlots) && !vSlots.includes(p);
      return !inf && typeof pSlot === "number" && pSlot === p;
    });

    const flushSep = () => {
      if (pendingSepHast.length === 0) {
        return;
      }
      outChildren.push({
        type: "element",
        tagName: "div",
        properties: {
          className: ["mdo-perm-block-sep"],
          dataPermSep: String(sepSeq++),
        },
        children: pendingSepHast,
      });
      pendingSepHast = [];
    };

    for (const child of node.children) {
      if (child.type !== "permutationItem") {
        pendingSepHast.push(...convertChild(child));
        continue;
      }

      flushSep();

      const curIdx = slotIdx;
      slotIdx += 1;
      const itemId = displayOrder[curIdx];
      const itemNode = itemId ? itemNodeMap.get(itemId) : undefined;
      if (!itemId || !itemNode) {
        continue;
      }

      const pos = curIdx + 1;
      const itemDef = permItems[itemId] || { label: itemId, summary: "" };
      const pinnedSlot = permBounds?.pinnedPositions?.[itemId];
      const viableSlots = permBounds?.viablePositions?.[itemId];
      const isRowInfeasible =
        !isUndecided && Array.isArray(viableSlots) && !viableSlots.includes(pos);
      const isRowPinned = !isRowInfeasible && typeof pinnedSlot === "number" && pinnedSlot === pos;
      const isDeclaredPin = Number.isInteger(itemDef.pinned) && itemDef.pinned === pos;
      const hasMovableAbove = blockPinnedFlags.slice(0, curIdx).some((f) => !f);
      const hasMovableBelow = blockPinnedFlags.slice(curIdx + 1).some((f) => !f);
      const hasReactiveBadge =
        highlightReactive &&
        permBounds &&
        Array.isArray(viableSlots) &&
        viableSlots.length < displayOrder.length;
      const hasPersistentBadge = isRowInfeasible || (isRowPinned && !isLocked) || hasReactiveBadge;

      /** @type {HastElementContent[]} */
      const controlsChildren = [];
      if (!isLocked && !isRowPinned) {
        controlsChildren.push({
          type: "element",
          tagName: "span",
          properties: {
            className: [
              "mdo-perm-block-handle",
              ...(hasPersistentBadge ? ["mdo-perm-block-hover-only"] : []),
            ],
            ariaHidden: "true",
            title: "Drag handle to reorder",
          },
          children: [buildGripSvg16()],
        });
      }

      if (isRowInfeasible) {
        controlsChildren.push({
          type: "element",
          tagName: "span",
          properties: {
            className: ["mdo-perm-block-badge-conflict"],
            title: `Position #${pos} violates constraints`,
          },
          children: [
            buildConflictIconElement(),
            {
              type: "element",
              tagName: "span",
              properties: { className: ["mdo-perm-block-pos"] },
              children: [{ type: "text", value: `#${pos}` }],
            },
          ],
        });
      } else if (isRowPinned && !isLocked) {
        controlsChildren.push({
          type: "element",
          tagName: "span",
          properties: {
            className: ["mdo-perm-pin-badge"],
            title: isDeclaredPin
              ? `Pinned to position #${pos}`
              : `Forced to position #${pos} by constraints`,
          },
          children: [
            isDeclaredPin ? buildLockIconElement() : buildImpliedIconElement(),
            {
              type: "element",
              tagName: "span",
              properties: { className: ["mdo-perm-block-pos"] },
              children: [{ type: "text", value: `#${pos}` }],
            },
          ],
        });
      } else if (
        highlightReactive &&
        permBounds &&
        Array.isArray(viableSlots) &&
        viableSlots.length < displayOrder.length
      ) {
        const lo = permBounds.minPos[itemId];
        const hi = permBounds.maxPos[itemId];
        controlsChildren.push({
          type: "element",
          tagName: "span",
          properties: {
            className: ["mdo-perm-bounds-badge"],
            title: `Feasible positions: ${viableSlots.join(", ")}`,
          },
          children: [{ type: "text", value: lo === hi ? `#${lo}` : `#${lo}–${hi}` }],
        });
      } else {
        controlsChildren.push({
          type: "element",
          tagName: "span",
          properties: { className: ["mdo-perm-block-pos", "mdo-perm-block-hover-only"] },
          children: [{ type: "text", value: `#${pos}` }],
        });
        if (isLocked) {
          controlsChildren.push({
            type: "element",
            tagName: "span",
            properties: { className: ["mdo-perm-block-hover-only", "mdo-perm-block-lock"] },
            children: [buildLockIconElement()],
          });
        }
      }

      if (!isLocked && !isRowPinned) {
        controlsChildren.push({
          type: "element",
          tagName: "span",
          properties: {
            className: [
              "mdo-perm-move-group",
              ...(hasPersistentBadge ? ["mdo-perm-block-hover-only"] : []),
            ],
          },
          children: [
            {
              type: "element",
              tagName: "button",
              properties: {
                type: "button",
                className: ["mdo-stepper-btn", "mdo-perm-move-btn"],
                dataDecisionId: node.id,
                dataPermMove: "up",
                dataPermIndex: String(curIdx),
                ariaLabel: `Move ${itemDef.label} up`,
                title: !hasMovableAbove ? "Already first" : `Move ${itemDef.label} up`,
                ...(!hasMovableAbove ? { disabled: true } : {}),
              },
              children: [buildStrokeSvg16(["m4.5 9.5 3.5-3.5 3.5 3.5"], "10", "1.8")],
            },
            {
              type: "element",
              tagName: "button",
              properties: {
                type: "button",
                className: ["mdo-stepper-btn", "mdo-perm-move-btn"],
                dataDecisionId: node.id,
                dataPermMove: "down",
                dataPermIndex: String(curIdx),
                ariaLabel: `Move ${itemDef.label} down`,
                title: !hasMovableBelow ? "Already last" : `Move ${itemDef.label} down`,
                ...(!hasMovableBelow ? { disabled: true } : {}),
              },
              children: [buildStrokeSvg16(["m4.5 6.5 3.5 3.5 3.5-3.5"], "10", "1.8")],
            },
          ],
        });
      }

      controlsChildren.push({
        type: "element",
        tagName: "button",
        properties: {
          type: "button",
          className: [
            "mdo-stepper-btn",
            "mdo-perm-block-outline-btn",
            ...(hasPersistentBadge ? ["mdo-perm-block-hover-only"] : []),
          ],
          dataPermOutlineToggle: node.id,
          ariaPressed: isCollapsed ? "true" : "false",
          ariaLabel: isCollapsed ? "Expand sections" : "Outline view",
          title: isCollapsed ? "Expand all sections" : "Outline view (collapse sections)",
        },
        children: [
          buildStrokeSvg16(
            isCollapsed
              ? ["M4.5 6 8 2.5 11.5 6", "M4.5 10 8 13.5 11.5 10"]
              : ["M4.5 11.5 8 8 11.5 11.5", "M4.5 4.5 8 8 11.5 4.5"],
            "11",
            "1.7"
          ),
        ],
      });

      if (isUndecided && !isLocked) {
        controlsChildren.push({
          type: "element",
          tagName: "button",
          properties: {
            type: "button",
            className: [
              "mdo-btn",
              "mdo-perm-block-confirm-btn",
              ...(hasPersistentBadge ? ["mdo-perm-block-hover-only"] : []),
            ],
            dataDecisionId: node.id,
            dataPermConfirm: node.id,
            dataPermOrder: displayOrder.join(","),
            title: "Commit this item order",
          },
          children: [{ type: "text", value: "Confirm" }],
        });
      }

      controlsChildren.push({
        type: "element",
        tagName: "button",
        properties: {
          type: "button",
          className: [
            "mdo-boolean-menu-btn",
            "mdo-perm-menu-btn",
            ...(hasPersistentBadge ? ["mdo-perm-block-hover-only"] : []),
          ],
          dataDecisionId: node.id,
          dataDecisionTrigger: node.id,
          dataDecisionMenuTrigger: node.id,
          dataDecisionType: "permutation",
          dataPermMenuItem: itemId,
          ariaHasPopup: "dialog",
          ariaExpanded: "false",
          ariaLabel: `Options for ${displayName}`,
          title: "Presets, Lock, Reset & Comment",
        },
        children: [buildMenuDotsSvg16()],
      });

      /** @type {HastElementContent[]} */
      const bodyChildren = isCollapsed
        ? [
            {
              type: "element",
              tagName: "span",
              properties: { className: ["mdo-perm-block-outline-title"] },
              children: [{ type: "text", value: itemDef.label }],
            },
          ]
        : /** @type {HastElementContent[]} */ (state.all(itemNode));

      /** @type {string[]} */
      const itemClasses = ["mdo-perm-block-item", railStateClass];
      if (isRowInfeasible) {
        itemClasses.push("mdo-perm-block-item-row-conflict");
      } else if (isRowPinned) {
        itemClasses.push("mdo-perm-row-pinned");
      }
      if (hasPersistentBadge) {
        itemClasses.push("mdo-perm-block-item-persistent");
      }

      outChildren.push({
        type: "element",
        tagName: "mdo-perm-item",
        properties: {
          className: itemClasses,
          role: "listitem",
          ...(isLocked || isRowPinned ? { draggable: "false" } : {}),
          ...(isRowPinned ? { dataPermPinned: "true" } : {}),
          dataPermRow: node.id,
          dataPermBlockRow: node.id,
          dataPermItem: itemId,
          dataPermIndex: String(curIdx),
        },
        children: [
          {
            type: "element",
            tagName: "span",
            properties: { className: ["mdo-perm-block-controls"] },
            children: controlsChildren,
          },
          {
            type: "element",
            tagName: "div",
            properties: { className: ["mdo-perm-block-body"] },
            children: bodyChildren,
          },
        ],
      });
    }

    flushSep();

    /** @type {HastElement} */
    const permEl = {
      type: "element",
      tagName: "mdo-permutation",
      properties: {
        className: ["mdo-permutation"],
        role: "list",
        dataDecisionId: node.id,
        dataDecisionType: "permutation",
        dataPermList: node.id,
        dataPermMode: "block",
        dataStatus: decisionDef.status,
        dataSelected: activeSig,
        dataDisplayedOrder: displayOrder.join(","),
        dataImplied: hasImplied ? "true" : "false",
        dataCollapsed: isCollapsed ? "true" : "false",
      },
      children: outChildren,
    };
    state.patch(node, permEl);
    return permEl;
  }

  /**
   * Pass-through handler for `PermutationItemNode` if visited outside `handlePermutation`.
   * @param {MdastToHastState} state
   * @param {unknown} rawNode
   * @returns {HastElement}
   */
  function handlePermutationItem(state, rawNode) {
    const node = /** @type {PermutationItemNode} */ (rawNode);
    /** @type {HastElement} */
    const el = {
      type: "element",
      tagName: "mdo-perm-item",
      properties: {
        className: ["mdo-perm-block-item"],
        dataPermItem: node.id,
      },
      children: /** @type {HastElementContent[]} */ (state.all(node)),
    };
    state.patch(node, el);
    return el;
  }

  /**
   * @param {MdastToHastState} state
   * @param {import("./ast-types.d.ts").MathNode} node
   * @returns {HastElement}
   */
  function handleMath(state, node) {
    const el = renderLatexToHast(node.value, { displayMode: true, block: true });
    state.patch(node, el);
    return el;
  }

  /**
   * @param {MdastToHastState} state
   * @param {import("./ast-types.d.ts").InlineMathNode} node
   * @returns {HastElement}
   */
  function handleInlineMath(state, node) {
    const displayMode = Boolean(
      node.data && /** @type {Record<string, unknown>} */ (node.data).mdoDisplayMath === true
    );
    const el = renderLatexToHast(node.value, { displayMode, block: false });
    state.patch(node, el);
    return el;
  }

  return {
    decision: handleDecision,
    choice: handleChoice,
    when: handleWhen,
    constraint: handleConstraint,
    value: handleValue,
    permutation: handlePermutation,
    permutationItem: handlePermutationItem,
    math: handleMath,
    inlineMath: handleInlineMath,
  };
}

/**
 * Recursively decorates standard HTML elements inside a HAST container with semantic `mdo-*` classes.
 * @param {HastElement | HastRoot} container
 * @param {string | null} parentTag
 * @returns {void}
 */
function themeHastContainer(container, parentTag) {
  if (!Array.isArray(container.children)) {
    return;
  }

  for (const child of container.children) {
    if (child.type !== "element") {
      continue;
    }

    switch (child.tagName) {
      case "h1":
      case "h2":
      case "h3":
      case "h4":
      case "h5":
      case "h6":
        addElementClasses(child, ["mdo-heading", `mdo-${child.tagName}`]);
        break;
      case "p":
        addElementClasses(child, ["mdo-prose-p"]);
        break;
      case "pre":
        addElementClasses(child, ["mdo-code-block"]);
        break;
      case "code":
        addElementClasses(child, [parentTag === "pre" ? "mdo-code-pre" : "mdo-inline-code"]);
        break;
      case "blockquote":
        addElementClasses(child, ["mdo-blockquote"]);
        break;
      case "table":
        addElementClasses(child, ["mdo-table"]);
        break;
      case "a": {
        addElementClasses(child, ["mdo-link"]);
        const href = child.properties?.href;
        if (typeof href === "string") {
          let decodedHref = href;
          try {
            decodedHref = decodeURIComponent(href);
          } catch {
            decodedHref = href;
          }
          const compactHref = decodedHref.replace(/[\u0000-\u0020]+/g, "");
          const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(compactHref);
          if (schemeMatch) {
            const scheme = schemeMatch[1].toLowerCase();
            if (scheme !== "http" && scheme !== "https" && scheme !== "mailto") {
              delete child.properties.href;
              break;
            }
          }
          if (/^https?:\/\//i.test(href.trim())) {
            child.properties.target = "_blank";
            child.properties.rel = ["noopener", "noreferrer"];
          }
        }
        break;
      }
      case "img": {
        const src = child.properties?.src;
        if (typeof src === "string") {
          let decodedSrc = src;
          try {
            decodedSrc = decodeURIComponent(src);
          } catch {
            decodedSrc = src;
          }
          const compactSrc = decodedSrc.replace(/[\u0000-\u0020]+/g, "");
          const rawCompactSrc = src.replace(/[\u0000-\u0020]+/g, "");
          const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(compactSrc);
          if (schemeMatch) {
            const scheme = schemeMatch[1].toLowerCase();
            const allowedHttp = scheme === "http" || scheme === "https";
            const allowedDataImg =
              scheme === "data" &&
              /^data:image\/(?:png|jpe?g|gif|webp|bmp|avif|svg\+xml);base64,[a-zA-Z0-9+/=]+$/i.test(
                rawCompactSrc
              );
            if (!allowedHttp && !allowedDataImg) {
              delete child.properties.src;
            }
          }
        }
        break;
      }
      case "ul":
      case "ol":
        addElementClasses(child, ["mdo-list"]);
        break;
      default:
        break;
    }

    themeHastContainer(child, child.tagName);
  }
}

/**
 * Applies semantic `mdo-*` typography and link attributes across a HAST root tree using pure AST transforms.
 * @param {HastRoot} hastTree
 * @returns {HastRoot}
 */
export function applyMdoHastTheme(hastTree) {
  if (!hastTree || hastTree.type !== "root" || !Array.isArray(hastTree.children)) {
    throw new TypeError("CRITICAL: applyMdoHastTheme requires a valid HAST Root tree.");
  }
  themeHastContainer(hastTree, null);
  return hastTree;
}

/**
 * Validates `HastRenderOptions` before converting `mdast` to `hast`.
 * @param {HastRenderOptions} options
 * @returns {HastRenderOptions}
 */
function validateHastRenderOptions(options) {
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    throw new TypeError("CRITICAL: Render options must be a plain object.");
  }
  assertMetadata(options.metadata, "mdastToMdoHast");

  if (options.resolved !== undefined && !isResolvedDecisionState(options.resolved)) {
    throw new TypeError("CRITICAL: options.resolved must be a valid ResolvedDecisionState object.");
  }
  if (options.materializedSet !== undefined && !(options.materializedSet instanceof Set)) {
    throw new TypeError("CRITICAL: options.materializedSet must be a Set<string>.");
  }
  if (
    options.collapsedPermutations !== undefined &&
    !(options.collapsedPermutations instanceof Set)
  ) {
    throw new TypeError("CRITICAL: options.collapsedPermutations must be a Set<string>.");
  }
  if (options.highlightReactive !== undefined && typeof options.highlightReactive !== "boolean") {
    throw new TypeError("CRITICAL: options.highlightReactive must be a boolean.");
  }
  if (options.includeInactiveWhen !== undefined && typeof options.includeInactiveWhen !== "boolean") {
    throw new TypeError("CRITICAL: options.includeInactiveWhen must be a boolean.");
  }
  if (options.applyTheme !== undefined && typeof options.applyTheme !== "boolean") {
    throw new TypeError("CRITICAL: options.applyTheme must be a boolean.");
  }
  return options;
}

/**
 * Checks whether a HAST node is a contingent block `<mdo-when>` element ready for Option 2 SAT grouping.
 * @param {unknown} node
 * @returns {node is HastElement}
 */
function isContingentBlockWhenElement(node) {
  return (
    isPlainObject(node) &&
    node.type === "element" &&
    node.tagName === "mdo-when" &&
    isPlainObject(node.properties) &&
    node.properties.dataStatus === "unknown" &&
    node.properties.dataLayout === "block" &&
    typeof node.properties.dataExpression === "string"
  );
}

/**
 * Checks whether a HAST node is a contingent inline `<mdo-when>` element eligible for grouping.
 * @param {unknown} node
 * @returns {node is HastElement}
 */
function isContingentInlineWhenElement(node) {
  return (
    isPlainObject(node) &&
    node.type === "element" &&
    node.tagName === "mdo-when" &&
    isPlainObject(node.properties) &&
    node.properties.dataStatus === "unknown" &&
    node.properties.dataLayout === "inline" &&
    typeof node.properties.dataExpression === "string"
  );
}

/**
 * Extracts a bare finite numeric literal from a parsed linear AST node (`number` or `-number`).
 * @param {unknown} node
 * @returns {number | null}
 */
function extractNumericLiteral(node) {
  if (!isPlainObject(node) || isPlainObject(node.valueMeta) || isPlainObject(node.attrMeta) || isPlainObject(node.orderMeta)) {
    return null;
  }
  if (node.type === "number" && typeof node.value === "number" && Number.isFinite(node.value)) {
    return node.value;
  }
  if (node.type === "linear_neg" && isPlainObject(node.child)) {
    const inner = extractNumericLiteral(node.child);
    return inner !== null ? -inner : null;
  }
  return null;
}

/** @type {Record<string, string>} */
const FLIPPED_NUMERIC_OP = {
  "==": "==",
  "!=": "!=",
  "<": ">",
  "<=": ">=",
  ">": "<",
  ">=": "<=",
};

/** @type {Record<string, string>} */
const NEGATED_NUMERIC_OP = {
  "==": "!=",
  "!=": "==",
  "<": ">=",
  "<=": ">",
  ">": "<=",
  ">=": "<",
};

/**
 * Extracts a single-decision numeric comparison (`d == k`, `d <= k`, `k < d`, `!(d == k)`, etc.).
 * @param {unknown} node
 * @param {ValidatedMdoMetadata["decisions"]} decisions
 * @returns {{ decisionId: string, op: string, value: number } | null}
 */
function extractNumericComparison(node, decisions) {
  if (!isPlainObject(node)) {
    return null;
  }
  if (node.type === "not" && isPlainObject(node.child)) {
    const inner = extractNumericComparison(node.child, decisions);
    if (!inner) return null;
    const negatedOp = NEGATED_NUMERIC_OP[inner.op];
    return negatedOp ? { decisionId: inner.decisionId, op: negatedOp, value: inner.value } : null;
  }
  if (node.type !== "pb") {
    return null;
  }
  const op = String(node.operator);
  if (!Object.prototype.hasOwnProperty.call(FLIPPED_NUMERIC_OP, op)) {
    return null;
  }
  const left = node.left;
  const right = node.right;
  if (
    isPlainObject(left) &&
    left.type === "num_var" &&
    typeof left.decisionId === "string" &&
    isNumericDecision(decisions[left.decisionId])
  ) {
    const val = extractNumericLiteral(right);
    if (val !== null) {
      return { decisionId: left.decisionId, op, value: val };
    }
  }
  if (
    isPlainObject(right) &&
    right.type === "num_var" &&
    typeof right.decisionId === "string" &&
    isNumericDecision(decisions[right.decisionId])
  ) {
    const val = extractNumericLiteral(left);
    if (val !== null) {
      return { decisionId: right.decisionId, op: FLIPPED_NUMERIC_OP[op], value: val };
    }
  }
  return null;
}

/**
 * Formats a compact operator/value label for a single-decision numeric comparison.
 * @param {string} op
 * @param {number} value
 * @returns {string}
 */
function formatNumericComparisonLabel(op, value) {
  if (op === "==") return String(value);
  if (op === "!=") return `≠ ${value}`;
  if (op === "<=") return `≤ ${value}`;
  if (op === ">=") return `≥ ${value}`;
  return `${op} ${value}`;
}

/**
 * Extracts a single-decision numeric interval (`d >= a && d <= b`, etc.).
 * @param {unknown} node
 * @param {ValidatedMdoMetadata["decisions"]} decisions
 * @returns {{ decisionId: string, optionId: string, label: string } | null}
 */
function extractNumericRange(node, decisions) {
  if (!isPlainObject(node) || node.type !== "and") {
    return null;
  }
  const leftCmp = extractNumericComparison(node.left, decisions);
  const rightCmp = extractNumericComparison(node.right, decisions);
  if (!leftCmp || !rightCmp || leftCmp.decisionId !== rightCmp.decisionId) {
    return null;
  }
  const isLower = (/** @type {string} */ op) => op === ">=" || op === ">";
  const isUpper = (/** @type {string} */ op) => op === "<=" || op === "<";
  const lo = isLower(leftCmp.op) && isUpper(rightCmp.op)
    ? leftCmp
    : isLower(rightCmp.op) && isUpper(leftCmp.op)
      ? rightCmp
      : null;
  if (!lo) {
    return null;
  }
  const hi = lo === leftCmp ? rightCmp : leftCmp;
  if (lo.op === ">=" && hi.op === "<=") {
    if (lo.value === hi.value) {
      return { decisionId: lo.decisionId, optionId: String(lo.value), label: String(lo.value) };
    }
    const label =
      lo.value >= 0 && hi.value >= 0
        ? `${lo.value}\u2013${hi.value}`
        : `${lo.value} \u2013 ${hi.value}`;
    return { decisionId: lo.decisionId, optionId: "", label };
  }
  const leftBracket = lo.op === ">=" ? "[" : "(";
  const rightBracket = hi.op === "<=" ? "]" : ")";
  return {
    decisionId: lo.decisionId,
    optionId: "",
    label: `${leftBracket}${lo.value}, ${hi.value}${rightBracket}`,
  };
}

/**
 * Extracts a single `{ decisionId, optionId, isBoolFalse }` descriptor when `expr`
 * is a simple atom (`d == opt`, `d`), a negated boolean atom (`!d`, `d != true`, `d != false`),
 * or a single-decision numeric comparison/range (`d == k`, `d <= k`, `d >= a && d <= b`).
 * Returns `null` for multi-decision or non-atomic expressions.
 * @param {string} expr
 * @param {ValidatedMdoMetadata["decisions"]} decisions
 * @param {Record<string, string>} [values]
 * @returns {{ decisionId: string, optionId: string, isBoolFalse: boolean, isNumeric?: boolean, numericLabel?: string } | null}
 */
function extractSimpleAtom(expr, decisions, values) {
  try {
    const ast = parseConstraintExpr(expr, decisions, values);
    if (ast.type === "atom") {
      const decId = String(ast.decisionId);
      const optId = String(ast.optionId);
      const isBoolean = decisions[decId]?.type === "boolean";
      return {
        decisionId: decId,
        optionId: optId,
        isBoolFalse: isBoolean && optId === "false",
        isNumeric: false,
      };
    }
    if (ast.type === "not" && isPlainObject(ast.child) && ast.child.type === "atom") {
      const decId = String(ast.child.decisionId);
      const rawOptId = String(ast.child.optionId);
      if (decisions[decId]?.type === "boolean") {
        const effectiveOptId = rawOptId === "true" ? "false" : "true";
        return {
          decisionId: decId,
          optionId: effectiveOptId,
          isBoolFalse: effectiveOptId === "false",
          isNumeric: false,
        };
      }
    }
    const numCmp = extractNumericComparison(ast, decisions);
    if (numCmp) {
      return {
        decisionId: numCmp.decisionId,
        optionId: numCmp.op === "==" ? String(numCmp.value) : "",
        isBoolFalse: false,
        isNumeric: true,
        numericLabel: formatNumericComparisonLabel(numCmp.op, numCmp.value),
      };
    }
    const numRange = extractNumericRange(ast, decisions);
    if (numRange) {
      return {
        decisionId: numRange.decisionId,
        optionId: numRange.optionId,
        isBoolFalse: false,
        isNumeric: true,
        numericLabel: numRange.label,
      };
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Checks whether every expression in a group is a simple atom for `sharedDecisionId`.
 * @param {string[]} expressions
 * @param {string | null} sharedDecisionId
 * @param {ValidatedMdoMetadata} metadata
 * @returns {boolean}
 */
function isAllSimpleSharedAtoms(expressions, sharedDecisionId, metadata) {
  if (!sharedDecisionId) {
    return false;
  }
  return expressions.every((expr) => {
    const atom = extractSimpleAtom(expr, metadata.decisions, metadata.values);
    return atom !== null && atom.decisionId === sharedDecisionId;
  });
}

/**
 * Checks whether a HAST node is pure whitespace text between adjacent block `<mdo-when>` elements.
 * @param {unknown} node
 * @returns {boolean}
 */
function isWhitespaceHastText(node) {
  return isPlainObject(node) && node.type === "text" && typeof node.value === "string" && !node.value.trim();
}

/**
 * Returns an author-provided boolean option label (`options.true.label` / `options.false.label`),
 * or null when the option only carries the schema default ("True" / "False").
 * @param {any} decDef
 * @param {string} optionId
 * @returns {string | null}
 */
function getCustomBooleanOptionLabel(decDef, optionId) {
  if (optionId !== "true" && optionId !== "false") {
    return null;
  }
  const optDef = decDef?.options && Object.prototype.hasOwnProperty.call(decDef.options, optionId)
    ? decDef.options[optionId]
    : null;
  const label = optDef && typeof optDef.label === "string" ? optDef.label.trim() : "";
  const defaultLabel = optionId === "true" ? "True" : "False";
  return label && label !== defaultLabel ? label : null;
}

/**
 * Accessible name for a boolean `<When>` branch button. Negated branches that reuse the parent
 * decision label are only distinguished visually (strikethrough), so they get `Not <Label>`.
 * @param {string} expr
 * @param {string} label
 * @param {ValidatedMdoMetadata} metadata
 * @returns {string | undefined}
 */
function getBooleanBranchAriaLabel(expr, label, metadata) {
  const atom = extractSimpleAtom(expr, metadata.decisions, metadata.values);
  if (!atom || !atom.isBoolFalse) {
    return undefined;
  }
  const decDef = metadata.decisions[atom.decisionId];
  if (getCustomBooleanOptionLabel(decDef, atom.optionId)) {
    return undefined;
  }
  return `Not ${label}`;
}

/**
 * Formats a compact chip label for a branch inside a mutually exclusive `<mdo-when-group>`.
 * @param {string} expr
 * @param {string} readable
 * @param {string | null} sharedDecisionId
 * @param {ValidatedMdoMetadata} metadata
 * @returns {string}
 */
function formatCompactBranchLabel(expr, readable, sharedDecisionId, metadata) {
  if (sharedDecisionId) {
    const atom = extractSimpleAtom(expr, metadata.decisions, metadata.values);
    if (atom && atom.decisionId === sharedDecisionId) {
      if (atom.isNumeric && atom.numericLabel) {
        return atom.numericLabel;
      }
      const decDef = ownValue(metadata.decisions, sharedDecisionId);
      if (decDef?.type === "boolean") {
        const customLabel = getCustomBooleanOptionLabel(decDef, atom.optionId);
        if (customLabel) {
          return customLabel;
        }
        return typeof decDef.label === "string" && decDef.label.trim()
          ? decDef.label.trim()
          : sharedDecisionId;
      }
      const optDef = decDef?.options?.[atom.optionId];
      if (optDef && typeof optDef.label === "string" && optDef.label.trim()) {
        return optDef.label.trim();
      }
    }
  }
  return readable;
}

/**
 * Collects unique decision IDs referenced by a `<When>` expression.
 * @param {string} expr
 * @param {Record<string, unknown>} decisions
 * @param {Record<string, string>} [values]
 * @returns {string[]}
 */
function getExprDecisionIds(expr, decisions, values) {
  try {
    return collectExpressionDecisionIds(parseConstraintExpr(expr, /** @type {any} */ (decisions), values));
  } catch {
    return [];
  }
}

/**
 * Builds an `<mdo-when-group>` HAST element (either a multi-branch switcher or a single collapsed stub).
 * @param {HastElement[]} group
 * @param {string} groupId
 * @param {ValidatedMdoMetadata} metadata
 * @param {Record<string, string | number | string[] | null>} selections
 * @returns {HastElement}
 */
function buildWhenGroupElement(group, groupId, metadata, selections) {
  const expressions = group.map((el) =>
    String(el.properties?.dataResidualExpression || el.properties?.dataExpression || "")
  );
  const groupInfo = analyzeWhenBranchGroup(expressions, metadata, selections);

  if (group.length === 1) {
    const branch = group[0];
    const expr = expressions[0];
    const readable = String(branch.properties?.dataReadable || expr);
    const branchId = `${groupId}:0`;
    const rawSingleAtom = extractSimpleAtom(expr, metadata.decisions, metadata.values);
    const singleAtom = rawSingleAtom && !rawSingleAtom.isNumeric ? rawSingleAtom : null;
    const branchDecisionIds = getExprDecisionIds(expr, metadata.decisions, metadata.values);
    const branchDecisionIdsAttr = branchDecisionIds.length > 0 ? branchDecisionIds.join(",") : undefined;

    /** @type {HastElement} */
    const conditionChip = singleAtom
      ? {
          type: "element",
          tagName: "button",
          properties: {
            type: "button",
            className: singleAtom.isBoolFalse &&
              !getCustomBooleanOptionLabel(metadata.decisions[singleAtom.decisionId], singleAtom.optionId)
              ? ["mdo-when-branch-btn", "mdo-when-branch-btn-neg"]
              : ["mdo-when-branch-btn"],
            dataDecisionId: singleAtom.decisionId,
            dataDecisionIds: branchDecisionIdsAttr,
            dataOptionId: singleAtom.optionId,
            dataWhenGroup: groupId,
            dataWhenBranch: branchId,
            ariaExpanded: "false",
            ariaLabel: getBooleanBranchAriaLabel(
              expr,
              formatCompactBranchLabel(expr, readable, singleAtom.decisionId, metadata),
              metadata
            ),
          },
          children: [
            {
              type: "text",
              value: formatCompactBranchLabel(expr, readable, singleAtom.decisionId, metadata),
            },
          ],
        }
      : {
          type: "element",
          tagName: "button",
          properties: {
            type: "button",
            className: ["mdo-when-branch-btn", "mdo-when-branch-formula"],
            dataDecisionIds: branchDecisionIdsAttr,
            dataWhenGroup: groupId,
            dataWhenBranch: branchId,
            ariaExpanded: "false",
          },
          children: [renderFormulaHast(expr, metadata.decisions, metadata.values)],
        };

    return {
      type: "element",
      tagName: "mdo-when-group",
      properties: {
        className: ["mdo-when-group", "mdo-when-group-single"],
        dataGroupId: groupId,
        dataCardinality: groupInfo.cardinality,
        dataBranchCount: "1",
      },
      children: [
        {
          type: "element",
          tagName: "div",
          properties: { className: ["mdo-when-group-bar"] },
          children: [
            {
              type: "element",
              tagName: "span",
              properties: {
                className: ["mdo-when-group-title"],
                dataDecisionIds: branchDecisionIdsAttr,
              },
              children: [
                {
                  type: "element",
                  tagName: "span",
                  properties: { className: ["mdo-when-amber-dot"], ariaHidden: "true" },
                  children: [],
                },
                { type: "text", value: "WHEN" },
              ],
            },
            conditionChip,
          ],
        },
        {
          type: "element",
          tagName: "div",
          properties: {
            className: ["mdo-when-branch-panel", "hidden"],
            dataWhenGroupPanel: groupId,
            dataWhenBranchPanel: branchId,
          },
          children: /** @type {HastElementContent[]} */ (branch.children || []),
        },
      ],
    };
  }

  const sharedLabel = groupInfo.sharedDecisionId
    ? metadata.decisions[groupInfo.sharedDecisionId]?.label || groupInfo.sharedDecisionId
    : null;
  const titleText = sharedLabel || "WHEN";

  const allSimpleSharedAtoms = isAllSimpleSharedAtoms(
    expressions,
    groupInfo.sharedDecisionId,
    metadata
  );

  /** @type {HastElement[]} */
  const tabButtons = [];
  /** @type {HastElement[]} */
  const panels = [];
  /** @type {Set<string>} */
  const groupDecisionIdSet = new Set();

  for (let bIdx = 0; bIdx < group.length; bIdx += 1) {
    const branch = group[bIdx];
    const expr = expressions[bIdx];
    const readable = String(branch.properties?.dataReadable || expr);
    const branchId = `${groupId}:${bIdx}`;
    const branchDecisionIds = getExprDecisionIds(expr, metadata.decisions, metadata.values);
    for (const id of branchDecisionIds) groupDecisionIdSet.add(id);
    const branchDecisionIdsAttr = branchDecisionIds.length > 0 ? branchDecisionIds.join(",") : undefined;

    if (allSimpleSharedAtoms) {
      const compactLabel = formatCompactBranchLabel(
        expr,
        readable,
        groupInfo.sharedDecisionId,
        metadata
      );
      const atom = extractSimpleAtom(expr, metadata.decisions, metadata.values);
      const branchOptionId =
        atom && atom.decisionId === groupInfo.sharedDecisionId ? atom.optionId : "";
      // Custom `options.false.label` text is shown as-is (no strikethrough negation styling).
      const isNegatedBool = Boolean(
        atom &&
          atom.isBoolFalse &&
          !getCustomBooleanOptionLabel(metadata.decisions[atom.decisionId], atom.optionId)
      );
      tabButtons.push({
        type: "element",
        tagName: "button",
        properties: {
          type: "button",
          className: isNegatedBool
            ? ["mdo-when-branch-btn", "mdo-when-branch-btn-neg"]
            : ["mdo-when-branch-btn"],
          dataDecisionId: groupInfo.sharedDecisionId || undefined,
          dataDecisionIds: branchDecisionIdsAttr,
          dataOptionId: branchOptionId || undefined,
          dataWhenGroup: groupId,
          dataWhenBranch: branchId,
          ariaExpanded: "false",
          ariaLabel: groupInfo.sharedDecisionId
            ? getBooleanBranchAriaLabel(expr, compactLabel, metadata)
            : undefined,
        },
        children: [{ type: "text", value: compactLabel }],
      });
    } else {
      tabButtons.push({
        type: "element",
        tagName: "button",
        properties: {
          type: "button",
          className: ["mdo-when-branch-btn", "mdo-when-branch-formula"],
          dataDecisionIds: branchDecisionIdsAttr,
          dataWhenGroup: groupId,
          dataWhenBranch: branchId,
          ariaExpanded: "false",
        },
        children: [
          {
            type: "element",
            tagName: "span",
            properties: { className: ["mdo-when-branch-chevron"], ariaHidden: "true" },
            children: [buildStrokeSvg16(["m6 4.5 3.5 3.5L6 11.5"], "11", "1.7")],
          },
          renderFormulaHast(expr, metadata.decisions, metadata.values),
        ],
      });
    }

    panels.push({
      type: "element",
      tagName: "div",
      properties: {
        className: ["mdo-when-branch-panel", "hidden"],
        dataWhenGroupPanel: groupId,
        dataWhenBranchPanel: branchId,
      },
      children: /** @type {HastElementContent[]} */ (branch.children || []),
    });
  }

  const groupDecisionIdsAttr =
    groupDecisionIdSet.size > 0 ? Array.from(groupDecisionIdSet).join(",") : undefined;

  return {
    type: "element",
    tagName: "mdo-when-group",
    properties: {
      className: allSimpleSharedAtoms
        ? ["mdo-when-group", "mdo-when-group-multi"]
        : ["mdo-when-group", "mdo-when-group-multi", "mdo-when-group-compound"],
      dataGroupId: groupId,
      dataCardinality: groupInfo.cardinality,
      dataBranchCount: String(group.length),
    },
    children: [
      {
        type: "element",
        tagName: "div",
        properties: { className: ["mdo-when-group-bar"] },
        children: [
          {
            type: "element",
            tagName: "span",
            properties: {
              className: ["mdo-when-group-title"],
              dataDecisionIds: groupDecisionIdsAttr,
            },
            children: [
              {
                type: "element",
                tagName: "span",
                properties: { className: ["mdo-when-amber-dot"], ariaHidden: "true" },
                children: [],
              },
              { type: "text", value: titleText },
            ],
          },
          {
            type: "element",
            tagName: "div",
            properties: { className: ["mdo-when-group-tabs"], role: "tablist" },
            children: tabButtons,
          },
        ],
      },
      ...panels,
    ],
  };
}

/**
 * Extracts the inline HAST content children from a contingent inline `<mdo-when>` element.
 * @param {HastElement} branch
 * @returns {HastElementContent[]}
 */
function extractInlineWhenPreviewChildren(branch) {
  if (!Array.isArray(branch.children)) {
    return [];
  }
  const previewSpan = branch.children.find(
    (child) =>
      child.type === "element" &&
      Array.isArray(child.properties?.className) &&
      child.properties.className.includes("mdo-when-inline-preview")
  );
  if (previewSpan && previewSpan.type === "element" && Array.isArray(previewSpan.children)) {
    return /** @type {HastElementContent[]} */ (previewSpan.children);
  }
  return /** @type {HastElementContent[]} */ (branch.children);
}

/**
 * Builds a compact collapsed `<mdo-when-inline-group>` HAST element for a mutually exclusive
 * inline `<When>` group that maps directly to options of a single decision.
 * @param {HastElement[]} group
 * @param {string} groupId
 * @param {import("./ast-types.d.ts").WhenBranchGroupAnalysis} groupInfo
 * @param {ValidatedMdoMetadata} metadata
 * @returns {HastElement}
 */
function buildInlineWhenGroupElement(group, groupId, groupInfo, metadata) {
  const decisionId = /** @type {string} */ (groupInfo.sharedDecisionId);
  const decisionLabel = metadata.decisions[decisionId]?.label || decisionId;

  /** @type {HastElement[]} */
  const previewPanels = [];

  for (let bIdx = 0; bIdx < group.length; bIdx += 1) {
    const branch = group[bIdx];
    const expr = String(
      branch.properties?.dataResidualExpression || branch.properties?.dataExpression || ""
    );
    const branchId = `${groupId}:${bIdx}`;
    const atom = extractSimpleAtom(expr, metadata.decisions, metadata.values);
    const optionId = atom && atom.decisionId === decisionId ? atom.optionId : "";

    previewPanels.push({
      type: "element",
      tagName: "span",
      properties: {
        className: ["mdo-when-inline-preview", "mdo-when-inline-group-preview", "hidden"],
        dataWhenGroupPanel: groupId,
        dataWhenBranchPanel: branchId,
        dataWhenPreviewDecision: decisionId,
        dataWhenPreviewOption: optionId,
      },
      children: extractInlineWhenPreviewChildren(branch),
    });
  }

  const isCodeOnlyInlineGroup =
    previewPanels.length > 0 &&
    previewPanels.every(
      (panel) =>
        Array.isArray(panel.children) &&
        panel.children.length === 1 &&
        panel.children[0].type === "element" &&
        panel.children[0].tagName === "code"
    );

  return {
    type: "element",
    tagName: "mdo-when-inline-group",
    properties: {
      className: ["mdo-when-inline-group"],
      dataGroupId: groupId,
      dataWhenInlineGroupId: groupId,
      dataDecisionId: decisionId,
      dataCardinality: groupInfo.cardinality,
      dataBranchCount: String(group.length),
    },
    children: [
      {
        type: "element",
        tagName: "button",
        properties: {
          type: "button",
          className: isCodeOnlyInlineGroup
            ? ["mdo-when-inline-group-trigger", "mdo-when-inline-group-code"]
            : ["mdo-when-inline-group-trigger"],
          dataDecisionId: decisionId,
          dataWhenInlineGroupTrigger: decisionId,
          dataWhenInlineGroupTarget: groupId,
          title: `Depends on ${decisionLabel} (${group.length} variants)`,
        },
        children: [
          {
            type: "element",
            tagName: "span",
            properties: { className: ["mdo-when-inline-group-icon"], ariaHidden: "true" },
            children: [],
          },
          {
            type: "element",
            tagName: "span",
            properties: { className: ["mdo-when-inline-group-count"] },
            children: [{ type: "text", value: `${group.length} variants` }],
          },
        ],
      },
      ...previewPanels,
    ],
  };
}

/**
 * Partitions a contiguous run of contingent `<mdo-when>` elements into mutually exclusive groups.
 * @param {Array<{ index: number, el: HastElement, hadLeadingSpace: boolean }>} run
 * @param {ValidatedMdoMetadata} metadata
 * @param {Record<string, string | number | string[] | null>} selections
 * @returns {Array<Array<{ index: number, el: HastElement, hadLeadingSpace: boolean }>>}
 */
function partitionContingentWhenRun(run, metadata, selections) {
  /** @type {Array<Array<{ index: number, el: HastElement, hadLeadingSpace: boolean }>>} */
  const partitions = [];
  /** @type {Array<{ index: number, el: HastElement, hadLeadingSpace: boolean }>} */
  let activeGroup = [run[0]];

  for (let r = 1; r < run.length; r += 1) {
    const candidateExprs = [
      ...activeGroup.map((item) =>
        String(item.el.properties?.dataResidualExpression || item.el.properties?.dataExpression || "")
      ),
      String(
        run[r].el.properties?.dataResidualExpression || run[r].el.properties?.dataExpression || ""
      ),
    ];
    const check = analyzeWhenBranchGroup(candidateExprs, metadata, selections);
    if (check.mutuallyExclusive) {
      activeGroup.push(run[r]);
    } else {
      partitions.push(activeGroup);
      activeGroup = [run[r]];
    }
  }
  partitions.push(activeGroup);
  return partitions;
}

/**
 * Groups consecutive contingent block and inline `<mdo-when>` elements in a HAST tree using DPLL SAT
 * mutual-exclusion and exhaustiveness checks.
 * @param {HastRoot} hastTree
 * @param {ValidatedMdoMetadata} metadata
 * @param {Record<string, string | number | string[] | null>} selections
 * @returns {HastRoot}
 */
function groupContingentWhenBlocks(hastTree, metadata, selections) {
  let groupSeq = 0;
  let inlineGroupSeq = 0;

  /**
   * Collects a contiguous run of elements matching `predicate` separated only by whitespace text.
   * @param {Array<HastElementContent | import("hast").RootContent>} items
   * @param {number} startIndex
   * @param {(node: unknown) => node is HastElement} predicate
   * @returns {Array<{ index: number, el: HastElement, hadLeadingSpace: boolean }>}
   */
  function collectRun(items, startIndex, predicate) {
    const first = /** @type {HastElement} */ (items[startIndex]);
    const run = [{ index: startIndex, el: first, hadLeadingSpace: false }];
    let lookahead = startIndex + 1;
    while (lookahead < items.length) {
      let peekIdx = lookahead;
      let sawWhitespace = false;
      while (peekIdx < items.length && isWhitespaceHastText(items[peekIdx])) {
        sawWhitespace = true;
        peekIdx += 1;
      }
      if (peekIdx < items.length && predicate(items[peekIdx])) {
        run.push({
          index: peekIdx,
          el: /** @type {HastElement} */ (items[peekIdx]),
          hadLeadingSpace: sawWhitespace,
        });
        lookahead = peekIdx + 1;
      } else {
        break;
      }
    }
    return run;
  }

  /**
   * @param {HastRoot | HastElement} container
   * @returns {void}
   */
  function transformChildren(container) {
    if (!Array.isArray(container.children)) {
      return;
    }

    for (const child of container.children) {
      if (child.type === "element") {
        transformChildren(child);
      }
    }

    /** @type {Array<HastElementContent | import("hast").RootContent>} */
    const nextChildren = [];
    const items = container.children;
    let i = 0;

    while (i < items.length) {
      const current = items[i];
      if (isContingentBlockWhenElement(current)) {
        const run = collectRun(items, i, isContingentBlockWhenElement);
        const partitions = partitionContingentWhenRun(run, metadata, selections);
        for (const group of partitions) {
          const groupId = `when-group-${groupSeq++}`;
          nextChildren.push(
            buildWhenGroupElement(
              group.map((item) => item.el),
              groupId,
              metadata,
              selections
            )
          );
        }
        i = run[run.length - 1].index + 1;
        continue;
      }

      if (isContingentInlineWhenElement(current)) {
        const run = collectRun(items, i, isContingentInlineWhenElement);
        if (run.length < 2) {
          nextChildren.push(current);
          i += 1;
          continue;
        }
        const partitions = partitionContingentWhenRun(run, metadata, selections);
        for (let pIdx = 0; pIdx < partitions.length; pIdx += 1) {
          const group = partitions[pIdx];
          if (pIdx > 0 && group[0].hadLeadingSpace) {
            nextChildren.push({ type: "text", value: " " });
          }
          if (group.length >= 2) {
            const expressions = group.map((item) =>
              String(
                item.el.properties?.dataResidualExpression ||
                  item.el.properties?.dataExpression ||
                  ""
              )
            );
            const groupInfo = analyzeWhenBranchGroup(expressions, metadata, selections);
            if (isAllSimpleSharedAtoms(expressions, groupInfo.sharedDecisionId, metadata)) {
              const groupId = `when-inline-group-${inlineGroupSeq++}`;
              nextChildren.push(
                buildInlineWhenGroupElement(
                  group.map((item) => item.el),
                  groupId,
                  groupInfo,
                  metadata
                )
              );
              continue;
            }
          }
          for (let gIdx = 0; gIdx < group.length; gIdx += 1) {
            if (gIdx > 0 && group[gIdx].hadLeadingSpace) {
              nextChildren.push({ type: "text", value: " " });
            }
            nextChildren.push(group[gIdx].el);
          }
        }
        i = run[run.length - 1].index + 1;
        continue;
      }

      nextChildren.push(current);
      i += 1;
    }

    container.children = /** @type {never} */ (nextChildren);
  }

  transformChildren(hastTree);
  return hastTree;
}

/**
 * Converts an MDO `mdast` root tree to an MDO `hast` root tree using `remark-rehype`.
 * @param {MdastRoot} mdastTree
 * @param {HastRenderOptions} options
 * @returns {HastRoot}
 */
export function mdastToMdoHast(mdastTree, options) {
  if (!mdastTree || mdastTree.type !== "root" || !Array.isArray(mdastTree.children)) {
    throw new TypeError("CRITICAL: mdastToMdoHast requires a valid mdast Root tree.");
  }
  const validated = validateHastRenderOptions(options);
  const validatedMeta = assertMetadata(validated.metadata, "mdastToMdoHast");
  const handlers = createMdoToHastHandlers(validated);

  const bridge = unified().use(remarkRehype, { handlers });
  const hastTree = /** @type {HastRoot} */ (bridge.runSync(mdastTree));
  if (validated.includeInactiveWhen !== true) {
    const selections = buildEffectiveSelections(validatedMeta, validated.resolved);
    groupContingentWhenBlocks(hastTree, validatedMeta, selections);
  }
  if (validated.applyTheme !== false) {
    applyMdoHastTheme(hastTree);
  }
  return hastTree;
}

/**
 * Renders an MDO `mdast` root tree to an HTML string via `remark-rehype` + `rehype-stringify`.
 * @param {MdastRoot} mdastTree
 * @param {HastRenderOptions} options
 * @returns {string}
 */
export function renderMdastToHtml(mdastTree, options) {
  const hastTree = mdastToMdoHast(mdastTree, options);
  const serializer = unified().use(rehypeStringify);
  return String(serializer.stringify(hastTree));
}

export default mdastToMdoHast;
