/**
 * Zero-dependency Pseudo-Boolean (PB) & SAT constraint compiler and domain-consistent
 * DPLL+PB solver for .mdo and .opt.md.
 * Shared as the single source of truth between Node validation/CLI and the browser explorer.
 */

const LINEAR_NODE_TYPES = new Set([
  "number",
  "num_var",
  "linear_add",
  "linear_sub",
  "linear_mul",
  "linear_div",
  "linear_neg",
]);

const ONE_HOT_DOMAIN_LIMIT = 32;
const BIT_AUX_PREFIX = "__bit:";
const POW2 = Array.from({ length: 32 }, (_, k) => 2 ** k);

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
  if (
    node.type === "linear_add" ||
    node.type === "linear_sub" ||
    node.type === "linear_mul" ||
    node.type === "linear_div"
  ) {
    return (
      isPureNumericAst(/** @type {Record<string, unknown>} */ (node.left)) &&
      isPureNumericAst(/** @type {Record<string, unknown>} */ (node.right))
    );
  }
  return false;
}

/**
 * Checks whether an AST subtree contains any non-linear division (a `linear_div`
 * whose denominator is not a pure numeric expression).
 * @param {Record<string, unknown>} node
 * @returns {boolean}
 */
export function hasNonLinearDivisionAst(node) {
  if (!satIsPlainObject(node)) {
    return false;
  }
  if (node.type === "linear_div") {
    const rNode = /** @type {Record<string, unknown>} */ (node.right);
    if (!isPureNumericAst(rNode)) {
      return true;
    }
    return hasNonLinearDivisionAst(/** @type {Record<string, unknown>} */ (node.left));
  }
  if (node.type === "linear_neg" || node.type === "not") {
    return hasNonLinearDivisionAst(/** @type {Record<string, unknown>} */ (node.child));
  }
  if (satIsPlainObject(node.left) && hasNonLinearDivisionAst(node.left)) {
    return true;
  }
  if (satIsPlainObject(node.right) && hasNonLinearDivisionAst(node.right)) {
    return true;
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
  if (node.type === "linear_div") {
    if (r === 0) {
      throw new Error("CRITICAL: Division by zero in numeric expression.");
    }
    return l / r;
  }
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
    if (ch === "/") {
      tokens.push({ type: "SLASH", value: "/" });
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
 * Checks whether a decision config represents a bounded integer or discrete numeric decision.
 * @param {unknown} decisionDef
 * @returns {boolean}
 */
export function isNumericDecision(decisionDef) {
  return (
    satIsPlainObject(decisionDef) &&
    (decisionDef.type === "integer" || decisionDef.type === "number")
  );
}

/**
 * Cleans tiny floating-point rounding noise and normalizes `-0` to `0`.
 * @param {number} num
 * @returns {number}
 */
function cleanNumericScalar(num) {
  const r = Math.round(num * 1e12) / 1e12;
  return Object.is(r, -0) ? 0 : r;
}

/**
 * Builds the auxiliary variable name for bit `bitIndex` of binary-encoded numeric decision `decisionId`.
 * @param {string} decisionId
 * @param {number} bitIndex
 * @returns {string}
 */
function makeBitAuxVar(decisionId, bitIndex) {
  return `${BIT_AUX_PREFIX}${decisionId}:${bitIndex}`;
}

/**
 * Parses a `__bit:<decisionId>:<bitIndex>` auxiliary variable name, or returns `null`.
 * @param {string} auxVar
 * @returns {{ decisionId: string, bitIndex: number } | null}
 */
function parseBitAuxVar(auxVar) {
  if (typeof auxVar !== "string" || !auxVar.startsWith(BIT_AUX_PREFIX)) {
    return null;
  }
  const sep = auxVar.lastIndexOf(":");
  if (sep <= BIT_AUX_PREFIX.length) {
    return null;
  }
  const decisionId = auxVar.slice(BIT_AUX_PREFIX.length, sep);
  const bitIndex = Number(auxVar.slice(sep + 1));
  if (!decisionId || !Number.isInteger(bitIndex) || bitIndex < 0) {
    return null;
  }
  return { decisionId, bitIndex };
}

/**
 * Computes canonical domain & PB/SAT encoding metadata for a numeric decision (`one_hot` for `|D| <= 32`
 * or non-uniform discrete lists; `binary` with `ceil(log2 |D|)` bits for large uniform ranges).
 * @param {Record<string, any>} decisionDef
 * @returns {{
 *   type: "integer" | "number",
 *   encoding: "one_hot" | "binary",
 *   min: number,
 *   max: number,
 *   step: number | null,
 *   count: number,
 *   bitCount: number,
 *   scale: number,
 *   scaledMin: number,
 *   scaledMax: number,
 *   scaledStep: number | null,
 *   values: number[] | null
 * }}
 */
export function getNumericDomainInfo(decisionDef) {
  if (!isNumericDecision(decisionDef)) {
    throw new TypeError("CRITICAL: getNumericDomainInfo requires a numeric decision definition.");
  }
  const numType = decisionDef.type === "integer" ? "integer" : "number";

  if (Array.isArray(decisionDef.values)) {
    const sorted = [...decisionDef.values]
      .map((v) => cleanNumericScalar(Number(v)))
      .sort((a, b) => a - b);
    const count = sorted.length;
    if (count < 2) {
      throw new Error("CRITICAL: Numeric decision 'values' must contain at least 2 distinct numbers.");
    }
    const min = sorted[0];
    const max = sorted[count - 1];
    const { scale, scaled } = scaleToExactIntegers(sorted);
    if (count > ONE_HOT_DOMAIN_LIMIT) {
      const stepScaled = scaled[1] - scaled[0];
      const isUniform =
        stepScaled > 0 &&
        scaled.every((val, idx) => idx === 0 || val - scaled[idx - 1] === stepScaled);
      if (isUniform) {
        const bitCount = Math.ceil(Math.log2(count));
        return {
          type: numType,
          encoding: "binary",
          min,
          max,
          step: cleanNumericScalar(stepScaled / scale),
          count,
          bitCount,
          scale,
          scaledMin: scaled[0],
          scaledMax: scaled[count - 1],
          scaledStep: stepScaled,
          values: sorted,
        };
      }
    }
    return {
      type: numType,
      encoding: "one_hot",
      min,
      max,
      step: null,
      count,
      bitCount: 0,
      scale,
      scaledMin: scaled[0],
      scaledMax: scaled[count - 1],
      scaledStep: null,
      values: sorted,
    };
  }

  const rawMin = Number(decisionDef.min);
  const rawMax = Number(decisionDef.max);
  const rawStep = decisionDef.step !== undefined ? Number(decisionDef.step) : 1;
  if (!Number.isFinite(rawMin) || !Number.isFinite(rawMax) || !Number.isFinite(rawStep) || rawStep <= 0 || rawMax <= rawMin) {
    throw new Error("CRITICAL: Numeric decision requires finite min < max and positive step.");
  }
  const min = cleanNumericScalar(rawMin);
  const max = cleanNumericScalar(rawMax);
  const step = cleanNumericScalar(rawStep);
  const { scale, scaled } = scaleToExactIntegers([min, max, step]);
  const [scaledMin, scaledMax, scaledStep] = scaled;
  const count = Math.floor((scaledMax - scaledMin) / scaledStep) + 1;
  if (count < 2) {
    throw new Error("CRITICAL: Numeric decision domain must contain at least 2 values.");
  }
  if (count > POW2[30]) {
    throw new Error("CRITICAL: Numeric decision domain exceeds maximum supported cardinality (2^30).");
  }

  if (count <= ONE_HOT_DOMAIN_LIMIT) {
    const values = Array.from({ length: count }, (_, idx) =>
      cleanNumericScalar((scaledMin + idx * scaledStep) / scale)
    );
    return {
      type: numType,
      encoding: "one_hot",
      min,
      max: values[values.length - 1],
      step,
      count,
      bitCount: 0,
      scale,
      scaledMin,
      scaledMax: scaledMin + (count - 1) * scaledStep,
      scaledStep,
      values,
    };
  }

  const bitCount = Math.ceil(Math.log2(count));
  const effectiveScaledMax = scaledMin + (count - 1) * scaledStep;
  return {
    type: numType,
    encoding: "binary",
    min,
    max: cleanNumericScalar(effectiveScaledMax / scale),
    step,
    count,
    bitCount,
    scale,
    scaledMin,
    scaledMax: effectiveScaledMax,
    scaledStep,
    values: null,
  };
}

/**
 * Returns the domain number at 0-based grid index `idx`.
 * @param {ReturnType<typeof getNumericDomainInfo>} domain
 * @param {number} idx
 * @returns {number}
 */
export function getNumericValueAtIndex(domain, idx) {
  if (domain.values) {
    return domain.values[idx];
  }
  const scaledStep = /** @type {number} */ (domain.scaledStep);
  return cleanNumericScalar((domain.scaledMin + idx * scaledStep) / domain.scale);
}

/**
 * Returns the 0-based grid index of `rawVal` inside `domain`, or `-1` if `rawVal` is not in the domain.
 * @param {ReturnType<typeof getNumericDomainInfo>} domain
 * @param {unknown} rawVal
 * @returns {number}
 */
export function getNumericIndexOfValue(domain, rawVal) {
  if (typeof rawVal !== "number" || !Number.isFinite(rawVal)) {
    return -1;
  }
  if (domain.type === "integer" && !Number.isSafeInteger(rawVal)) {
    return -1;
  }
  const val = cleanNumericScalar(rawVal);
  if (domain.values && domain.scaledStep === null) {
    return domain.values.findIndex((v) => Math.abs(v - val) <= 1e-11);
  }
  const scaledStep = /** @type {number} */ (domain.scaledStep);
  const scaledVal = Math.round(val * domain.scale);
  if (!Number.isSafeInteger(scaledVal) || Math.abs(scaledVal / domain.scale - val) > 1e-9) {
    return -1;
  }
  if (scaledVal < domain.scaledMin || scaledVal > domain.scaledMax) {
    return -1;
  }
  const diff = scaledVal - domain.scaledMin;
  if (diff % scaledStep !== 0) {
    return -1;
  }
  const idx = diff / scaledStep;
  return idx >= 0 && idx < domain.count ? idx : -1;
}

/**
 * Checks whether `rawVal` is a valid member of a numeric decision's domain.
 * @param {Record<string, any>} decisionDef
 * @param {unknown} rawVal
 * @returns {boolean}
 */
export function isNumericDecisionValueValid(decisionDef, rawVal) {
  if (!isNumericDecision(decisionDef)) {
    return false;
  }
  return getNumericIndexOfValue(getNumericDomainInfo(decisionDef), rawVal) >= 0;
}

/**
 * Computes the next (`direction > 0`) or previous (`direction < 0`) feasible value for a numeric stepper,
 * or `null` when already at the boundary.
 * @param {Record<string, any>} decisionDef
 * @param {number | null} currentVal
 * @param {1 | -1} direction
 * @param {{ min?: number, max?: number, viableValues?: number[] }} [bounds]
 * @returns {number | null}
 */
export function getAdjacentNumericValue(decisionDef, currentVal, direction, bounds) {
  const domain = getNumericDomainInfo(decisionDef);
  if (bounds && Array.isArray(bounds.viableValues)) {
    const viable = bounds.viableValues;
    if (viable.length === 0) return null;
    if (currentVal === null || currentVal === undefined) {
      return direction > 0 ? viable[0] : viable[viable.length - 1];
    }
    if (direction > 0) {
      const next = viable.find((v) => v > currentVal + 1e-11);
      return next !== undefined ? next : null;
    }
    for (let i = viable.length - 1; i >= 0; i -= 1) {
      if (viable[i] < currentVal - 1e-11) {
        return viable[i];
      }
    }
    return null;
  }

  const loVal = bounds && typeof bounds.min === "number" ? bounds.min : domain.min;
  const hiVal = bounds && typeof bounds.max === "number" ? bounds.max : domain.max;
  const rawLoIdx = getNumericIndexOfValue(domain, loVal);
  const rawHiIdx = getNumericIndexOfValue(domain, hiVal);
  const loIdx = rawLoIdx >= 0 ? rawLoIdx : 0;
  const hiIdx = rawHiIdx >= 0 ? rawHiIdx : domain.count - 1;
  if (loIdx > hiIdx) {
    return null;
  }
  if (currentVal === null || currentVal === undefined) {
    return getNumericValueAtIndex(domain, direction > 0 ? loIdx : hiIdx);
  }
  const curIdx = getNumericIndexOfValue(domain, currentVal);
  if (curIdx < 0) {
    return getNumericValueAtIndex(domain, direction > 0 ? loIdx : hiIdx);
  }
  const nextIdx = curIdx + (direction > 0 ? 1 : -1);
  if (nextIdx < loIdx || nextIdx > hiIdx) {
    return null;
  }
  return getNumericValueAtIndex(domain, nextIdx);
}

/**
 * Expands `<decisionId>.<attrName>` into a weighted linear AST over `<decisionId>`'s options
 * (or scales a numeric decision by its per-unit `attributes[attrName]`),
 * requiring every option on `<decisionId>` to define `attributes[attrName]` as a finite number.
 * @param {string} decisionId
 * @param {string} attrName
 * @param {Record<string, Record<string, unknown>>} decisions
 * @param {string} expr
 * @returns {Record<string, unknown>}
 */
function buildDecisionAttributeAst(decisionId, attrName, decisions, expr) {
  const decisionDef = decisions[decisionId];
  if (!satIsPlainObject(decisionDef)) {
    throw new Error(
      `CRITICAL: Constraint '${expr}' references unknown decision '${decisionId}'.`
    );
  }
  if (isNumericDecision(decisionDef)) {
    const attrs = satIsPlainObject(decisionDef.attributes) ? decisionDef.attributes : null;
    if (!attrs || !Object.prototype.hasOwnProperty.call(attrs, attrName)) {
      throw new Error(
        `CRITICAL: Constraint '${expr}' references attribute '${decisionId}.${attrName}', which is missing on numeric decision '${decisionId}'.`
      );
    }
    const val = attrs[attrName];
    if (typeof val !== "number" || !Number.isFinite(val)) {
      throw new TypeError(
        `CRITICAL: Constraint '${expr}' requires numeric attribute '${decisionId}.${attrName}', but numeric decision '${decisionId}' has ${typeof val} value.`
      );
    }
    return {
      type: "linear_mul",
      left: { type: "number", value: val, raw: String(val) },
      right: { type: "num_var", decisionId, domain: getNumericDomainInfo(decisionDef) },
      attrMeta: { kind: "attr_ref", decisionId, attribute: attrName },
    };
  }
  if (!satIsPlainObject(decisionDef.options)) {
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
 * @param {Record<string, Record<string, unknown>>} decisions
 * @param {string} expr
 * @returns {Record<string, unknown>}
 */
function buildAttributeSumAst(attrName, decisions, expr) {
  /** @type {Array<Record<string, unknown>>} */
  const decisionNodes = [];
  for (const [decisionId, decisionDef] of Object.entries(decisions)) {
    if (!satIsPlainObject(decisionDef)) {
      continue;
    }
    if (isNumericDecision(decisionDef)) {
      if (
        satIsPlainObject(decisionDef.attributes) &&
        Object.prototype.hasOwnProperty.call(decisionDef.attributes, attrName)
      ) {
        decisionNodes.push(buildDecisionAttributeAst(decisionId, attrName, decisions, expr));
      }
      continue;
    }
    if (!satIsPlainObject(decisionDef.options)) {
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
 * @param {Record<string, any>} decisions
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
    while (peek() && (peek().type === "STAR" || peek().type === "SLASH")) {
      const opTok = consume();
      const right = parseUnary();
      if (opTok.type === "STAR") {
        if (!isPureNumericAst(left) && !isPureNumericAst(right)) {
          throw new Error(
            `CRITICAL: Non-linear multiplication is not supported in constraint '${expr}' (use '&&' for conjunctions).`
          );
        }
        left = { type: "linear_mul", left, right };
      } else {
        if (isPureNumericAst(right)) {
          const denom = evalPureNumericAst(right);
          if (denom === 0) {
            throw new Error(`CRITICAL: Division by zero in expression '${expr}'.`);
          }
        } else if (mode.requireBoolean) {
          throw new Error(
            `CRITICAL: Non-linear division is not supported in constraint '${expr}'.`
          );
        }
        left = { type: "linear_div", left, right };
      }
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
      const decisionDef = decisions[decTok.value];
      if (isNumericDecision(decisionDef)) {
        return {
          type: "num_var",
          decisionId: decTok.value,
          domain: getNumericDomainInfo(decisionDef),
        };
      }
      if (!opTok || (opTok.type !== "EQ" && opTok.type !== "NEQ")) {
        if (satIsPlainObject(decisionDef) && decisionDef.type === "boolean") {
          return { type: "atom", decisionId: decTok.value, optionId: "true" };
        }
        if (!decisionDef) {
          throw new Error(
            `CRITICAL: Constraint '${expr}' references unknown decision '${decTok.value}'.`
          );
        }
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

      if (!decisionDef) {
        throw new Error(
          `CRITICAL: Constraint '${expr}' references unknown decision '${decTok.value}'.`
        );
      }
      if (!satIsPlainObject(decisionDef.options) || !Object.prototype.hasOwnProperty.call(decisionDef.options, optTok.value)) {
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
 * @param {Record<string, any>} decisions
 * @returns {Record<string, unknown>}
 */
export function parseConstraintExpr(expr, decisions) {
  return parseExprInternal(expr, decisions, { requireBoolean: true });
}

/**
 * Parses a weighted linear objective expression (e.g. "10 * (lang == cpp) + 5 * (state_store == rocksdb)")
 * and returns its AST and normalized linear representation.
 * @param {string} expr
 * @param {Record<string, any>} decisions
 * @returns {{ ast: Record<string, unknown>, linear: { constant: number, terms: Array<{ coeff: number, expr: Record<string, unknown> }> } }}
 */
export function parseLinearExpr(expr, decisions) {
  const ast = parseExprInternal(expr, decisions, { requireBoolean: false });
  const linear = normalizeLinearAst(ast);
  return { ast, linear };
}

/**
 * Parses a `<Value>` arithmetic/attribute expression (supporting `+`, `-`, `*`, and `/`)
 * and returns its AST along with its normalized linear form when linear (or `null` when
 * non-linear division is present).
 * @param {string} expr
 * @param {Record<string, any>} decisions
 * @returns {{ ast: Record<string, unknown>, linear: { constant: number, terms: Array<{ coeff: number, expr: Record<string, unknown> }> } | null }}
 */
export function parseValueExpr(expr, decisions) {
  const ast = parseExprInternal(expr, decisions, { requireBoolean: false });
  const linear = hasNonLinearDivisionAst(ast) ? null : normalizeLinearAst(ast);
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
    if ((node.type === "atom" || node.type === "num_var") && typeof node.decisionId === "string") {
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
 * @param {Record<string, any>} decisions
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
    if (node.type === "num_var") {
      const decId = /** @type {string} */ (node.decisionId);
      const d = decisions[decId];
      return d && typeof d.label === "string" && d.label.trim() ? d.label.trim() : decId;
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
        child.type !== "num_var" &&
        !satIsPlainObject(child.attrMeta) &&
        child.type !== "linear_mul" &&
        child.type !== "linear_div";
      const inner = fmt(child, "linear_neg");
      return needsParens ? `-(${inner})` : `-${inner}`;
    }
    if (node.type === "linear_mul") {
      const left = /** @type {Record<string, unknown>} */ (node.left);
      const right = /** @type {Record<string, unknown>} */ (node.right);
      const lAtomic =
        left.type === "number" || left.type === "num_var" || satIsPlainObject(left.attrMeta);
      const rAtomic =
        right.type === "number" || right.type === "num_var" || satIsPlainObject(right.attrMeta);
      const lStr = lAtomic ? fmt(left, "linear_mul") : `(${fmt(left, "linear_mul")})`;
      const rStr = rAtomic ? fmt(right, "linear_mul") : `(${fmt(right, "linear_mul")})`;
      return `${lStr} × ${rStr}`;
    }
    if (node.type === "linear_div") {
      const left = /** @type {Record<string, unknown>} */ (node.left);
      const right = /** @type {Record<string, unknown>} */ (node.right);
      const lAtomic =
        left.type === "number" ||
        left.type === "num_var" ||
        satIsPlainObject(left.attrMeta) ||
        left.type === "linear_mul" ||
        left.type === "linear_div";
      const rAtomic =
        right.type === "number" || right.type === "num_var" || satIsPlainObject(right.attrMeta);
      const lStr = lAtomic ? fmt(left, "linear_div") : `(${fmt(left, "linear_div")})`;
      const rStr = rAtomic ? fmt(right, "linear_div") : `(${fmt(right, "linear_div")})`;
      return `${lStr} / ${rStr}`;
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
 * @param {Record<string, any>} decisions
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
    if (cur.type === "linear_div") {
      const lNode = /** @type {Record<string, unknown>} */ (cur.left);
      const rNode = /** @type {Record<string, unknown>} */ (cur.right);
      if (isPureNumericAst(rNode)) {
        const divisor = evalPureNumericAst(rNode);
        if (divisor === 0) {
          throw new Error("CRITICAL: Division by zero encountered during normalization.");
        }
        const l = expand(lNode);
        return {
          constant: l.constant / divisor,
          terms: l.terms.map((t) => ({ coeff: t.coeff / divisor, expr: t.expr })),
        };
      }
      throw new Error("CRITICAL: Non-linear division encountered during normalization.");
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
    if (e.type === "num_var") {
      const key = `num:${String(e.decisionId)}`;
      const prev = simpleMap.get(key);
      if (prev) {
        prev.coeff += term.coeff;
      } else {
        simpleMap.set(key, { coeff: term.coeff, expr: e });
      }
    } else if (e.type === "atom") {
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
 * Groups one-hot decision atoms into `decisionGroups` and binary-encoded numeric bit terms into `binaryGroups`.
 * @param {number} constant
 * @param {Array<{ coeff: number, decisionId?: string, optionId?: string, auxVar?: string, negated: boolean }>} terms
 * @returns {{ kind: "pb_le", constant: number, terms: Array<{ coeff: number, decisionId?: string, optionId?: string, auxVar?: string, negated: boolean }>, decisionGroups: Array<{ decisionId: string, terms: Array<{ coeff: number, optionId: string, negated: boolean }> }>, binaryGroups: Array<{ decisionId: string, baseCoeff: number, bitCount: number }>, auxTerms: Array<{ coeff: number, auxVar: string, negated: boolean }> }}
 */
function buildCompiledPbLe(constant, terms) {
  /** @type {Map<string, Array<{ coeff: number, optionId: string, negated: boolean }>>} */
  const groupMap = new Map();
  /** @type {Map<string, Array<{ bitIndex: number, coeff: number, auxVar: string, negated: boolean }>>} */
  const bitMap = new Map();
  /** @type {Array<{ coeff: number, auxVar: string, negated: boolean }>} */
  const auxTerms = [];

  for (const t of terms) {
    if (t.coeff === 0) continue;
    if (t.auxVar) {
      const bitInfo = parseBitAuxVar(t.auxVar);
      if (bitInfo) {
        let bArr = bitMap.get(bitInfo.decisionId);
        if (!bArr) {
          bArr = [];
          bitMap.set(bitInfo.decisionId, bArr);
        }
        bArr.push({
          bitIndex: bitInfo.bitIndex,
          coeff: t.coeff,
          auxVar: t.auxVar,
          negated: t.negated,
        });
      } else {
        auxTerms.push({ coeff: t.coeff, auxVar: t.auxVar, negated: t.negated });
      }
    } else if (t.decisionId && t.optionId) {
      let arr = groupMap.get(t.decisionId);
      if (!arr) {
        arr = [];
        groupMap.set(t.decisionId, arr);
      }
      arr.push({ coeff: t.coeff, optionId: t.optionId, negated: t.negated });
    }
  }

  /** @type {Array<{ decisionId: string, baseCoeff: number, bitCount: number }>} */
  const binaryGroups = [];
  for (const [decisionId, bTerms] of bitMap.entries()) {
    const sorted = [...bTerms].sort((a, b) => a.bitIndex - b.bitIndex);
    const baseEntry = sorted[0];
    const isCanonical =
      baseEntry.bitIndex === 0 &&
      !baseEntry.negated &&
      sorted.every(
        (bt, idx) =>
          bt.bitIndex === idx &&
          !bt.negated &&
          bt.coeff === baseEntry.coeff * POW2[idx]
      );
    if (isCanonical) {
      binaryGroups.push({
        decisionId,
        baseCoeff: baseEntry.coeff,
        bitCount: sorted.length,
      });
    } else {
      for (const bt of bTerms) {
        auxTerms.push({ coeff: bt.coeff, auxVar: bt.auxVar, negated: bt.negated });
      }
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
    binaryGroups,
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
 * and reified `pb_reified` constraints with auxiliary Tseitin variables (and binary bit variables) as needed.
 * @param {Record<string, unknown>} ast
 * @param {string} [auxPrefix="__aux"]
 * @param {Record<string, any>} [decisions]
 * @returns {{ clauses: Array<Array<{ decisionId?: string, optionId?: string, auxVar?: string, negated: boolean }>>, pbConstraints: Array<ReturnType<typeof buildCompiledPbLe>>, pbReified: Array<{ kind: "pb_reified", auxVar: string, pos: ReturnType<typeof buildCompiledPbLe>, neg: ReturnType<typeof buildCompiledPbLe> }>, auxVars: string[] }}
 */
export function compileAstConstraints(ast, auxPrefix = "__aux", decisions) {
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
  /** @type {Set<string>} */
  const auxSet = new Set();

  const registerAux = (/** @type {string} */ name) => {
    if (!auxSet.has(name)) {
      auxSet.add(name);
      auxVars.push(name);
    }
  };

  const nextAux = () => {
    const name = `${auxPrefix}_${auxCounter}`;
    auxCounter += 1;
    registerAux(name);
    return name;
  };

  /**
   * Normalizes a linear AST and compiles numeric `num_var` terms (one-hot or binary) and compound boolean terms.
   * @param {Record<string, unknown>} leftNode
   * @param {Record<string, unknown>} rightNode
   * @param {"<=" | "<" | ">=" | ">"} operator
   * @returns {ReturnType<typeof buildCompiledPbLe>}
   */
  function compileSinglePbInequality(leftNode, rightNode, operator) {
    const linear = normalizeLinearAst({ type: "linear_sub", left: leftNode, right: rightNode });
    let floatConst = linear.constant;
    /** @type {Array<{ coeff: number, kind: "atom", decisionId: string, optionId: string } | { coeff: number, kind: "binary_num", decisionId: string, bitCount: number } | { coeff: number, kind: "expr", expr: Record<string, unknown> }>} */
    const expandedTerms = [];

    for (const term of linear.terms) {
      if (term.coeff === 0) continue;
      if (term.expr.type === "num_var") {
        const decId = String(term.expr.decisionId);
        const dom = satIsPlainObject(term.expr.domain)
          ? /** @type {ReturnType<typeof getNumericDomainInfo>} */ (term.expr.domain)
          : satIsPlainObject(decisions) && satIsPlainObject(decisions[decId])
            ? getNumericDomainInfo(decisions[decId])
            : null;
        if (!dom) {
          throw new Error(`CRITICAL: Missing numeric domain metadata for decision '${decId}'.`);
        }
        if (dom.encoding === "one_hot" && Array.isArray(dom.values)) {
          for (const v of dom.values) {
            if (v !== 0) {
              expandedTerms.push({
                coeff: term.coeff * v,
                kind: "atom",
                decisionId: decId,
                optionId: String(v),
              });
            }
          }
        } else {
          floatConst += term.coeff * dom.min;
          const stepVal = /** @type {number} */ (dom.step);
          expandedTerms.push({
            coeff: term.coeff * stepVal,
            kind: "binary_num",
            decisionId: decId,
            bitCount: dom.bitCount,
          });
        }
      } else {
        expandedTerms.push({ coeff: term.coeff, kind: "expr", expr: term.expr });
      }
    }

    const rawValues = [floatConst, ...expandedTerms.map((t) => t.coeff)];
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
    for (let idx = 0; idx < expandedTerms.length; idx += 1) {
      const item = expandedTerms[idx];
      const coeff = flipSign ? -intCoeffs[idx] : intCoeffs[idx];
      if (coeff === 0) continue;

      if (item.kind === "atom") {
        compiledTerms.push({
          coeff,
          decisionId: item.decisionId,
          optionId: item.optionId,
          negated: false,
        });
      } else if (item.kind === "binary_num") {
        for (let k = 0; k < item.bitCount; k += 1) {
          const bitCoeff = coeff * POW2[k];
          if (!Number.isSafeInteger(bitCoeff)) {
            throw new Error(
              `CRITICAL: Binary Pseudo-Boolean coefficient overflow on decision '${item.decisionId}'.`
            );
          }
          const bitVar = makeBitAuxVar(item.decisionId, k);
          registerAux(bitVar);
          compiledTerms.push({
            coeff: bitCoeff,
            auxVar: bitVar,
            negated: false,
          });
        }
      } else {
        const expr = item.expr;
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
 * @returns {{ domainClauses: Array<Array<{ decisionId?: string, optionId?: string, auxVar?: string, negated: boolean }>>, constraintRules: Array<{ id: string, kind: "constraint", message: string, literals: Array<{ decisionId?: string, optionId?: string, auxVar?: string, negated: boolean }> }>, pbRules: Array<{ id: string, kind: "pb", message: string, expression: string, ast: Record<string, unknown>, involvedDecisions: string[], compiled: ReturnType<typeof compileAstConstraints> }> }}
 */
export function compileMdoClauses(metadata) {
  if (!satIsPlainObject(metadata) || !satIsPlainObject(metadata.decisions)) {
    throw new TypeError("CRITICAL: metadata.decisions must be a plain object.");
  }

  const decisions = metadata.decisions;
  /** @type {Array<Array<{ decisionId?: string, optionId?: string, auxVar?: string, negated: boolean }>>} */
  const domainClauses = [];
  /** @type {Array<{ id: string, kind: "constraint", message: string, literals: Array<{ decisionId?: string, optionId?: string, auxVar?: string, negated: boolean }> }>} */
  const constraintRules = [];
  /** @type {Array<{ id: string, kind: "pb", message: string, expression: string, ast: Record<string, unknown>, involvedDecisions: string[], compiled: ReturnType<typeof compileAstConstraints> }>} */
  const pbRules = [];

  for (const [decisionId, decision] of Object.entries(decisions)) {
    if (isNumericDecision(decision)) {
      const dom = getNumericDomainInfo(decision);
      if (dom.encoding === "one_hot" && Array.isArray(dom.values)) {
        const optIds = dom.values.map(String);
        domainClauses.push(
          optIds.map((optionId) => ({ decisionId, optionId, negated: false }))
        );
        for (let i = 0; i < optIds.length; i += 1) {
          for (let j = i + 1; j < optIds.length; j += 1) {
            domainClauses.push([
              { decisionId, optionId: optIds[i], negated: true },
              { decisionId, optionId: optIds[j], negated: true },
            ]);
          }
        }
      } else {
        // Binary encoding x = min + step * sum_{k=0}^{b-1} 2^k b_k, enforcing sum_{k=0}^{b-1} 2^k b_k <= count - 1
        const maxIdx = dom.count - 1;
        for (let k = 0; k < dom.bitCount; k += 1) {
          const mBit = Math.floor(maxIdx / POW2[k]) % 2;
          if (mBit === 0) {
            /** @type {Array<{ auxVar: string, negated: boolean }>} */
            const upperClause = [{ auxVar: makeBitAuxVar(decisionId, k), negated: true }];
            for (let j = k + 1; j < dom.bitCount; j += 1) {
              if (Math.floor(maxIdx / POW2[j]) % 2 === 1) {
                upperClause.push({ auxVar: makeBitAuxVar(decisionId, j), negated: true });
              }
            }
            domainClauses.push(upperClause);
          }
        }
      }
      continue;
    }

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
      const compiled = compileAstConstraints(ast, `__pb_${idx}`, decisions);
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
 * @param {Record<string, string | number | null>} selections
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
    const isTrue = String(assigned) === optId;
    return lit.negated ? !isTrue : isTrue;
  }
  if (viable && viable[decId] && !viable[decId].includes(optId)) {
    return lit.negated ? true : false;
  }
  return null;
}

/**
 * Evaluates a single `pb_le` constraint's `[minSum, maxSum]` bounds under current assignments,
 * viable one-hot option masks, and binary numeric `[loIdx, hiIdx]` intervals.
 * @param {ReturnType<typeof buildCompiledPbLe>} pbLe
 * @param {Record<string, string | number | null>} assigned
 * @param {Record<string, boolean | null>} aux
 * @param {Record<string, string[]>} viable
 * @param {Record<string, { loIdx: number, hiIdx: number }>} [numBounds={}]
 * @returns {{ minSum: number, maxSum: number, groupInfo: Array<{ decisionId: string, minOpt: number, optDeltas: Map<string, number> }>, binaryInfo: Array<{ decisionId: string, baseCoeff: number, minContrib: number }> }}
 */
function computePbLeBounds(pbLe, assigned, aux, viable, numBounds = {}) {
  let minSum = pbLe.constant;
  let maxSum = pbLe.constant;
  /** @type {Array<{ decisionId: string, minOpt: number, optDeltas: Map<string, number> }>} */
  const groupInfo = [];
  /** @type {Array<{ decisionId: string, baseCoeff: number, minContrib: number }>} */
  const binaryInfo = [];

  for (const grp of pbLe.decisionGroups) {
    const fixedOpt = assigned[grp.decisionId];
    if (fixedOpt !== null && fixedOpt !== undefined) {
      const fixedKey = String(fixedOpt);
      let delta = 0;
      for (const t of grp.terms) {
        const isTrue = fixedKey === t.optionId;
        const val = t.negated ? !isTrue : isTrue;
        if (val) delta += t.coeff;
      }
      minSum += delta;
      maxSum += delta;
      continue;
    }

    const opts = viable[grp.decisionId] || [];
    if (opts.length === 0) {
      return { minSum: Infinity, maxSum: -Infinity, groupInfo: [], binaryInfo: [] };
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

  for (const binGrp of pbLe.binaryGroups || []) {
    const bounds = numBounds[binGrp.decisionId];
    if (bounds) {
      if (bounds.loIdx > bounds.hiIdx) {
        return { minSum: Infinity, maxSum: -Infinity, groupInfo: [], binaryInfo: [] };
      }
      const cLo = binGrp.baseCoeff * bounds.loIdx;
      const cHi = binGrp.baseCoeff * bounds.hiIdx;
      const minContrib = Math.min(cLo, cHi);
      const maxContrib = Math.max(cLo, cHi);
      minSum += minContrib;
      maxSum += maxContrib;
      binaryInfo.push({
        decisionId: binGrp.decisionId,
        baseCoeff: binGrp.baseCoeff,
        minContrib,
      });
    } else {
      for (let k = 0; k < binGrp.bitCount; k += 1) {
        const bitVar = makeBitAuxVar(binGrp.decisionId, k);
        const bitCoeff = binGrp.baseCoeff * POW2[k];
        const val = aux[bitVar];
        if (val === true) {
          minSum += bitCoeff;
          maxSum += bitCoeff;
        } else if (val === null || val === undefined) {
          minSum += Math.min(0, bitCoeff);
          maxSum += Math.max(0, bitCoeff);
        }
      }
    }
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

  return { minSum, maxSum, groupInfo, binaryInfo };
}

/**
 * Computes the tightest `[loIdx, hiIdx]` sub-interval consistent with assigned binary bit variables in `aux`.
 * Runs in `O(bitCount)` time.
 * @param {number} loIdx
 * @param {number} hiIdx
 * @param {number} bitCount
 * @param {string} decId
 * @param {Record<string, boolean | null>} aux
 * @returns {{ loIdx: number, hiIdx: number } | null}
 */
function tightenBoundsFromBits(loIdx, hiIdx, bitCount, decId, aux) {
  if (loIdx > hiIdx) {
    return null;
  }

  /**
   * @param {number} maxK
   * @returns {number}
   */
  function minSuffix(maxK) {
    let acc = 0;
    for (let j = maxK; j >= 0; j -= 1) {
      if (aux[makeBitAuxVar(decId, j)] === true) {
        acc += POW2[j];
      }
    }
    return acc;
  }

  /**
   * @param {number} maxK
   * @returns {number}
   */
  function maxSuffix(maxK) {
    let acc = 0;
    for (let j = maxK; j >= 0; j -= 1) {
      if (aux[makeBitAuxVar(decId, j)] !== false) {
        acc += POW2[j];
      }
    }
    return acc;
  }

  /**
   * @param {number} k
   * @returns {number | null}
   */
  function findMin(k) {
    if (k < 0) return 0;
    const lBit = Math.floor(loIdx / POW2[k]) % 2;
    const fixed = aux[makeBitAuxVar(decId, k)];
    if (lBit === 0) {
      if (fixed !== true) {
        const sub = findMin(k - 1);
        if (sub !== null) return sub;
      }
      if (fixed !== false) {
        return POW2[k] + minSuffix(k - 1);
      }
      return null;
    }
    if (fixed === false) return null;
    const sub = findMin(k - 1);
    return sub !== null ? POW2[k] + sub : null;
  }

  /**
   * @param {number} k
   * @returns {number | null}
   */
  function findMax(k) {
    if (k < 0) return 0;
    const hBit = Math.floor(hiIdx / POW2[k]) % 2;
    const fixed = aux[makeBitAuxVar(decId, k)];
    if (hBit === 1) {
      if (fixed !== false) {
        const sub = findMax(k - 1);
        if (sub !== null) return POW2[k] + sub;
      }
      if (fixed !== true) {
        return maxSuffix(k - 1);
      }
      return null;
    }
    if (fixed === true) return null;
    return findMax(k - 1);
  }

  const nextLo = findMin(bitCount - 1);
  if (nextLo === null || nextLo > hiIdx) {
    return null;
  }
  const nextHi = findMax(bitCount - 1);
  if (nextHi === null || nextHi < nextLo) {
    return null;
  }
  return { loIdx: nextLo, hiIdx: nextHi };
}

/**
 * Forces shared MSB prefix bits of `[loIdx, hiIdx]` into `aux`. Returns `{ ok: false }` on bit conflict.
 * @param {number} loIdx
 * @param {number} hiIdx
 * @param {number} bitCount
 * @param {string} decId
 * @param {Record<string, boolean | null>} aux
 * @returns {{ ok: boolean, changed: boolean }}
 */
function syncBitsFromBounds(loIdx, hiIdx, bitCount, decId, aux) {
  let changed = false;
  for (let k = bitCount - 1; k >= 0; k -= 1) {
    const lBit = Math.floor(loIdx / POW2[k]) % 2;
    const hBit = Math.floor(hiIdx / POW2[k]) % 2;
    if (lBit !== hBit) {
      break;
    }
    const bitVar = makeBitAuxVar(decId, k);
    const expected = lBit === 1;
    const cur = aux[bitVar];
    if (cur === null || cur === undefined) {
      aux[bitVar] = expected;
      changed = true;
    } else if (cur !== expected) {
      return { ok: false, changed };
    }
  }
  return { ok: true, changed };
}

/**
 * Evaluates a compiled PB/boolean AST (`pb`, `not`, `and`, `or`, `implies`, `iff`, `atom`)
 * under a partial decision assignment using 3-valued PB interval bounds (`true | false | null`).
 * @param {Record<string, unknown>} ast
 * @param {Record<string, any>} decisions
 * @param {Record<string, string | number | null>} selections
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
  /** @type {Record<string, string | number | null>} */
  const normalizedSel = {};
  /** @type {Record<string, { loIdx: number, hiIdx: number }>} */
  const numBounds = {};

  for (const [id, d] of Object.entries(decisions)) {
    const sel = selections[id];
    if (isNumericDecision(d)) {
      const dom = getNumericDomainInfo(d);
      const parsedNum =
        typeof sel === "number"
          ? cleanNumericScalar(sel)
          : typeof sel === "string" && sel.trim() !== ""
            ? cleanNumericScalar(Number(sel))
            : null;
      const idx = parsedNum !== null ? getNumericIndexOfValue(dom, parsedNum) : -1;
      normalizedSel[id] = idx >= 0 ? getNumericValueAtIndex(dom, idx) : null;
      if (dom.encoding === "one_hot" && Array.isArray(dom.values)) {
        viable[id] =
          normalizedSel[id] !== null ? [String(normalizedSel[id])] : dom.values.map(String);
      } else {
        viable[id] = [];
        numBounds[id] =
          idx >= 0 ? { loIdx: idx, hiIdx: idx } : { loIdx: 0, hiIdx: dom.count - 1 };
      }
    } else {
      normalizedSel[id] = typeof sel === "string" ? sel : null;
      viable[id] = typeof sel === "string" ? [sel] : Object.keys(/** @type {Record<string, unknown>} */ (d.options));
    }
  }

  const domainOnly = compileMdoClauses({ decisions, constraints: [] }).domainClauses;

  /**
   * @param {Record<string, unknown>} node
   * @returns {boolean | null}
   */
  function evalNode(node) {
    if (node.type === "atom") {
      const sel = normalizedSel[String(node.decisionId)];
      return sel === null ? null : String(sel) === String(node.optionId);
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
      const compiledPos = compileAstConstraints(node, "__eval_pos", decisions);
      const compiledNeg = compileAstConstraints({ type: "not", child: node }, "__eval_neg", decisions);

      // Fast bound check when PB reduces directly to pbConstraints with no Tseitin auxVars
      if (
        compiledPos.auxVars.every((v) => parseBitAuxVar(v) !== null) &&
        compiledPos.clauses.length === 0 &&
        compiledPos.pbReified.length === 0 &&
        compiledPos.pbConstraints.length > 0
      ) {
        let allTrue = true;
        for (const pbLe of compiledPos.pbConstraints) {
          const b = computePbLeBounds(pbLe, normalizedSel, {}, viable, numBounds);
          if (b.minSum > 0) return false;
          if (b.maxSum > 0) allTrue = false;
        }
        if (allTrue) return true;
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
      const pbItem = /** @type {ReturnType<typeof buildCompiledPbLe>} */ (item);
      pbConstraints.push(pbItem);
      for (const t of pbItem.terms || []) {
        if (typeof t.auxVar === "string") auxSet.add(t.auxVar);
      }
      return;
    }
    if (item.kind === "pb_reified") {
      const r = /** @type {{ kind: "pb_reified", auxVar: string, pos: ReturnType<typeof buildCompiledPbLe>, neg: ReturnType<typeof buildCompiledPbLe> }} */ (item);
      pbReified.push(r);
      auxSet.add(r.auxVar);
      for (const t of r.pos.terms || []) {
        if (typeof t.auxVar === "string") auxSet.add(t.auxVar);
      }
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
 * Builds the solver state initializer & propagation kernel over `decisions` and `allConstraints`.
 * @param {Record<string, Record<string, unknown>>} decisions
 * @param {Array<unknown>} allConstraints
 * @param {Record<string, string | number | null>} fixedSelections
 */
function preparePbSolverState(decisions, allConstraints, fixedSelections) {
  const decisionIds = Object.keys(decisions);
  const { clauses, pbConstraints, pbReified, auxVars: rawAuxVars } = unpackConstraints(allConstraints);
  /** @type {Set<string>} */
  const auxVarSet = new Set(rawAuxVars);

  /** @type {Record<string, ReturnType<typeof getNumericDomainInfo>>} */
  const numericDomains = {};
  /** @type {string[]} */
  const binaryDecisionIds = [];

  /** @type {Record<string, string | null>} */
  const initAssigned = {};
  /** @type {Record<string, string[]>} */
  const initViable = {};
  /** @type {Record<string, { loIdx: number, hiIdx: number }>} */
  const initNumBounds = {};
  /** @type {Record<string, boolean | null>} */
  const initAux = {};

  for (const id of decisionIds) {
    const dec = decisions[id];
    const fixed = fixedSelections[id];

    if (isNumericDecision(dec)) {
      const dom = getNumericDomainInfo(dec);
      numericDomains[id] = dom;

      let parsedFixed = null;
      if (fixed !== null && fixed !== undefined) {
        if (typeof fixed === "number" && Number.isFinite(fixed)) {
          parsedFixed = cleanNumericScalar(fixed);
        } else if (typeof fixed === "string" && fixed.trim() !== "") {
          const asNum = Number(fixed);
          if (!Number.isFinite(asNum)) {
            return null;
          }
          parsedFixed = cleanNumericScalar(asNum);
        } else {
          return null;
        }
      }

      if (dom.encoding === "one_hot" && Array.isArray(dom.values)) {
        const optIds = dom.values.map(String);
        if (parsedFixed !== null) {
          if (getNumericIndexOfValue(dom, parsedFixed) < 0) {
            return null;
          }
          const key = String(parsedFixed);
          initAssigned[id] = key;
          initViable[id] = [key];
        } else {
          initAssigned[id] = null;
          initViable[id] = optIds;
        }
      } else {
        binaryDecisionIds.push(id);
        for (let k = 0; k < dom.bitCount; k += 1) {
          auxVarSet.add(makeBitAuxVar(id, k));
        }
        initViable[id] = [];
        if (parsedFixed !== null) {
          const idx = getNumericIndexOfValue(dom, parsedFixed);
          if (idx < 0) {
            return null;
          }
          initAssigned[id] = String(getNumericValueAtIndex(dom, idx));
          initNumBounds[id] = { loIdx: idx, hiIdx: idx };
          for (let k = 0; k < dom.bitCount; k += 1) {
            initAux[makeBitAuxVar(id, k)] = Math.floor(idx / POW2[k]) % 2 === 1;
          }
        } else {
          initAssigned[id] = null;
          initNumBounds[id] = { loIdx: 0, hiIdx: dom.count - 1 };
        }
      }
      continue;
    }

    const optIds = Object.keys(/** @type {Record<string, unknown>} */ (dec.options));
    if (typeof fixed === "string") {
      if (!Object.prototype.hasOwnProperty.call(dec.options, fixed)) {
        return null;
      }
      initAssigned[id] = fixed;
      initViable[id] = [fixed];
    } else if (fixed !== null && fixed !== undefined) {
      return null;
    } else {
      initAssigned[id] = null;
      initViable[id] = [...optIds];
    }
  }

  const auxVars = Array.from(auxVarSet);
  for (const v of auxVars) {
    if (!Object.prototype.hasOwnProperty.call(initAux, v)) {
      initAux[v] = null;
    }
  }

  /**
   * Synchronizes binary bit variables and `[loIdx, hiIdx]` interval bounds for all binary decisions.
   * @param {Record<string, string | null>} assigned
   * @param {Record<string, boolean | null>} aux
   * @param {Record<string, { loIdx: number, hiIdx: number }>} numBounds
   * @returns {{ ok: boolean, changed: boolean }}
   */
  function syncAllBinaryBounds(assigned, aux, numBounds) {
    let anyChanged = false;
    for (const id of binaryDecisionIds) {
      const dom = numericDomains[id];
      const b = numBounds[id];
      const tightened = tightenBoundsFromBits(b.loIdx, b.hiIdx, dom.bitCount, id, aux);
      if (!tightened) {
        return { ok: false, changed: anyChanged };
      }
      if (tightened.loIdx !== b.loIdx || tightened.hiIdx !== b.hiIdx) {
        b.loIdx = tightened.loIdx;
        b.hiIdx = tightened.hiIdx;
        anyChanged = true;
      }
      const synced = syncBitsFromBounds(b.loIdx, b.hiIdx, dom.bitCount, id, aux);
      if (!synced.ok) {
        return { ok: false, changed: anyChanged };
      }
      if (synced.changed) {
        anyChanged = true;
      }
      if (b.loIdx === b.hiIdx) {
        const valStr = String(getNumericValueAtIndex(dom, b.loIdx));
        if (assigned[id] === null) {
          assigned[id] = valStr;
          anyChanged = true;
        } else if (assigned[id] !== valStr) {
          return { ok: false, changed: anyChanged };
        }
      }
    }
    return { ok: true, changed: anyChanged };
  }

  /**
   * Propagates CNF clauses, `pb_le` bounds, `pb_reified` links, and binary `[loIdx, hiIdx]` intervals.
   * @param {Record<string, string | null>} assigned
   * @param {Record<string, string[]>} viable
   * @param {Record<string, boolean | null>} aux
   * @param {Record<string, { loIdx: number, hiIdx: number }>} numBounds
   * @returns {boolean} false on conflict
   */
  function propagate(assigned, viable, aux, numBounds) {
    const activePb = pbConstraints;

    let changed = true;
    while (changed) {
      changed = false;

      if (binaryDecisionIds.length > 0) {
        const initSync = syncAllBinaryBounds(assigned, aux, numBounds);
        if (!initSync.ok) return false;
        if (initSync.changed) changed = true;
      }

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

      if (binaryDecisionIds.length > 0) {
        const midSync = syncAllBinaryBounds(assigned, aux, numBounds);
        if (!midSync.ok) return false;
        if (midSync.changed) changed = true;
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
          const b = computePbLeBounds(r.pos, assigned, aux, viable, numBounds);
          if (b.maxSum <= 0) {
            aux[r.auxVar] = true;
            changed = true;
          } else if (b.minSum > 0) {
            aux[r.auxVar] = false;
            changed = true;
          }
        }
      }

      // 3. Domain-consistent PB-LE + binary interval bounds propagation
      for (const pbLe of enforcedList) {
        const { minSum, maxSum, groupInfo, binaryInfo } = computePbLeBounds(
          pbLe,
          assigned,
          aux,
          viable,
          numBounds
        );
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

        for (const bin of binaryInfo) {
          const b = numBounds[bin.decisionId];
          if (!b || b.loIdx === b.hiIdx) continue;
          const restMin = minSum - bin.minContrib;
          if (bin.baseCoeff > 0) {
            const maxAllowedIdx = Math.floor(-restMin / bin.baseCoeff);
            if (maxAllowedIdx < b.hiIdx) {
              b.hiIdx = maxAllowedIdx;
              if (b.hiIdx < b.loIdx) return false;
              changed = true;
            }
          } else if (bin.baseCoeff < 0) {
            const minAllowedIdx = Math.ceil(restMin / -bin.baseCoeff);
            if (minAllowedIdx > b.loIdx) {
              b.loIdx = minAllowedIdx;
              if (b.loIdx > b.hiIdx) return false;
              changed = true;
            }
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

      if (binaryDecisionIds.length > 0) {
        const endSync = syncAllBinaryBounds(assigned, aux, numBounds);
        if (!endSync.ok) return false;
        if (endSync.changed) changed = true;
      }
    }

    return true;
  }

  return {
    decisionIds,
    numericDomains,
    binaryDecisionIds,
    auxVars,
    initAssigned,
    initViable,
    initNumBounds,
    initAux,
    propagate,
  };
}

/**
 * Core domain-consistent DPLL + Pseudo-Boolean feasibility solver.
 * @param {Record<string, Record<string, unknown>>} decisions
 * @param {Array<unknown>} allConstraints
 * @param {Record<string, string | number | null>} fixedSelections
 * @returns {{ satisfiable: boolean, assignment: Record<string, string | number> | null }}
 */
function runPbDpllSolver(decisions, allConstraints, fixedSelections) {
  if (!satIsPlainObject(decisions)) {
    throw new TypeError("CRITICAL: decisions must be a plain object.");
  }
  if (!Array.isArray(allConstraints)) {
    throw new TypeError("CRITICAL: allConstraints must be an array.");
  }
  if (!satIsPlainObject(fixedSelections)) {
    throw new TypeError("CRITICAL: fixedSelections must be a plain object.");
  }

  const prepared = preparePbSolverState(decisions, allConstraints, fixedSelections);
  if (!prepared) {
    return { satisfiable: false, assignment: null };
  }

  const {
    decisionIds,
    numericDomains,
    binaryDecisionIds,
    auxVars,
    initAssigned,
    initViable,
    initNumBounds,
    initAux,
    propagate,
  } = prepared;

  /** @type {Record<string, string | number> | null} */
  let bestAssignment = null;

  /**
   * @param {Record<string, string | null>} assigned
   * @param {Record<string, string[]>} viable
   * @param {Record<string, boolean | null>} aux
   * @param {Record<string, { loIdx: number, hiIdx: number }>} numBounds
   * @returns {boolean} true when search should terminate early (feasibility mode)
   */
  function search(assigned, viable, aux, numBounds) {
    const localAssigned = { ...assigned };
    /** @type {Record<string, string[]>} */
    const localViable = {};
    for (const id of decisionIds) {
      localViable[id] = [...viable[id]];
    }
    /** @type {Record<string, { loIdx: number, hiIdx: number }>} */
    const localBounds = {};
    for (const id of binaryDecisionIds) {
      localBounds[id] = { loIdx: numBounds[id].loIdx, hiIdx: numBounds[id].hiIdx };
    }
    const localAux = { ...aux };

    if (!propagate(localAssigned, localViable, localAux, localBounds)) {
      return false;
    }

    // Pick next unassigned decision (MRV, preserving declaration order on ties)
    let nextId = null;
    let bestDomainSize = Infinity;
    for (const id of decisionIds) {
      if (localAssigned[id] === null) {
        const dom = numericDomains[id];
        const len =
          dom && dom.encoding === "binary"
            ? localBounds[id].hiIdx - localBounds[id].loIdx + 1
            : localViable[id].length;
        if (len < bestDomainSize) {
          bestDomainSize = len;
          nextId = id;
          if (len <= 1) break;
        }
      }
    }

    if (nextId === null) {
      // Branch on any remaining unassigned aux variables
      const nextAuxVar = auxVars.find((v) => localAux[v] === null);
      if (nextAuxVar) {
        for (const val of [false, true]) {
          localAux[nextAuxVar] = val;
          if (search(localAssigned, localViable, localAux, localBounds)) {
            return true;
          }
        }
        return false;
      }

      /** @type {Record<string, string | number>} */
      const complete = {};
      for (const id of decisionIds) {
        const rawVal = /** @type {string} */ (localAssigned[id]);
        complete[id] = numericDomains[id] ? cleanNumericScalar(Number(rawVal)) : rawVal;
      }
      bestAssignment = complete;
      return true;
    }

    const nextDom = numericDomains[nextId];
    if (nextDom && nextDom.encoding === "binary") {
      // Bisect interval by branching MSB-first on the highest unassigned bit of `nextId`
      let splitBit = -1;
      for (let k = nextDom.bitCount - 1; k >= 0; k -= 1) {
        if (localAux[makeBitAuxVar(nextId, k)] === null) {
          splitBit = k;
          break;
        }
      }
      if (splitBit >= 0) {
        const bitVar = makeBitAuxVar(nextId, splitBit);
        for (const bitVal of [false, true]) {
          const nextAuxMap = { ...localAux, [bitVar]: bitVal };
          if (search(localAssigned, localViable, nextAuxMap, localBounds)) {
            return true;
          }
        }
        return false;
      }
    }

    for (const optId of localViable[nextId]) {
      const nextAssigned = { ...localAssigned, [nextId]: optId };
      const nextViable = { ...localViable, [nextId]: [optId] };
      if (search(nextAssigned, nextViable, localAux, localBounds)) {
        return true;
      }
    }
    return false;
  }

  search(initAssigned, initViable, initAux, initNumBounds);

  if (!bestAssignment) {
    return { satisfiable: false, assignment: null };
  }

  return {
    satisfiable: true,
    assignment: bestAssignment,
  };
}

/**
 * DPLL + PB constraint solver over decision-option and numeric assignments.
 * Accepts CNF clauses (`SatLiteral[]`), `compileAstConstraints()` bundles, `pbRules`, `pb_le`, and `pb_reified`.
 * @param {Record<string, any>} decisions
 * @param {Array<unknown>} allClauses
 * @param {Record<string, string | number | null>} fixedSelections
 * @returns {{ satisfiable: boolean, assignment: Record<string, string | number> | null }}
 */
export function solveSatAssignment(decisions, allClauses, fixedSelections) {
  return runPbDpllSolver(decisions, allClauses, fixedSelections);
}

/**
 * Computes exact feasible `[min, max]` bounds (and `viableValues` for one-hot sets) for a numeric decision
 * given all global constraints and current selections on OTHER decisions.
 * @param {Record<string, Record<string, unknown>>} decisions
 * @param {Array<unknown>} allConstraints
 * @param {string} decisionId
 * @param {Record<string, string | number | null>} otherSelections
 * @returns {{ min: number, max: number, viableValues?: number[] } | null}
 */
function computeFeasibleNumericBounds(decisions, allConstraints, decisionId, otherSelections) {
  const dom = getNumericDomainInfo(decisions[decisionId]);
  const prepared = preparePbSolverState(decisions, allConstraints, otherSelections);
  if (!prepared) {
    return null;
  }
  const propAssigned = { ...prepared.initAssigned };
  /** @type {Record<string, string[]>} */
  const propViable = {};
  for (const id of prepared.decisionIds) {
    propViable[id] = [...prepared.initViable[id]];
  }
  /** @type {Record<string, { loIdx: number, hiIdx: number }>} */
  const propBounds = {};
  for (const id of prepared.binaryDecisionIds) {
    propBounds[id] = { loIdx: prepared.initNumBounds[id].loIdx, hiIdx: prepared.initNumBounds[id].hiIdx };
  }
  const propAux = { ...prepared.initAux };

  if (!prepared.propagate(propAssigned, propViable, propAux, propBounds)) {
    return null;
  }

  if (dom.encoding === "one_hot") {
    const candidates = propViable[decisionId].map((s) => cleanNumericScalar(Number(s)));
    /** @type {number[]} */
    const viableValues = [];
    for (const val of candidates) {
      if (solveSatAssignment(decisions, allConstraints, { ...otherSelections, [decisionId]: val }).satisfiable) {
        viableValues.push(val);
      }
    }
    if (viableValues.length === 0) {
      return null;
    }
    return {
      min: viableValues[0],
      max: viableValues[viableValues.length - 1],
      viableValues,
    };
  }

  let lo = propBounds[decisionId].loIdx;
  let hi = propBounds[decisionId].hiIdx;
  if (lo > hi) {
    return null;
  }

  // Fast endpoint check: if propagated `lo` is already satisfiable, `minIdx = lo` in 1 call
  let minIdx = -1;
  const loVal = getNumericValueAtIndex(dom, lo);
  if (solveSatAssignment(decisions, allConstraints, { ...otherSelections, [decisionId]: loVal }).satisfiable) {
    minIdx = lo;
  } else {
    let left = lo + 1;
    let right = hi;
    while (left <= right) {
      const mid = Math.floor((left + right) / 2);
      const ubConstraint = buildCompiledPbLe(-mid, [
        ...Array.from({ length: dom.bitCount }, (_, k) => ({
          coeff: POW2[k],
          auxVar: makeBitAuxVar(decisionId, k),
          negated: false,
        })),
      ]);
      const probe = solveSatAssignment(decisions, [...allConstraints, ubConstraint], otherSelections);
      if (probe.satisfiable && probe.assignment) {
        const foundIdx = getNumericIndexOfValue(dom, probe.assignment[decisionId]);
        minIdx = foundIdx >= 0 ? foundIdx : mid;
        right = (foundIdx >= 0 ? foundIdx : mid) - 1;
      } else {
        left = mid + 1;
      }
    }
  }

  if (minIdx < 0) {
    return null;
  }

  let maxIdx = minIdx;
  if (hi > minIdx) {
    const hiVal = getNumericValueAtIndex(dom, hi);
    if (solveSatAssignment(decisions, allConstraints, { ...otherSelections, [decisionId]: hiVal }).satisfiable) {
      maxIdx = hi;
    } else {
      let left = minIdx + 1;
      let right = hi - 1;
      while (left <= right) {
        const mid = Math.ceil((left + right) / 2);
        const lbConstraint = buildCompiledPbLe(mid, [
          ...Array.from({ length: dom.bitCount }, (_, k) => ({
            coeff: -POW2[k],
            auxVar: makeBitAuxVar(decisionId, k),
            negated: false,
          })),
        ]);
        const probe = solveSatAssignment(decisions, [...allConstraints, lbConstraint], otherSelections);
        if (probe.satisfiable && probe.assignment) {
          const foundIdx = getNumericIndexOfValue(dom, probe.assignment[decisionId]);
          maxIdx = foundIdx >= 0 ? foundIdx : mid;
          left = (foundIdx >= 0 ? foundIdx : mid) + 1;
        } else {
          right = mid - 1;
        }
      }
    }
  }

  return {
    min: getNumericValueAtIndex(dom, minIdx),
    max: getNumericValueAtIndex(dom, maxIdx),
  };
}

/**
 * Resolves effective selections, unit/PB/interval-propagated implications, feasible numeric bounds,
 * symmetric lock-aware conflicts, and option-level lookahead warnings using the unified PB + SAT model.
 * @param {{ decisions: Record<string, any>, constraints?: string[] }} metadata
 * @param {Record<string, string | number | null>} [overrides={}]
 * @returns {{ effectiveSelections: Record<string, string | number | null>, impliedSelections: Record<string, string | number | null>, impliedBy: Record<string, Array<{ sourceDecisionId: string, sourceOptionId: string, targetOptionId: string }>>, disabledOptions: Record<string, Record<string, Array<{ sourceDecisionId: string, sourceOptionId: string }>>>, numericBounds: Record<string, { min: number, max: number, viableValues?: number[] }>, conflicts: string[], decisionConflicts: Record<string, string[]>, isSatisfiable: boolean, validCompletion: Record<string, string | number> | null }}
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

  /** @type {Record<string, string | number | null>} */
  const effectiveSelections = {};
  /** @type {Record<string, string | number | null>} */
  const impliedSelections = {};
  for (const id of decisionIds) {
    const raw = Object.prototype.hasOwnProperty.call(overrides, id)
      ? overrides[id]
      : decisions[id].selected;
    if (isNumericDecision(decisions[id]) && raw !== null && raw !== undefined) {
      effectiveSelections[id] = cleanNumericScalar(Number(raw));
    } else {
      effectiveSelections[id] = raw ?? null;
    }
    impliedSelections[id] = null;
  }

  // Conflict-tolerant per-rule propagation for one-hot decisions (works even when other rules conflict)
  /** @type {Record<string, string[]>} */
  const propViable = {};
  for (const id of decisionIds) {
    const sel = effectiveSelections[id];
    if (isNumericDecision(decisions[id])) {
      const dom = getNumericDomainInfo(decisions[id]);
      propViable[id] =
        dom.encoding === "one_hot" && Array.isArray(dom.values)
          ? sel !== null
            ? [String(sel)]
            : dom.values.map(String)
          : [];
    } else {
      propViable[id] = typeof sel === "string" ? [sel] : Object.keys(decisions[id].options);
    }
  }

  const commitImpliedOneHot = (/** @type {string} */ targetId, /** @type {string} */ optKey) => {
    const val = isNumericDecision(decisions[targetId])
      ? cleanNumericScalar(Number(optKey))
      : optKey;
    effectiveSelections[targetId] = val;
    impliedSelections[targetId] = val;
    propViable[targetId] = [optKey];
  };

  for (let pass = 0; pass < Math.max(1, decisionIds.length * 2); pass += 1) {
    let changed = false;

    for (const rule of constraintRules) {
      let satisfied = false;
      /** @type {Array<{ decisionId?: string, optionId?: string, auxVar?: string, negated: boolean }>} */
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
      if (!satisfied && unassigned.length === 1 && unassigned[0].decisionId && unassigned[0].optionId) {
        const targetLit = unassigned[0];
        const targetId = targetLit.decisionId;
        const targetOpt = targetLit.optionId;
        const hasOverride = Object.prototype.hasOwnProperty.call(overrides, targetId);
        if (
          decisions[targetId].status === "open" &&
          !hasOverride &&
          effectiveSelections[targetId] === null &&
          propViable[targetId].length > 0
        ) {
          if (!targetLit.negated) {
            commitImpliedOneHot(targetId, targetOpt);
            changed = true;
          } else {
            const kept = propViable[targetId].filter((optId) => optId !== targetOpt);
            if (kept.length > 0 && kept.length < propViable[targetId].length) {
              propViable[targetId] = kept;
              if (kept.length === 1) {
                commitImpliedOneHot(targetId, kept[0]);
                changed = true;
              }
            }
          }
        }
      }
    }

    for (const pbRule of pbRules) {
      if (
        pbRule.compiled.auxVars.some((v) => parseBitAuxVar(v) === null) ||
        pbRule.compiled.pbReified.length > 0
      ) {
        continue;
      }
      for (const pbLe of pbRule.compiled.pbConstraints) {
        if ((pbLe.binaryGroups || []).length > 0) continue;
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
              commitImpliedOneHot(targetId, kept[0]);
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

  // Full unified CNF + Reified PB + Binary Interval propagation when consistent
  const fullPrepared = preparePbSolverState(decisions, allConstraints, effectiveSelections);
  if (fullPrepared) {
    const pAssigned = { ...fullPrepared.initAssigned };
    /** @type {Record<string, string[]>} */
    const pViable = {};
    for (const id of fullPrepared.decisionIds) {
      pViable[id] = [...fullPrepared.initViable[id]];
    }
    /** @type {Record<string, { loIdx: number, hiIdx: number }>} */
    const pBounds = {};
    for (const id of fullPrepared.binaryDecisionIds) {
      pBounds[id] = {
        loIdx: fullPrepared.initNumBounds[id].loIdx,
        hiIdx: fullPrepared.initNumBounds[id].hiIdx,
      };
    }
    const pAux = { ...fullPrepared.initAux };
    if (fullPrepared.propagate(pAssigned, pViable, pAux, pBounds)) {
      for (const id of decisionIds) {
        const hasOverride = Object.prototype.hasOwnProperty.call(overrides, id);
        if (
          decisions[id].status === "open" &&
          !hasOverride &&
          effectiveSelections[id] === null &&
          pAssigned[id] !== null
        ) {
          const impliedVal = fullPrepared.numericDomains[id]
            ? cleanNumericScalar(Number(pAssigned[id]))
            : pAssigned[id];
          effectiveSelections[id] = impliedVal;
          impliedSelections[id] = impliedVal;
        }
      }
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

    const involvedIds = Array.from(
      new Set(rule.literals.map((l) => l.decisionId).filter((id) => typeof id === "string"))
    );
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
  let satCheck = solveSatAssignment(decisions, allConstraints, effectiveSelections);
  if (!satCheck.satisfiable && conflicts.length === 0) {
    const deadlockMsg = "Current combination of selections leaves no valid completion for remaining open decisions.";
    conflicts.push(deadlockMsg);
    for (const id of decisionIds) {
      if (decisions[id].status === "open" && effectiveSelections[id] !== null) {
        conflictSets[id].add(deadlockMsg);
      }
    }
  }

  // Compute exact feasible `[min, max]` bounds for every numeric decision
  /** @type {Record<string, { min: number, max: number, viableValues?: number[] }>} */
  const numericBounds = {};
  for (const id of decisionIds) {
    if (!isNumericDecision(decisions[id])) continue;
    const dom = getNumericDomainInfo(decisions[id]);
    const otherSelections = {
      ...effectiveSelections,
      [id]: decisions[id].status === "locked" ? effectiveSelections[id] : null,
    };
    const feasible = satCheck.satisfiable
      ? computeFeasibleNumericBounds(decisions, allConstraints, id, otherSelections)
      : computeFeasibleNumericBounds(decisions, allConstraints, id, otherSelections);
    if (feasible) {
      numericBounds[id] = feasible;
      const hasOverride = Object.prototype.hasOwnProperty.call(overrides, id);
      if (
        satCheck.satisfiable &&
        decisions[id].status === "open" &&
        !hasOverride &&
        effectiveSelections[id] === null &&
        feasible.min === feasible.max
      ) {
        effectiveSelections[id] = feasible.min;
        impliedSelections[id] = feasible.min;
      }
    } else {
      numericBounds[id] = {
        min: dom.min,
        max: dom.max,
        ...(dom.values ? { viableValues: [...dom.values] } : {}),
      };
    }
  }

  for (const id of decisionIds) {
    decisionConflicts[id] = Array.from(conflictSets[id]);
  }

  return {
    effectiveSelections,
    impliedSelections,
    impliedBy,
    disabledOptions,
    numericBounds,
    conflicts,
    decisionConflicts,
    isSatisfiable: satCheck.satisfiable,
    validCompletion: satCheck.assignment,
  };
}

/**
 * Returns the selections that must be held fixed when testing alternative options: explicit user
 * selections, overrides, and locked decisions. Values that were only SAT/PB-implied by the current
 * selection are cleared so the solver can re-derive them for each candidate (an implication may
 * depend on the very decision whose alternatives are being evaluated).
 * @param {{ effectiveSelections: Record<string, string | number | null>, impliedSelections?: Record<string, string | number | null> }} resolved
 * @returns {Record<string, string | number | null>}
 */
export function explicitSelectionsFromResolved(resolved) {
  if (!resolved || typeof resolved !== "object" || !resolved.effectiveSelections) {
    throw new TypeError("CRITICAL: explicitSelectionsFromResolved requires a resolved SAT state.");
  }
  const implied = resolved.impliedSelections || {};
  /** @type {Record<string, string | number | null>} */
  const explicit = {};
  for (const [id, val] of Object.entries(resolved.effectiveSelections)) {
    const isImplied = implied[id] !== null && implied[id] !== undefined;
    explicit[id] = isImplied ? null : (val ?? null);
  }
  return explicit;
}

/**
 * Checks whether picking `candidateOptionId` (or numeric candidate value) for `decisionId` would conflict
 * with other currently selected decisions or leave the document unsatisfiable under CNF + PB constraints.
 * @param {{ decisions: Record<string, any>, constraints?: string[] }} metadata
 * @param {Record<string, string | number | null>} currentSelections
 * @param {string} decisionId
 * @param {string | number} candidateOptionId
 * @returns {{ wouldConflict: boolean, reasons: string[] }}
 */
export function evaluateOptionCandidate(metadata, currentSelections, decisionId, candidateOptionId) {
  const { domainClauses, constraintRules, pbRules } = compileMdoClauses(metadata);
  const allConstraints = [
    ...domainClauses,
    ...constraintRules.map((r) => r.literals),
    ...pbRules,
  ];
  const decisionDef = metadata.decisions?.[decisionId];
  const normalizedCandidate =
    isNumericDecision(decisionDef) && typeof candidateOptionId === "string" && candidateOptionId.trim() !== ""
      ? cleanNumericScalar(Number(candidateOptionId))
      : candidateOptionId;

  /** @type {Record<string, string | number | null>} */
  const testSelections = { ...currentSelections, [decisionId]: normalizedCandidate };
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
 * Checks whether `decisionId` can be locked to `candidateOptionId` (or numeric value) without making
 * the PB + SAT constraint system unsatisfiable together with all already-locked decisions.
 * @param {{ decisions: Record<string, any>, constraints?: string[] }} metadata
 * @param {string} decisionId
 * @param {string | number} candidateOptionId
 * @returns {{ canLock: boolean, reason: string | null }}
 */
export function canLockDecision(metadata, decisionId, candidateOptionId) {
  const { domainClauses, constraintRules, pbRules } = compileMdoClauses(metadata);
  const decisionDef = metadata.decisions[decisionId];
  if (!decisionDef) {
    throw new Error(`CRITICAL: Unknown decision '${decisionId}' in canLockDecision.`);
  }

  /** @type {string | number} */
  let normalizedCandidate = candidateOptionId;
  if (isNumericDecision(decisionDef)) {
    const parsedNum =
      typeof candidateOptionId === "number"
        ? candidateOptionId
        : typeof candidateOptionId === "string" && candidateOptionId.trim() !== ""
          ? Number(candidateOptionId)
          : NaN;
    if (!isNumericDecisionValueValid(decisionDef, parsedNum)) {
      throw new Error(
        `CRITICAL: Invalid numeric value '${String(candidateOptionId)}' for decision '${decisionId}' in canLockDecision.`
      );
    }
    normalizedCandidate = cleanNumericScalar(parsedNum);
  } else if (
    typeof candidateOptionId !== "string" ||
    !Object.prototype.hasOwnProperty.call(decisionDef.options, candidateOptionId)
  ) {
    throw new Error(
      `CRITICAL: Unknown option '${String(candidateOptionId)}' for decision '${decisionId}' in canLockDecision.`
    );
  }

  const allConstraints = [
    ...domainClauses,
    ...constraintRules.map((r) => r.literals),
    ...pbRules,
  ];

  /** @type {Record<string, string | number>} */
  const lockedFixed = {};
  for (const [id, d] of Object.entries(metadata.decisions)) {
    if (d.status === "locked" && d.selected !== null && d.selected !== undefined) {
      lockedFixed[id] = d.selected;
    }
  }
  lockedFixed[decisionId] = normalizedCandidate;

  const sat = solveSatAssignment(metadata.decisions, allConstraints, lockedFixed);
  if (!sat.satisfiable) {
    return {
      canLock: false,
      reason: "Cannot lock: no valid assignment satisfies all constraints with existing locked choices.",
    };
  }
  return { canLock: true, reason: null };
}
