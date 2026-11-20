/**
 * Zero-dependency Pseudo-Boolean (PB) & SAT constraint compiler, domain-consistent
 * DPLL+PB solver, and Branch-and-Bound optimizer for .mdo and .opt.md.
 * Shared as the single source of truth between Node validation/CLI and the browser explorer.
 */

const LINEAR_NODE_TYPES = new Set([
  "number",
  "linear_add",
  "linear_sub",
  "linear_mul",
  "linear_neg",
]);

const COMPARISON_TOKENS = {
  LTE: "<=",
  LT: "<",
  GTE: ">=",
  GT: ">",
  EQ: "==",
  NEQ: "!=",
};

/**
 * Checks whether a value is a non-null plain object.
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function satIsPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Checks whether an AST node represents a numeric/linear expression rather than a boolean formula.
 * @param {Record<string, unknown>} node
 * @returns {boolean}
 */
export function isLinearOnlyAst(node) {
  return satIsPlainObject(node) && typeof node.type === "string" && LINEAR_NODE_TYPES.has(node.type);
}

/**
 * Checks whether an AST node is purely numeric (contains no decision atoms or boolean subexpressions).
 * @param {Record<string, unknown>} node
 * @returns {boolean}
 */
function isPureNumericAst(node) {
  if (!satIsPlainObject(node)) {
    return false;
  }
  if (node.type === "number") {
    return true;
  }
  if (node.type === "linear_neg") {
    return isPureNumericAst(/** @type {Record<string, unknown>} */ (node.child));
  }
  if (node.type === "linear_add" || node.type === "linear_sub" || node.type === "linear_mul") {
    return (
      isPureNumericAst(/** @type {Record<string, unknown>} */ (node.left)) &&
      isPureNumericAst(/** @type {Record<string, unknown>} */ (node.right))
    );
  }
  return false;
}

/**
 * Evaluates a pure numeric AST subtree into a finite JS number.
 * @param {Record<string, unknown>} node
 * @returns {number}
 */
function evalPureNumericAst(node) {
  if (node.type === "number") {
    return Number(node.value);
  }
  if (node.type === "linear_neg") {
    return -evalPureNumericAst(/** @type {Record<string, unknown>} */ (node.child));
  }
  const l = evalPureNumericAst(/** @type {Record<string, unknown>} */ (node.left));
  const r = evalPureNumericAst(/** @type {Record<string, unknown>} */ (node.right));
  if (node.type === "linear_add") return l + r;
  if (node.type === "linear_sub") return l - r;
  if (node.type === "linear_mul") return l * r;
  throw new Error(`CRITICAL: Unexpected numeric AST node type '${String(node.type)}'.`);
}

/**
 * Tokenizes a boolean or Pseudo-Boolean constraint expression
 * (e.g., "(lang == cpp) => 2 * (state_store == rocksdb) + (packaging == oci) >= 2").
 * @param {string} expr
 * @returns {Array<{ type: string, value: string }>}
 */
export function tokenizeConstraintExpr(expr) {
  if (typeof expr !== "string" || !expr.trim()) {
    throw new TypeError("CRITICAL: Constraint expression must be a non-empty string.");
  }
  /** @type {Array<{ type: string, value: string }>} */
  const tokens = [];
  let i = 0;

  while (i < expr.length) {
    const ch = expr[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (expr.startsWith("<=>", i)) {
      tokens.push({ type: "IFF", value: "<=>" });
      i += 3;
      continue;
    }
    if (expr.startsWith("=>", i)) {
      tokens.push({ type: "IMPLIES", value: "=>" });
      i += 2;
      continue;
    }
    if (expr.startsWith("<=", i)) {
      tokens.push({ type: "LTE", value: "<=" });
      i += 2;
      continue;
    }
    if (expr.startsWith(">=", i)) {
      tokens.push({ type: "GTE", value: ">=" });
      i += 2;
      continue;
    }
    if (expr.startsWith("&&", i)) {
      tokens.push({ type: "AND", value: "&&" });
      i += 2;
      continue;
    }
    if (expr.startsWith("||", i)) {
      tokens.push({ type: "OR", value: "||" });
      i += 2;
      continue;
    }
    if (expr.startsWith("==", i)) {
      tokens.push({ type: "EQ", value: "==" });
      i += 2;
      continue;
    }
    if (expr.startsWith("!=", i)) {
      tokens.push({ type: "NEQ", value: "!=" });
      i += 2;
      continue;
    }
    if (ch === "<") {
      tokens.push({ type: "LT", value: "<" });
      i += 1;
      continue;
    }
    if (ch === ">") {
      tokens.push({ type: "GT", value: ">" });
      i += 1;
      continue;
    }
    if (ch === "!") {
      tokens.push({ type: "NOT", value: "!" });
      i += 1;
      continue;
    }
    if (ch === "+") {
      tokens.push({ type: "PLUS", value: "+" });
      i += 1;
      continue;
    }
    if (ch === "-") {
      tokens.push({ type: "MINUS", value: "-" });
      i += 1;
      continue;
    }
    if (ch === "*") {
      tokens.push({ type: "STAR", value: "*" });
      i += 1;
      continue;
    }
    if (ch === "(") {
      tokens.push({ type: "LPAREN", value: "(" });
      i += 1;
      continue;
    }
    if (ch === ")") {
      tokens.push({ type: "RPAREN", value: ")" });
      i += 1;
      continue;
    }
    if (ch === ".") {
      tokens.push({ type: "DOT", value: "." });
      i += 1;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let end = i + 1;
      while (end < expr.length && /[0-9]/.test(expr[end])) {
        end += 1;
      }
      if (end < expr.length && expr[end] === ".") {
        end += 1;
        if (end >= expr.length || !/[0-9]/.test(expr[end])) {
          throw new Error(
            `CRITICAL: Invalid number literal in constraint expression '${expr}' at position ${i}.`
          );
        }
        while (end < expr.length && /[0-9]/.test(expr[end])) {
          end += 1;
        }
      }
      if (end < expr.length && (expr[end] === "." || /[a-zA-Z_]/.test(expr[end]))) {
        throw new Error(
          `CRITICAL: Invalid number literal in constraint expression '${expr}' at position ${i}.`
        );
      }
      tokens.push({ type: "NUMBER", value: expr.slice(i, end) });
      i = end;
      continue;
    }
    if (/[a-zA-Z_]/.test(ch)) {
      let end = i + 1;
      while (end < expr.length && /[a-zA-Z0-9_]/.test(expr[end])) {
        end += 1;
      }
      tokens.push({ type: "IDENT", value: expr.slice(i, end) });
      i = end;
      continue;
    }
    throw new Error(
      `CRITICAL: Unexpected character '${ch}' in constraint expression '${expr}' at position ${i}.`
    );
  }

  return tokens;
}

/**
 * Expands `<decisionId>.<attrName>` into a weighted linear AST over `<decisionId>`'s options,
 * requiring every option on `<decisionId>` to define `attributes[attrName]` as a finite number.
 * @param {string} decisionId
 * @param {string} attrName
 * @param {Record<string, { options: Record<string, unknown> }>} decisions
 * @param {string} expr
 * @returns {Record<string, unknown>}
 */
function buildDecisionAttributeAst(decisionId, attrName, decisions, expr) {
  const decisionDef = decisions[decisionId];
  if (!satIsPlainObject(decisionDef) || !satIsPlainObject(decisionDef.options)) {
    throw new Error(
      `CRITICAL: Constraint '${expr}' references unknown decision '${decisionId}'.`
    );
  }
  const optionEntries = Object.entries(decisionDef.options);
  if (optionEntries.length === 0) {
    throw new Error(
      `CRITICAL: Decision '${decisionId}' has no options in constraint '${expr}'.`
    );
  }

  /** @type {Array<Record<string, unknown>>} */
  const terms = [];
  for (const [optionId, optDef] of optionEntries) {
    const attrs =
      satIsPlainObject(optDef) && satIsPlainObject(optDef.attributes)
        ? optDef.attributes
        : null;
    if (!attrs || !Object.prototype.hasOwnProperty.call(attrs, attrName)) {
      throw new Error(
        `CRITICAL: Constraint '${expr}' references attribute '${decisionId}.${attrName}', which is missing on option '${decisionId}.${optionId}'.`
      );
    }
    const val = attrs[attrName];
    if (typeof val !== "number" || !Number.isFinite(val)) {
      throw new TypeError(
        `CRITICAL: Constraint '${expr}' requires numeric attribute '${decisionId}.${attrName}', but option '${decisionId}.${optionId}' has ${typeof val} value.`
      );
    }
    terms.push({
      type: "linear_mul",
      left: { type: "number", value: val, raw: String(val) },
      right: { type: "atom", decisionId, optionId },
    });
  }

  let acc = terms[0];
  for (let idx = 1; idx < terms.length; idx += 1) {
    acc = { type: "linear_add", left: acc, right: terms[idx] };
  }
  return {
    ...acc,
    attrMeta: { kind: "attr_ref", decisionId, attribute: attrName },
  };
}

/**
 * Expands `sum(<attrName>)` into a weighted linear AST across all decisions that define `<attrName>`.
 * Every decision defining `<attrName>` on any option must define it as a finite number on all its options,
 * and at least one decision in `decisions` must define `<attrName>`.
 * @param {string} attrName
 * @param {Record<string, { options: Record<string, unknown> }>} decisions
 * @param {string} expr
 * @returns {Record<string, unknown>}
 */
function buildAttributeSumAst(attrName, decisions, expr) {
  /** @type {Array<Record<string, unknown>>} */
  const decisionNodes = [];
  for (const [decisionId, decisionDef] of Object.entries(decisions)) {
    if (!satIsPlainObject(decisionDef) || !satIsPlainObject(decisionDef.options)) {
      continue;
    }
    const anyDefinesAttr = Object.values(decisionDef.options).some(
      (optDef) =>
        satIsPlainObject(optDef) &&
        satIsPlainObject(optDef.attributes) &&
        Object.prototype.hasOwnProperty.call(optDef.attributes, attrName)
    );
    if (!anyDefinesAttr) {
      continue;
    }
    decisionNodes.push(buildDecisionAttributeAst(decisionId, attrName, decisions, expr));
  }

  if (decisionNodes.length === 0) {
    throw new Error(
      `CRITICAL: Constraint '${expr}' calls 'sum(${attrName})', but no decision defines attribute '${attrName}'.`
    );
  }

  let acc = decisionNodes[0];
  for (let idx = 1; idx < decisionNodes.length; idx += 1) {
    acc = { type: "linear_add", left: acc, right: decisionNodes[idx] };
  }
  return {
    ...acc,
    attrMeta: { kind: "attr_sum", attribute: attrName },
  };
}

/**
 * Internal recursive-descent parser supporting both boolean formulas and linear/PB expressions.
 * @param {string} expr
 * @param {Record<string, { options: Record<string, unknown> }>} decisions
 * @param {{ requireBoolean: boolean }} mode
 * @returns {Record<string, unknown>}
 */
function parseExprInternal(expr, decisions, mode) {
  if (!satIsPlainObject(decisions)) {
    throw new TypeError("CRITICAL: decisions must be a plain object.");
  }
  const tokens = tokenizeConstraintExpr(expr);
  let pos = 0;

  const peek = () => tokens[pos] || null;
  const consume = () => {
    const tok = tokens[pos];
    pos += 1;
    return tok;
  };

  /**
   * @param {Record<string, unknown>} node
   * @returns {void}
   */
  function assertBooleanNode(node) {
    if (isLinearOnlyAst(node)) {
      throw new Error(
        `CRITICAL: Linear expression in constraint '${expr}' must be compared with '<=', '<', '>=', '>', '==', or '!='.`
      );
    }
  }

  /** @returns {Record<string, unknown>} */
  function parseIff() {
    let left = parseImplies();
    while (peek() && peek().type === "IFF") {
      assertBooleanNode(left);
      consume();
      const right = parseImplies();
      assertBooleanNode(right);
      left = { type: "iff", left, right };
    }
    return left;
  }

  /** @returns {Record<string, unknown>} */
  function parseImplies() {
    const left = parseOr();
    if (peek() && peek().type === "IMPLIES") {
      assertBooleanNode(left);
      consume();
      const right = parseImplies();
      assertBooleanNode(right);
      return { type: "implies", left, right };
    }
    return left;
  }

  /** @returns {Record<string, unknown>} */
  function parseOr() {
    let left = parseAnd();
    while (peek() && peek().type === "OR") {
      assertBooleanNode(left);
      consume();
      const right = parseAnd();
      assertBooleanNode(right);
      left = { type: "or", left, right };
    }
    return left;
  }

  /** @returns {Record<string, unknown>} */
  function parseAnd() {
    let left = parseComparison();
    while (peek() && peek().type === "AND") {
      assertBooleanNode(left);
      consume();
      const right = parseComparison();
      assertBooleanNode(right);
      left = { type: "and", left, right };
    }
    return left;
  }

  /** @returns {Record<string, unknown>} */
  function parseComparison() {
    const left = parseSum();
    const opTok = peek();
    if (opTok && Object.prototype.hasOwnProperty.call(COMPARISON_TOKENS, opTok.type)) {
      consume();
      const operator = COMPARISON_TOKENS[/** @type {keyof typeof COMPARISON_TOKENS} */ (opTok.type)];
      const right = parseSum();
      const trailingCmp = peek();
      if (trailingCmp && Object.prototype.hasOwnProperty.call(COMPARISON_TOKENS, trailingCmp.type)) {
        throw new Error(
          `CRITICAL: Chained comparisons are not supported in constraint '${expr}'; combine comparisons with '&&'.`
        );
      }
      if (
        (operator === "==" || operator === "!=") &&
        !isLinearOnlyAst(left) &&
        !isLinearOnlyAst(right)
      ) {
        throw new Error(
          `CRITICAL: Boolean formulas cannot be compared with '${operator}' in constraint '${expr}'; use '<=>' for equivalence.`
        );
      }
      return { type: "pb", operator, left, right };
    }
    return left;
  }

  /** @returns {Record<string, unknown>} */
  function parseSum() {
    let left = parseProduct();
    while (peek() && (peek().type === "PLUS" || peek().type === "MINUS")) {
      const opTok = consume();
      const right = parseProduct();
      left = {
        type: opTok.type === "PLUS" ? "linear_add" : "linear_sub",
        left,
        right,
      };
    }
    return left;
  }

  /** @returns {Record<string, unknown>} */
  function parseProduct() {
    let left = parseUnary();
    while (peek() && peek().type === "STAR") {
      consume();
      const right = parseUnary();
      if (!isPureNumericAst(left) && !isPureNumericAst(right)) {
        throw new Error(
          `CRITICAL: Non-linear multiplication is not supported in constraint '${expr}' (use '&&' for conjunctions).`
        );
      }
      left = { type: "linear_mul", left, right };
    }
    return left;
  }

  /** @returns {Record<string, unknown>} */
  function parseUnary() {
    const tok = peek();
    if (tok && tok.type === "NOT") {
      consume();
      const child = parseUnary();
      assertBooleanNode(child);
      return { type: "not", child };
    }
    if (tok && tok.type === "MINUS") {
      consume();
      const child = parseUnary();
      if (child.type === "number") {
        const val = -Number(child.value);
        const raw = String(child.raw || "").startsWith("-")
          ? String(child.raw).slice(1)
          : `-${String(child.raw)}`;
        return { type: "number", value: val, raw };
      }
      return { type: "linear_neg", child };
    }
    if (tok && tok.type === "PLUS") {
      consume();
      const child = parseUnary();
      return isLinearOnlyAst(child)
        ? child
        : { type: "linear_mul", left: { type: "number", value: 1, raw: "1" }, right: child };
    }
    return parsePrimary();
  }

  /** @returns {Record<string, unknown>} */
  function parsePrimary() {
    const tok = peek();
    if (!tok) {
      throw new Error(`CRITICAL: Unexpected end of constraint expression '${expr}'.`);
    }
    if (tok.type === "LPAREN") {
      consume();
      const inner = parseIff();
      const closing = peek();
      if (!closing || closing.type !== "RPAREN") {
        throw new Error(`CRITICAL: Missing closing ')' in constraint expression '${expr}'.`);
      }
      consume();
      return inner;
    }
    if (tok.type === "NUMBER") {
      const numTok = consume();
      const val = Number(numTok.value);
      if (!Number.isFinite(val)) {
        throw new Error(
          `CRITICAL: Invalid numeric literal '${numTok.value}' in constraint expression '${expr}'.`
        );
      }
      return { type: "number", value: val, raw: numTok.value };
    }
    if (tok.type === "IDENT") {
      const decTok = consume();
      const opTok = peek();
      if (decTok.value === "sum" && opTok && opTok.type === "LPAREN") {
        consume();
        const attrTok = peek();
        if (!attrTok || attrTok.type !== "IDENT") {
          throw new Error(
            `CRITICAL: Expected attribute identifier inside 'sum(...)' in constraint '${expr}'.`
          );
        }
        consume();
        const closingTok = peek();
        if (!closingTok || closingTok.type !== "RPAREN") {
          throw new Error(
            `CRITICAL: Expected closing ')' after 'sum(${attrTok.value}' in constraint '${expr}'.`
          );
        }
        consume();
        return buildAttributeSumAst(attrTok.value, decisions, expr);
      }
      if (opTok && opTok.type === "DOT") {
        consume();
        const attrTok = peek();
        if (!attrTok || attrTok.type !== "IDENT") {
          throw new Error(
            `CRITICAL: Expected attribute identifier after '${decTok.value}.' in constraint '${expr}'.`
          );
        }
        consume();
        if (peek() && peek().type === "DOT") {
          throw new Error(
            `CRITICAL: Unexpected chained '.' after '${decTok.value}.${attrTok.value}' in constraint '${expr}'.`
          );
        }
        return buildDecisionAttributeAst(decTok.value, attrTok.value, decisions, expr);
      }
      if (!opTok || (opTok.type !== "EQ" && opTok.type !== "NEQ")) {
        throw new Error(
          `CRITICAL: Expected '==' or '!=' after decision '${decTok.value}' in constraint '${expr}'.`
        );
      }
      consume();
      const optTok = peek();
      if (!optTok || optTok.type !== "IDENT") {
        throw new Error(
          `CRITICAL: Expected option identifier after '${decTok.value} ${opTok.value}' in constraint '${expr}'.`
        );
      }
      consume();

      const decisionDef = decisions[decTok.value];
      if (!decisionDef) {
        throw new Error(
          `CRITICAL: Constraint '${expr}' references unknown decision '${decTok.value}'.`
        );
      }
      if (!Object.prototype.hasOwnProperty.call(decisionDef.options, optTok.value)) {
        throw new Error(
          `CRITICAL: Constraint '${expr}' references unknown option '${optTok.value}' on decision '${decTok.value}'.`
        );
      }

      const atom = { type: "atom", decisionId: decTok.value, optionId: optTok.value };
      return opTok.type === "NEQ" ? { type: "not", child: atom } : atom;
    }
    throw new Error(
      `CRITICAL: Unexpected token '${tok.value}' in constraint expression '${expr}'.`
    );
  }

  const ast = parseIff();
  if (pos < tokens.length) {
    throw new Error(
      `CRITICAL: Unexpected trailing token '${tokens[pos].value}' in constraint expression '${expr}'.`
    );
  }
  if (mode.requireBoolean) {
    assertBooleanNode(ast);
  } else if (
    ast.type === "pb" ||
    ast.type === "and" ||
    ast.type === "or" ||
    ast.type === "implies" ||
    ast.type === "iff"
  ) {
    throw new Error(
      `CRITICAL: Objective expression '${expr}' must be a weighted linear sum (not a boolean comparison).`
    );
  }
  return ast;
}

/**
 * Parses a boolean or Pseudo-Boolean constraint expression into an AST and validates references.
 * @param {string} expr
 * @param {Record<string, { options: Record<string, unknown> }>} decisions
 * @returns {Record<string, unknown>}
 */
export function parseConstraintExpr(expr, decisions) {
  return parseExprInternal(expr, decisions, { requireBoolean: true });
}

/**
 * Parses a weighted linear objective expression (e.g. "10 * (lang == cpp) + 5 * (state_store == rocksdb)")
 * and returns its AST and normalized linear representation.
 * @param {string} expr
 * @param {Record<string, { options: Record<string, unknown> }>} decisions
 * @returns {{ ast: Record<string, unknown>, linear: { constant: number, terms: Array<{ coeff: number, expr: Record<string, unknown> }> } }}
 */
export function parseLinearExpr(expr, decisions) {
  const ast = parseExprInternal(expr, decisions, { requireBoolean: false });
  const linear = normalizeLinearAst(ast);
  return { ast, linear };
}

/**
 * Collects unique decision IDs referenced anywhere inside a parsed boolean or PB AST.
 * @param {Record<string, unknown>} astNode
 * @returns {string[]}
 */
export function collectConstraintDecisionIds(astNode) {
  if (!satIsPlainObject(astNode)) {
    return [];
  }
  /** @type {Set<string>} */
  const ids = new Set();

  /**
   * @param {Record<string, unknown>} node
   * @returns {void}
   */
  function visit(node) {
    if (!satIsPlainObject(node)) {
      return;
    }
    if (node.type === "atom" && typeof node.decisionId === "string") {
      ids.add(node.decisionId);
      return;
    }
    if ((node.type === "not" || node.type === "linear_neg") && satIsPlainObject(node.child)) {
      visit(node.child);
      return;
    }
    if (satIsPlainObject(node.left)) {
      visit(node.left);
    }
    if (satIsPlainObject(node.right)) {
      visit(node.right);
    }
  }

  visit(astNode);
  return Array.from(ids);
}

/**
 * Formats a parsed boolean or PB AST into human-readable prose using decision and option labels.
 * @param {Record<string, unknown>} ast
 * @param {Record<string, { label?: string, options: Record<string, { label?: string }> }>} decisions
 * @returns {string}
 */
export function formatConstraintAst(ast, decisions) {
  if (!satIsPlainObject(ast)) {
    throw new TypeError("CRITICAL: ast must be a plain object in formatConstraintAst.");
  }
  if (!satIsPlainObject(decisions)) {
    throw new TypeError("CRITICAL: decisions must be a plain object in formatConstraintAst.");
  }

  /** @type {Record<string, string>} */
  const pbOpWords = {
    "<=": "≤",
    "<": "<",
    ">=": "≥",
    ">": ">",
    "==": "=",
    "!=": "≠",
  };

  /**
   * @param {Record<string, unknown>} node
   * @param {string | null} parentType
   * @returns {string}
   */
  function fmt(node, parentType) {
    if (satIsPlainObject(node.attrMeta)) {
      if (node.attrMeta.kind === "attr_ref") {
        const decId = String(node.attrMeta.decisionId);
        const attr = String(node.attrMeta.attribute);
        const d = decisions[decId];
        const dLabel = d && typeof d.label === "string" && d.label.trim() ? d.label.trim() : decId;
        return `${dLabel}.${attr}`;
      }
      if (node.attrMeta.kind === "attr_sum") {
        return `sum(${String(node.attrMeta.attribute)})`;
      }
    }
    if (node.type === "number") {
      return String(node.value);
    }
    if (node.type === "atom") {
      const decId = /** @type {string} */ (node.decisionId);
      const optId = /** @type {string} */ (node.optionId);
      const d = decisions[decId];
      const o = d && d.options ? d.options[optId] : null;
      const dLabel = d && typeof d.label === "string" && d.label.trim() ? d.label.trim() : decId;
      const oLabel = o && typeof o.label === "string" && o.label.trim() ? o.label.trim() : optId;
      return `${dLabel} = ${oLabel}`;
    }
    if (node.type === "not") {
      const child = /** @type {Record<string, unknown>} */ (node.child);
      if (child.type === "atom") {
        const decId = /** @type {string} */ (child.decisionId);
        const optId = /** @type {string} */ (child.optionId);
        const d = decisions[decId];
        const o = d && d.options ? d.options[optId] : null;
        const dLabel = d && typeof d.label === "string" && d.label.trim() ? d.label.trim() : decId;
        const oLabel = o && typeof o.label === "string" && o.label.trim() ? o.label.trim() : optId;
        return `${dLabel} ≠ ${oLabel}`;
      }
      return `not (${fmt(child, "not")})`;
    }
    if (node.type === "linear_neg") {
      const child = /** @type {Record<string, unknown>} */ (node.child);
      const needsParens =
        child.type !== "number" &&
        !satIsPlainObject(child.attrMeta) &&
        child.type !== "linear_mul";
      const inner = fmt(child, "linear_neg");
      return needsParens ? `-(${inner})` : `-${inner}`;
    }
    if (node.type === "linear_mul") {
      const left = /** @type {Record<string, unknown>} */ (node.left);
      const right = /** @type {Record<string, unknown>} */ (node.right);
      const lAtomic = left.type === "number" || satIsPlainObject(left.attrMeta);
      const rAtomic = right.type === "number" || satIsPlainObject(right.attrMeta);
      const lStr = lAtomic ? fmt(left, "linear_mul") : `(${fmt(left, "linear_mul")})`;
      const rStr = rAtomic ? fmt(right, "linear_mul") : `(${fmt(right, "linear_mul")})`;
      return `${lStr} × ${rStr}`;
    }
    if (node.type === "linear_add") {
      const left = fmt(/** @type {Record<string, unknown>} */ (node.left), "linear_add");
      const right = fmt(/** @type {Record<string, unknown>} */ (node.right), "linear_add");
      return `${left} + ${right}`;
    }
    if (node.type === "linear_sub") {
      const left = fmt(/** @type {Record<string, unknown>} */ (node.left), "linear_sub");
      const rNode = /** @type {Record<string, unknown>} */ (node.right);
      const rightStr = fmt(rNode, "linear_sub");
      const needRParens =
        !satIsPlainObject(rNode.attrMeta) &&
        (rNode.type === "linear_add" || rNode.type === "linear_sub");
      return `${left} - ${needRParens ? `(${rightStr})` : rightStr}`;
    }
    if (node.type === "pb") {
      const left = fmt(/** @type {Record<string, unknown>} */ (node.left), "pb");
      const right = fmt(/** @type {Record<string, unknown>} */ (node.right), "pb");
      const opSym = pbOpWords[String(node.operator)] || String(node.operator);
      const text = `${left} ${opSym} ${right}`;
      return parentType !== null && parentType !== "pb" ? `(${text})` : text;
    }

    /** @type {Record<string, string>} */
    const opWords = {
      and: "and",
      or: "or",
      implies: "implies",
      iff: "if and only if",
    };
    const nodeType = /** @type {string} */ (node.type);
    const word = opWords[nodeType];
    const left = fmt(/** @type {Record<string, unknown>} */ (node.left), nodeType);
    const right = fmt(/** @type {Record<string, unknown>} */ (node.right), nodeType);
    const text = `${left} ${word} ${right}`;
    return parentType !== null && parentType !== nodeType ? `(${text})` : text;
  }

  return fmt(ast, null);
}

/**
 * Formats a boolean or PB constraint expression into human-readable prose using decision and option labels.
 * @param {string} expr
 * @param {Record<string, { label?: string, options: Record<string, { label?: string }> }>} decisions
 * @returns {string}
 */
export function formatConstraintExpr(expr, decisions) {
  if (!satIsPlainObject(decisions)) {
    throw new TypeError("CRITICAL: decisions must be a plain object in formatConstraintExpr.");
  }
  const ast = parseConstraintExpr(expr, decisions);
  return formatConstraintAst(ast, decisions);
}

/**
 * Checks whether an AST contains any Pseudo-Boolean comparison (`pb`) node.
 * @param {Record<string, unknown>} node
 * @returns {boolean}
 */
export function astContainsPb(node) {
  if (!satIsPlainObject(node)) {
    return false;
  }
  if (node.type === "pb") {
    return true;
  }
  if (node.type === "not" || node.type === "linear_neg") {
    return astContainsPb(/** @type {Record<string, unknown>} */ (node.child));
  }
  return (
    (satIsPlainObject(node.left) && astContainsPb(node.left)) ||
    (satIsPlainObject(node.right) && astContainsPb(node.right))
  );
}

/**
 * Counts decimal places of a finite JS number (handles scientific notation).
 * @param {number} n
 * @returns {number}
 */
function countDecimalPlaces(n) {
  if (!Number.isFinite(n) || Number.isInteger(n)) {
    return 0;
  }
  const s = String(n).toLowerCase();
  const eIdx = s.indexOf("e");
  if (eIdx !== -1) {
    const mantissa = s.slice(0, eIdx);
    const exp = Number(s.slice(eIdx + 1));
    const dotIdx = mantissa.indexOf(".");
    const fracLen = dotIdx === -1 ? 0 : mantissa.length - dotIdx - 1;
    return Math.max(0, fracLen - exp);
  }
  const dotIdx = s.indexOf(".");
  return dotIdx === -1 ? 0 : s.length - dotIdx - 1;
}

/**
 * Scales a list of finite numbers into exact safe integers via a shared power-of-10 factor.
 * @param {number[]} values
 * @returns {{ scale: number, scaled: number[] }}
 */
function scaleToExactIntegers(values) {
  let maxDecimals = 0;
  for (const v of values) {
    if (!Number.isFinite(v)) {
      throw new Error("CRITICAL: Pseudo-Boolean coefficient must be a finite number.");
    }
    const dec = countDecimalPlaces(v);
    if (dec > maxDecimals) {
      maxDecimals = dec;
    }
  }
  if (maxDecimals > 12) {
    throw new Error(
      "CRITICAL: Pseudo-Boolean decimal precision exceeds 12 decimal places."
    );
  }
  const scale = 10 ** maxDecimals;
  const scaled = values.map((v) => {
    const intVal = Math.round(v * scale);
    if (!Number.isSafeInteger(intVal) || Math.abs(intVal / scale - v) > 1e-9) {
      throw new Error(
        `CRITICAL: Pseudo-Boolean value '${v}' exceeds safe integer arithmetic precision.`
      );
    }
    return intVal;
  });
  return { scale, scaled };
}

/**
 * Flattens a linear AST subtree into `{ constant, terms }` combining like simple-literal terms.
 * @param {Record<string, unknown>} node
 * @returns {{ constant: number, terms: Array<{ coeff: number, expr: Record<string, unknown> }> }}
 */
export function normalizeLinearAst(node) {
  /**
   * @param {Record<string, unknown>} cur
   * @returns {{ constant: number, terms: Array<{ coeff: number, expr: Record<string, unknown> }> }}
   */
  function expand(cur) {
    if (cur.type === "number") {
      return { constant: Number(cur.value), terms: [] };
    }
    if (cur.type === "linear_neg") {
      const inner = expand(/** @type {Record<string, unknown>} */ (cur.child));
      return {
        constant: -inner.constant,
        terms: inner.terms.map((t) => ({ coeff: -t.coeff, expr: t.expr })),
      };
    }
    if (cur.type === "linear_add" || cur.type === "linear_sub") {
      const sign = cur.type === "linear_add" ? 1 : -1;
      const l = expand(/** @type {Record<string, unknown>} */ (cur.left));
      const r = expand(/** @type {Record<string, unknown>} */ (cur.right));
      return {
        constant: l.constant + sign * r.constant,
        terms: [
          ...l.terms,
          ...r.terms.map((t) => ({ coeff: sign * t.coeff, expr: t.expr })),
        ],
      };
    }
    if (cur.type === "linear_mul") {
      const lNode = /** @type {Record<string, unknown>} */ (cur.left);
      const rNode = /** @type {Record<string, unknown>} */ (cur.right);
      if (isPureNumericAst(lNode)) {
        const factor = evalPureNumericAst(lNode);
        const r = expand(rNode);
        return {
          constant: factor * r.constant,
          terms: r.terms.map((t) => ({ coeff: factor * t.coeff, expr: t.expr })),
        };
      }
      if (isPureNumericAst(rNode)) {
        const factor = evalPureNumericAst(rNode);
        const l = expand(lNode);
        return {
          constant: factor * l.constant,
          terms: l.terms.map((t) => ({ coeff: factor * t.coeff, expr: t.expr })),
        };
      }
      throw new Error("CRITICAL: Non-linear multiplication encountered during normalization.");
    }
    return { constant: 0, terms: [{ coeff: 1, expr: cur }] };
  }

  const raw = expand(node);
  /** @type {Map<string, { coeff: number, expr: Record<string, unknown> }>} */
  const simpleMap = new Map();
  /** @type {Array<{ coeff: number, expr: Record<string, unknown> }>} */
  const complexTerms = [];

  for (const term of raw.terms) {
    if (term.coeff === 0) continue;
    const e = term.expr;
    if (e.type === "atom") {
      const key = `pos:${String(e.decisionId)}:${String(e.optionId)}`;
      const prev = simpleMap.get(key);
      if (prev) {
        prev.coeff += term.coeff;
      } else {
        simpleMap.set(key, { coeff: term.coeff, expr: e });
      }
    } else if (
      e.type === "not" &&
      satIsPlainObject(e.child) &&
      e.child.type === "atom"
    ) {
      const key = `neg:${String(e.child.decisionId)}:${String(e.child.optionId)}`;
      const prev = simpleMap.get(key);
      if (prev) {
        prev.coeff += term.coeff;
      } else {
        simpleMap.set(key, { coeff: term.coeff, expr: e });
      }
    } else {
      complexTerms.push({ coeff: term.coeff, expr: e });
    }
  }

  const mergedTerms = [
    ...Array.from(simpleMap.values()).filter((t) => t.coeff !== 0),
    ...complexTerms.filter((t) => t.coeff !== 0),
  ];

  return { constant: raw.constant, terms: mergedTerms };
}

/**
 * Converts a pure boolean AST (supporting `atom`, `aux`, `not`, `and`, `or`, `implies`, `iff`)
 * into CNF clauses. Throws if a `pb` node is passed directly (use `compileAstConstraints` instead).
 * @param {Record<string, unknown>} ast
 * @returns {Array<Array<{ decisionId?: string, optionId?: string, auxVar?: string, negated: boolean }>>}
 */
export function astToCnfClauses(ast) {
  if (!satIsPlainObject(ast)) {
    throw new TypeError("CRITICAL: astToCnfClauses requires a parsed AST object.");
  }

  /**
   * @param {Record<string, unknown>} node
   * @returns {Record<string, unknown>}
   */
  function eliminateOps(node) {
    if (node.type === "pb") {
      throw new Error(
        "CRITICAL: Pseudo-Boolean expressions cannot be converted to pure CNF clauses; use compileAstConstraints()."
      );
    }
    if (node.type === "atom" || node.type === "aux") {
      return node;
    }
    if (node.type === "not") {
      return { type: "not", child: eliminateOps(/** @type {Record<string, unknown>} */ (node.child)) };
    }
    const left = eliminateOps(/** @type {Record<string, unknown>} */ (node.left));
    const right = eliminateOps(/** @type {Record<string, unknown>} */ (node.right));
    if (node.type === "implies") {
      return { type: "or", left: { type: "not", child: left }, right };
    }
    if (node.type === "iff") {
      return {
        type: "and",
        left: { type: "or", left: { type: "not", child: left }, right },
        right: { type: "or", left: { type: "not", child: right }, right: left },
      };
    }
    return { type: node.type, left, right };
  }

  /**
   * @param {Record<string, unknown>} node
   * @param {boolean} invert
   * @returns {Record<string, unknown>}
   */
  function toNnf(node, invert) {
    if (node.type === "atom") {
      return {
        type: "lit",
        decisionId: /** @type {string} */ (node.decisionId),
        optionId: /** @type {string} */ (node.optionId),
        negated: invert,
      };
    }
    if (node.type === "aux") {
      return {
        type: "lit",
        auxVar: /** @type {string} */ (node.auxVar),
        negated: invert,
      };
    }
    if (node.type === "not") {
      return toNnf(/** @type {Record<string, unknown>} */ (node.child), !invert);
    }
    if (node.type === "and") {
      return {
        type: invert ? "or" : "and",
        left: toNnf(/** @type {Record<string, unknown>} */ (node.left), invert),
        right: toNnf(/** @type {Record<string, unknown>} */ (node.right), invert),
      };
    }
    if (node.type === "or") {
      return {
        type: invert ? "and" : "or",
        left: toNnf(/** @type {Record<string, unknown>} */ (node.left), invert),
        right: toNnf(/** @type {Record<string, unknown>} */ (node.right), invert),
      };
    }
    throw new Error(`CRITICAL: Unexpected AST node type '${String(node.type)}'.`);
  }

  /**
   * @param {Record<string, unknown>} node
   * @returns {Array<Array<{ decisionId?: string, optionId?: string, auxVar?: string, negated: boolean }>>}
   */
  function distribute(node) {
    if (node.type === "lit") {
      return [[/** @type {{ decisionId?: string, optionId?: string, auxVar?: string, negated: boolean }} */ (node)]];
    }
    if (node.type === "and") {
      return [
        ...distribute(/** @type {Record<string, unknown>} */ (node.left)),
        ...distribute(/** @type {Record<string, unknown>} */ (node.right)),
      ];
    }
    if (node.type === "or") {
      const leftCnf = distribute(/** @type {Record<string, unknown>} */ (node.left));
      const rightCnf = distribute(/** @type {Record<string, unknown>} */ (node.right));
      /** @type {Array<Array<{ decisionId?: string, optionId?: string, auxVar?: string, negated: boolean }>>} */
      const combined = [];
      for (const lc of leftCnf) {
        for (const rc of rightCnf) {
          combined.push([...lc, ...rc]);
        }
      }
      return combined;
    }
    throw new Error(`CRITICAL: Unexpected NNF node type '${String(node.type)}'.`);
  }

  const nnf = toNnf(eliminateOps(ast), false);
  const rawClauses = distribute(nnf);

  // Deduplicate literals and drop tautologies (X || !X)
  /** @type {Array<Array<{ decisionId?: string, optionId?: string, auxVar?: string, negated: boolean }>>} */
  const cleanClauses = [];
  for (const clause of rawClauses) {
    /** @type {Map<string, { decisionId?: string, optionId?: string, auxVar?: string, negated: boolean }>} */
    const seen = new Map();
    let isTautology = false;
    for (const lit of clause) {
      const key = lit.auxVar
        ? `aux:${lit.auxVar}`
        : `${String(lit.decisionId)}:${String(lit.optionId)}`;
      const prev = seen.get(key);
      if (prev) {
        if (prev.negated !== lit.negated) {
          isTautology = true;
          break;
        }
      } else {
        seen.set(
          key,
          lit.auxVar
            ? { auxVar: lit.auxVar, negated: lit.negated }
            : {
                decisionId: /** @type {string} */ (lit.decisionId),
                optionId: /** @type {string} */ (lit.optionId),
                negated: lit.negated,
              }
        );
      }
    }
    if (!isTautology) {
      cleanClauses.push(Array.from(seen.values()));
    }
  }
  return cleanClauses;
}

/**
 * Builds a canonical `pb_le` structure (`constant + sum(terms) <= 0`) from scaled integer coefficients.
 * @param {number} constant
 * @param {Array<{ coeff: number, decisionId?: string, optionId?: string, auxVar?: string, negated: boolean }>} terms
 * @returns {{ kind: "pb_le", constant: number, terms: Array<{ coeff: number, decisionId?: string, optionId?: string, auxVar?: string, negated: boolean }>, decisionGroups: Array<{ decisionId: string, terms: Array<{ coeff: number, optionId: string, negated: boolean }> }>, auxTerms: Array<{ coeff: number, auxVar: string, negated: boolean }> }}
 */
function buildCompiledPbLe(constant, terms) {
  /** @type {Map<string, Array<{ coeff: number, optionId: string, negated: boolean }>>} */
  const groupMap = new Map();
  /** @type {Array<{ coeff: number, auxVar: string, negated: boolean }>} */
  const auxTerms = [];

  for (const t of terms) {
    if (t.coeff === 0) continue;
    if (t.auxVar) {
      auxTerms.push({ coeff: t.coeff, auxVar: t.auxVar, negated: t.negated });
    } else if (t.decisionId && t.optionId) {
      let arr = groupMap.get(t.decisionId);
      if (!arr) {
        arr = [];
        groupMap.set(t.decisionId, arr);
      }
      arr.push({ coeff: t.coeff, optionId: t.optionId, negated: t.negated });
    }
  }

  const decisionGroups = Array.from(groupMap.entries()).map(([decisionId, grpTerms]) => ({
    decisionId,
    terms: grpTerms,
  }));

  return {
    kind: "pb_le",
    constant,
    terms: terms.filter((t) => t.coeff !== 0),
    decisionGroups,
    auxTerms,
  };
}

/**
 * Returns the exact logical negation of a `pb_le` constraint (`c + sum <= 0` -> `1 - c - sum <= 0`).
 * Valid because all scaled coefficients and constants are exact integers.
 * @param {ReturnType<typeof buildCompiledPbLe>} pbLe
 * @returns {ReturnType<typeof buildCompiledPbLe>}
 */
function negateCompiledPbLe(pbLe) {
  const negTerms = pbLe.terms.map((t) => ({ ...t, coeff: -t.coeff }));
  return buildCompiledPbLe(1 - pbLe.constant, negTerms);
}

/**
 * Compiles any boolean or Pseudo-Boolean AST into solver-ready CNF clauses, `pb_le` constraints,
 * and reified `pb_reified` constraints with auxiliary Tseitin variables as needed.
 * @param {Record<string, unknown>} ast
 * @param {string} [auxPrefix="__aux"]
 * @returns {{ clauses: Array<Array<{ decisionId?: string, optionId?: string, auxVar?: string, negated: boolean }>>, pbConstraints: Array<ReturnType<typeof buildCompiledPbLe>>, pbReified: Array<{ kind: "pb_reified", auxVar: string, pos: ReturnType<typeof buildCompiledPbLe>, neg: ReturnType<typeof buildCompiledPbLe> }>, auxVars: string[] }}
 */
export function compileAstConstraints(ast, auxPrefix = "__aux") {
  if (!satIsPlainObject(ast)) {
    throw new TypeError("CRITICAL: compileAstConstraints requires a parsed AST object.");
  }

  if (!astContainsPb(ast)) {
    return {
      clauses: astToCnfClauses(ast),
      pbConstraints: [],
      pbReified: [],
      auxVars: [],
    };
  }

  let auxCounter = 0;
  /** @type {Array<Array<{ decisionId?: string, optionId?: string, auxVar?: string, negated: boolean }>>} */
  const clauses = [];
  /** @type {Array<ReturnType<typeof buildCompiledPbLe>>} */
  const pbConstraints = [];
  /** @type {Array<{ kind: "pb_reified", auxVar: string, pos: ReturnType<typeof buildCompiledPbLe>, neg: ReturnType<typeof buildCompiledPbLe> }>} */
  const pbReified = [];
  /** @type {string[]} */
  const auxVars = [];

  const nextAux = () => {
    const name = `${auxPrefix}_${auxCounter}`;
    auxCounter += 1;
    auxVars.push(name);
    return name;
  };

  /**
   * Normalizes a linear AST and compiles any compound boolean subexpressions inside terms into aux vars.
   * @param {Record<string, unknown>} leftNode
   * @param {Record<string, unknown>} rightNode
   * @param {"<=" | "<" | ">=" | ">"} operator
   * @returns {ReturnType<typeof buildCompiledPbLe>}
   */
  function compileSinglePbInequality(leftNode, rightNode, operator) {
    const linear = normalizeLinearAst({ type: "linear_sub", left: leftNode, right: rightNode });
    const rawValues = [linear.constant, ...linear.terms.map((t) => t.coeff)];
    const { scaled } = scaleToExactIntegers(rawValues);
    let intConst = scaled[0];
    const intCoeffs = scaled.slice(1);

    const flipSign = operator === ">=" || operator === ">";
    if (flipSign) {
      intConst = -intConst;
    }
    if (operator === "<" || operator === ">") {
      intConst += 1;
    }

    /** @type {Array<{ coeff: number, decisionId?: string, optionId?: string, auxVar?: string, negated: boolean }>} */
    const compiledTerms = [];
    for (let idx = 0; idx < linear.terms.length; idx += 1) {
      const expr = linear.terms[idx].expr;
      const coeff = flipSign ? -intCoeffs[idx] : intCoeffs[idx];
      if (coeff === 0) continue;

      if (expr.type === "atom") {
        compiledTerms.push({
          coeff,
          decisionId: String(expr.decisionId),
          optionId: String(expr.optionId),
          negated: false,
        });
      } else if (
        expr.type === "not" &&
        satIsPlainObject(expr.child) &&
        expr.child.type === "atom"
      ) {
        compiledTerms.push({
          coeff,
          decisionId: String(expr.child.decisionId),
          optionId: String(expr.child.optionId),
          negated: true,
        });
      } else {
        const z = nextAux();
        const skeleton = replacePbsWithAux(expr);
        const equivAst = { type: "iff", left: { type: "aux", auxVar: z }, right: skeleton };
        clauses.push(...astToCnfClauses(equivAst));
        compiledTerms.push({ coeff, auxVar: z, negated: false });
      }
    }

    return buildCompiledPbLe(intConst, compiledTerms);
  }

  /**
   * Replaces any `pb` nodes inside an AST with auxiliary boolean variables bound via `pbReified`.
   * @param {Record<string, unknown>} node
   * @returns {Record<string, unknown>}
   */
  function replacePbsWithAux(node) {
    if (node.type === "atom" || node.type === "aux") {
      return node;
    }
    if (node.type === "not") {
      return {
        type: "not",
        child: replacePbsWithAux(/** @type {Record<string, unknown>} */ (node.child)),
      };
    }
    if (node.type === "pb") {
      const op = String(node.operator);
      const l = /** @type {Record<string, unknown>} */ (node.left);
      const r = /** @type {Record<string, unknown>} */ (node.right);
      if (op === "==") {
        return {
          type: "and",
          left: replacePbsWithAux({ type: "pb", operator: "<=", left: l, right: r }),
          right: replacePbsWithAux({ type: "pb", operator: ">=", left: l, right: r }),
        };
      }
      if (op === "!=") {
        return {
          type: "or",
          left: replacePbsWithAux({ type: "pb", operator: "<", left: l, right: r }),
          right: replacePbsWithAux({ type: "pb", operator: ">", left: l, right: r }),
        };
      }
      const pos = compileSinglePbInequality(
        l,
        r,
        /** @type {"<=" | "<" | ">=" | ">"} */ (op)
      );
      const neg = negateCompiledPbLe(pos);
      const z = nextAux();
      pbReified.push({ kind: "pb_reified", auxVar: z, pos, neg });
      return { type: "aux", auxVar: z };
    }
    return {
      type: node.type,
      left: replacePbsWithAux(/** @type {Record<string, unknown>} */ (node.left)),
      right: replacePbsWithAux(/** @type {Record<string, unknown>} */ (node.right)),
    };
  }

  /**
   * Emits top-level conjuncts directly into `pbConstraints` or `clauses` without unnecessary reification.
   * @param {Record<string, unknown>} node
   * @param {boolean} inverted
   * @returns {void}
   */
  function emitTopLevel(node, inverted) {
    if (!astContainsPb(node)) {
      const targetAst = inverted ? { type: "not", child: node } : node;
      clauses.push(...astToCnfClauses(targetAst));
      return;
    }
    if (node.type === "not") {
      emitTopLevel(/** @type {Record<string, unknown>} */ (node.child), !inverted);
      return;
    }
    if (!inverted && node.type === "and") {
      emitTopLevel(/** @type {Record<string, unknown>} */ (node.left), false);
      emitTopLevel(/** @type {Record<string, unknown>} */ (node.right), false);
      return;
    }
    if (inverted && node.type === "or") {
      emitTopLevel(/** @type {Record<string, unknown>} */ (node.left), true);
      emitTopLevel(/** @type {Record<string, unknown>} */ (node.right), true);
      return;
    }
    if (inverted && node.type === "implies") {
      emitTopLevel(/** @type {Record<string, unknown>} */ (node.left), false);
      emitTopLevel(/** @type {Record<string, unknown>} */ (node.right), true);
      return;
    }
    if (node.type === "pb") {
      /** @type {Record<string, "<=" | "<" | ">=" | ">" | "==" | "!=">} */
      const flipped = {
        "<=": ">",
        "<": ">=",
        ">=": "<",
        ">": "<=",
        "==": "!=",
        "!=": "==",
      };
      const rawOp = /** @type {"<=" | "<" | ">=" | ">" | "==" | "!="} */ (node.operator);
      const op = inverted ? flipped[rawOp] : rawOp;
      const l = /** @type {Record<string, unknown>} */ (node.left);
      const r = /** @type {Record<string, unknown>} */ (node.right);
      if (op === "==") {
        pbConstraints.push(compileSinglePbInequality(l, r, "<="));
        pbConstraints.push(compileSinglePbInequality(l, r, ">="));
        return;
      }
      if (op === "!=") {
        const skeleton = replacePbsWithAux({ type: "pb", operator: "!=", left: l, right: r });
        clauses.push(...astToCnfClauses(skeleton));
        return;
      }
      pbConstraints.push(compileSinglePbInequality(l, r, op));
      return;
    }

    const targetAst = inverted ? { type: "not", child: node } : node;
    const skeleton = replacePbsWithAux(targetAst);
    clauses.push(...astToCnfClauses(skeleton));
  }

  emitTopLevel(ast, false);
  return { clauses, pbConstraints, pbReified, auxVars };
}

/**
 * Compiles top-level `constraints` and per-decision domain axioms into CNF clauses and PB rules.
 * @param {{ decisions: Record<string, any>, constraints?: string[] }} metadata
 * @returns {{ domainClauses: Array<Array<{ decisionId: string, optionId: string, negated: boolean }>>, constraintRules: Array<{ id: string, kind: "constraint", message: string, literals: Array<{ decisionId: string, optionId: string, negated: boolean }> }>, pbRules: Array<{ id: string, kind: "pb", message: string, expression: string, ast: Record<string, unknown>, involvedDecisions: string[], compiled: ReturnType<typeof compileAstConstraints> }> }}
 */
export function compileMdoClauses(metadata) {
  if (!satIsPlainObject(metadata) || !satIsPlainObject(metadata.decisions)) {
    throw new TypeError("CRITICAL: metadata.decisions must be a plain object.");
  }

  const decisions = metadata.decisions;
  /** @type {Array<Array<{ decisionId: string, optionId: string, negated: boolean }>>} */
  const domainClauses = [];
  /** @type {Array<{ id: string, kind: "constraint", message: string, literals: Array<{ decisionId: string, optionId: string, negated: boolean }> }>} */
  const constraintRules = [];
  /** @type {Array<{ id: string, kind: "pb", message: string, expression: string, ast: Record<string, unknown>, involvedDecisions: string[], compiled: ReturnType<typeof compileAstConstraints> }>} */
  const pbRules = [];

  for (const [decisionId, decision] of Object.entries(decisions)) {
    const optIds = Object.keys(decision.options);
    // At least one option per decision
    domainClauses.push(
      optIds.map((optionId) => ({ decisionId, optionId, negated: false }))
    );
    // At most one option per decision (pairwise mutex)
    for (let i = 0; i < optIds.length; i += 1) {
      for (let j = i + 1; j < optIds.length; j += 1) {
        domainClauses.push([
          { decisionId, optionId: optIds[i], negated: true },
          { decisionId, optionId: optIds[j], negated: true },
        ]);
      }
    }
  }

  const exprList = Array.isArray(metadata.constraints) ? metadata.constraints : [];
  for (let idx = 0; idx < exprList.length; idx += 1) {
    const expr = exprList[idx];
    const ast = parseConstraintExpr(expr, decisions);
    const readable = formatConstraintAst(ast, decisions);
    if (!astContainsPb(ast)) {
      const clauses = astToCnfClauses(ast);
      for (let cIdx = 0; cIdx < clauses.length; cIdx += 1) {
        constraintRules.push({
          id: `constraint:${idx}:${cIdx}`,
          kind: "constraint",
          message: readable,
          literals: clauses[cIdx],
        });
      }
    } else {
      const compiled = compileAstConstraints(ast, `__pb_${idx}`);
      pbRules.push({
        id: `pb:${idx}`,
        kind: "pb",
        message: readable,
        expression: expr,
        ast,
        involvedDecisions: collectConstraintDecisionIds(ast),
        compiled,
      });
    }
  }

  return { domainClauses, constraintRules, pbRules };
}

/**
 * Evaluates a literal (decision atom or auxiliary boolean) under partial assignments + viable domain masks.
 * @param {{ decisionId?: string, optionId?: string, auxVar?: string, negated: boolean }} lit
 * @param {Record<string, string | null>} selections
 * @param {Record<string, boolean | null>} [aux={}]
 * @param {Record<string, string[]>} [viable]
 * @returns {boolean | null}
 */
function evalSolverLiteral(lit, selections, aux = {}, viable) {
  if (lit.auxVar) {
    const val = aux[lit.auxVar];
    if (val === null || val === undefined) {
      return null;
    }
    return lit.negated ? !val : val;
  }
  const decId = /** @type {string} */ (lit.decisionId);
  const optId = /** @type {string} */ (lit.optionId);
  const assigned = selections[decId];
  if (assigned !== null && assigned !== undefined) {
    const isTrue = assigned === optId;
    return lit.negated ? !isTrue : isTrue;
  }
  if (viable && viable[decId] && !viable[decId].includes(optId)) {
    return lit.negated ? true : false;
  }
  return null;
}

/**
 * Evaluates a single `pb_le` constraint's `[minSum, maxSum]` bounds under current assignments + viable masks.
 * @param {ReturnType<typeof buildCompiledPbLe>} pbLe
 * @param {Record<string, string | null>} assigned
 * @param {Record<string, boolean | null>} aux
 * @param {Record<string, string[]>} viable
 * @returns {{ minSum: number, maxSum: number, groupInfo: Array<{ decisionId: string, minOpt: number, optDeltas: Map<string, number> }> }}
 */
function computePbLeBounds(pbLe, assigned, aux, viable) {
  let minSum = pbLe.constant;
  let maxSum = pbLe.constant;
  /** @type {Array<{ decisionId: string, minOpt: number, optDeltas: Map<string, number> }>} */
  const groupInfo = [];

  for (const grp of pbLe.decisionGroups) {
    const fixedOpt = assigned[grp.decisionId];
    if (fixedOpt !== null && fixedOpt !== undefined) {
      let delta = 0;
      for (const t of grp.terms) {
        const isTrue = fixedOpt === t.optionId;
        const val = t.negated ? !isTrue : isTrue;
        if (val) delta += t.coeff;
      }
      minSum += delta;
      maxSum += delta;
      continue;
    }

    const opts = viable[grp.decisionId] || [];
    if (opts.length === 0) {
      return { minSum: Infinity, maxSum: -Infinity, groupInfo: [] };
    }
    let minOpt = Infinity;
    let maxOpt = -Infinity;
    /** @type {Map<string, number>} */
    const optDeltas = new Map();
    for (const optId of opts) {
      let delta = 0;
      for (const t of grp.terms) {
        const isTrue = optId === t.optionId;
        const val = t.negated ? !isTrue : isTrue;
        if (val) delta += t.coeff;
      }
      optDeltas.set(optId, delta);
      if (delta < minOpt) minOpt = delta;
      if (delta > maxOpt) maxOpt = delta;
    }
    minSum += minOpt;
    maxSum += maxOpt;
    groupInfo.push({ decisionId: grp.decisionId, minOpt, optDeltas });
  }

  for (const t of pbLe.auxTerms) {
    const val = aux[t.auxVar];
    if (val !== null && val !== undefined) {
      const litTrue = t.negated ? !val : val;
      if (litTrue) {
        minSum += t.coeff;
        maxSum += t.coeff;
      }
    } else {
      minSum += Math.min(0, t.coeff);
      maxSum += Math.max(0, t.coeff);
    }
  }

  return { minSum, maxSum, groupInfo };
}

/**
 * Evaluates a compiled PB/boolean AST (`pb`, `not`, `and`, `or`, `implies`, `iff`, `atom`)
 * under a partial decision assignment using 3-valued PB interval bounds (`true | false | null`).
 * @param {Record<string, unknown>} ast
 * @param {Record<string, { options: Record<string, unknown> }>} decisions
 * @param {Record<string, string | null>} selections
 * @returns {boolean | null}
 */
export function evaluateConstraintAstKleene(ast, decisions, selections) {
  if (!satIsPlainObject(ast)) {
    throw new TypeError("CRITICAL: evaluateConstraintAstKleene requires an AST object.");
  }
  if (!satIsPlainObject(decisions)) {
    throw new TypeError("CRITICAL: evaluateConstraintAstKleene requires a decisions map.");
  }
  if (!satIsPlainObject(selections)) {
    throw new TypeError("CRITICAL: evaluateConstraintAstKleene requires a selections object.");
  }

  /** @type {Record<string, string[]>} */
  const viable = {};
  /** @type {Record<string, string | null>} */
  const normalizedSel = {};
  for (const [id, d] of Object.entries(decisions)) {
    const sel = selections[id];
    normalizedSel[id] = typeof sel === "string" ? sel : null;
    viable[id] = typeof sel === "string" ? [sel] : Object.keys(d.options);
  }

  /**
   * @param {Record<string, unknown>} node
   * @returns {boolean | null}
   */
  function evalNode(node) {
    if (node.type === "atom") {
      const sel = normalizedSel[String(node.decisionId)];
      return sel === null ? null : sel === String(node.optionId);
    }
    if (node.type === "not") {
      const c = evalNode(/** @type {Record<string, unknown>} */ (node.child));
      return c === null ? null : !c;
    }
    if (node.type === "and") {
      const l = evalNode(/** @type {Record<string, unknown>} */ (node.left));
      if (l === false) return false;
      const r = evalNode(/** @type {Record<string, unknown>} */ (node.right));
      if (r === false) return false;
      return l === true && r === true ? true : null;
    }
    if (node.type === "or") {
      const l = evalNode(/** @type {Record<string, unknown>} */ (node.left));
      if (l === true) return true;
      const r = evalNode(/** @type {Record<string, unknown>} */ (node.right));
      if (r === true) return true;
      return l === false && r === false ? false : null;
    }
    if (node.type === "implies") {
      const l = evalNode(/** @type {Record<string, unknown>} */ (node.left));
      if (l === false) return true;
      const r = evalNode(/** @type {Record<string, unknown>} */ (node.right));
      if (r === true) return true;
      return l === true && r === false ? false : null;
    }
    if (node.type === "iff") {
      const l = evalNode(/** @type {Record<string, unknown>} */ (node.left));
      if (l === null) return null;
      const r = evalNode(/** @type {Record<string, unknown>} */ (node.right));
      if (r === null) return null;
      return l === r;
    }
    if (node.type === "pb") {
      const compiledPos = compileAstConstraints(node, "__eval_pos");
      const compiledNeg = compileAstConstraints({ type: "not", child: node }, "__eval_neg");

      // Fast bound check when PB reduces directly to pbConstraints with no auxVars
      if (
        compiledPos.auxVars.length === 0 &&
        compiledPos.clauses.length === 0 &&
        compiledPos.pbReified.length === 0 &&
        compiledPos.pbConstraints.length > 0
      ) {
        let allTrue = true;
        for (const pbLe of compiledPos.pbConstraints) {
          const b = computePbLeBounds(pbLe, normalizedSel, {}, viable);
          if (b.minSum > 0) return false;
          if (b.maxSum > 0) allTrue = false;
        }
        if (allTrue) return true;
      }

      // General check: can all extensions violate or satisfy?
      // Wait: for Kleene 3-valued check (ignoring global constraints), check against domain clauses only
      /** @type {Array<Array<{ decisionId: string, optionId: string, negated: boolean }>>} */
      const domainOnly = [];
      for (const [decId, dec] of Object.entries(decisions)) {
        const opts = Object.keys(dec.options);
        domainOnly.push(opts.map((optionId) => ({ decisionId: decId, optionId, negated: false })));
      }
      const canBeTrue = solveSatAssignment(
        decisions,
        [...domainOnly, compiledPos],
        normalizedSel
      ).satisfiable;
      if (!canBeTrue) return false;
      const canBeFalse = solveSatAssignment(
        decisions,
        [...domainOnly, compiledNeg],
        normalizedSel
      ).satisfiable;
      if (!canBeFalse) return true;
      return null;
    }

    throw new Error(`CRITICAL: Unexpected AST node type '${String(node.type)}' in evaluateConstraintAstKleene.`);
  }

  return evalNode(ast);
}

/**
 * Unpacks heterogeneous solver constraint entries (CNF clauses, `compileAstConstraints` bundles,
 * `pbRule` items, `pb_le`, `pb_reified`) into flat arrays.
 * @param {Array<unknown>} allConstraints
 */
function unpackConstraints(allConstraints) {
  /** @type {Array<Array<{ decisionId?: string, optionId?: string, auxVar?: string, negated: boolean }>>} */
  const clauses = [];
  /** @type {Array<ReturnType<typeof buildCompiledPbLe>>} */
  const pbConstraints = [];
  /** @type {Array<{ kind: "pb_reified", auxVar: string, pos: ReturnType<typeof buildCompiledPbLe>, neg: ReturnType<typeof buildCompiledPbLe> }>} */
  const pbReified = [];
  /** @type {Set<string>} */
  const auxSet = new Set();

  /**
   * @param {unknown} item
   * @returns {void}
   */
  function addItem(item) {
    if (!item) return;
    if (Array.isArray(item)) {
      clauses.push(item);
      for (const lit of item) {
        if (satIsPlainObject(lit) && typeof lit.auxVar === "string") {
          auxSet.add(lit.auxVar);
        }
      }
      return;
    }
    if (!satIsPlainObject(item)) {
      throw new TypeError("CRITICAL: Invalid constraint entry in solver.");
    }
    if (item.kind === "pb" && satIsPlainObject(item.compiled)) {
      addItem(item.compiled);
      return;
    }
    if (item.kind === "constraint" && Array.isArray(item.literals)) {
      addItem(item.literals);
      return;
    }
    if (item.kind === "pb_le") {
      pbConstraints.push(/** @type {ReturnType<typeof buildCompiledPbLe>} */ (item));
      return;
    }
    if (item.kind === "pb_reified") {
      const r = /** @type {{ kind: "pb_reified", auxVar: string, pos: ReturnType<typeof buildCompiledPbLe>, neg: ReturnType<typeof buildCompiledPbLe> }} */ (item);
      pbReified.push(r);
      auxSet.add(r.auxVar);
      return;
    }
    if (
      Array.isArray(item.clauses) ||
      Array.isArray(item.pbConstraints) ||
      Array.isArray(item.pbReified)
    ) {
      if (Array.isArray(item.auxVars)) {
        for (const v of item.auxVars) {
          if (typeof v === "string") auxSet.add(v);
        }
      }
      if (Array.isArray(item.clauses)) {
        for (const c of item.clauses) addItem(c);
      }
      if (Array.isArray(item.pbConstraints)) {
        for (const p of item.pbConstraints) addItem(p);
      }
      if (Array.isArray(item.pbReified)) {
        for (const r of item.pbReified) addItem(r);
      }
      return;
    }
    throw new TypeError("CRITICAL: Unrecognized constraint item passed to solver.");
  }

  for (const entry of allConstraints) {
    addItem(entry);
  }

  return { clauses, pbConstraints, pbReified, auxVars: Array.from(auxSet) };
}

/**
 * Core domain-consistent DPLL + Pseudo-Boolean solver (supports both feasibility and Branch-and-Bound optimization).
 * @param {Record<string, { options: Record<string, unknown> }>} decisions
 * @param {Array<unknown>} allConstraints
 * @param {Record<string, string | null>} fixedSelections
 * @param {{ sense: "min" | "max", constant: number, scale: number, scaledConstant: number, pbTerms: Array<{ coeff: number, decisionId?: string, optionId?: string, auxVar?: string, negated: boolean }>, decisionGroups: Array<{ decisionId: string, terms: Array<{ coeff: number, optionId: string, negated: boolean }> }>, auxTerms: Array<{ coeff: number, auxVar: string, negated: boolean }> } | null} [objective=null]
 * @returns {{ satisfiable: boolean, assignment: Record<string, string> | null, objectiveValue: number | null }}
 */
function runPbDpllSolver(decisions, allConstraints, fixedSelections, objective = null) {
  if (!satIsPlainObject(decisions)) {
    throw new TypeError("CRITICAL: decisions must be a plain object.");
  }
  if (!Array.isArray(allConstraints)) {
    throw new TypeError("CRITICAL: allConstraints must be an array.");
  }
  if (!satIsPlainObject(fixedSelections)) {
    throw new TypeError("CRITICAL: fixedSelections must be a plain object.");
  }

  const decisionIds = Object.keys(decisions);
  const { clauses, pbConstraints, pbReified, auxVars } = unpackConstraints(allConstraints);

  /** @type {Record<string, string | null>} */
  const initAssigned = {};
  /** @type {Record<string, string[]>} */
  const initViable = {};
  for (const id of decisionIds) {
    const optIds = Object.keys(decisions[id].options);
    const fixed = fixedSelections[id];
    if (typeof fixed === "string") {
      if (!Object.prototype.hasOwnProperty.call(decisions[id].options, fixed)) {
        return { satisfiable: false, assignment: null, objectiveValue: null };
      }
      initAssigned[id] = fixed;
      initViable[id] = [fixed];
    } else {
      initAssigned[id] = null;
      initViable[id] = [...optIds];
    }
  }

  /** @type {Record<string, boolean | null>} */
  const initAux = {};
  for (const v of auxVars) {
    initAux[v] = null;
  }

  let bestScaledObj = Infinity;
  /** @type {Record<string, string> | null} */
  let bestAssignment = null;

  /**
   * @param {Record<string, string>} assignment
   * @returns {number}
   */
  function evalScaledObjective(assignment, aux) {
    if (!objective) return 0;
    let total = objective.scaledConstant;
    for (const grp of objective.decisionGroups) {
      const optId = assignment[grp.decisionId];
      for (const t of grp.terms) {
        const isTrue = optId === t.optionId;
        if (t.negated ? !isTrue : isTrue) {
          total += t.coeff;
        }
      }
    }
    for (const t of objective.auxTerms) {
      const val = Boolean(aux[t.auxVar]);
      if (t.negated ? !val : val) {
        total += t.coeff;
      }
    }
    return total;
  }

  /**
   * Propagates CNF clauses, `pb_le` bounds, `pb_reified` links, and incumbent objective cutoff.
   * @param {Record<string, string | null>} assigned
   * @param {Record<string, string[]>} viable
   * @param {Record<string, boolean | null>} aux
   * @returns {boolean} false on conflict
   */
  function propagate(assigned, viable, aux) {
    const activePb = [...pbConstraints];
    if (objective && Number.isFinite(bestScaledObj)) {
      activePb.push({
        kind: "pb_le",
        constant: objective.scaledConstant - (bestScaledObj - 1),
        terms: objective.pbTerms,
        decisionGroups: objective.decisionGroups,
        auxTerms: objective.auxTerms,
      });
    }

    let changed = true;
    while (changed) {
      changed = false;

      // 1. CNF clause unit propagation
      for (const clause of clauses) {
        let satisfied = false;
        /** @type {Array<{ decisionId?: string, optionId?: string, auxVar?: string, negated: boolean }>} */
        const unassigned = [];

        for (const lit of clause) {
          const val = evalSolverLiteral(lit, assigned, aux, viable);
          if (val === true) {
            satisfied = true;
            break;
          }
          if (val === null) {
            unassigned.push(lit);
          }
        }

        if (satisfied) continue;
        if (unassigned.length === 0) {
          return false;
        }
        if (unassigned.length === 1) {
          const u = unassigned[0];
          if (u.auxVar) {
            aux[u.auxVar] = !u.negated;
            changed = true;
          } else if (u.decisionId && u.optionId) {
            if (!u.negated) {
              if (!viable[u.decisionId].includes(u.optionId)) {
                return false;
              }
              if (assigned[u.decisionId] === null || viable[u.decisionId].length > 1) {
                viable[u.decisionId] = [u.optionId];
                assigned[u.decisionId] = u.optionId;
                changed = true;
              }
            } else {
              const prevLen = viable[u.decisionId].length;
              viable[u.decisionId] = viable[u.decisionId].filter((o) => o !== u.optionId);
              if (viable[u.decisionId].length === 0) {
                return false;
              }
              if (viable[u.decisionId].length !== prevLen) {
                changed = true;
              }
              if (viable[u.decisionId].length === 1 && assigned[u.decisionId] === null) {
                assigned[u.decisionId] = viable[u.decisionId][0];
                changed = true;
              }
            }
          }
        }
      }

      // 2. Reified PB bidirectional propagation
      /** @type {Array<ReturnType<typeof buildCompiledPbLe>>} */
      const enforcedList = [...activePb];
      for (const r of pbReified) {
        const flag = aux[r.auxVar];
        if (flag === true) {
          enforcedList.push(r.pos);
        } else if (flag === false) {
          enforcedList.push(r.neg);
        } else {
          const b = computePbLeBounds(r.pos, assigned, aux, viable);
          if (b.maxSum <= 0) {
            aux[r.auxVar] = true;
            changed = true;
          } else if (b.minSum > 0) {
            aux[r.auxVar] = false;
            changed = true;
          }
        }
      }

      // 3. Domain-consistent PB-LE bounds propagation
      for (const pbLe of enforcedList) {
        const { minSum, maxSum, groupInfo } = computePbLeBounds(pbLe, assigned, aux, viable);
        if (minSum > 0) {
          return false;
        }
        if (maxSum <= 0) {
          continue;
        }

        for (const grp of groupInfo) {
          const opts = viable[grp.decisionId];
          /** @type {string[]} */
          const kept = [];
          for (const optId of opts) {
            const delta = grp.optDeltas.get(optId) ?? 0;
            if (minSum - grp.minOpt + delta <= 0) {
              kept.push(optId);
            }
          }
          if (kept.length === 0) {
            return false;
          }
          if (kept.length !== opts.length) {
            viable[grp.decisionId] = kept;
            changed = true;
          }
          if (kept.length === 1 && assigned[grp.decisionId] === null) {
            assigned[grp.decisionId] = kept[0];
            changed = true;
          }
        }

        for (const t of pbLe.auxTerms) {
          if (aux[t.auxVar] !== null) continue;
          if (t.coeff > 0 && minSum + t.coeff > 0) {
            aux[t.auxVar] = t.negated;
            changed = true;
          } else if (t.coeff < 0 && minSum - t.coeff > 0) {
            aux[t.auxVar] = !t.negated;
            changed = true;
          }
        }
      }
    }

    return true;
  }

  /**
   * @param {Record<string, string | null>} assigned
   * @param {Record<string, string[]>} viable
   * @param {Record<string, boolean | null>} aux
   * @returns {boolean} true when search should terminate early (feasibility mode)
   */
  function search(assigned, viable, aux) {
    const localAssigned = { ...assigned };
    /** @type {Record<string, string[]>} */
    const localViable = {};
    for (const id of decisionIds) {
      localViable[id] = [...viable[id]];
    }
    const localAux = { ...aux };

    if (!propagate(localAssigned, localViable, localAux)) {
      return false;
    }

    // Pick next unassigned decision (MRV when optimizing or PB present, preserving declaration order on ties)
    let nextId = null;
    let bestDomainSize = Infinity;
    for (const id of decisionIds) {
      if (localAssigned[id] === null) {
        const len = localViable[id].length;
        if (len < bestDomainSize) {
          bestDomainSize = len;
          nextId = id;
          if (len <= 1) break;
        }
      }
    }

    if (nextId === null) {
      // Branch on any remaining unassigned aux variables (e.g. disconnected compound subterms)
      const nextAux = auxVars.find((v) => localAux[v] === null);
      if (nextAux) {
        for (const val of [false, true]) {
          localAux[nextAux] = val;
          if (search(localAssigned, localViable, localAux)) {
            return true;
          }
        }
        return false;
      }

      const complete = /** @type {Record<string, string>} */ (localAssigned);
      if (!objective) {
        bestAssignment = complete;
        return true;
      }

      const objVal = evalScaledObjective(complete, localAux);
      if (objVal < bestScaledObj) {
        bestScaledObj = objVal;
        bestAssignment = complete;
      }
      return false; // Continue Branch-and-Bound to prove optimality
    }

    let orderedOpts = localViable[nextId];
    if (objective) {
      const objGrp = objective.decisionGroups.find((g) => g.decisionId === nextId);
      if (objGrp) {
        orderedOpts = [...orderedOpts].sort((a, b) => {
          let da = 0;
          let db = 0;
          for (const t of objGrp.terms) {
            const ta = a === t.optionId;
            const tb = b === t.optionId;
            if (t.negated ? !ta : ta) da += t.coeff;
            if (t.negated ? !tb : tb) db += t.coeff;
          }
          return da - db;
        });
      }
    }

    for (const optId of orderedOpts) {
      const nextAssigned = { ...localAssigned, [nextId]: optId };
      const nextViable = { ...localViable, [nextId]: [optId] };
      if (search(nextAssigned, nextViable, localAux)) {
        return true;
      }
    }
    return false;
  }

  search(initAssigned, initViable, initAux);

  if (!bestAssignment) {
    return { satisfiable: false, assignment: null, objectiveValue: null };
  }

  let finalObjValue = null;
  if (objective) {
    const rawScaled = bestScaledObj / objective.scale;
    finalObjValue = objective.sense === "max" ? -rawScaled : rawScaled;
    // Normalize -0 to 0
    if (Object.is(finalObjValue, -0)) finalObjValue = 0;
  }

  return {
    satisfiable: true,
    assignment: bestAssignment,
    objectiveValue: finalObjValue,
  };
}

/**
 * DPLL + PB constraint solver over decision-option assignments.
 * Accepts CNF clauses (`SatLiteral[]`), `compileAstConstraints()` bundles, `pbRules`, `pb_le`, and `pb_reified`.
 * @param {Record<string, { options: Record<string, unknown> }>} decisions
 * @param {Array<unknown>} allClauses
 * @param {Record<string, string | null>} fixedSelections
 * @returns {{ satisfiable: boolean, assignment: Record<string, string> | null }}
 */
export function solveSatAssignment(decisions, allClauses, fixedSelections) {
  const res = runPbDpllSolver(decisions, allClauses, fixedSelections, null);
  return { satisfiable: res.satisfiable, assignment: res.assignment };
}

/**
 * Pseudo-Boolean Optimization (PBO) Branch-and-Bound solver.
 * Finds a feasible assignment minimizing or maximizing a weighted linear objective expression.
 * @param {{ decisions: Record<string, { options: Record<string, unknown> }>, constraints?: string[] }} metadata
 * @param {{ sense: "min" | "max", expr: string } | { minimize: string } | { maximize: string } | string} objectiveSpec
 * @param {Record<string, string | null>} [fixedSelections={}]
 * @returns {{ satisfiable: boolean, optimal: boolean, sense: "min" | "max", objectiveValue: number | null, assignment: Record<string, string> | null }}
 */
export function optimizePbAssignment(metadata, objectiveSpec, fixedSelections = {}) {
  if (!satIsPlainObject(metadata) || !satIsPlainObject(metadata.decisions)) {
    throw new TypeError("CRITICAL: optimizePbAssignment requires metadata with a 'decisions' map.");
  }
  if (!satIsPlainObject(fixedSelections)) {
    throw new TypeError("CRITICAL: fixedSelections must be a plain object.");
  }

  /** @type {"min" | "max"} */
  let sense;
  /** @type {string} */
  let expr;

  if (typeof objectiveSpec === "string") {
    const m = /^\s*(min|max|minimize|maximize)\s*:\s*(.+)$/i.exec(objectiveSpec);
    if (!m) {
      throw new Error(
        "CRITICAL: String objective must start with 'min:' or 'max:' (e.g., 'min: 10 * (lang == cpp) + 30 * (lang == python)')."
      );
    }
    sense = m[1].toLowerCase().startsWith("min") ? "min" : "max";
    expr = m[2].trim();
  } else if (satIsPlainObject(objectiveSpec)) {
    if (typeof objectiveSpec.minimize === "string") {
      sense = "min";
      expr = objectiveSpec.minimize.trim();
    } else if (typeof objectiveSpec.maximize === "string") {
      sense = "max";
      expr = objectiveSpec.maximize.trim();
    } else if (
      (objectiveSpec.sense === "min" || objectiveSpec.sense === "max") &&
      typeof objectiveSpec.expr === "string"
    ) {
      sense = objectiveSpec.sense;
      expr = objectiveSpec.expr.trim();
    } else {
      throw new TypeError(
        "CRITICAL: objective must be '{ minimize }', '{ maximize }', '{ sense, expr }', or 'min: ...'."
      );
    }
  } else {
    throw new TypeError("CRITICAL: objective must be a string or plain object.");
  }

  const decisions = metadata.decisions;
  const { linear } = parseLinearExpr(expr, decisions);
  const { domainClauses, constraintRules, pbRules } = compileMdoClauses(metadata);

  // Compile compound boolean subexpressions inside objective terms if any
  /** @type {Array<Array<{ decisionId?: string, optionId?: string, auxVar?: string, negated: boolean }>>} */
  const objAuxClauses = [];
  /** @type {Array<{ kind: "pb_reified", auxVar: string, pos: ReturnType<typeof buildCompiledPbLe>, neg: ReturnType<typeof buildCompiledPbLe> }>} */
  const objAuxReified = [];
  let objAuxCounter = 0;

  const sign = sense === "max" ? -1 : 1;
  const rawValues = [sign * linear.constant, ...linear.terms.map((t) => sign * t.coeff)];
  const { scale, scaled } = scaleToExactIntegers(rawValues);
  const scaledConstant = scaled[0];
  const scaledCoeffs = scaled.slice(1);

  /** @type {Array<{ coeff: number, decisionId?: string, optionId?: string, auxVar?: string, negated: boolean }>} */
  const objPbTerms = [];
  for (let i = 0; i < linear.terms.length; i += 1) {
    const e = linear.terms[i].expr;
    const coeff = scaledCoeffs[i];
    if (coeff === 0) continue;

    if (e.type === "atom") {
      objPbTerms.push({
        coeff,
        decisionId: String(e.decisionId),
        optionId: String(e.optionId),
        negated: false,
      });
    } else if (e.type === "not" && satIsPlainObject(e.child) && e.child.type === "atom") {
      objPbTerms.push({
        coeff,
        decisionId: String(e.child.decisionId),
        optionId: String(e.child.optionId),
        negated: true,
      });
    } else {
      const z = `__obj_aux_${objAuxCounter++}`;
      const compiledTerm = compileAstConstraints(
        { type: "iff", left: { type: "aux", auxVar: z }, right: e },
        `__obj_sub_${objAuxCounter}`
      );
      objAuxClauses.push(...compiledTerm.clauses);
      objAuxReified.push(...compiledTerm.pbReified);
      for (const p of compiledTerm.pbConstraints) {
        // Unreachable since iff compiles via pbReified, but included for completeness
        objAuxClauses.push([{ auxVar: z, negated: false }]);
        void p;
      }
      objPbTerms.push({ coeff, auxVar: z, negated: false });
    }
  }

  const builtObj = buildCompiledPbLe(scaledConstant, objPbTerms);
  const allConstraints = [
    ...domainClauses,
    ...constraintRules.map((r) => r.literals),
    ...pbRules,
    ...objAuxClauses,
    ...objAuxReified,
  ];

  const res = runPbDpllSolver(decisions, allConstraints, fixedSelections, {
    sense,
    constant: sign * linear.constant,
    scale,
    scaledConstant,
    pbTerms: builtObj.terms,
    decisionGroups: builtObj.decisionGroups,
    auxTerms: builtObj.auxTerms,
  });

  return {
    satisfiable: res.satisfiable,
    optimal: res.satisfiable,
    sense,
    objectiveValue: res.objectiveValue,
    assignment: res.assignment,
  };
}

/**
 * Resolves effective selections, unit/PB-propagated implications, symmetric lock-aware conflicts,
 * and option-level lookahead warnings using the unified PB + SAT model.
 * @param {{ decisions: Record<string, any>, constraints?: string[], objective?: any }} metadata
 * @param {Record<string, string | null>} [overrides={}]
 * @returns {{ effectiveSelections: Record<string, string | null>, impliedBy: Record<string, Array<{ sourceDecisionId: string, sourceOptionId: string, targetOptionId: string }>>, disabledOptions: Record<string, Record<string, Array<{ sourceDecisionId: string, sourceOptionId: string }>>>, conflicts: string[], decisionConflicts: Record<string, string[]>, isSatisfiable: boolean, validCompletion: Record<string, string> | null, objectiveResult?: { sense: "min" | "max", objectiveValue: number | null, optimal: boolean } }}
 */
export function resolveMdoSatState(metadata, overrides = {}) {
  const { domainClauses, constraintRules, pbRules } = compileMdoClauses(metadata);
  const decisions = metadata.decisions;
  const decisionIds = Object.keys(decisions);
  const allConstraints = [
    ...domainClauses,
    ...constraintRules.map((r) => r.literals),
    ...pbRules,
  ];

  /** @type {Record<string, string | null>} */
  const effectiveSelections = {};
  for (const id of decisionIds) {
    effectiveSelections[id] = Object.prototype.hasOwnProperty.call(overrides, id)
      ? overrides[id]
      : decisions[id].selected;
  }

  // Unit-propagate positive implications & single-viable-option PB bounds onto unselected open decisions
  /** @type {Record<string, string[]>} */
  const propViable = {};
  for (const id of decisionIds) {
    const sel = effectiveSelections[id];
    propViable[id] = typeof sel === "string" ? [sel] : Object.keys(decisions[id].options);
  }

  for (let pass = 0; pass < Math.max(1, decisionIds.length * 2); pass += 1) {
    let changed = false;

    for (const rule of constraintRules) {
      let satisfied = false;
      /** @type {Array<{ decisionId: string, optionId: string, negated: boolean }>} */
      const unassigned = [];
      for (const lit of rule.literals) {
        const val = evalSolverLiteral(lit, effectiveSelections);
        if (val === true) {
          satisfied = true;
          break;
        }
        if (val === null) {
          unassigned.push(lit);
        }
      }
      if (!satisfied && unassigned.length === 1 && !unassigned[0].negated) {
        const targetId = unassigned[0].decisionId;
        const hasOverride = Object.prototype.hasOwnProperty.call(overrides, targetId);
        if (
          decisions[targetId].status === "open" &&
          !hasOverride &&
          effectiveSelections[targetId] === null
        ) {
          effectiveSelections[targetId] = unassigned[0].optionId;
          propViable[targetId] = [unassigned[0].optionId];
          changed = true;
        }
      }
    }

    for (const pbRule of pbRules) {
      if (pbRule.compiled.auxVars.length > 0 || pbRule.compiled.pbReified.length > 0) {
        continue;
      }
      for (const pbLe of pbRule.compiled.pbConstraints) {
        const { minSum, maxSum, groupInfo } = computePbLeBounds(
          pbLe,
          effectiveSelections,
          {},
          propViable
        );
        if (minSum > 0 || maxSum <= 0) continue;
        for (const grp of groupInfo) {
          const targetId = grp.decisionId;
          const hasOverride = Object.prototype.hasOwnProperty.call(overrides, targetId);
          if (
            decisions[targetId].status !== "open" ||
            hasOverride ||
            effectiveSelections[targetId] !== null
          ) {
            continue;
          }
          const kept = propViable[targetId].filter(
            (optId) => minSum - grp.minOpt + (grp.optDeltas.get(optId) ?? 0) <= 0
          );
          if (kept.length > 0 && kept.length < propViable[targetId].length) {
            propViable[targetId] = kept;
            if (kept.length === 1) {
              effectiveSelections[targetId] = kept[0];
              changed = true;
            }
          }
        }
      }
    }

    if (!changed) {
      break;
    }
  }

  /** @type {Record<string, Array<{ sourceDecisionId: string, sourceOptionId: string, targetOptionId: string }>>} */
  const impliedBy = {};
  /** @type {Record<string, Record<string, Array<{ sourceDecisionId: string, sourceOptionId: string }>>>} */
  const disabledOptions = {};
  /** @type {Record<string, string[]>} */
  const decisionConflicts = {};
  for (const id of decisionIds) {
    impliedBy[id] = [];
    disabledOptions[id] = {};
    decisionConflicts[id] = [];
  }

  /** @type {string[]} */
  const conflicts = [];
  /** @type {Record<string, Set<string>>} */
  const conflictSets = {};
  for (const id of decisionIds) {
    conflictSets[id] = new Set();
  }

  // Evaluate every compiled CNF rule symmetrically
  for (const rule of constraintRules) {
    const allFalse = rule.literals.every((lit) => evalSolverLiteral(lit, effectiveSelections) === false);
    if (!allFalse) {
      continue;
    }
    conflicts.push(rule.message);

    const involvedIds = Array.from(new Set(rule.literals.map((l) => l.decisionId)));
    const openInvolved = involvedIds.filter((id) => decisions[id].status === "open");
    const blameIds = openInvolved.length > 0 ? openInvolved : involvedIds;
    for (const id of blameIds) {
      conflictSets[id].add(rule.message);
    }
  }

  // Evaluate every compiled PB rule symmetrically
  for (const pbRule of pbRules) {
    const truth = evaluateConstraintAstKleene(pbRule.ast, decisions, effectiveSelections);
    if (truth !== false) {
      continue;
    }
    conflicts.push(pbRule.message);

    const selectedInvolved = pbRule.involvedDecisions.filter(
      (id) => effectiveSelections[id] !== null && effectiveSelections[id] !== undefined
    );
    const pool = selectedInvolved.length > 0 ? selectedInvolved : pbRule.involvedDecisions;
    const openInvolved = pool.filter((id) => decisions[id].status === "open");
    const blameIds = openInvolved.length > 0 ? openInvolved : pool;
    for (const id of blameIds) {
      conflictSets[id].add(pbRule.message);
    }
  }

  // Also check if current selections have no valid PB+SAT completion (multi-way deadlock)
  const satCheck = solveSatAssignment(decisions, allConstraints, effectiveSelections);
  if (!satCheck.satisfiable && conflicts.length === 0) {
    const deadlockMsg = "Current combination of selections leaves no valid completion for remaining open decisions.";
    conflicts.push(deadlockMsg);
    for (const id of decisionIds) {
      if (decisions[id].status === "open" && effectiveSelections[id] !== null) {
        conflictSets[id].add(deadlockMsg);
      }
    }
  }

  for (const id of decisionIds) {
    decisionConflicts[id] = Array.from(conflictSets[id]);
  }

  /** @type {{ sense: "min" | "max", objectiveValue: number | null, optimal: boolean } | undefined} */
  let objectiveResult;
  let validCompletion = satCheck.assignment;
  if (metadata.objective !== undefined) {
    if (satCheck.satisfiable) {
      const optRes = optimizePbAssignment(metadata, metadata.objective, effectiveSelections);
      validCompletion = optRes.assignment;
      objectiveResult = {
        sense: optRes.sense,
        objectiveValue: optRes.objectiveValue,
        optimal: optRes.optimal,
      };
    } else {
      const sense =
        satIsPlainObject(metadata.objective) &&
        (typeof metadata.objective.maximize === "string" || metadata.objective.sense === "max")
          ? "max"
          : typeof metadata.objective === "string" && /^\s*max/i.test(metadata.objective)
            ? "max"
            : "min";
      objectiveResult = { sense, objectiveValue: null, optimal: false };
    }
  }

  return {
    effectiveSelections,
    impliedBy,
    disabledOptions,
    conflicts,
    decisionConflicts,
    isSatisfiable: satCheck.satisfiable,
    validCompletion,
    ...(objectiveResult !== undefined ? { objectiveResult } : {}),
  };
}

/**
 * Checks whether picking `candidateOptionId` for `decisionId` would conflict with other
 * currently selected decisions or leave the document unsatisfiable under CNF + PB constraints.
 * @param {{ decisions: Record<string, any>, constraints?: string[] }} metadata
 * @param {Record<string, string | null>} currentSelections
 * @param {string} decisionId
 * @param {string} candidateOptionId
 * @returns {{ wouldConflict: boolean, reasons: string[] }}
 */
export function evaluateOptionCandidate(metadata, currentSelections, decisionId, candidateOptionId) {
  const { domainClauses, constraintRules, pbRules } = compileMdoClauses(metadata);
  const allConstraints = [
    ...domainClauses,
    ...constraintRules.map((r) => r.literals),
    ...pbRules,
  ];

  /** @type {Record<string, string | null>} */
  const testSelections = { ...currentSelections, [decisionId]: candidateOptionId };
  /** @type {string[]} */
  const reasons = [];

  for (const rule of constraintRules) {
    const touchesCandidate = rule.literals.some((l) => l.decisionId === decisionId);
    if (!touchesCandidate) continue;
    const allFalse = rule.literals.every((lit) => evalSolverLiteral(lit, testSelections) === false);
    if (allFalse) {
      reasons.push(rule.message);
    }
  }

  for (const pbRule of pbRules) {
    if (!pbRule.involvedDecisions.includes(decisionId)) continue;
    const truth = evaluateConstraintAstKleene(pbRule.ast, metadata.decisions, testSelections);
    if (truth === false) {
      reasons.push(pbRule.message);
    }
  }

  if (reasons.length === 0) {
    const baselineWithoutDecision = { ...currentSelections, [decisionId]: null };
    const baselineSat = solveSatAssignment(metadata.decisions, allConstraints, baselineWithoutDecision);
    if (baselineSat.satisfiable) {
      const sat = solveSatAssignment(metadata.decisions, allConstraints, testSelections);
      if (!sat.satisfiable) {
        reasons.push("Leads to an unsatisfiable combination with remaining decisions.");
      }
    }
  }

  return {
    wouldConflict: reasons.length > 0,
    reasons,
  };
}

/**
 * Checks whether `decisionId` can be locked to `candidateOptionId` without making
 * the PB + SAT constraint system unsatisfiable together with all already-locked decisions.
 * @param {{ decisions: Record<string, any>, constraints?: string[] }} metadata
 * @param {string} decisionId
 * @param {string} candidateOptionId
 * @returns {{ canLock: boolean, reason: string | null }}
 */
export function canLockDecision(metadata, decisionId, candidateOptionId) {
  const { domainClauses, constraintRules, pbRules } = compileMdoClauses(metadata);
  const decisionDef = metadata.decisions[decisionId];
  if (!decisionDef) {
    throw new Error(`CRITICAL: Unknown decision '${decisionId}' in canLockDecision.`);
  }
  if (typeof candidateOptionId !== "string" || !Object.prototype.hasOwnProperty.call(decisionDef.options, candidateOptionId)) {
    throw new Error(
      `CRITICAL: Unknown option '${String(candidateOptionId)}' for decision '${decisionId}' in canLockDecision.`
    );
  }

  const allConstraints = [
    ...domainClauses,
    ...constraintRules.map((r) => r.literals),
    ...pbRules,
  ];

  /** @type {Record<string, string>} */
  const lockedFixed = {};
  for (const [id, d] of Object.entries(metadata.decisions)) {
    if (d.status === "locked" && typeof d.selected === "string") {
      lockedFixed[id] = d.selected;
    }
  }
  lockedFixed[decisionId] = candidateOptionId;

  const sat = solveSatAssignment(metadata.decisions, allConstraints, lockedFixed);
  if (!sat.satisfiable) {
    return {
      canLock: false,
      reason: "Cannot lock: no valid assignment satisfies all constraints with existing locked choices.",
    };
  }
  return { canLock: true, reason: null };
}
