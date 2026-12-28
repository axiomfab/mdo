// @ts-check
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
const PERM_ROW_PREFIX = "__perm:";
const PERM_EDGE_PREFIX = "__edge:";
const PERM_ADJ_PREFIX = "__adj:";
const PERM_TEDGE_PREFIX = "__tedge:";
const PERM_INFIX_OPS = new Set(["before", "after", "next", "adjacent"]);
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
 * @returns {value is Record<string, any>}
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
 * Checks whether an AST subtree contains any non-linear operation (a `linear_div`
 * whose denominator is not a pure numeric expression, or a `linear_mul` where
 * neither operand is a pure numeric expression).
 * @param {Record<string, unknown>} node
 * @returns {boolean}
 */
export function hasNonLinearValueAst(node) {
  if (!satIsPlainObject(node)) {
    return false;
  }
  if (node.type === "linear_div") {
    const rNode = /** @type {Record<string, unknown>} */ (node.right);
    if (!isPureNumericAst(rNode)) {
      return true;
    }
    return hasNonLinearValueAst(/** @type {Record<string, unknown>} */ (node.left));
  }
  if (node.type === "linear_mul") {
    const lNode = /** @type {Record<string, unknown>} */ (node.left);
    const rNode = /** @type {Record<string, unknown>} */ (node.right);
    if (!isPureNumericAst(lNode) && !isPureNumericAst(rNode)) {
      return true;
    }
    return hasNonLinearValueAst(lNode) || hasNonLinearValueAst(rNode);
  }
  if (node.type === "linear_neg" || node.type === "not") {
    return hasNonLinearValueAst(/** @type {Record<string, unknown>} */ (node.child));
  }
  if (satIsPlainObject(node.left) && hasNonLinearValueAst(node.left)) {
    return true;
  }
  if (satIsPlainObject(node.right) && hasNonLinearValueAst(node.right)) {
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
 * Checks whether a decision config represents a boolean decision (`type: "boolean"`).
 * @param {unknown} decisionDef
 * @returns {boolean}
 */
export function isBooleanDecision(decisionDef) {
  return satIsPlainObject(decisionDef) && decisionDef.type === "boolean";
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
 * Checks whether a decision config represents an item permutation decision (`type: "permutation"`).
 * @param {unknown} decisionDef
 * @returns {boolean}
 */
export function isPermutationDecision(decisionDef) {
  return satIsPlainObject(decisionDef) && decisionDef.type === "permutation";
}

/**
 * Checks whether a permutation decision uses cyclic topology (`cyclic: true`).
 * @param {unknown} decisionDef
 * @returns {boolean}
 */
export function isCyclicPermutation(decisionDef) {
  return isPermutationDecision(decisionDef) && /** @type {Record<string, any>} */ (decisionDef).cyclic === true;
}

/**
 * Evaluates directed `next` or undirected `adjacent` over a resolved permutation `order` (`string[]`).
 * Handles cyclic wrap-around `(N -> 1)` when `cyclic === true` and `N = 2` cyclic `adjacent` as Boolean `true`.
 * @param {string[]} order
 * @param {string} leftItemId
 * @param {string} rightItemId
 * @param {"next" | "adjacent"} operator
 * @param {boolean} cyclic
 * @returns {boolean | null}
 */
export function evalPermutationTransition(order, leftItemId, rightItemId, operator, cyclic) {
  if (!Array.isArray(order) || order.length < 2) {
    return null;
  }
  const idxA = order.indexOf(leftItemId);
  const idxB = order.indexOf(rightItemId);
  if (idxA < 0 || idxB < 0) {
    return null;
  }
  const n = order.length;
  const forwardNext = idxB === idxA + 1 || (cyclic && idxA === n - 1 && idxB === 0);
  if (operator === "next") {
    return forwardNext;
  }
  const backwardNext = idxA === idxB + 1 || (cyclic && idxB === n - 1 && idxA === 0);
  return forwardNext || backwardNext;
}

/**
 * Checks whether `rawVal` is a valid permutation (`string[]`) of all defined `items` on `decisionDef`.
 * @param {unknown} decisionDef
 * @param {unknown} rawVal
 * @returns {rawVal is string[]}
 */
export function isValidPermutationSelection(decisionDef, rawVal) {
  if (!isPermutationDecision(decisionDef)) {
    return false;
  }
  const dObj = /** @type {Record<string, unknown>} */ (decisionDef);
  if (!satIsPlainObject(dObj.items)) {
    return false;
  }
  if (!Array.isArray(rawVal)) {
    return false;
  }
  const itemIds = Object.keys(dObj.items);
  if (rawVal.length !== itemIds.length) {
    return false;
  }
  const allowed = new Set(itemIds);
  /** @type {Set<string>} */
  const seen = new Set();
  for (const entry of rawVal) {
    if (typeof entry !== "string" || !allowed.has(entry) || seen.has(entry)) {
      return false;
    }
    seen.add(entry);
  }
  for (const [itemId, itemCfg] of Object.entries(dObj.items)) {
    if (satIsPlainObject(itemCfg) && Number.isInteger(itemCfg.pinned)) {
      const expectedSlot = /** @type {number} */ (itemCfg.pinned);
      if (rawVal[expectedSlot - 1] !== itemId) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Returns the highest-weight candidate order from `decisionDef.confidence` if defined,
 * otherwise a pin-respecting declaration order of `Object.keys(decisionDef.items)`.
 * @param {unknown} decisionDef
 * @returns {string[]}
 */
export function getDefaultSuggestedPermutation(decisionDef) {
  const dObj = satIsPlainObject(decisionDef) ? decisionDef : {};
  const items = satIsPlainObject(dObj.items) ? dObj.items : {};
  const itemIds = Object.keys(items);
  if (Array.isArray(dObj.confidence) && dObj.confidence.length > 0) {
    let bestOrder = null;
    let bestWeight = -1;
    for (const entry of dObj.confidence) {
      if (
        satIsPlainObject(entry) &&
        typeof entry.weight === "number" &&
        entry.weight > bestWeight &&
        isValidPermutationSelection(dObj, entry.order)
      ) {
        bestWeight = entry.weight;
        bestOrder = [...entry.order];
      }
    }
    if (bestOrder) {
      return bestOrder;
    }
  }
  /** @type {Array<string | null>} */
  const ordered = new Array(itemIds.length).fill(null);
  /** @type {Set<string>} */
  const placed = new Set();
  for (const itemId of itemIds) {
    const itemCfg = items[itemId];
    if (satIsPlainObject(itemCfg) && Number.isInteger(itemCfg.pinned)) {
      const idx = /** @type {number} */ (itemCfg.pinned) - 1;
      if (idx >= 0 && idx < ordered.length && ordered[idx] === null) {
        ordered[idx] = itemId;
        placed.add(itemId);
      }
    }
  }
  let cursor = 0;
  for (const itemId of itemIds) {
    if (placed.has(itemId)) {
      continue;
    }
    while (cursor < ordered.length && ordered[cursor] !== null) {
      cursor += 1;
    }
    if (cursor < ordered.length) {
      ordered[cursor] = itemId;
      cursor += 1;
    }
  }
  return /** @type {string[]} */ (ordered);
}

/**
 * Builds the internal one-hot row variable ID `__perm:<decisionId>:<itemId>` for item `itemId`'s 1-based position.
 * @param {string} decisionId
 * @param {string} itemId
 * @returns {string}
 */
export function makePermRowId(decisionId, itemId) {
  return `${PERM_ROW_PREFIX}${decisionId}:${itemId}`;
}

/**
 * Parses an internal `__perm:<decisionId>:<itemId>` row variable ID, or returns `null`.
 * @param {unknown} rawId
 * @returns {{ decisionId: string, itemId: string } | null}
 */
export function parsePermRowId(rawId) {
  if (typeof rawId !== "string" || !rawId.startsWith(PERM_ROW_PREFIX)) {
    return null;
  }
  const sep = rawId.lastIndexOf(":");
  if (sep <= PERM_ROW_PREFIX.length) {
    return null;
  }
  const decisionId = rawId.slice(PERM_ROW_PREFIX.length, sep);
  const itemId = rawId.slice(sep + 1);
  if (!decisionId || !itemId) {
    return null;
  }
  return { decisionId, itemId };
}

/**
 * Builds the canonical lazy auxiliary variable name for a `next` or `adjacent` transition predicate.
 * Undirected `adjacent` canonicalizes `(min(a,b), max(a,b))` so symmetric pairs share one variable.
 * @param {string} decisionId
 * @param {"next" | "adjacent"} operator
 * @param {string} leftItemId
 * @param {string} rightItemId
 * @param {boolean} cyclic
 * @returns {string}
 */
export function makePermEdgeAuxVar(decisionId, operator, leftItemId, rightItemId, cyclic) {
  const cycTag = cyclic ? "c" : "l";
  if (operator === "adjacent") {
    const first = leftItemId < rightItemId ? leftItemId : rightItemId;
    const second = leftItemId < rightItemId ? rightItemId : leftItemId;
    return `${PERM_ADJ_PREFIX}${decisionId}:${cycTag}:${first}:${second}`;
  }
  return `${PERM_EDGE_PREFIX}${decisionId}:${cycTag}:${leftItemId}:${rightItemId}`;
}

/**
 * Builds the slot-level Tseitin variable `t_{v,a,b,p}` for `pos(a) == p && pos(b) == next(p)`.
 * @param {string} decisionId
 * @param {string} leftItemId
 * @param {string} rightItemId
 * @param {boolean} cyclic
 * @param {number} slotP
 * @returns {string}
 */
function makePermSlotEdgeAuxVar(decisionId, leftItemId, rightItemId, cyclic, slotP) {
  const cycTag = cyclic ? "c" : "l";
  return `${PERM_TEDGE_PREFIX}${decisionId}:${cycTag}:${leftItemId}:${rightItemId}:${slotP}`;
}

/**
 * Parses a lazy transition auxiliary variable (`__edge:...` or `__adj:...`), or returns `null`.
 * @param {unknown} rawAux
 * @returns {{ operator: "next" | "adjacent", decisionId: string, leftItemId: string, rightItemId: string, cyclic: boolean } | null}
 */
export function parsePermEdgeAuxVar(rawAux) {
  if (typeof rawAux !== "string") {
    return null;
  }
  /** @type {"next" | "adjacent" | null} */
  let operator = null;
  let rest = "";
  if (rawAux.startsWith(PERM_EDGE_PREFIX)) {
    operator = "next";
    rest = rawAux.slice(PERM_EDGE_PREFIX.length);
  } else if (rawAux.startsWith(PERM_ADJ_PREFIX)) {
    operator = "adjacent";
    rest = rawAux.slice(PERM_ADJ_PREFIX.length);
  } else {
    return null;
  }
  const parts = rest.split(":");
  if (parts.length !== 4) {
    return null;
  }
  const [decisionId, cycTag, leftItemId, rightItemId] = parts;
  if (!decisionId || !leftItemId || !rightItemId || (cycTag !== "c" && cycTag !== "l")) {
    return null;
  }
  return {
    operator,
    decisionId,
    leftItemId,
    rightItemId,
    cyclic: cycTag === "c",
  };
}

/**
 * Counts set bits in a 32-bit unsigned integer (`SWAR` popcount).
 * @param {number} x
 * @returns {number}
 */
function popcount32(x) {
  let v = x - ((x >>> 1) & 0x55555555);
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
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
  if (isPermutationDecision(decisionDef)) {
    throw new Error(
      `CRITICAL: Constraint '${expr}' cannot access '${decisionId}.${attrName}' directly on permutation decision '${decisionId}'; specify an item ('${decisionId}.<item>.pos' or '${decisionId}.<item>.${attrName}') or use 'sum(${attrName})'.`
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

  if (isBooleanDecision(decisionDef)) {
    /** @type {Record<string, number>} */
    const boolVals = {};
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
      boolVals[optionId] = val;
    }
    const vTrue = boolVals.true ?? 0;
    const vFalse = boolVals.false ?? 0;
    const delta = cleanNumericScalar(vTrue - vFalse);
    const attrMeta = { kind: "attr_ref", decisionId, attribute: attrName };
    if (delta === 0) {
      return { type: "number", value: vFalse, raw: String(vFalse), attrMeta };
    }
    const trueTerm = {
      type: "linear_mul",
      left: { type: "number", value: delta, raw: String(delta) },
      right: { type: "atom", decisionId, optionId: "true" },
    };
    if (vFalse === 0) {
      return { ...trueTerm, attrMeta };
    }
    return {
      type: "linear_add",
      left: { type: "number", value: vFalse, raw: String(vFalse) },
      right: trueTerm,
      attrMeta,
    };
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
    if (isPermutationDecision(decisionDef)) {
      if (!satIsPlainObject(decisionDef.items)) {
        continue;
      }
      const itemEntries = Object.entries(decisionDef.items);
      const anyItemDefinesAttr = itemEntries.some(
        ([, itemDef]) =>
          satIsPlainObject(itemDef) &&
          satIsPlainObject(itemDef.attributes) &&
          Object.prototype.hasOwnProperty.call(itemDef.attributes, attrName)
      );
      if (!anyItemDefinesAttr) {
        continue;
      }
      let permAttrSum = 0;
      for (const [itemId, itemDef] of itemEntries) {
        const attrs =
          satIsPlainObject(itemDef) && satIsPlainObject(itemDef.attributes)
            ? itemDef.attributes
            : null;
        if (!attrs || !Object.prototype.hasOwnProperty.call(attrs, attrName)) {
          throw new Error(
            `CRITICAL: Constraint '${expr}' references attribute '${attrName}' via 'sum(${attrName})', which is missing on item '${decisionId}.${itemId}'.`
          );
        }
        const val = attrs[attrName];
        if (typeof val !== "number" || !Number.isFinite(val)) {
          throw new TypeError(
            `CRITICAL: Constraint '${expr}' requires numeric attribute '${attrName}' in 'sum(${attrName})', but item '${decisionId}.${itemId}' has ${typeof val} value.`
          );
        }
        permAttrSum += val;
      }
      const cleanedSum = cleanNumericScalar(permAttrSum);
      decisionNodes.push({
        type: "number",
        value: cleanedSum,
        raw: String(cleanedSum),
      });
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
 * Expands `<decisionId>.<itemId>.pos` (or `pos(<decisionId>.<itemId>)`) into the 1-based position
 * linear AST $\sum_{p=1}^{N} p \cdot x_{d, i, p}$ over row variable `__perm:<decisionId>:<itemId>`.
 * @param {string} decisionId
 * @param {string} itemId
 * @param {Record<string, unknown>} decisionDef
 * @param {string} expr
 * @returns {Record<string, unknown>}
 */
function buildPermutationItemPosAst(decisionId, itemId, decisionDef, expr) {
  if (!isPermutationDecision(decisionDef) || !satIsPlainObject(decisionDef.items)) {
    throw new Error(
      `CRITICAL: Constraint '${expr}' references '.pos' on non-permutation decision '${decisionId}'.`
    );
  }
  if (!Object.prototype.hasOwnProperty.call(decisionDef.items, itemId)) {
    throw new Error(
      `CRITICAL: Constraint '${expr}' references unknown item '${itemId}' on permutation decision '${decisionId}'.`
    );
  }
  const itemIds = Object.keys(decisionDef.items);
  const count = itemIds.length;
  const rowId = makePermRowId(decisionId, itemId);
  /** @type {Array<Record<string, unknown>>} */
  const terms = [];
  for (let p = 1; p <= count; p += 1) {
    terms.push({
      type: "linear_mul",
      left: { type: "number", value: p, raw: String(p) },
      right: { type: "atom", decisionId: rowId, optionId: String(p) },
    });
  }
  let acc = terms[0];
  for (let idx = 1; idx < terms.length; idx += 1) {
    acc = { type: "linear_add", left: acc, right: terms[idx] };
  }
  return {
    ...acc,
    orderMeta: { kind: "item_pos", decisionId, itemId, count },
  };
}

/**
 * Resolves a compile-time numeric item attribute `<decisionId>.<itemId>.<attrName>` on a `permutation` decision.
 * Because `type` is `"number"`, this node satisfies `isPureNumericAst` and can scale linear `.pos` terms directly.
 * @param {string} decisionId
 * @param {string} itemId
 * @param {string} attrName
 * @param {Record<string, unknown>} decisionDef
 * @param {string} expr
 * @returns {Record<string, unknown>}
 */
function buildPermutationItemAttrAst(decisionId, itemId, attrName, decisionDef, expr) {
  const items = satIsPlainObject(decisionDef.items) ? decisionDef.items : {};
  const itemDef = items[itemId];
  const attrs =
    satIsPlainObject(itemDef) && satIsPlainObject(itemDef.attributes)
      ? itemDef.attributes
      : null;
  if (!attrs || !Object.prototype.hasOwnProperty.call(attrs, attrName)) {
    throw new Error(
      `CRITICAL: Constraint '${expr}' references attribute '${decisionId}.${itemId}.${attrName}', which is missing on item '${decisionId}.${itemId}'.`
    );
  }
  const val = attrs[attrName];
  if (typeof val !== "number" || !Number.isFinite(val)) {
    throw new TypeError(
      `CRITICAL: Constraint '${expr}' requires numeric attribute '${decisionId}.${itemId}.${attrName}', but item '${decisionId}.${itemId}' has ${typeof val} value.`
    );
  }
  return {
    type: "number",
    value: val,
    raw: String(val),
    orderMeta: { kind: "item_attr", decisionId, itemId, attribute: attrName },
  };
}

/**
 * Internal recursive-descent parser supporting both boolean formulas and linear/PB expressions.
 * @param {string} expr
 * @param {Record<string, any>} decisions
 * @param {{ requireBoolean: boolean, allowBooleanResult?: boolean, values?: Record<string, string>, visiting?: string[] }} mode
 * @returns {Record<string, unknown>}
 */
function parseExprInternal(expr, decisions, mode) {
  if (!satIsPlainObject(decisions)) {
    throw new TypeError("CRITICAL: decisions must be a plain object.");
  }
  const namedValues = satIsPlainObject(mode.values) ? mode.values : null;
  const visiting = Array.isArray(mode.visiting) ? mode.visiting : [];
  const tokens = tokenizeConstraintExpr(expr);
  let pos = 0;

  const peek = () => tokens[pos] || null;
  const consume = () => {
    const tok = tokens[pos];
    pos += 1;
    return tok;
  };

  /**
   * Extracts `{ coeffAst, boolAst }` when `node` is a Boolean `{0, 1}` indicator or a product/quotient
   * of pure numeric constants and a Boolean `{0, 1}` indicator; returns `null` for multi-valued linear
   * nodes (`num_var`, option/decision `attrMeta`, `.pos` `orderMeta`, `linear_add`, `linear_sub`, etc.).
   * @param {Record<string, unknown>} node
   * @returns {{ coeffAst: Record<string, unknown> | null, boolAst: Record<string, unknown> } | null}
   */
  function extractScaledBooleanFactor(node) {
    if (!satIsPlainObject(node)) {
      return null;
    }
    if (!isLinearOnlyAst(node)) {
      return { coeffAst: null, boolAst: node };
    }
    if (satIsPlainObject(node.attrMeta) || satIsPlainObject(node.orderMeta)) {
      return null;
    }
    if (node.type === "linear_neg") {
      const inner = extractScaledBooleanFactor(/** @type {Record<string, unknown>} */ (node.child));
      if (!inner) {
        return null;
      }
      const coeffAst = inner.coeffAst
        ? { type: "linear_neg", child: inner.coeffAst }
        : { type: "number", value: -1, raw: "-1" };
      return { coeffAst, boolAst: inner.boolAst };
    }
    if (node.type === "linear_mul") {
      const lNode = /** @type {Record<string, unknown>} */ (node.left);
      const rNode = /** @type {Record<string, unknown>} */ (node.right);
      if (node.implicitUnitCoeff === true && !isLinearOnlyAst(rNode)) {
        return { coeffAst: null, boolAst: rNode };
      }
      if (isPureNumericAst(lNode)) {
        const r = extractScaledBooleanFactor(rNode);
        if (!r) return null;
        const coeffAst = r.coeffAst
          ? { type: "linear_mul", left: lNode, right: r.coeffAst }
          : lNode;
        return { coeffAst, boolAst: r.boolAst };
      }
      if (isPureNumericAst(rNode)) {
        const l = extractScaledBooleanFactor(lNode);
        if (!l) return null;
        const coeffAst = l.coeffAst
          ? { type: "linear_mul", left: l.coeffAst, right: rNode }
          : rNode;
        return { coeffAst, boolAst: l.boolAst };
      }
      return null;
    }
    if (node.type === "linear_div") {
      const lNode = /** @type {Record<string, unknown>} */ (node.left);
      const rNode = /** @type {Record<string, unknown>} */ (node.right);
      if (!isPureNumericAst(rNode)) {
        return null;
      }
      const l = extractScaledBooleanFactor(lNode);
      if (!l) {
        return null;
      }
      const coeffAst = l.coeffAst
        ? { type: "linear_div", left: l.coeffAst, right: rNode }
        : { type: "linear_div", left: { type: "number", value: 1, raw: "1" }, right: rNode };
      return { coeffAst, boolAst: l.boolAst };
    }
    return null;
  }

  /**
   * @param {Record<string, unknown>} node
   * @returns {void}
   */
  function assertNotBarePermItem(node) {
    if (satIsPlainObject(node) && node.type === "perm_item_ref") {
      throw new Error(
        `CRITICAL: Item reference '${String(node.decisionId)}.${String(node.itemId)}' in constraint '${expr}' must be followed by '.pos', '.<attr>', 'before', 'after', 'next', or 'adjacent'.`
      );
    }
  }

  /**
   * @param {Record<string, unknown>} node
   * @returns {void}
   */
  function assertBooleanNode(node) {
    assertNotBarePermItem(node);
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

    if (left.type === "perm_item_ref") {
      if (!opTok || opTok.type !== "IDENT" || !PERM_INFIX_OPS.has(opTok.value)) {
        throw new Error(
          `CRITICAL: Item reference '${String(left.decisionId)}.${String(left.itemId)}' in constraint '${expr}' must be followed by '.pos', '.<attr>', 'before', 'after', 'next', or 'adjacent'.`
        );
      }
      const opWord = /** @type {"before" | "after" | "next" | "adjacent"} */ (consume().value);
      const right = parseSum();
      if (right.type !== "perm_item_ref") {
        throw new Error(
          `CRITICAL: Operator '${opWord}' in constraint '${expr}' requires a '<decisionId>.<itemId>' item reference on the right-hand side.`
        );
      }
      const trailing = peek();
      if (
        trailing &&
        (Object.prototype.hasOwnProperty.call(COMPARISON_TOKENS, trailing.type) ||
          (trailing.type === "IDENT" && PERM_INFIX_OPS.has(trailing.value)))
      ) {
        throw new Error(
          `CRITICAL: Chained comparisons are not supported in constraint '${expr}'; combine comparisons with '&&'.`
        );
      }
      const leftDecId = String(left.decisionId);
      const rightDecId = String(right.decisionId);
      const leftItemId = String(left.itemId);
      const rightItemId = String(right.itemId);
      if (leftDecId !== rightDecId) {
        throw new Error(
          `CRITICAL: Operator '${opWord}' in constraint '${expr}' requires two items from the same permutation decision (got '${leftDecId}.${leftItemId}' and '${rightDecId}.${rightItemId}'); use '.pos' to compare positions across decisions.`
        );
      }
      if (leftItemId === rightItemId) {
        const selfVerb =
          opWord === "before" || opWord === "after"
            ? `ordered '${opWord}' itself`
            : `'${opWord}' to itself`;
        throw new Error(
          `CRITICAL: Item '${leftDecId}.${leftItemId}' cannot be ${selfVerb} in constraint '${expr}'.`
        );
      }
      const decDef = decisions[leftDecId];
      if (opWord === "next" || opWord === "adjacent") {
        const cyclic = isCyclicPermutation(decDef);
        const auxVar = makePermEdgeAuxVar(leftDecId, opWord, leftItemId, rightItemId, cyclic);
        return {
          type: "perm_transition",
          operator: opWord,
          decisionId: leftDecId,
          leftItemId,
          rightItemId,
          cyclic,
          auxVar,
          orderMeta: {
            kind: "transition",
            operator: opWord,
            decisionId: leftDecId,
            leftItemId,
            rightItemId,
            cyclic,
          },
        };
      }
      const leftPos = buildPermutationItemPosAst(leftDecId, leftItemId, decDef, expr);
      const rightPos = buildPermutationItemPosAst(rightDecId, rightItemId, decDef, expr);
      return {
        type: "pb",
        operator: opWord === "before" ? "<" : ">",
        left: leftPos,
        right: rightPos,
        orderMeta: {
          kind: "precedence",
          operator: opWord,
          decisionId: leftDecId,
          leftItemId,
          rightItemId,
        },
      };
    }

    if (opTok && opTok.type === "IDENT" && PERM_INFIX_OPS.has(opTok.value)) {
      throw new Error(
        `CRITICAL: Operator '${opTok.value}' in constraint '${expr}' requires '<decisionId>.<itemId>' item references on both sides.`
      );
    }

    if (opTok && Object.prototype.hasOwnProperty.call(COMPARISON_TOKENS, opTok.type)) {
      consume();
      const operator = COMPARISON_TOKENS[/** @type {keyof typeof COMPARISON_TOKENS} */ (opTok.type)];
      const right = parseSum();
      assertNotBarePermItem(right);
      const trailingCmp = peek();
      if (
        trailingCmp &&
        (Object.prototype.hasOwnProperty.call(COMPARISON_TOKENS, trailingCmp.type) ||
          (trailingCmp.type === "IDENT" && PERM_INFIX_OPS.has(trailingCmp.value)))
      ) {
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
      if (hasNonLinearValueAst(left) || hasNonLinearValueAst(right)) {
        throw new Error(
          `CRITICAL: Non-linear arithmetic is not supported inside comparison '${operator}' in expression '${expr}'.`
        );
      }
      // Catch invalid literal 1-based position bounds (e.g., 0-indexed `pos == 0` or `pos == 99`)
      const leftIsItemPos = satIsPlainObject(left.orderMeta) && left.orderMeta.kind === "item_pos";
      const rightIsItemPos = satIsPlainObject(right.orderMeta) && right.orderMeta.kind === "item_pos";
      const leftIsBareLiteralNum =
        left.type === "number" && !satIsPlainObject(left.orderMeta) && !satIsPlainObject(left.attrMeta);
      const rightIsBareLiteralNum =
        right.type === "number" && !satIsPlainObject(right.orderMeta) && !satIsPlainObject(right.attrMeta);
      if ((leftIsItemPos && rightIsBareLiteralNum) || (rightIsItemPos && leftIsBareLiteralNum)) {
        const posNode = leftIsItemPos ? left : right;
        const litNode = leftIsItemPos ? right : left;
        const posMeta = /** @type {Record<string, unknown>} */ (posNode.orderMeta);
        const count = Number(posMeta.count);
        const k = Number(litNode.value);
        if (!Number.isInteger(k) || k < 1 || k > count) {
          throw new Error(
            `CRITICAL: Position '${k}' in constraint '${expr}' is outside valid 1..${count} range for permutation decision '${String(posMeta.decisionId)}'.`
          );
        }
      }
      return { type: "pb", operator, left, right };
    }
    return left;
  }

  /** @returns {Record<string, unknown>} */
  function parseSum() {
    let left = parseProduct();
    while (peek() && (peek().type === "PLUS" || peek().type === "MINUS")) {
      assertNotBarePermItem(left);
      const opTok = consume();
      const right = parseProduct();
      assertNotBarePermItem(right);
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
      assertNotBarePermItem(left);
      const opTok = consume();
      const right = parseUnary();
      assertNotBarePermItem(right);
      if (opTok.type === "STAR") {
        if (!isPureNumericAst(left) && !isPureNumericAst(right)) {
          const lBool = extractScaledBooleanFactor(left);
          const rBool = extractScaledBooleanFactor(right);
          if (lBool && rBool) {
            const combinedBool = {
              type: "and",
              left: lBool.boolAst,
              right: rBool.boolAst,
            };
            const combinedCoeff =
              lBool.coeffAst && rBool.coeffAst
                ? { type: "linear_mul", left: lBool.coeffAst, right: rBool.coeffAst }
                : (lBool.coeffAst || rBool.coeffAst);
            left = combinedCoeff
              ? { type: "linear_mul", left: combinedCoeff, right: combinedBool }
              : {
                  type: "linear_mul",
                  left: { type: "number", value: 1, raw: "1" },
                  right: combinedBool,
                  implicitUnitCoeff: true,
                };
            continue;
          }
          if (mode.requireBoolean) {
            throw new Error(
              `CRITICAL: Non-linear multiplication is not supported in constraint '${expr}' (use '&&' for conjunctions).`
            );
          }
        } else if (
          left.type === "linear_mul" &&
          left.implicitUnitCoeff === true &&
          isPureNumericAst(right)
        ) {
          left = {
            type: "linear_mul",
            left: right,
            right: /** @type {Record<string, unknown>} */ (left.right),
          };
          continue;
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
      assertNotBarePermItem(child);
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
      assertNotBarePermItem(child);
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
      if (decTok.value === "pos" && opTok && opTok.type === "LPAREN") {
        consume();
        const targetDecTok = peek();
        if (!targetDecTok || targetDecTok.type !== "IDENT") {
          throw new Error(
            `CRITICAL: Expected '<decisionId>.<itemId>' inside 'pos(...)' in constraint '${expr}'.`
          );
        }
        consume();
        const dotTok = peek();
        if (!dotTok || dotTok.type !== "DOT") {
          throw new Error(
            `CRITICAL: Expected '.' and item identifier after 'pos(${targetDecTok.value}' in constraint '${expr}'.`
          );
        }
        consume();
        const targetItemTok = peek();
        if (!targetItemTok || targetItemTok.type !== "IDENT") {
          throw new Error(
            `CRITICAL: Expected item identifier after 'pos(${targetDecTok.value}.' in constraint '${expr}'.`
          );
        }
        consume();
        const closingPosTok = peek();
        if (!closingPosTok || closingPosTok.type !== "RPAREN") {
          throw new Error(
            `CRITICAL: Expected closing ')' after 'pos(${targetDecTok.value}.${targetItemTok.value}' in constraint '${expr}'.`
          );
        }
        consume();
        const targetDecDef = decisions[targetDecTok.value];
        if (!satIsPlainObject(targetDecDef)) {
          throw new Error(
            `CRITICAL: Constraint '${expr}' references unknown decision '${targetDecTok.value}'.`
          );
        }
        return buildPermutationItemPosAst(
          targetDecTok.value,
          targetItemTok.value,
          targetDecDef,
          expr
        );
      }
      if (
        namedValues &&
        Object.prototype.hasOwnProperty.call(namedValues, decTok.value) &&
        !Object.prototype.hasOwnProperty.call(decisions, decTok.value)
      ) {
        if (opTok && opTok.type === "DOT") {
          throw new Error(
            `CRITICAL: Named value '${decTok.value}' in expression '${expr}' does not support property access ('.').`
          );
        }
        const cycleIdx = visiting.indexOf(decTok.value);
        if (cycleIdx !== -1) {
          const cyclePath = [...visiting.slice(cycleIdx), decTok.value];
          throw new Error(
            `CRITICAL: Circular reference detected in frontmatter values: ${cyclePath.join(" -> ")}.`
          );
        }
        const rawMacroExpr = namedValues[decTok.value];
        if (typeof rawMacroExpr !== "string" || !rawMacroExpr.trim()) {
          throw new TypeError(
            `CRITICAL: Named value '${decTok.value}' must be a non-empty expression string.`
          );
        }
        const expanded = parseExprInternal(rawMacroExpr.trim(), decisions, {
          requireBoolean: false,
          allowBooleanResult: true,
          values: namedValues,
          visiting: [...visiting, decTok.value],
        });
        if (mode.requireBoolean && hasNonLinearValueAst(expanded)) {
          throw new Error(
            `CRITICAL: Named value '${decTok.value}' contains non-linear arithmetic and cannot be used in constraint '${expr}'.`
          );
        }
        return {
          ...expanded,
          valueMeta: {
            name: decTok.value,
            expression: rawMacroExpr.trim(),
          },
        };
      }
      const decisionDef = decisions[decTok.value];
      if (isPermutationDecision(decisionDef)) {
        if (!opTok || opTok.type !== "DOT") {
          const sampleItem = satIsPlainObject(decisionDef.items)
            ? Object.keys(decisionDef.items)[0] || "item"
            : "item";
          throw new Error(
            `CRITICAL: Permutation decision '${decTok.value}' in constraint '${expr}' must qualify an item (e.g., '${decTok.value}.${sampleItem}.pos' or '${decTok.value}.${sampleItem} before ...').`
          );
        }
        consume();
        const itemTok = peek();
        if (!itemTok || itemTok.type !== "IDENT") {
          throw new Error(
            `CRITICAL: Expected item identifier after '${decTok.value}.' in constraint '${expr}'.`
          );
        }
        consume();
        if (
          !satIsPlainObject(decisionDef.items) ||
          !Object.prototype.hasOwnProperty.call(decisionDef.items, itemTok.value)
        ) {
          throw new Error(
            `CRITICAL: Constraint '${expr}' references unknown item '${itemTok.value}' on permutation decision '${decTok.value}'.`
          );
        }
        if (peek() && peek().type === "DOT") {
          consume();
          const propTok = peek();
          if (!propTok || propTok.type !== "IDENT") {
            throw new Error(
              `CRITICAL: Expected 'pos' or attribute identifier after '${decTok.value}.${itemTok.value}.' in constraint '${expr}'.`
            );
          }
          consume();
          if (peek() && peek().type === "DOT") {
            throw new Error(
              `CRITICAL: Unexpected chained '.' after '${decTok.value}.${itemTok.value}.${propTok.value}' in constraint '${expr}'.`
            );
          }
          if (propTok.value === "pos") {
            return buildPermutationItemPosAst(decTok.value, itemTok.value, decisionDef, expr);
          }
          return buildPermutationItemAttrAst(
            decTok.value,
            itemTok.value,
            propTok.value,
            decisionDef,
            expr
          );
        }
        return {
          type: "perm_item_ref",
          decisionId: decTok.value,
          itemId: itemTok.value,
        };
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
      if (isNumericDecision(decisionDef)) {
        return {
          type: "num_var",
          decisionId: decTok.value,
          domain: getNumericDomainInfo(decisionDef),
        };
      }
      if (!opTok || (opTok.type !== "EQ" && opTok.type !== "NEQ")) {
        if (isBooleanDecision(decisionDef)) {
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

      if (isBooleanDecision(decisionDef)) {
        const atom = { type: "atom", decisionId: decTok.value, optionId: "true" };
        const isNegated = (opTok.type === "NEQ") !== (optTok.value === "false");
        return isNegated ? { type: "not", child: atom } : atom;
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
  assertNotBarePermItem(ast);
  if (mode.requireBoolean) {
    assertBooleanNode(ast);
  } else if (
    mode.allowBooleanResult !== true &&
    (ast.type === "pb" ||
      ast.type === "and" ||
      ast.type === "or" ||
      ast.type === "implies" ||
      ast.type === "iff")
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
 * @param {Record<string, string>} [values]
 * @returns {Record<string, unknown>}
 */
export function parseConstraintExpr(expr, decisions, values) {
  return parseExprInternal(expr, decisions, { requireBoolean: true, values });
}

/**
 * Parses a frontmatter `values:` named expression macro (allowing boolean, linear, or non-linear arithmetic)
 * while validating all references and rejecting circular macro chains.
 * @param {string} expr
 * @param {Record<string, any>} decisions
 * @param {Record<string, string>} [values]
 * @param {string} [macroName]
 * @returns {Record<string, unknown>}
 */
export function parseNamedValueExpr(expr, decisions, values, macroName) {
  return parseExprInternal(expr, decisions, {
    requireBoolean: false,
    allowBooleanResult: true,
    values,
    visiting: macroName ? [macroName] : [],
  });
}

/**
 * Parses a weighted linear objective expression (e.g. "10 * (lang == cpp) + 5 * (state_store == rocksdb)")
 * and returns its AST and normalized linear representation.
 * @param {string} expr
 * @param {Record<string, any>} decisions
 * @param {Record<string, string>} [values]
 * @returns {{ ast: Record<string, unknown>, linear: { constant: number, terms: Array<{ coeff: number, expr: Record<string, unknown> }> } }}
 */
export function parseLinearExpr(expr, decisions, values) {
  const ast = parseExprInternal(expr, decisions, { requireBoolean: false, values });
  const linear = normalizeLinearAst(ast);
  return { ast, linear };
}

/**
 * Parses a `<Value>` arithmetic/attribute expression (supporting `+`, `-`, `*`, and `/`)
 * and returns its AST along with its normalized linear form when linear (or `null` when
 * non-linear multiplication or division is present).
 * @param {string} expr
 * @param {Record<string, any>} decisions
 * @param {Record<string, string>} [values]
 * @returns {{ ast: Record<string, unknown>, linear: { constant: number, terms: Array<{ coeff: number, expr: Record<string, unknown> }> } | null }}
 */
export function parseValueExpr(expr, decisions, values) {
  const ast = parseExprInternal(expr, decisions, { requireBoolean: false, values });
  const linear = hasNonLinearValueAst(ast) ? null : normalizeLinearAst(ast);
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
    if (satIsPlainObject(node.orderMeta) && typeof node.orderMeta.decisionId === "string") {
      ids.add(node.orderMeta.decisionId);
    }
    if (node.type === "perm_transition") {
      if (typeof node.decisionId === "string") {
        ids.add(node.decisionId);
      }
      return;
    }
    if ((node.type === "atom" || node.type === "num_var") && typeof node.decisionId === "string") {
      const permInfo = parsePermRowId(node.decisionId);
      ids.add(permInfo ? permInfo.decisionId : node.decisionId);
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

  /** @param {any} n */
  function isAtomicLinearNode(n) {
    return (
      n.type === "number" ||
      n.type === "num_var" ||
      satIsPlainObject(n.valueMeta) ||
      satIsPlainObject(n.attrMeta) ||
      (satIsPlainObject(n.orderMeta) &&
        (n.orderMeta.kind === "item_pos" || n.orderMeta.kind === "item_attr"))
    );
  }

  /**
   * @param {Record<string, unknown>} node
   * @param {string | null} parentType
   * @returns {string}
   */
  function fmt(node, parentType) {
    if (satIsPlainObject(node.valueMeta) && typeof node.valueMeta.name === "string") {
      return node.valueMeta.name;
    }
    if (satIsPlainObject(node.orderMeta)) {
      const decId = String(node.orderMeta.decisionId);
      const d = decisions[decId];
      const dLabel = d && typeof d.label === "string" && d.label.trim() ? d.label.trim() : decId;
      if (node.orderMeta.kind === "precedence" || node.orderMeta.kind === "transition") {
        const lId = String(node.orderMeta.leftItemId);
        const rId = String(node.orderMeta.rightItemId);
        const opWord = String(node.orderMeta.operator);
        const lItem = d && satIsPlainObject(d.items) ? d.items[lId] : null;
        const rItem = d && satIsPlainObject(d.items) ? d.items[rId] : null;
        const lLabel =
          satIsPlainObject(lItem) && typeof lItem.label === "string" && lItem.label.trim()
            ? lItem.label.trim()
            : lId;
        const rLabel =
          satIsPlainObject(rItem) && typeof rItem.label === "string" && rItem.label.trim()
            ? rItem.label.trim()
            : rId;
        const text = `${dLabel}: ${lLabel} ${opWord} ${rLabel}`;
        return parentType !== null &&
          parentType !== "pb" &&
          parentType !== "not" &&
          parentType !== "linear_mul"
          ? `(${text})`
          : text;
      }
      if (node.orderMeta.kind === "item_pos") {
        const itemId = String(node.orderMeta.itemId);
        const item = d && satIsPlainObject(d.items) ? d.items[itemId] : null;
        const itemLabel =
          satIsPlainObject(item) && typeof item.label === "string" && item.label.trim()
            ? item.label.trim()
            : itemId;
        return `${dLabel}.${itemLabel}.pos`;
      }
      if (node.orderMeta.kind === "item_attr") {
        const itemId = String(node.orderMeta.itemId);
        const attr = String(node.orderMeta.attribute);
        const item = d && satIsPlainObject(d.items) ? d.items[itemId] : null;
        const itemLabel =
          satIsPlainObject(item) && typeof item.label === "string" && item.label.trim()
            ? item.label.trim()
            : itemId;
        return `${dLabel}.${itemLabel}.${attr}`;
      }
    }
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
      if (child.type === "atom" && !satIsPlainObject(child.valueMeta)) {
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
        !isAtomicLinearNode(child) &&
        child.type !== "linear_mul" &&
        child.type !== "linear_div";
      const inner = fmt(child, "linear_neg");
      return needsParens ? `-(${inner})` : `-${inner}`;
    }
    if (node.type === "linear_mul") {
      const left = /** @type {Record<string, unknown>} */ (node.left);
      const right = /** @type {Record<string, unknown>} */ (node.right);
      if (node.implicitUnitCoeff === true) {
        return fmt(right, parentType);
      }
      const lAtomic = isAtomicLinearNode(left);
      const rAtomic = isAtomicLinearNode(right);
      const lStr = lAtomic ? fmt(left, "linear_mul") : `(${fmt(left, "linear_mul")})`;
      const rStr = rAtomic ? fmt(right, "linear_mul") : `(${fmt(right, "linear_mul")})`;
      return `${lStr} × ${rStr}`;
    }
    if (node.type === "linear_div") {
      const left = /** @type {Record<string, unknown>} */ (node.left);
      const right = /** @type {Record<string, unknown>} */ (node.right);
      const lAtomic =
        isAtomicLinearNode(left) ||
        left.type === "linear_mul" ||
        left.type === "linear_div";
      const rAtomic = isAtomicLinearNode(right);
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
        !isAtomicLinearNode(rNode) &&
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
 * @param {Record<string, string>} [values]
 * @returns {string}
 */
export function formatConstraintExpr(expr, decisions, values) {
  if (!satIsPlainObject(decisions)) {
    throw new TypeError("CRITICAL: decisions must be a plain object in formatConstraintExpr.");
  }
  const ast = parseConstraintExpr(expr, decisions, values);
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
    } else if (e.type === "perm_transition" && typeof e.auxVar === "string") {
      const key = `edge:${e.auxVar}`;
      const prev = simpleMap.get(key);
      if (prev) {
        prev.coeff += term.coeff;
      } else {
        simpleMap.set(key, { coeff: term.coeff, expr: e });
      }
    } else if (
      e.type === "not" &&
      satIsPlainObject(e.child) &&
      e.child.type === "perm_transition" &&
      typeof e.child.auxVar === "string"
    ) {
      const key = `negedge:${e.child.auxVar}`;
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

/** Prefix of auxiliary Tseitin definition variables introduced by `astToCnfClauses`. */
const CNF_TSEITIN_AUX_PREFIX = "__cnf_t:";

/**
 * Maximum clause product allowed when distributing `or` over two CNF operands before the larger
 * operand is replaced by a Tseitin definition variable (avoids exponential CNF blow-up).
 */
const CNF_DISTRIBUTE_LIMIT = 64;

/**
 * Deterministic 64-bit-ish FNV-1a style hash (two 32-bit lanes) rendered in base 36.
 * Used to give structurally identical sub-formulas the same Tseitin variable name.
 * @param {string} text
 * @returns {string}
 */
function hashCnfKey(text) {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193 ^ text.length;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x5bd1e995) >>> 0;
    h2 = (h2 ^ (h2 >>> 15)) >>> 0;
  }
  return `${h1.toString(36)}${h2.toString(36)}`;
}

/**
 * Converts a pure boolean AST (supporting `atom`, `aux`, `not`, `and`, `or`, `implies`, `iff`)
 * into CNF clauses. Throws if a `pb` node is passed directly (use `compileAstConstraints` instead).
 * When `decisions` is provided, any boolean decision literal targeting `"false"` is canonicalized
 * to a negated `"true"` literal so every boolean decision uses a single SAT variable.
 * @param {Record<string, unknown>} ast
 * @param {Record<string, any>} [decisions]
 * @returns {Array<Array<{ decisionId?: string, optionId?: string, auxVar?: string, negated: boolean }>>}
 */
export function astToCnfClauses(ast, decisions) {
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
    if (node.type === "perm_transition") {
      return { type: "aux", auxVar: String(node.auxVar) };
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
      // Each operand appears twice in the expansion; name non-literal operands with Tseitin
      // variables so chained `<=>` stays linear instead of doubling at every level.
      const l = isSmallIffOperand(left) ? left : defineAuxForNnf(toNnf(left, false));
      const r = isSmallIffOperand(right) ? right : defineAuxForNnf(toNnf(right, false));
      return {
        type: "and",
        left: { type: "or", left: { type: "not", child: l }, right: r },
        right: { type: "or", left: { type: "not", child: r }, right: l },
      };
    }
    return { type: node.type, left, right };
  }

  /**
   * Counts AST nodes, stopping early once `cap` is exceeded.
   * @param {Record<string, unknown>} node
   * @param {number} cap
   * @returns {number}
   */
  function countNodesCapped(node, cap) {
    let count = 0;
    /** @type {Array<Record<string, unknown>>} */
    const stack = [node];
    while (stack.length > 0 && count <= cap) {
      const cur = /** @type {Record<string, unknown>} */ (stack.pop());
      count += 1;
      for (const key of ["child", "left", "right"]) {
        const next = cur[key];
        if (satIsPlainObject(next)) stack.push(/** @type {Record<string, unknown>} */ (next));
      }
    }
    return count;
  }

  /**
   * Small `<=>` operands are expanded inline (keeps simple constraints' clause shapes unchanged);
   * larger ones (e.g. nested `<=>` chains) are named with a Tseitin variable.
   * @param {Record<string, unknown>} node
   * @returns {boolean}
   */
  function isSmallIffOperand(node) {
    return countNodesCapped(node, 8) <= 8;
  }

  /** @type {Array<Array<{ decisionId?: string, optionId?: string, auxVar?: string, negated: boolean }>>} */
  const definitionClauses = [];
  /** @type {Map<string, string>} */
  const definedAux = new Map();

  /**
   * Introduces (or reuses) a Tseitin variable `t` with `t <=> nnfNode`, emitting the definition
   * clauses into `definitionClauses`, and returns an `aux` AST node for `t`. The full equivalence
   * keeps `t` functionally determined, so model counts over decisions are unaffected.
   * @param {Record<string, unknown>} nnfNode
   * @returns {Record<string, unknown>}
   */
  function defineAuxForNnf(nnfNode) {
    const key = JSON.stringify(nnfNode);
    const existing = definedAux.get(key);
    if (existing) {
      return { type: "aux", auxVar: existing };
    }
    const auxVar = `${CNF_TSEITIN_AUX_PREFIX}${hashCnfKey(key)}`;
    definedAux.set(key, auxVar);
    const tPos = { type: "lit", auxVar, negated: false };
    const tNeg = { type: "lit", auxVar, negated: true };
    // t => F
    definitionClauses.push(...distribute({ type: "or", left: tNeg, right: nnfNode }));
    // F => t   (i.e. t || !F)
    definitionClauses.push(...distribute({ type: "or", left: tPos, right: toNnf(nnfNode, true) }));
    return { type: "aux", auxVar };
  }

  /**
   * @param {Record<string, unknown>} node
   * @param {boolean} invert
   * @returns {Record<string, unknown>}
   */
  function toNnf(node, invert) {
    if (node.type === "atom") {
      const decId = /** @type {string} */ (node.decisionId);
      const optId = /** @type {string} */ (node.optionId);
      if (satIsPlainObject(decisions) && isBooleanDecision(decisions[decId]) && optId === "false") {
        return {
          type: "lit",
          decisionId: decId,
          optionId: "true",
          negated: !invert,
        };
      }
      return {
        type: "lit",
        decisionId: decId,
        optionId: optId,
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
    if (node.type === "lit") {
      return invert ? { ...node, negated: !node.negated } : node;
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
      let leftCnf = distribute(/** @type {Record<string, unknown>} */ (node.left));
      let rightCnf = distribute(/** @type {Record<string, unknown>} */ (node.right));
      if (leftCnf.length * rightCnf.length > CNF_DISTRIBUTE_LIMIT) {
        // Replace the multi-clause operand(s) with Tseitin variables instead of an O(|L|*|R|) product.
        if (leftCnf.length > 1) {
          const t = defineAuxForNnf(/** @type {Record<string, unknown>} */ (node.left));
          leftCnf = [[{ auxVar: /** @type {string} */ (t.auxVar), negated: false }]];
        }
        if (leftCnf.length * rightCnf.length > CNF_DISTRIBUTE_LIMIT && rightCnf.length > 1) {
          const t = defineAuxForNnf(/** @type {Record<string, unknown>} */ (node.right));
          rightCnf = [[{ auxVar: /** @type {string} */ (t.auxVar), negated: false }]];
        }
      }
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
  const rawClauses = [...distribute(nnf), ...definitionClauses];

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
 * @returns {{ kind: "pb_le", constant: number, terms: Array<{ coeff: number, decisionId?: string, optionId?: string, auxVar?: string, negated: boolean }>, decisionGroups: Array<{ decisionId: string, terms: Array<{ coeff: number, optionId: string, negated: boolean }>, baseDelta: number, optDeltaObj: Record<string, number> }>, binaryGroups: Array<{ decisionId: string, baseCoeff: number, bitCount: number }>, auxTerms: Array<{ coeff: number, auxVar: string, negated: boolean }> }}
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

  const decisionGroups = Array.from(groupMap.entries()).map(([decisionId, grpTerms]) => {
    let baseDelta = 0;
    /** @type {Record<string, number>} */
    const adjustMap = {};
    for (const t of grpTerms) {
      if (t.negated) {
        baseDelta += t.coeff;
        adjustMap[t.optionId] = (adjustMap[t.optionId] ?? 0) - t.coeff;
      } else {
        adjustMap[t.optionId] = (adjustMap[t.optionId] ?? 0) + t.coeff;
      }
    }
    /** @type {Record<string, number>} */
    const optDeltaObj = {};
    for (const [optKey, adj] of Object.entries(adjustMap)) {
      optDeltaObj[optKey] = baseDelta + adj;
    }
    return {
      decisionId,
      terms: grpTerms,
      baseDelta,
      optDeltaObj,
    };
  });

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
    const cnfClauses = astToCnfClauses(ast, decisions);
    /** @type {Set<string>} */
    const pureAuxSet = new Set();
    for (const c of cnfClauses) {
      for (const lit of c) {
        if (typeof lit.auxVar === "string") {
          pureAuxSet.add(lit.auxVar);
        }
      }
    }
    return {
      clauses: cnfClauses,
      pbConstraints: [],
      pbReified: [],
      auxVars: Array.from(pureAuxSet),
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
        if (expr.type === "perm_transition") {
          const edgeAux = String(expr.auxVar);
          registerAux(edgeAux);
          compiledTerms.push({
            coeff,
            auxVar: edgeAux,
            negated: false,
          });
        } else if (
          expr.type === "not" &&
          satIsPlainObject(expr.child) &&
          expr.child.type === "perm_transition"
        ) {
          const edgeAux = String(expr.child.auxVar);
          registerAux(edgeAux);
          compiledTerms.push({
            coeff,
            auxVar: edgeAux,
            negated: true,
          });
        } else if (expr.type === "atom") {
          const decId = String(expr.decisionId);
          const optId = String(expr.optionId);
          const isCanonFalse = satIsPlainObject(decisions) && isBooleanDecision(decisions[decId]) && optId === "false";
          compiledTerms.push({
            coeff,
            decisionId: decId,
            optionId: isCanonFalse ? "true" : optId,
            negated: isCanonFalse,
          });
        } else if (
          expr.type === "not" &&
          satIsPlainObject(expr.child) &&
          expr.child.type === "atom"
        ) {
          const decId = String(expr.child.decisionId);
          const optId = String(expr.child.optionId);
          const isCanonFalse = satIsPlainObject(decisions) && isBooleanDecision(decisions[decId]) && optId === "false";
          compiledTerms.push({
            coeff,
            decisionId: decId,
            optionId: isCanonFalse ? "true" : optId,
            negated: !isCanonFalse,
          });
        } else {
          const z = nextAux();
          const skeleton = replacePbsWithAux(expr);
          const equivAst = { type: "iff", left: { type: "aux", auxVar: z }, right: skeleton };
          clauses.push(...astToCnfClauses(equivAst, decisions));
          compiledTerms.push({ coeff, auxVar: z, negated: false });
        }
      }
    }

    return buildCompiledPbLe(intConst, compiledTerms);
  }

  /**
   * Recognizes direct single-item permutation slot equality/inequality (`d.item.pos == k` / `!= k`)
   * so it compiles to a single literal atom without auxiliary PB inequalities or reification variables.
   * @param {Record<string, unknown>} leftNode
   * @param {Record<string, unknown>} rightNode
   * @param {string} op
   * @returns {Record<string, unknown> | null}
   */
  function tryExtractDirectPermPosAtom(leftNode, rightNode, op) {
    if (op !== "==" && op !== "!=") {
      return null;
    }
    const leftIsPos = satIsPlainObject(leftNode.orderMeta) && leftNode.orderMeta.kind === "item_pos";
    const rightIsPos = satIsPlainObject(rightNode.orderMeta) && rightNode.orderMeta.kind === "item_pos";
    const leftIsLit =
      leftNode.type === "number" && !satIsPlainObject(leftNode.orderMeta) && !satIsPlainObject(leftNode.attrMeta);
    const rightIsLit =
      rightNode.type === "number" && !satIsPlainObject(rightNode.orderMeta) && !satIsPlainObject(rightNode.attrMeta);
    if (!((leftIsPos && rightIsLit) || (rightIsPos && leftIsLit))) {
      return null;
    }
    const posSide = leftIsPos ? leftNode : rightNode;
    const litSide = leftIsPos ? rightNode : leftNode;
    const meta = /** @type {Record<string, unknown>} */ (posSide.orderMeta);
    const k = Number(litSide.value);
    const count = Number(meta.count);
    if (!Number.isInteger(k) || k < 1 || k > count) {
      return null;
    }
    const atom = {
      type: "atom",
      decisionId: makePermRowId(String(meta.decisionId), String(meta.itemId)),
      optionId: String(k),
    };
    return op === "==" ? atom : { type: "not", child: atom };
  }

  /**
   * Replaces any `pb` nodes inside an AST with auxiliary boolean variables bound via `pbReified`.
   * @param {Record<string, unknown>} node
   * @returns {Record<string, unknown>}
   */
  function replacePbsWithAux(node) {
    if (node.type === "perm_transition") {
      const edgeAux = String(node.auxVar);
      registerAux(edgeAux);
      return { type: "aux", auxVar: edgeAux };
    }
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
      const directAtom = tryExtractDirectPermPosAtom(l, r, op);
      if (directAtom) {
        return directAtom;
      }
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
      clauses.push(...astToCnfClauses(targetAst, decisions));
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
      const directAtom = tryExtractDirectPermPosAtom(l, r, op);
      if (directAtom) {
        clauses.push(...astToCnfClauses(directAtom, decisions));
        return;
      }
      if (op === "==") {
        pbConstraints.push(compileSinglePbInequality(l, r, "<="));
        pbConstraints.push(compileSinglePbInequality(l, r, ">="));
        return;
      }
      if (op === "!=") {
        const skeleton = replacePbsWithAux({ type: "pb", operator: "!=", left: l, right: r });
        clauses.push(...astToCnfClauses(skeleton, decisions));
        return;
      }
      pbConstraints.push(compileSinglePbInequality(l, r, op));
      return;
    }

    const targetAst = inverted ? { type: "not", child: node } : node;
    const skeleton = replacePbsWithAux(targetAst);
    clauses.push(...astToCnfClauses(skeleton, decisions));
  }

  emitTopLevel(ast, false);
  return { clauses, pbConstraints, pbReified, auxVars };
}

/**
 * Compiles top-level `constraints` and per-decision domain axioms into CNF clauses and PB rules.
 * @param {{ decisions: Record<string, any>, constraints?: string[], values?: Record<string, string> }} metadata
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
    if (isPermutationDecision(decision)) {
      // AllDifferent is handled lazily with native 32-bit bitmask + Hall-subset propagation in preparePbSolverState;
      // compile any explicitly declared `items.<itemId>.pinned = k` directly into domain unit clauses.
      if (satIsPlainObject(decision.items)) {
        for (const [itemId, itemCfg] of Object.entries(decision.items)) {
          if (satIsPlainObject(itemCfg) && Number.isInteger(itemCfg.pinned)) {
            domainClauses.push([
              {
                decisionId: makePermRowId(decisionId, itemId),
                optionId: String(itemCfg.pinned),
                negated: false,
              },
            ]);
          }
        }
      }
      continue;
    }
    if (isNumericDecision(decision)) {
      const dom = getNumericDomainInfo(decision);
      if (dom.encoding === "binary") {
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
      // One-hot numeric domains (|D| <= 32) enforce exact-one natively via `assigned` / `viable`
      // in preparePbSolverState & propagate, eliminating redundant O(m^2) pairwise mutex clauses.
      continue;
    }

    // Select and boolean decisions enforce exact-one natively via `assigned` / `viable`
    // in preparePbSolverState & propagate (and booleans canonicalize to a single literal),
    // eliminating redundant O(m^2) pairwise mutex and at-least-one clauses.
  }

  const exprList = Array.isArray(metadata.constraints) ? metadata.constraints : [];
  const namedValues = satIsPlainObject(metadata.values)
    ? /** @type {Record<string, string>} */ (metadata.values)
    : undefined;
  for (let idx = 0; idx < exprList.length; idx += 1) {
    const expr = exprList[idx];
    const ast = parseConstraintExpr(expr, decisions, namedValues);
    const readable = formatConstraintAst(ast, decisions);
    if (!astContainsPb(ast)) {
      const clauses = astToCnfClauses(ast, decisions);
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
 * @param {Record<string, string | number | string[] | null>} selections
 * @param {Record<string, boolean | null>} [aux={}]
 * @param {Record<string, string[]>} [viable]
 * @returns {boolean | null}
 */
function evalSolverLiteral(lit, selections, aux = {}, viable) {
  if (lit.auxVar) {
    const val = aux[lit.auxVar];
    if (val !== null && val !== undefined) {
      return lit.negated ? !val : val;
    }
    const edgeInfo = parsePermEdgeAuxVar(lit.auxVar);
    if (edgeInfo) {
      const permSel = selections[edgeInfo.decisionId];
      if (Array.isArray(permSel)) {
        const isTrue = evalPermutationTransition(
          permSel,
          edgeInfo.leftItemId,
          edgeInfo.rightItemId,
          edgeInfo.operator,
          edgeInfo.cyclic
        );
        if (typeof isTrue === "boolean") {
          return lit.negated ? !isTrue : isTrue;
        }
      }
    }
    return null;
  }
  const decId = /** @type {string} */ (lit.decisionId);
  const optId = /** @type {string} */ (lit.optionId);
  const assigned = selections[decId];
  if (assigned !== null && assigned !== undefined) {
    const isTrue = String(assigned) === optId;
    return lit.negated ? !isTrue : isTrue;
  }
  if (assigned === undefined) {
    const permInfo = parsePermRowId(decId);
    if (permInfo) {
      const permSel = selections[permInfo.decisionId];
      if (Array.isArray(permSel)) {
        const idx = permSel.indexOf(permInfo.itemId);
        if (idx >= 0) {
          const isTrue = String(idx + 1) === optId;
          return lit.negated ? !isTrue : isTrue;
        }
      }
    }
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
 * @param {Record<string, string | number | string[] | null>} assigned
 * @param {Record<string, boolean | null>} aux
 * @param {Record<string, string[]>} viable
 * @param {Record<string, { loIdx: number, hiIdx: number }>} [numBounds={}]
 * @returns {{ minSum: number, maxSum: number, groupInfo: Array<{ decisionId: string, minOpt: number, baseDelta: number, optDeltaObj: Record<string, number> }>, binaryInfo: Array<{ decisionId: string, baseCoeff: number, minContrib: number }> }}
 */
function computePbLeBounds(pbLe, assigned, aux, viable, numBounds = {}) {
  let minSum = pbLe.constant;
  let maxSum = pbLe.constant;
  /** @type {Array<{ decisionId: string, minOpt: number, baseDelta: number, optDeltaObj: Record<string, number> }>} */
  const groupInfo = [];
  /** @type {Array<{ decisionId: string, baseCoeff: number, minContrib: number }>} */
  const binaryInfo = [];

  for (const grp of pbLe.decisionGroups) {
    const fixedOpt = assigned[grp.decisionId];
    if (fixedOpt !== null && fixedOpt !== undefined) {
      const fixedKey = String(fixedOpt);
      const delta = Object.prototype.hasOwnProperty.call(grp.optDeltaObj, fixedKey)
        ? grp.optDeltaObj[fixedKey]
        : grp.baseDelta;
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
    for (const optId of opts) {
      const delta = Object.prototype.hasOwnProperty.call(grp.optDeltaObj, optId)
        ? grp.optDeltaObj[optId]
        : grp.baseDelta;
      if (delta < minOpt) minOpt = delta;
      if (delta > maxOpt) maxOpt = delta;
    }
    minSum += minOpt;
    maxSum += maxOpt;
    groupInfo.push({
      decisionId: grp.decisionId,
      minOpt,
      baseDelta: grp.baseDelta,
      optDeltaObj: grp.optDeltaObj,
    });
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
 * @param {Record<string, string | number | string[] | null>} selections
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
  const solverAssigned = {};
  /** @type {Record<string, string | number | string[] | null>} */
  const realSelections = {};
  /** @type {Record<string, { loIdx: number, hiIdx: number }>} */
  const numBounds = {};

  for (const [id, d] of Object.entries(decisions)) {
    const sel = selections[id];
    if (isPermutationDecision(d)) {
      const items = satIsPlainObject(d.items) ? d.items : {};
      const itemIds = Object.keys(items);
      const allSlots = Array.from({ length: itemIds.length }, (_, idx) => String(idx + 1));
      if (isValidPermutationSelection(d, sel)) {
        realSelections[id] = [...sel];
        for (let idx = 0; idx < sel.length; idx += 1) {
          const rowId = makePermRowId(id, sel[idx]);
          const posStr = String(idx + 1);
          solverAssigned[rowId] = posStr;
          viable[rowId] = [posStr];
        }
      } else {
        realSelections[id] = null;
        for (const itemId of itemIds) {
          const rowId = makePermRowId(id, itemId);
          solverAssigned[rowId] = null;
          viable[rowId] = [...allSlots];
        }
      }
      continue;
    }
    if (isNumericDecision(d)) {
      const dom = getNumericDomainInfo(d);
      const parsedNum =
        typeof sel === "number"
          ? cleanNumericScalar(sel)
          : typeof sel === "string" && sel.trim() !== ""
            ? cleanNumericScalar(Number(sel))
            : null;
      const idx = parsedNum !== null ? getNumericIndexOfValue(dom, parsedNum) : -1;
      const normNum = idx >= 0 ? getNumericValueAtIndex(dom, idx) : null;
      realSelections[id] = normNum;
      solverAssigned[id] = normNum;
      if (dom.encoding === "one_hot" && Array.isArray(dom.values)) {
        viable[id] = normNum !== null ? [String(normNum)] : dom.values.map(String);
      } else {
        viable[id] = [];
        numBounds[id] =
          idx >= 0 ? { loIdx: idx, hiIdx: idx } : { loIdx: 0, hiIdx: dom.count - 1 };
      }
    } else {
      const normStr = typeof sel === "string" ? sel : null;
      realSelections[id] = normStr;
      solverAssigned[id] = normStr;
      viable[id] = normStr !== null ? [normStr] : Object.keys(/** @type {Record<string, unknown>} */ (d.options));
    }
  }

  const domainOnly = compileMdoClauses({ decisions, constraints: [] }).domainClauses;

  /**
   * @param {Record<string, unknown>} node
   * @returns {boolean | null}
   */
  function evalNode(node) {
    if (node.type === "perm_transition") {
      const permSel = realSelections[String(node.decisionId)];
      if (!Array.isArray(permSel)) {
        return null;
      }
      return evalPermutationTransition(
        permSel,
        String(node.leftItemId),
        String(node.rightItemId),
        /** @type {"next" | "adjacent"} */ (node.operator),
        Boolean(node.cyclic)
      );
    }
    if (node.type === "atom") {
      const sel = solverAssigned[String(node.decisionId)];
      return sel === null || sel === undefined ? null : String(sel) === String(node.optionId);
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

      const touchesPerm = collectConstraintDecisionIds(node).some((id) =>
        isPermutationDecision(decisions[id])
      );

      // Fast bound check when PB reduces directly to pbConstraints with no Tseitin auxVars or coupled permutation rows
      if (
        !touchesPerm &&
        compiledPos.auxVars.every((v) => parseBitAuxVar(v) !== null) &&
        compiledPos.clauses.length === 0 &&
        compiledPos.pbReified.length === 0 &&
        compiledPos.pbConstraints.length > 0
      ) {
        let allTrue = true;
        for (const pbLe of compiledPos.pbConstraints) {
          const b = computePbLeBounds(pbLe, solverAssigned, {}, viable, numBounds);
          if (b.minSum > 0) return false;
          if (b.maxSum > 0) allTrue = false;
        }
        if (allTrue) return true;
      }

      const canBeTrue = solveSatAssignment(
        decisions,
        [...domainOnly, compiledPos],
        realSelections
      ).satisfiable;
      if (!canBeTrue) return false;
      const canBeFalse = solveSatAssignment(
        decisions,
        [...domainOnly, compiledNeg],
        realSelections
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
 * @param {Record<string, string | number | string[] | null>} fixedSelections
 */
function preparePbSolverState(decisions, allConstraints, fixedSelections) {
  const decisionIds = Object.keys(decisions);
  const { clauses, pbConstraints, pbReified, auxVars: rawAuxVars } = unpackConstraints(allConstraints);
  /** @type {Set<string>} */
  const auxVarSet = new Set(rawAuxVars);

  // Lazily couple only referenced `adjacent` and `next` transition variables to the slot matrix `l_{v,i,p}`
  for (const auxName of Array.from(auxVarSet)) {
    const info = parsePermEdgeAuxVar(auxName);
    if (!info || info.operator !== "adjacent") continue;
    if (!Object.prototype.hasOwnProperty.call(decisions, info.decisionId)) continue;
    const eAB = makePermEdgeAuxVar(
      info.decisionId,
      "next",
      info.leftItemId,
      info.rightItemId,
      info.cyclic
    );
    const eBA = makePermEdgeAuxVar(
      info.decisionId,
      "next",
      info.rightItemId,
      info.leftItemId,
      info.cyclic
    );
    auxVarSet.add(eAB);
    auxVarSet.add(eBA);
    clauses.push([{ auxVar: eAB, negated: true }, { auxVar: auxName, negated: false }]);
    clauses.push([{ auxVar: eBA, negated: true }, { auxVar: auxName, negated: false }]);
    clauses.push([
      { auxVar: auxName, negated: true },
      { auxVar: eAB, negated: false },
      { auxVar: eBA, negated: false },
    ]);
  }

  for (const auxName of Array.from(auxVarSet)) {
    const info = parsePermEdgeAuxVar(auxName);
    if (!info || info.operator !== "next") continue;
    const dec = decisions[info.decisionId];
    if (!isPermutationDecision(dec) || !satIsPlainObject(dec.items)) continue;
    const count = Object.keys(dec.items).length;
    if (count < 2) continue;
    const rowA = makePermRowId(info.decisionId, info.leftItemId);
    const rowB = makePermRowId(info.decisionId, info.rightItemId);
    const maxStartSlot = info.cyclic ? count : count - 1;

    if (maxStartSlot === 1) {
      clauses.push([{ auxVar: auxName, negated: true }, { decisionId: rowA, optionId: "1", negated: false }]);
      clauses.push([{ auxVar: auxName, negated: true }, { decisionId: rowB, optionId: "2", negated: false }]);
      clauses.push([
        { decisionId: rowA, optionId: "1", negated: true },
        { decisionId: rowB, optionId: "2", negated: true },
        { auxVar: auxName, negated: false },
      ]);
      continue;
    }

    /** @type {string[]} */
    const tVars = [];
    for (let p = 1; p <= maxStartSlot; p += 1) {
      const nextP = (p % count) + 1;
      const tVar = makePermSlotEdgeAuxVar(
        info.decisionId,
        info.leftItemId,
        info.rightItemId,
        info.cyclic,
        p
      );
      auxVarSet.add(tVar);
      tVars.push(tVar);
      clauses.push([{ auxVar: tVar, negated: true }, { decisionId: rowA, optionId: String(p), negated: false }]);
      clauses.push([{ auxVar: tVar, negated: true }, { decisionId: rowB, optionId: String(nextP), negated: false }]);
      clauses.push([
        { decisionId: rowA, optionId: String(p), negated: true },
        { decisionId: rowB, optionId: String(nextP), negated: true },
        { auxVar: tVar, negated: false },
      ]);
      clauses.push([{ auxVar: tVar, negated: true }, { auxVar: auxName, negated: false }]);
    }
    clauses.push([
      { auxVar: auxName, negated: true },
      ...tVars.map((tv) => ({ auxVar: tv, negated: false })),
    ]);
    if (!info.cyclic) {
      clauses.push([
        { auxVar: auxName, negated: true },
        { decisionId: rowA, optionId: String(count), negated: true },
      ]);
      clauses.push([
        { auxVar: auxName, negated: true },
        { decisionId: rowB, optionId: "1", negated: true },
      ]);
    }
  }

  // Discover which permutation decisions are referenced by active clauses or PB terms (lazy 0ms idle skip)
  /** @type {Set<string>} */
  const referencedPermIds = new Set();
  for (const clause of clauses) {
    for (const lit of clause) {
      const p = parsePermRowId(lit.decisionId);
      if (p) referencedPermIds.add(p.decisionId);
    }
  }
  for (const pbLe of pbConstraints) {
    for (const grp of pbLe.decisionGroups) {
      const p = parsePermRowId(grp.decisionId);
      if (p) referencedPermIds.add(p.decisionId);
    }
  }
  for (const r of pbReified) {
    for (const grp of r.pos.decisionGroups) {
      const p = parsePermRowId(grp.decisionId);
      if (p) referencedPermIds.add(p.decisionId);
    }
  }

  /** @type {Record<string, ReturnType<typeof getNumericDomainInfo>>} */
  const numericDomains = {};
  /** @type {string[]} */
  const binaryDecisionIds = [];
  /** @type {string[]} */
  const solverVarIds = [];
  /** @type {Record<string, string[]>} */
  const inactivePermutations = {};
  /** @type {Array<{ decisionId: string, itemIds: string[], rowIds: string[], count: number, fullMask: number }>} */
  const activePermutations = [];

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

    if (isPermutationDecision(dec)) {
      const items = satIsPlainObject(dec.items) ? dec.items : {};
      const itemIds = Object.keys(items);
      const count = itemIds.length;
      if (count < 2 || count > 30) {
        return null;
      }
      if (fixed !== null && fixed !== undefined && !isValidPermutationSelection(dec, fixed)) {
        return null;
      }
      if (!referencedPermIds.has(id)) {
        inactivePermutations[id] = Array.isArray(fixed)
          ? [...fixed]
          : getDefaultSuggestedPermutation(dec);
        continue;
      }

      const suggested = getDefaultSuggestedPermutation(dec);
      /** @type {string[]} */
      const rowIds = [];
      for (let i = 0; i < count; i += 1) {
        const itemId = itemIds[i];
        const rowId = makePermRowId(id, itemId);
        rowIds.push(rowId);
        solverVarIds.push(rowId);

        if (Array.isArray(fixed)) {
          const posStr = String(fixed.indexOf(itemId) + 1);
          initAssigned[rowId] = posStr;
          initViable[rowId] = [posStr];
        } else {
          const prefPos = suggested.indexOf(itemId) + 1;
          /** @type {string[]} */
          const orderedSlots = [];
          if (prefPos >= 1 && prefPos <= count) {
            orderedSlots.push(String(prefPos));
          }
          for (let p = 1; p <= count; p += 1) {
            if (p !== prefPos) orderedSlots.push(String(p));
          }
          initAssigned[rowId] = null;
          initViable[rowId] = orderedSlots;
        }
      }
      activePermutations.push({
        decisionId: id,
        itemIds,
        rowIds,
        count,
        fullMask: (1 << count) - 1,
      });
      continue;
    }

    solverVarIds.push(id);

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
        if (optIds.length === 0) {
          return null;
        }
        if (parsedFixed !== null) {
          if (getNumericIndexOfValue(dom, parsedFixed) < 0) {
            return null;
          }
          const key = String(parsedFixed);
          initAssigned[id] = key;
          initViable[id] = [key];
        } else if (optIds.length === 1) {
          initAssigned[id] = optIds[0];
          initViable[id] = [optIds[0]];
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
    if (optIds.length === 0) {
      return null;
    }
    if (typeof fixed === "string") {
      if (!Object.prototype.hasOwnProperty.call(dec.options, fixed)) {
        return null;
      }
      initAssigned[id] = fixed;
      initViable[id] = [fixed];
    } else if (fixed !== null && fixed !== undefined) {
      return null;
    } else if (optIds.length === 1) {
      initAssigned[id] = optIds[0];
      initViable[id] = [optIds[0]];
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
   * Native 32-bit bitmask + Hall-subset `AllDifferent` propagator for active permutation decisions.
   * Enforces row exact-one, column exact-one (hidden singles), and Hall pigeonhole capacity in O(N^2) bit ops.
   * @param {Record<string, string | null>} assigned
   * @param {Record<string, string[]>} viable
   * @returns {{ ok: boolean, changed: boolean }}
   */
  function propagateActivePermutations(assigned, viable) {
    let anyChanged = false;
    for (const perm of activePermutations) {
      const { count, rowIds, fullMask } = perm;
      const masks = new Int32Array(count);
      for (let i = 0; i < count; i += 1) {
        const rowId = rowIds[i];
        const fixedSlot = assigned[rowId];
        if (fixedSlot !== null && fixedSlot !== undefined) {
          const p = Number(fixedSlot);
          if (p < 1 || p > count) return { ok: false, changed: anyChanged };
          const bit = 1 << (p - 1);
          masks[i] = bit;
        } else {
          let m = 0;
          const opts = viable[rowId];
          for (let j = 0; j < opts.length; j += 1) {
            const p = Number(opts[j]);
            if (p >= 1 && p <= count) {
              m |= 1 << (p - 1);
            }
          }
          if (m === 0) return { ok: false, changed: anyChanged };
          masks[i] = m;
        }
      }

      let localChanged = true;
      while (localChanged) {
        localChanged = false;
        let assignedMask = 0;
        let unionAll = 0;

        for (let i = 0; i < count; i += 1) {
          const m = masks[i];
          if (m === 0) return { ok: false, changed: anyChanged };
          unionAll |= m;
          if ((m & (m - 1)) === 0) {
            if ((assignedMask & m) !== 0) return { ok: false, changed: anyChanged };
            assignedMask |= m;
          }
        }
        if (unionAll !== fullMask) return { ok: false, changed: anyChanged };

        if (assignedMask !== 0) {
          for (let i = 0; i < count; i += 1) {
            const m = masks[i];
            if ((m & (m - 1)) !== 0 && (m & assignedMask) !== 0) {
              const next = m & ~assignedMask;
              if (next === 0) return { ok: false, changed: anyChanged };
              masks[i] = next;
              localChanged = true;
            }
          }
        }

        let seenOnce = 0;
        let seenTwice = 0;
        for (let i = 0; i < count; i += 1) {
          const m = masks[i];
          seenTwice |= seenOnce & m;
          seenOnce |= m;
        }
        if (seenOnce !== fullMask) return { ok: false, changed: anyChanged };
        const uniqueSlots = seenOnce & ~seenTwice;
        if (uniqueSlots !== 0) {
          for (let i = 0; i < count; i += 1) {
            const m = masks[i];
            const hit = m & uniqueSlots;
            if (hit !== 0) {
              if ((hit & (hit - 1)) !== 0) return { ok: false, changed: anyChanged };
              if (m !== hit) {
                masks[i] = hit;
                localChanged = true;
              }
            }
          }
        }

        // Hall-subset pigeonhole detection: |{ j : masks[j] subseteq M }| <= popcount(M)
        for (let i = 0; i < count; i += 1) {
          const capMask = masks[i];
          const cap = popcount32(capMask);
          if (cap <= 1 || cap >= count) continue;
          let subsetItems = 0;
          for (let j = 0; j < count; j += 1) {
            if ((masks[j] & ~capMask) === 0) {
              subsetItems += 1;
            }
          }
          if (subsetItems > cap) {
            return { ok: false, changed: anyChanged };
          }
        }
      }

      for (let i = 0; i < count; i += 1) {
        const rowId = rowIds[i];
        const m = masks[i];
        const curViable = viable[rowId];
        const nextViable = curViable.filter((s) => (m & (1 << (Number(s) - 1))) !== 0);
        if (nextViable.length === 0) {
          return { ok: false, changed: anyChanged };
        }
        if (nextViable.length !== curViable.length) {
          viable[rowId] = nextViable;
          anyChanged = true;
        }
        if (nextViable.length === 1) {
          const only = nextViable[0];
          if (assigned[rowId] === null) {
            assigned[rowId] = only;
            anyChanged = true;
          } else if (assigned[rowId] !== only) {
            return { ok: false, changed: anyChanged };
          }
        } else if (assigned[rowId] !== null && !nextViable.includes(/** @type {string} */ (assigned[rowId]))) {
          return { ok: false, changed: anyChanged };
        }
      }
    }
    return { ok: true, changed: anyChanged };
  }

  /**
   * Propagates CNF clauses, `pb_le` bounds, `pb_reified` links, permutation AllDifferent masks, and binary `[loIdx, hiIdx]` intervals.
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

      if (activePermutations.length > 0) {
        const permSync = propagateActivePermutations(assigned, viable);
        if (!permSync.ok) return false;
        if (permSync.changed) changed = true;
      }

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
            const delta = Object.prototype.hasOwnProperty.call(grp.optDeltaObj, optId)
              ? grp.optDeltaObj[optId]
              : grp.baseDelta;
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

      if (activePermutations.length > 0) {
        const endPermSync = propagateActivePermutations(assigned, viable);
        if (!endPermSync.ok) return false;
        if (endPermSync.changed) changed = true;
      }
    }

    return true;
  }

  return {
    decisionIds,
    solverVarIds,
    numericDomains,
    binaryDecisionIds,
    inactivePermutations,
    activePermutations,
    auxVars,
    initAssigned,
    initViable,
    initNumBounds,
    initAux,
    propagate,
  };
}

/**
 * Executes DPLL + PB + AllDifferent search directly on an already-prepared `preparePbSolverState`
 * instance, optionally prioritizing unconfirmed values via `orderOptionsFn` for witness-diverse probing.
 * @param {Record<string, Record<string, unknown>>} decisions
 * @param {NonNullable<ReturnType<typeof preparePbSolverState>>} prepared
 * @param {Record<string, string | null>} startAssigned
 * @param {Record<string, string[]>} startViable
 * @param {Record<string, boolean | null>} startAux
 * @param {Record<string, { loIdx: number, hiIdx: number }>} startNumBounds
 * @param {((varId: string, options: string[]) => string[]) | null} [orderOptionsFn=null]
 * @returns {{ satisfiable: boolean, assignment: Record<string, string | number | string[]> | null }}
 */
function runPreparedDpllSearch(
  decisions,
  prepared,
  startAssigned,
  startViable,
  startAux,
  startNumBounds,
  orderOptionsFn = null
) {
  const {
    decisionIds,
    solverVarIds,
    numericDomains,
    binaryDecisionIds,
    inactivePermutations,
    activePermutations,
    auxVars,
    propagate,
  } = prepared;

  /** @type {Map<string, { itemIds: string[], rowIds: string[], count: number }>} */
  const activePermMap = new Map();
  for (const p of activePermutations) {
    activePermMap.set(p.decisionId, p);
  }

  /** @type {Record<string, string | number | string[]> | null} */
  let bestAssignment = null;

  /**
   * @param {Record<string, string | null>} assigned
   * @param {Record<string, string[]>} viable
   * @param {Record<string, boolean | null>} aux
   * @param {Record<string, { loIdx: number, hiIdx: number }>} numBounds
   * @returns {boolean}
   */
  function search(assigned, viable, aux, numBounds) {
    const localAssigned = { ...assigned };
    /** @type {Record<string, string[]>} */
    const localViable = {};
    for (const id of solverVarIds) {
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

    // Pick next unassigned solver variable (MRV, preserving declaration order on ties)
    let nextId = null;
    let bestDomainSize = Infinity;
    for (const id of solverVarIds) {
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

      /** @type {Record<string, string | number | string[]>} */
      const complete = {};
      for (const id of decisionIds) {
        if (isPermutationDecision(decisions[id])) {
          if (Object.prototype.hasOwnProperty.call(inactivePermutations, id)) {
            complete[id] = [...inactivePermutations[id]];
          } else {
            const permInfo = activePermMap.get(id);
            if (!permInfo) return false;
            /** @type {string[]} */
            const permOrder = new Array(permInfo.count);
            for (let i = 0; i < permInfo.count; i += 1) {
              const slotIdx = Number(localAssigned[permInfo.rowIds[i]]) - 1;
              permOrder[slotIdx] = permInfo.itemIds[i];
            }
            complete[id] = permOrder;
          }
          continue;
        }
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

    const rawCandidates = localViable[nextId];
    const candidates =
      orderOptionsFn && rawCandidates.length > 1
        ? orderOptionsFn(nextId, rawCandidates)
        : rawCandidates;
    for (const optId of candidates) {
      const nextAssigned = { ...localAssigned, [nextId]: optId };
      const nextViable = { ...localViable, [nextId]: [optId] };
      if (search(nextAssigned, nextViable, localAux, localBounds)) {
        return true;
      }
    }
    return false;
  }

  search(startAssigned, startViable, startAux, startNumBounds);

  if (!bestAssignment) {
    return { satisfiable: false, assignment: null };
  }

  return {
    satisfiable: true,
    assignment: bestAssignment,
  };
}

/**
 * Core domain-consistent DPLL + Pseudo-Boolean + Permutation feasibility solver.
 * @param {Record<string, Record<string, unknown>>} decisions
 * @param {Array<unknown>} allConstraints
 * @param {Record<string, string | number | string[] | null>} fixedSelections
 * @returns {{ satisfiable: boolean, assignment: Record<string, string | number | string[]> | null }}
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

  return runPreparedDpllSearch(
    decisions,
    prepared,
    prepared.initAssigned,
    prepared.initViable,
    prepared.initAux,
    prepared.initNumBounds
  );
}

/**
 * DPLL + PB constraint solver over decision-option, numeric, and permutation assignments.
 * Accepts CNF clauses (`SatLiteral[]`), `compileAstConstraints()` bundles, `pbRules`, `pb_le`, and `pb_reified`.
 * @param {Record<string, any>} decisions
 * @param {Array<unknown>} allClauses
 * @param {Record<string, string | number | string[] | null>} fixedSelections
 * @returns {{ satisfiable: boolean, assignment: Record<string, string | number | string[]> | null }}
 */
export function solveSatAssignment(decisions, allClauses, fixedSelections) {
  return runPbDpllSolver(decisions, allClauses, fixedSelections);
}

/**
 * Computes exact SAT-feasible positions (`viablePositions`), forced slots (`pinnedPositions`),
 * `[minPos, maxPos]` bounds, and a constraint-valid `suggestedOrder` for a `permutation` decision
 * using witness-mask caching so each SAT solve confirms $N$ `(item, pos)` pairs simultaneously.
 * @param {Record<string, Record<string, unknown>>} decisions
 * @param {Array<unknown>} allConstraints
 * @param {string} decisionId
 * @param {Record<string, string | number | string[] | null>} otherSelections
 * @param {boolean} isReferencedInConstraints
 * @returns {{ viablePositions: Record<string, number[]>, pinnedPositions: Record<string, number>, minPos: Record<string, number>, maxPos: Record<string, number>, suggestedOrder: string[] } | null}
 */
function computeFeasiblePermutationBounds(
  decisions,
  allConstraints,
  decisionId,
  otherSelections,
  isReferencedInConstraints
) {
  const dec = decisions[decisionId];
  const items = satIsPlainObject(dec.items) ? dec.items : {};
  const itemIds = Object.keys(items);
  const count = itemIds.length;
  const allPosList = Array.from({ length: count }, (_, idx) => idx + 1);
  const defaultSuggested = getDefaultSuggestedPermutation(dec);

  const fixedArr = otherSelections[decisionId];
  if (Array.isArray(fixedArr) && isValidPermutationSelection(dec, fixedArr)) {
    /** @type {Record<string, number[]>} */
    const viablePositions = {};
    /** @type {Record<string, number>} */
    const pinnedPositions = {};
    /** @type {Record<string, number>} */
    const minPos = {};
    /** @type {Record<string, number>} */
    const maxPos = {};
    for (let idx = 0; idx < fixedArr.length; idx += 1) {
      const itemId = fixedArr[idx];
      const p = idx + 1;
      viablePositions[itemId] = [p];
      pinnedPositions[itemId] = p;
      minPos[itemId] = p;
      maxPos[itemId] = p;
    }
    return {
      viablePositions,
      pinnedPositions,
      minPos,
      maxPos,
      suggestedOrder: [...fixedArr],
    };
  }

  if (!isReferencedInConstraints) {
    /** @type {Record<string, number[]>} */
    const viablePositions = {};
    /** @type {Record<string, number>} */
    const minPos = {};
    /** @type {Record<string, number>} */
    const maxPos = {};
    for (const itemId of itemIds) {
      viablePositions[itemId] = [...allPosList];
      minPos[itemId] = 1;
      maxPos[itemId] = count;
    }
    return {
      viablePositions,
      pinnedPositions: {},
      minPos,
      maxPos,
      suggestedOrder: defaultSuggested,
    };
  }

  const prepared = preparePbSolverState(decisions, allConstraints, otherSelections);
  if (!prepared) {
    return null;
  }
  const propAssigned = { ...prepared.initAssigned };
  /** @type {Record<string, string[]>} */
  const propViable = {};
  for (const id of prepared.solverVarIds) {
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

  const itemIndexMap = new Map(itemIds.map((itemId, idx) => [itemId, idx]));
  const confirmedMasks = new Int32Array(count);
  const recordWitness = (/** @type {string[]} */ order) => {
    for (let posIdx = 0; posIdx < order.length; posIdx += 1) {
      const iIdx = itemIndexMap.get(order[posIdx]);
      if (iIdx !== undefined) {
        confirmedMasks[iIdx] |= 1 << posIdx;
      }
    }
  };

  /** @type {string[] | null} */
  let suggestedOrder = null;
  /** @type {string[][]} */
  const candidatePresets = [];
  if (Array.isArray(dec.confidence) && dec.confidence.length > 0) {
    const sortedConf = [...dec.confidence]
      .filter((c) => satIsPlainObject(c) && Array.isArray(c.order))
      .sort((a, b) => Number(b.weight) - Number(a.weight));
    for (const c of sortedConf) {
      candidatePresets.push(c.order);
    }
  }
  candidatePresets.push(itemIds);

  const rowIndexMap = new Map(
    itemIds.map((itemId, idx) => [makePermRowId(decisionId, itemId), idx])
  );
  /**
   * Prioritizes unconfirmed `(item, slot)` pairs during DPLL branching so each witness
   * confirms up to `N` unconfirmed slots simultaneously.
   * @param {string} varId
   * @param {string[]} opts
   * @returns {string[]}
   */
  const preferUnconfirmedSlots = (varId, opts) => {
    const rIdx = rowIndexMap.get(varId);
    if (rIdx === undefined) return opts;
    const mask = confirmedMasks[rIdx];
    /** @type {string[]} */
    const unconfirmed = [];
    /** @type {string[]} */
    const alreadyConfirmed = [];
    for (const o of opts) {
      const bit = 1 << (Number(o) - 1);
      if ((mask & bit) === 0) {
        unconfirmed.push(o);
      } else {
        alreadyConfirmed.push(o);
      }
    }
    return unconfirmed.length > 0 && alreadyConfirmed.length > 0
      ? [...unconfirmed, ...alreadyConfirmed]
      : opts;
  };

  for (const preset of candidatePresets) {
    if (!isValidPermutationSelection(dec, preset)) continue;
    const fitsProp = preset.every((itemId, posIdx) => {
      const rId = makePermRowId(decisionId, itemId);
      return propViable[rId] && propViable[rId].includes(String(posIdx + 1));
    });
    if (!fitsProp) continue;
    const presetAssigned = { ...propAssigned };
    const presetViable = { ...propViable };
    for (let posIdx = 0; posIdx < preset.length; posIdx += 1) {
      const rId = makePermRowId(decisionId, preset[posIdx]);
      const slotStr = String(posIdx + 1);
      presetAssigned[rId] = slotStr;
      presetViable[rId] = [slotStr];
    }
    const probe = runPreparedDpllSearch(
      decisions,
      prepared,
      presetAssigned,
      presetViable,
      propAux,
      propBounds
    );
    if (probe.satisfiable) {
      suggestedOrder = [...preset];
      recordWitness(preset);
      break;
    }
  }

  if (!suggestedOrder) {
    const baseProbe = runPreparedDpllSearch(
      decisions,
      prepared,
      propAssigned,
      propViable,
      propAux,
      propBounds,
      preferUnconfirmedSlots
    );
    if (!baseProbe.satisfiable || !baseProbe.assignment) {
      return null;
    }
    const found = baseProbe.assignment[decisionId];
    if (!Array.isArray(found)) {
      return null;
    }
    suggestedOrder = [...found];
    recordWitness(found);
  }

  for (let i = 0; i < count; i += 1) {
    const itemId = itemIds[i];
    const rowId = makePermRowId(decisionId, itemId);
    const candidates = propViable[rowId] || [];
    for (const posStr of candidates) {
      const p = Number(posStr);
      const bit = 1 << (p - 1);
      if ((confirmedMasks[i] & bit) !== 0) {
        continue;
      }
      const unitProbe = runPreparedDpllSearch(
        decisions,
        prepared,
        { ...propAssigned, [rowId]: posStr },
        { ...propViable, [rowId]: [posStr] },
        propAux,
        propBounds,
        preferUnconfirmedSlots
      );
      if (unitProbe.satisfiable && unitProbe.assignment) {
        const witness = unitProbe.assignment[decisionId];
        if (Array.isArray(witness)) {
          recordWitness(witness);
        } else {
          confirmedMasks[i] |= bit;
        }
      }
    }
  }

  /** @type {Record<string, number[]>} */
  const viablePositions = {};
  /** @type {Record<string, number>} */
  const pinnedPositions = {};
  /** @type {Record<string, number>} */
  const minPos = {};
  /** @type {Record<string, number>} */
  const maxPos = {};

  for (let i = 0; i < count; i += 1) {
    const itemId = itemIds[i];
    const m = confirmedMasks[i];
    /** @type {number[]} */
    const positions = [];
    for (let p = 1; p <= count; p += 1) {
      if ((m & (1 << (p - 1))) !== 0) {
        positions.push(p);
      }
    }
    if (positions.length === 0) {
      return null;
    }
    viablePositions[itemId] = positions;
    minPos[itemId] = positions[0];
    maxPos[itemId] = positions[positions.length - 1];
    if (positions.length === 1) {
      pinnedPositions[itemId] = positions[0];
    }
  }

  return {
    viablePositions,
    pinnedPositions,
    minPos,
    maxPos,
    suggestedOrder,
  };
}

/**
 * Computes exact feasible `[min, max]` bounds (and `viableValues` for one-hot sets) for a numeric decision
 * given all global constraints and current selections on OTHER decisions.
 * @param {Record<string, Record<string, unknown>>} decisions
 * @param {Array<unknown>} allConstraints
 * @param {string} decisionId
 * @param {Record<string, string | number | string[] | null>} otherSelections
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
  for (const id of prepared.solverVarIds) {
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
 * Resolves effective selections, unit/PB/interval-propagated implications, feasible numeric & permutation bounds,
 * symmetric lock-aware conflicts, and option-level lookahead warnings using the unified PB + SAT model.
 * @param {{ decisions: Record<string, any>, constraints?: string[], values?: Record<string, string> }} metadata
 * @param {Record<string, string | number | string[] | null>} [overrides={}]
 * @returns {{ effectiveSelections: Record<string, string | number | string[] | null>, impliedSelections: Record<string, string | number | string[] | null>, impliedBy: Record<string, Array<{ sourceDecisionId: string, sourceOptionId: string, targetOptionId: string }>>, disabledOptions: Record<string, Record<string, Array<{ sourceDecisionId: string, sourceOptionId: string }>>>, numericBounds: Record<string, { min: number, max: number, viableValues?: number[] }>, permutationBounds: Record<string, { viablePositions: Record<string, number[]>, pinnedPositions: Record<string, number>, minPos: Record<string, number>, maxPos: Record<string, number>, suggestedOrder: string[] }>, conflicts: string[], decisionConflicts: Record<string, string[]>, isSatisfiable: boolean, validCompletion: Record<string, string | number | string[]> | null }}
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

  /** @type {Set<string>} */
  const referencedPermDecisionSet = new Set();
  for (const clause of domainClauses) {
    for (const lit of clause) {
      const p = parsePermRowId(lit.decisionId);
      if (p) referencedPermDecisionSet.add(p.decisionId);
    }
  }
  for (const r of constraintRules) {
    for (const lit of r.literals) {
      const p = parsePermRowId(lit.decisionId);
      if (p) referencedPermDecisionSet.add(p.decisionId);
      const e = parsePermEdgeAuxVar(lit.auxVar);
      if (e) referencedPermDecisionSet.add(e.decisionId);
    }
  }
  for (const pbRule of pbRules) {
    for (const id of pbRule.involvedDecisions) {
      if (isPermutationDecision(decisions[id])) {
        referencedPermDecisionSet.add(id);
      }
    }
  }

  /** @type {Record<string, string | number | string[] | null>} */
  const effectiveSelections = {};
  /** @type {Record<string, string | number | string[] | null>} */
  const impliedSelections = {};
  for (const id of decisionIds) {
    const raw = Object.prototype.hasOwnProperty.call(overrides, id)
      ? overrides[id]
      : decisions[id].selected;
    if (isPermutationDecision(decisions[id])) {
      effectiveSelections[id] = Array.isArray(raw) ? [...raw] : null;
    } else if (isNumericDecision(decisions[id]) && raw !== null && raw !== undefined) {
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
    if (isPermutationDecision(decisions[id])) {
      propViable[id] = [];
    } else if (isNumericDecision(decisions[id])) {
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
        const targetId = /** @type {string} */ (targetLit.decisionId);
        const targetOpt = /** @type {string} */ (targetLit.optionId);
        if (!Object.prototype.hasOwnProperty.call(decisions, targetId)) {
          continue;
        }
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
          if (!Object.prototype.hasOwnProperty.call(decisions, targetId)) {
            continue;
          }
          const hasOverride = Object.prototype.hasOwnProperty.call(overrides, targetId);
          if (
            decisions[targetId].status !== "open" ||
            hasOverride ||
            effectiveSelections[targetId] !== null
          ) {
            continue;
          }
          const kept = propViable[targetId].filter((optId) => {
            const delta = Object.prototype.hasOwnProperty.call(grp.optDeltaObj, optId)
              ? grp.optDeltaObj[optId]
              : grp.baseDelta;
            return minSum - grp.minOpt + delta <= 0;
          });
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

  // Full unified CNF + Reified PB + Permutation + Binary Interval propagation when consistent
  const fullPrepared = preparePbSolverState(decisions, allConstraints, effectiveSelections);
  if (fullPrepared) {
    const pAssigned = { ...fullPrepared.initAssigned };
    /** @type {Record<string, string[]>} */
    const pViable = {};
    for (const id of fullPrepared.solverVarIds) {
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
        if (decisions[id].status !== "open" || hasOverride || effectiveSelections[id] !== null) {
          continue;
        }
        if (isPermutationDecision(decisions[id])) {
          if (!referencedPermDecisionSet.has(id)) continue;
          const itemIds = Object.keys(decisions[id].items || {});
          const allRowAssigned = itemIds.every(
            (itemId) => pAssigned[makePermRowId(id, itemId)] !== null
          );
          if (allRowAssigned) {
            /** @type {string[]} */
            const impliedOrder = new Array(itemIds.length);
            for (const itemId of itemIds) {
              const slotIdx = Number(pAssigned[makePermRowId(id, itemId)]) - 1;
              impliedOrder[slotIdx] = itemId;
            }
            effectiveSelections[id] = impliedOrder;
            impliedSelections[id] = impliedOrder;
          }
          continue;
        }
        if (pAssigned[id] !== null) {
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

  // Check whether current selections have a valid PB+SAT completion first;
  // when satisfiable, no CNF or PB rule can be violated under `effectiveSelections`.
  const satCheck = solveSatAssignment(decisions, allConstraints, effectiveSelections);

  // Populate `disabledOptions` for undecided choice/boolean decisions: an option is disabled when
  // no valid completion exists with it selected under the current effective selections.
  if (satCheck.satisfiable) {
    /** @type {Array<{ sourceDecisionId: string, sourceOptionId: string }>} */
    const fixedSources = [];
    for (const srcId of decisionIds) {
      const srcSel = effectiveSelections[srcId];
      if (
        typeof srcSel === "string" &&
        !isNumericDecision(decisions[srcId]) &&
        !isPermutationDecision(decisions[srcId])
      ) {
        fixedSources.push({ sourceDecisionId: srcId, sourceOptionId: srcSel });
      }
    }
    for (const id of decisionIds) {
      const dec = decisions[id];
      if (isNumericDecision(dec) || isPermutationDecision(dec) || effectiveSelections[id] !== null) {
        continue;
      }
      for (const optId of Object.keys(dec.options || {})) {
        if (
          satCheck.assignment &&
          String(satCheck.assignment[id]) === optId
        ) {
          continue;
        }
        const probe = solveSatAssignment(decisions, allConstraints, {
          ...effectiveSelections,
          [id]: optId,
        });
        if (!probe.satisfiable) {
          disabledOptions[id][optId] = fixedSources.filter((src) => src.sourceDecisionId !== id);
        }
      }
    }
  }

  if (!satCheck.satisfiable) {
    // Evaluate every compiled CNF rule symmetrically
    for (const rule of constraintRules) {
      const allFalse = rule.literals.every((lit) => evalSolverLiteral(lit, effectiveSelections) === false);
      if (!allFalse) {
        continue;
      }
      conflicts.push(rule.message);

      const involvedIds = Array.from(
        new Set(
          rule.literals
            .map((l) => {
              if (typeof l.decisionId === "string") {
                const perm = parsePermRowId(l.decisionId);
                return perm ? perm.decisionId : l.decisionId;
              }
              const edge = parsePermEdgeAuxVar(l.auxVar);
              return edge ? edge.decisionId : null;
            })
            .filter(
              /** @returns {id is string} */
              (id) => typeof id === "string" && Object.prototype.hasOwnProperty.call(decisions, id)
            )
        )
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

    if (conflicts.length === 0) {
      const deadlockMsg = "Current combination of selections leaves no valid completion for remaining open decisions.";
      conflicts.push(deadlockMsg);
      for (const id of decisionIds) {
        if (decisions[id].status === "open" && effectiveSelections[id] !== null) {
          conflictSets[id].add(deadlockMsg);
        }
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

  // Compute exact feasible positions & suggested order for every permutation decision
  /** @type {Record<string, { viablePositions: Record<string, number[]>, pinnedPositions: Record<string, number>, minPos: Record<string, number>, maxPos: Record<string, number>, suggestedOrder: string[] }>} */
  const permutationBounds = {};
  for (const id of decisionIds) {
    if (!isPermutationDecision(decisions[id])) continue;
    const dec = decisions[id];
    const items = satIsPlainObject(dec.items) ? dec.items : {};
    const itemIds = Object.keys(items);
    const otherSelections = {
      ...effectiveSelections,
      [id]: dec.status === "locked" ? effectiveSelections[id] : null,
    };
    const feasiblePerm = computeFeasiblePermutationBounds(
      decisions,
      allConstraints,
      id,
      otherSelections,
      referencedPermDecisionSet.has(id)
    );
    if (feasiblePerm) {
      permutationBounds[id] = feasiblePerm;
      const hasOverride = Object.prototype.hasOwnProperty.call(overrides, id);
      if (
        satCheck.satisfiable &&
        dec.status === "open" &&
        !hasOverride &&
        effectiveSelections[id] === null &&
        Object.keys(feasiblePerm.pinnedPositions).length === itemIds.length
      ) {
        /** @type {string[]} */
        const forcedOrder = new Array(itemIds.length);
        for (const itemId of itemIds) {
          forcedOrder[feasiblePerm.pinnedPositions[itemId] - 1] = itemId;
        }
        effectiveSelections[id] = forcedOrder;
        impliedSelections[id] = forcedOrder;
      }
    } else {
      const allPos = Array.from({ length: itemIds.length }, (_, idx) => idx + 1);
      /** @type {Record<string, number[]>} */
      const fallbackViable = {};
      /** @type {Record<string, number>} */
      const fallbackMin = {};
      /** @type {Record<string, number>} */
      const fallbackMax = {};
      /** @type {Record<string, number>} */
      const fallbackPinned = {};
      for (const itemId of itemIds) {
        const itemCfg = items[itemId];
        if (satIsPlainObject(itemCfg) && Number.isInteger(itemCfg.pinned)) {
          const pinSlot = /** @type {number} */ (itemCfg.pinned);
          fallbackViable[itemId] = [pinSlot];
          fallbackPinned[itemId] = pinSlot;
          fallbackMin[itemId] = pinSlot;
          fallbackMax[itemId] = pinSlot;
        } else {
          fallbackViable[itemId] = [...allPos];
          fallbackMin[itemId] = 1;
          fallbackMax[itemId] = itemIds.length;
        }
      }
      permutationBounds[id] = {
        viablePositions: fallbackViable,
        pinnedPositions: fallbackPinned,
        minPos: fallbackMin,
        maxPos: fallbackMax,
        suggestedOrder: getDefaultSuggestedPermutation(dec),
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
    permutationBounds,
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
 * @param {{ effectiveSelections: Record<string, string | number | string[] | null>, impliedSelections?: Record<string, string | number | string[] | null> }} resolved
 * @returns {Record<string, string | number | string[] | null>}
 */
export function explicitSelectionsFromResolved(resolved) {
  if (!resolved || typeof resolved !== "object" || !resolved.effectiveSelections) {
    throw new TypeError("CRITICAL: explicitSelectionsFromResolved requires a resolved SAT state.");
  }
  const implied = resolved.impliedSelections || {};
  /** @type {Record<string, string | number | string[] | null>} */
  const explicit = {};
  for (const [id, val] of Object.entries(resolved.effectiveSelections)) {
    const isImplied = implied[id] !== null && implied[id] !== undefined;
    explicit[id] = isImplied ? null : Array.isArray(val) ? [...val] : (val ?? null);
  }
  return explicit;
}

/**
 * Checks whether picking `candidateOptionId` (or numeric / permutation candidate value) for `decisionId` would conflict
 * with other currently selected decisions or leave the document unsatisfiable under CNF + PB constraints.
 * @param {{ decisions: Record<string, any>, constraints?: string[], values?: Record<string, string> }} metadata
 * @param {Record<string, string | number | string[] | null>} currentSelections
 * @param {string} decisionId
 * @param {string | number | string[]} candidateOptionId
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
  const normalizedCandidate = Array.isArray(candidateOptionId)
    ? [...candidateOptionId]
    : isNumericDecision(decisionDef) &&
        typeof candidateOptionId === "string" &&
        candidateOptionId.trim() !== ""
      ? cleanNumericScalar(Number(candidateOptionId))
      : candidateOptionId;

  /** @type {Record<string, string | number | string[] | null>} */
  const testSelections = { ...currentSelections, [decisionId]: normalizedCandidate };
  /** @type {string[]} */
  const reasons = [];

  for (const rule of constraintRules) {
    const touchesCandidate = rule.literals.some((l) => {
      if (l.decisionId === decisionId) return true;
      const perm = parsePermRowId(l.decisionId);
      if (perm && perm.decisionId === decisionId) return true;
      const edge = parsePermEdgeAuxVar(l.auxVar);
      return Boolean(edge && edge.decisionId === decisionId);
    });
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
 * Checks whether `decisionId` can be locked to `candidateOptionId` (or numeric / permutation value) without making
 * the PB + SAT constraint system unsatisfiable together with all already-locked decisions.
 * @param {{ decisions: Record<string, any>, constraints?: string[], values?: Record<string, string> }} metadata
 * @param {string} decisionId
 * @param {string | number | string[]} candidateOptionId
 * @returns {{ canLock: boolean, reason: string | null }}
 */
export function canLockDecision(metadata, decisionId, candidateOptionId) {
  const { domainClauses, constraintRules, pbRules } = compileMdoClauses(metadata);
  const decisionDef = metadata.decisions[decisionId];
  if (!decisionDef) {
    throw new Error(`CRITICAL: Unknown decision '${decisionId}' in canLockDecision.`);
  }

  /** @type {string | number | string[]} */
  let normalizedCandidate = candidateOptionId;
  if (isPermutationDecision(decisionDef)) {
    if (!isValidPermutationSelection(decisionDef, candidateOptionId)) {
      throw new Error(
        `CRITICAL: Invalid permutation order for decision '${decisionId}' in canLockDecision.`
      );
    }
    normalizedCandidate = [...candidateOptionId];
  } else if (isNumericDecision(decisionDef)) {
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

  /** @type {Record<string, string | number | string[]>} */
  const lockedFixed = {};
  for (const [id, d] of Object.entries(metadata.decisions)) {
    if (d.status === "locked" && d.selected !== null && d.selected !== undefined) {
      lockedFixed[id] = Array.isArray(d.selected) ? [...d.selected] : d.selected;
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

/**
 * Computes exact factorial `n!` as a `BigInt` for non-negative integer `n`.
 * @param {number} n
 * @returns {bigint}
 */
function factorialBigInt(n) {
  let acc = 1n;
  for (let i = 2; i <= n; i += 1) {
    acc *= BigInt(i);
  }
  return acc;
}

/**
 * Deterministic 32-bit PRNG (Mulberry32) for reproducible design-space sampling.
 * @param {number} seed
 * @returns {() => number}
 */
function createSeededRng(seed) {
  let state = (seed | 0) >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Returns a deterministically shuffled copy of `items` using `rng`.
 * @template T
 * @param {readonly T[]} items
 * @param {() => number} rng
 * @returns {T[]}
 */
function shuffleWithRng(items, rng) {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = copy[i];
    copy[i] = copy[j];
    copy[j] = tmp;
  }
  return copy;
}

/**
 * Advances an index array `perm` (`0..N-1`) in place to its next lexicographic permutation.
 * @param {number[]} perm
 * @returns {boolean} `false` when already at the final permutation
 */
function nextLexPermutation(perm) {
  let i = perm.length - 2;
  while (i >= 0 && perm[i] >= perm[i + 1]) {
    i -= 1;
  }
  if (i < 0) return false;
  let j = perm.length - 1;
  while (perm[j] <= perm[i]) {
    j -= 1;
  }
  const tmp = perm[i];
  perm[i] = perm[j];
  perm[j] = tmp;
  let left = i + 1;
  let right = perm.length - 1;
  while (left < right) {
    const t = perm[left];
    perm[left] = perm[right];
    perm[right] = t;
    left += 1;
    right -= 1;
  }
  return true;
}

/**
 * Computes the canonical deduplication key for a complete decision assignment.
 * @param {Record<string, string | number | string[]>} assignment
 * @param {string[]} decisionIds
 * @returns {string}
 */
function buildAssignmentKey(assignment, decisionIds) {
  return decisionIds
    .map((id) => {
      const val = assignment[id];
      return Array.isArray(val) ? `${id}=[${val.join(",")}]` : `${id}=${String(val)}`;
    })
    .join("|");
}

/**
 * Normalizes a partial `fixedSelections` map for `countSatSolutions` / `sampleSatAssignments`,
 * returning `null` if any fixed value is outside its decision's domain.
 * @param {Record<string, any>} decisions
 * @param {Record<string, string | number | boolean | string[] | null> | undefined} fixedSelections
 * @returns {Record<string, string | number | string[] | null> | null}
 */
function normalizeFixedSelectionsForSolver(decisions, fixedSelections) {
  if (fixedSelections !== undefined && !satIsPlainObject(fixedSelections)) {
    throw new TypeError("CRITICAL: fixedSelections must be a plain object when provided.");
  }
  /** @type {Record<string, string | number | string[] | null>} */
  const normalized = {};
  if (fixedSelections) {
    for (const key of Object.keys(fixedSelections)) {
      if (!Object.prototype.hasOwnProperty.call(decisions, key)) {
        throw new Error(`CRITICAL: fixedSelections references unknown decision '${key}'.`);
      }
    }
  }
  for (const [id, dec] of Object.entries(decisions)) {
    const raw = fixedSelections && Object.prototype.hasOwnProperty.call(fixedSelections, id)
      ? fixedSelections[id]
      : null;
    if (raw === null || raw === undefined) {
      normalized[id] = null;
      continue;
    }
    if (isPermutationDecision(dec)) {
      if (!isValidPermutationSelection(dec, raw)) {
        return null;
      }
      normalized[id] = [...raw];
      continue;
    }
    if (isNumericDecision(dec)) {
      const numVal = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN;
      if (!isNumericDecisionValueValid(dec, numVal)) {
        return null;
      }
      normalized[id] = cleanNumericScalar(numVal);
      continue;
    }
    if (dec.type === "boolean" && typeof raw === "boolean") {
      normalized[id] = raw ? "true" : "false";
      continue;
    }
    if (
      typeof raw !== "string" ||
      !satIsPlainObject(dec.options) ||
      !Object.prototype.hasOwnProperty.call(dec.options, raw)
    ) {
      return null;
    }
    normalized[id] = raw;
  }
  return normalized;
}

/**
 * Checks unconditional (Phi-only, sigma = empty) viability of every decision option, numeric range,
 * permutation ordering, and `<When>` guard expression under global constraints alone.
 * Ignores `selected` and `status: locked` so human-locked pruning never triggers false positives.
 * @param {{ decisions: Record<string, any>, constraints?: string[], values?: Record<string, string> }} metadata
 * @param {Array<{ expression: string, line?: number }>} [whenGuards=[]]
 * @param {{ failFast?: boolean }} [options={}]
 * @returns {{
 *   ok: boolean,
 *   violations: Array<{
 *     kind: "unsatisfiable" | "dead_option" | "singleton_numeric" | "pinned_permutation" | "pinned_permutation_item" | "dead_when" | "tautological_when",
 *     decisionId?: string,
 *     optionId?: string,
 *     itemId?: string,
 *     expression?: string,
 *     line?: number,
 *     message: string
 *   }>
 * }}
 */
export function checkStrictPhiViability(metadata, whenGuards = [], options = {}) {
  if (!satIsPlainObject(metadata) || !satIsPlainObject(metadata.decisions)) {
    throw new TypeError("CRITICAL: checkStrictPhiViability requires metadata with a decisions object.");
  }
  if (!Array.isArray(whenGuards)) {
    throw new TypeError("CRITICAL: checkStrictPhiViability requires whenGuards to be an array.");
  }
  if (!satIsPlainObject(options)) {
    throw new TypeError("CRITICAL: checkStrictPhiViability options must be a plain object.");
  }
  const failFast = options.failFast === true;

  const decisions = metadata.decisions;
  const decisionIds = Object.keys(decisions);
  const { domainClauses, constraintRules, pbRules } = compileMdoClauses(metadata);
  const allConstraints = [
    ...domainClauses,
    ...constraintRules.map((r) => r.literals),
    ...pbRules,
  ];

  /** @type {Record<string, null>} */
  const emptySelections = {};
  for (const id of decisionIds) {
    emptySelections[id] = null;
  }

  /** @type {Array<{ kind: "unsatisfiable" | "dead_option" | "singleton_numeric" | "pinned_permutation" | "pinned_permutation_item" | "dead_when" | "tautological_when", decisionId?: string, optionId?: string, itemId?: string, expression?: string, line?: number, message: string }>} */
  const violations = [];

  const baseSat = solveSatAssignment(decisions, allConstraints, emptySelections);
  if (!baseSat.satisfiable || !baseSat.assignment) {
    violations.push({
      kind: "unsatisfiable",
      message: "Global constraints are unsatisfiable (no valid configuration exists under Phi alone).",
    });
    return { ok: false, violations };
  }

  // 1. Categorical `select` / `choice` & `boolean` — no unconditionally dead options
  /** @type {Map<string, Set<string>>} */
  const confirmedOptions = new Map();
  for (const id of decisionIds) {
    if (!isNumericDecision(decisions[id]) && !isPermutationDecision(decisions[id])) {
      confirmedOptions.set(id, new Set());
    }
  }

  const recordCategoricalWitness = (/** @type {Record<string, string | number | string[]> | null} */ witness) => {
    if (!witness) return;
    for (const [id, confirmed] of confirmedOptions.entries()) {
      const val = witness[id];
      if (typeof val === "string") {
        confirmed.add(val);
      }
    }
  };
  recordCategoricalWitness(baseSat.assignment);

  for (const id of decisionIds) {
    const dec = decisions[id];
    if (isNumericDecision(dec) || isPermutationDecision(dec)) {
      continue;
    }
    const optIds = satIsPlainObject(dec.options)
      ? Object.keys(dec.options)
      : dec.type === "boolean"
        ? ["true", "false"]
        : [];
    const confirmed = /** @type {Set<string>} */ (confirmedOptions.get(id));
    for (const optId of optIds) {
      if (confirmed.has(optId)) {
        continue;
      }
      const probe = solveSatAssignment(decisions, allConstraints, {
        ...emptySelections,
        [id]: optId,
      });
      if (probe.satisfiable) {
        recordCategoricalWitness(probe.assignment);
        confirmed.add(optId);
      } else {
        violations.push({
          kind: "dead_option",
          decisionId: id,
          optionId: optId,
          message: `Option '${id}.${optId}' is unconditionally dead under global constraints; check constraints referencing '${id}'.`,
        });
        if (failFast) {
          return { ok: false, violations };
        }
      }
    }
  }

  // 2. Bounded `integer` / `number` — non-singleton feasible domain (>= 2 values)
  for (const id of decisionIds) {
    if (!isNumericDecision(decisions[id])) {
      continue;
    }
    const bounds = computeFeasibleNumericBounds(decisions, allConstraints, id, emptySelections);
    if (!bounds || bounds.min === bounds.max) {
      const detail = bounds ? String(bounds.min) : "none";
      violations.push({
        kind: "singleton_numeric",
        decisionId: id,
        message: `Numeric decision '${id}' collapses to a single feasible value (${detail}) under global constraints; check constraints referencing '${id}'.`,
      });
      if (failFast) {
        return { ok: false, violations };
      }
    }
  }

  // 3. `permutation` — not unconditionally pre-pinned to 1 fixed ordering
  /** @type {Set<string>} */
  const referencedPermDecisionSet = new Set();
  for (const clause of domainClauses) {
    for (const lit of clause) {
      const p = parsePermRowId(lit.decisionId);
      if (p) referencedPermDecisionSet.add(p.decisionId);
    }
  }
  for (const r of constraintRules) {
    for (const lit of r.literals) {
      const p = parsePermRowId(lit.decisionId);
      if (p) referencedPermDecisionSet.add(p.decisionId);
      const e = parsePermEdgeAuxVar(lit.auxVar);
      if (e) referencedPermDecisionSet.add(e.decisionId);
    }
  }
  for (const pbRule of pbRules) {
    for (const id of pbRule.involvedDecisions) {
      if (isPermutationDecision(decisions[id])) {
        referencedPermDecisionSet.add(id);
      }
    }
  }

  for (const id of decisionIds) {
    if (!isPermutationDecision(decisions[id])) {
      continue;
    }
    const dec = decisions[id];
    const items = satIsPlainObject(dec.items) ? dec.items : {};
    const itemIds = Object.keys(items);
    const permBounds = computeFeasiblePermutationBounds(
      decisions,
      allConstraints,
      id,
      emptySelections,
      referencedPermDecisionSet.has(id)
    );
    if (!permBounds || Object.keys(permBounds.pinnedPositions).length === itemIds.length) {
      const forcedDetail = permBounds ? ` ([${permBounds.suggestedOrder.join(", ")}])` : "";
      violations.push({
        kind: "pinned_permutation",
        decisionId: id,
        message: `Permutation decision '${id}' is unconditionally pinned to a single ordering${forcedDetail} under global constraints; check constraints referencing '${id}'.`,
      });
      if (failFast) {
        return { ok: false, violations };
      }
    } else {
      for (const [itemId, forcedPos] of Object.entries(permBounds.pinnedPositions)) {
        const itemCfg = items[itemId];
        const declaredPin =
          satIsPlainObject(itemCfg) && Number.isInteger(itemCfg.pinned)
            ? /** @type {number} */ (itemCfg.pinned)
            : null;
        if (declaredPin === forcedPos) {
          continue;
        }
        violations.push({
          kind: "pinned_permutation_item",
          decisionId: id,
          itemId,
          message: `Permutation item '${id}.${itemId}' is unconditionally pinned to position ${forcedPos} under global constraints; either declare 'pinned: ${forcedPos}' if it is an intentional anchor, move fixed prose outside <Permutation>, or relax constraints referencing '${id}'.`,
        });
        if (failFast) {
          return { ok: false, violations };
        }
      }
    }
  }

  // 4. `<When expr=g>` regions — no unconditionally dead (always false) or tautological (always true) guards
  /** @type {Set<string>} */
  const seenWhenExprs = new Set();
  for (const entry of whenGuards) {
    if (!satIsPlainObject(entry) || typeof entry.expression !== "string" || !entry.expression.trim()) {
      throw new TypeError("CRITICAL: Each whenGuards entry must have a non-empty string 'expression'.");
    }
    const expr = entry.expression.trim();
    if (seenWhenExprs.has(expr)) {
      continue;
    }
    seenWhenExprs.add(expr);
    const line = typeof entry.line === "number" ? entry.line : undefined;
    const lineTag = line !== undefined ? ` (line ${line})` : "";

    const ast = parseConstraintExpr(
      expr,
      decisions,
      satIsPlainObject(metadata.values) ? /** @type {Record<string, string>} */ (metadata.values) : undefined
    );
    const posCompiled = compileAstConstraints(ast, "__strict_when_pos", decisions);
    const canBeTrue = solveSatAssignment(
      decisions,
      [...allConstraints, posCompiled],
      emptySelections
    ).satisfiable;
    if (!canBeTrue) {
      violations.push({
        kind: "dead_when",
        expression: expr,
        ...(line !== undefined ? { line } : {}),
        message: `<When expr="${expr}">${lineTag} is unconditionally dead (always false under global constraints).`,
      });
      if (failFast) {
        return { ok: false, violations };
      }
      continue;
    }

    const negCompiled = compileAstConstraints({ type: "not", child: ast }, "__strict_when_neg", decisions);
    const canBeFalse = solveSatAssignment(
      decisions,
      [...allConstraints, negCompiled],
      emptySelections
    ).satisfiable;
    if (!canBeFalse) {
      violations.push({
        kind: "tautological_when",
        expression: expr,
        ...(line !== undefined ? { line } : {}),
        message: `<When expr="${expr}">${lineTag} is unconditionally tautological (always true under global constraints); move content to plain prose.`,
      });
      if (failFast) {
        return { ok: false, violations };
      }
    }
  }

  return {
    ok: violations.length === 0,
    violations,
  };
}

/**
 * Computes the exact unconstrained design-space cross-product size `|Omega_x| = prod_v |Omega_v|`
 * across `select`/`choice` (m), `boolean` (2), `integer`/`number` (m), and `permutation` (N!) decisions.
 * @param {Record<string, any>} decisions
 * @returns {{
 *   crossProductSize: number,
 *   crossProductSizeExact: string,
 *   isSafeInteger: boolean,
 *   decisionDomainSizes: Record<string, number>
 * }}
 */
export function computeDesignSpaceCrossProduct(decisions) {
  if (!satIsPlainObject(decisions)) {
    throw new TypeError("CRITICAL: computeDesignSpaceCrossProduct requires a decisions object.");
  }
  /** @type {Record<string, number>} */
  const decisionDomainSizes = {};
  let productBig = 1n;

  for (const [id, dec] of Object.entries(decisions)) {
    if (!satIsPlainObject(dec)) {
      throw new TypeError(`CRITICAL: Invalid decision definition for '${id}'.`);
    }
    let size;
    if (isPermutationDecision(dec)) {
      const itemEntries = satIsPlainObject(dec.items) ? Object.values(dec.items) : [];
      const unpinnedCount = itemEntries.filter(
        (item) => !(satIsPlainObject(item) && Number.isInteger(item.pinned))
      ).length;
      size = Number(factorialBigInt(unpinnedCount));
    } else if (isNumericDecision(dec)) {
      size = getNumericDomainInfo(dec).count;
    } else if (dec.type === "boolean") {
      size = 2;
    } else {
      size = satIsPlainObject(dec.options) ? Object.keys(dec.options).length : 0;
    }
    decisionDomainSizes[id] = size;
    productBig *= BigInt(size);
  }

  return {
    crossProductSize: Number(productBig),
    crossProductSizeExact: productBig.toString(),
    isSafeInteger: productBig <= BigInt(Number.MAX_SAFE_INTEGER),
    decisionDomainSizes,
  };
}

/**
 * Counts exact SAT+PB feasible configurations `|S(Phi)|` (or `|S(Phi /\ fixedSelections)|`)
 * up to `maxCount` (default `100_000`), factoring out unconstrained decisions in O(1) and
 * projecting out auxiliary Tseitin variables so each distinct decision assignment is counted once.
 * @param {{ decisions: Record<string, any>, constraints?: string[], values?: Record<string, string> }} metadata
 * @param {{
 *   fixedSelections?: Record<string, string | number | boolean | string[] | null>,
 *   maxCount?: number
 * }} [options={}]
 * @returns {{ count: number, exact: boolean }}
 */
export function countSatSolutions(metadata, options = {}) {
  if (!satIsPlainObject(metadata) || !satIsPlainObject(metadata.decisions)) {
    throw new TypeError("CRITICAL: countSatSolutions requires metadata with a decisions object.");
  }
  if (!satIsPlainObject(options)) {
    throw new TypeError("CRITICAL: countSatSolutions options must be a plain object.");
  }
  const maxCount = options.maxCount !== undefined ? options.maxCount : 100_000;
  if (!Number.isSafeInteger(maxCount) || maxCount < 1) {
    throw new TypeError("CRITICAL: options.maxCount must be a positive safe integer.");
  }

  const decisions = metadata.decisions;
  const decisionIds = Object.keys(decisions);
  const normalizedFixed = normalizeFixedSelectionsForSolver(decisions, options.fixedSelections);
  if (!normalizedFixed) {
    return { count: 0, exact: true };
  }

  const { decisionDomainSizes } = computeDesignSpaceCrossProduct(decisions);
  const { constraintRules, pbRules } = compileMdoClauses(metadata);

  /** @type {Set<string>} */
  const constrainedIds = new Set();
  /** @param {Record<string, any> | null | undefined} lit */
  const recordLiteralDecision = (lit) => {
    if (!lit || typeof lit !== "object") return;
    if (typeof lit.decisionId === "string") {
      const p = parsePermRowId(lit.decisionId);
      const targetId = p ? p.decisionId : lit.decisionId;
      if (Object.prototype.hasOwnProperty.call(decisions, targetId)) {
        constrainedIds.add(targetId);
      }
    }
    if (typeof lit.auxVar === "string") {
      const b = parseBitAuxVar(lit.auxVar);
      if (b && Object.prototype.hasOwnProperty.call(decisions, b.decisionId)) {
        constrainedIds.add(b.decisionId);
      }
      const e = parsePermEdgeAuxVar(lit.auxVar);
      if (e && Object.prototype.hasOwnProperty.call(decisions, e.decisionId)) {
        constrainedIds.add(e.decisionId);
      }
    }
  };
  for (const r of constraintRules) {
    for (const lit of r.literals) {
      recordLiteralDecision(lit);
    }
  }
  for (const pbRule of pbRules) {
    for (const id of pbRule.involvedDecisions) {
      if (Object.prototype.hasOwnProperty.call(decisions, id)) {
        constrainedIds.add(id);
      }
    }
    if (pbRule.compiled) {
      for (const clause of pbRule.compiled.clauses || []) {
        for (const lit of clause) recordLiteralDecision(lit);
      }
      for (const pbc of pbRule.compiled.pbConstraints || []) {
        for (const term of pbc.terms || []) recordLiteralDecision(term);
      }
      for (const pbr of pbRule.compiled.pbReified || []) {
        if (pbr.auxVar) recordLiteralDecision({ auxVar: pbr.auxVar });
        for (const term of pbr.pos?.terms || []) recordLiteralDecision(term);
        for (const term of pbr.neg?.terms || []) recordLiteralDecision(term);
      }
    }
  }

  let freeMultiplier = 1n;
  /** @type {Record<string, any>} */
  const constrainedDecisions = {};
  /** @type {Record<string, string | number | string[] | null>} */
  const constrainedFixed = {};

  for (const id of decisionIds) {
    if (constrainedIds.has(id)) {
      constrainedDecisions[id] = decisions[id];
      constrainedFixed[id] = normalizedFixed[id];
    } else if (normalizedFixed[id] === null) {
      freeMultiplier *= BigInt(decisionDomainSizes[id]);
    }
  }

  if (freeMultiplier === 0n) {
    return { count: 0, exact: true };
  }

  const { domainClauses: subDomainClauses } =
    Object.keys(constrainedDecisions).length > 0
      ? compileMdoClauses({
          decisions: constrainedDecisions,
          constraints: [],
        })
      : { domainClauses: [] };
  const subConstraints = [
    ...subDomainClauses,
    ...constraintRules.map((r) => r.literals),
    ...pbRules,
  ];

  const prepared = preparePbSolverState(constrainedDecisions, subConstraints, constrainedFixed);
  if (!prepared) {
    return { count: 0, exact: true };
  }

  const {
    solverVarIds,
    numericDomains,
    binaryDecisionIds,
    auxVars,
    propagate,
  } = prepared;

  const maxCountBig = BigInt(maxCount);
  const stopThreshold = Number(maxCountBig / freeMultiplier) + 1;
  let constrainedCount = 0;

  /**
   * Existential projection check over remaining unassigned auxiliary Tseitin variables so
   * a single decision assignment is never double-counted.
   * @param {Record<string, string | null>} assigned
   * @param {Record<string, string[]>} viable
   * @param {Record<string, boolean | null>} aux
   * @param {Record<string, { loIdx: number, hiIdx: number }>} numBounds
   * @returns {boolean}
   */
  function hasAuxCompletion(assigned, viable, aux, numBounds) {
    const localAssigned = { ...assigned };
    /** @type {Record<string, string[]>} */
    const localViable = {};
    for (const id of solverVarIds) {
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
    const nextAux = auxVars.find((v) => localAux[v] === null);
    if (!nextAux) {
      return true;
    }
    for (const val of [false, true]) {
      localAux[nextAux] = val;
      if (hasAuxCompletion(localAssigned, localViable, localAux, localBounds)) {
        return true;
      }
    }
    return false;
  }

  /**
   * @param {Record<string, string | null>} assigned
   * @param {Record<string, string[]>} viable
   * @param {Record<string, boolean | null>} aux
   * @param {Record<string, { loIdx: number, hiIdx: number }>} numBounds
   * @returns {void}
   */
  function countSearch(assigned, viable, aux, numBounds) {
    if (constrainedCount >= stopThreshold) {
      return;
    }
    const localAssigned = { ...assigned };
    /** @type {Record<string, string[]>} */
    const localViable = {};
    for (const id of solverVarIds) {
      localViable[id] = [...viable[id]];
    }
    /** @type {Record<string, { loIdx: number, hiIdx: number }>} */
    const localBounds = {};
    for (const id of binaryDecisionIds) {
      localBounds[id] = { loIdx: numBounds[id].loIdx, hiIdx: numBounds[id].hiIdx };
    }
    const localAux = { ...aux };

    if (!propagate(localAssigned, localViable, localAux, localBounds)) {
      return;
    }

    let nextId = null;
    let bestDomainSize = Infinity;
    for (const id of solverVarIds) {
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
      const nextAux = auxVars.find((v) => localAux[v] === null);
      if (!nextAux || hasAuxCompletion(localAssigned, localViable, localAux, localBounds)) {
        constrainedCount += 1;
      }
      return;
    }

    const nextDom = numericDomains[nextId];
    if (nextDom && nextDom.encoding === "binary") {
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
          if (constrainedCount >= stopThreshold) return;
          countSearch(localAssigned, localViable, { ...localAux, [bitVar]: bitVal }, localBounds);
        }
        return;
      }
    }

    for (const optId of localViable[nextId]) {
      if (constrainedCount >= stopThreshold) return;
      countSearch(
        { ...localAssigned, [nextId]: optId },
        { ...localViable, [nextId]: [optId] },
        localAux,
        localBounds
      );
    }
  }

  countSearch(prepared.initAssigned, prepared.initViable, prepared.initAux, prepared.initNumBounds);

  if (constrainedCount >= stopThreshold) {
    return { count: maxCount, exact: false };
  }
  const totalBig = BigInt(constrainedCount) * freeMultiplier;
  if (totalBig > maxCountBig) {
    return { count: maxCount, exact: false };
  }
  return { count: Number(totalBig), exact: true };
}

/**
 * Samples up to `count` distinct valid configurations from `S(Phi)` (or `S(Phi /\ fixedSelections)`)
 * using deterministic seeded diverse DPLL probing with systematic enumeration fallback so small spaces
 * always return all `min(count, |S|)` distinct solutions.
 * @param {{ decisions: Record<string, any>, constraints?: string[], values?: Record<string, string> }} metadata
 * @param {{
 *   count: number,
 *   fixedSelections?: Record<string, string | number | boolean | string[] | null>,
 *   seed?: number
 * }} options
 * @returns {Array<Record<string, string | number | string[]>>}
 */
export function sampleSatAssignments(metadata, options) {
  if (!satIsPlainObject(metadata) || !satIsPlainObject(metadata.decisions)) {
    throw new TypeError("CRITICAL: sampleSatAssignments requires metadata with a decisions object.");
  }
  if (!satIsPlainObject(options)) {
    throw new TypeError("CRITICAL: sampleSatAssignments requires an options object.");
  }
  const targetCount = options.count;
  if (!Number.isSafeInteger(targetCount) || targetCount < 1) {
    throw new TypeError("CRITICAL: options.count must be a positive safe integer.");
  }
  const seed = options.seed !== undefined ? options.seed : 42;
  if (typeof seed !== "number" || !Number.isFinite(seed)) {
    throw new TypeError("CRITICAL: options.seed must be a finite number.");
  }

  const decisions = metadata.decisions;
  const decisionIds = Object.keys(decisions);
  const normalizedFixed = normalizeFixedSelectionsForSolver(decisions, options.fixedSelections);
  if (!normalizedFixed) {
    return [];
  }

  const { domainClauses, constraintRules, pbRules } = compileMdoClauses(metadata);
  const allConstraints = [
    ...domainClauses,
    ...constraintRules.map((r) => r.literals),
    ...pbRules,
  ];

  const prepared = preparePbSolverState(decisions, allConstraints, normalizedFixed);
  if (!prepared) {
    return [];
  }

  const {
    solverVarIds,
    numericDomains,
    binaryDecisionIds,
    inactivePermutations,
    activePermutations,
    auxVars,
    propagate,
  } = prepared;

  /** @type {Map<string, { itemIds: string[], rowIds: string[], count: number }>} */
  const activePermMap = new Map();
  for (const p of activePermutations) {
    activePermMap.set(p.decisionId, p);
  }

  const freeInactivePermIds = Object.keys(inactivePermutations).filter(
    (id) => normalizedFixed[id] === null
  );

  /** @type {Array<Record<string, string | number | string[]>>} */
  const results = [];
  /** @type {Set<string>} */
  const seen = new Set();

  /**
   * Builds a complete assignment object from solver leaf state and an inactive-permutation map.
   * @param {Record<string, string | null>} localAssigned
   * @param {Record<string, string[]>} inactivePermValues
   * @returns {Record<string, string | number | string[]>}
   */
  const materializeLeaf = (localAssigned, inactivePermValues) => {
    /** @type {Record<string, string | number | string[]>} */
    const complete = {};
    for (const id of decisionIds) {
      if (isPermutationDecision(decisions[id])) {
        if (Object.prototype.hasOwnProperty.call(inactivePermValues, id)) {
          complete[id] = [...inactivePermValues[id]];
        } else {
          const permInfo = /** @type {{ itemIds: string[], rowIds: string[], count: number }} */ (
            activePermMap.get(id)
          );
          /** @type {string[]} */
          const permOrder = new Array(permInfo.count);
          for (let i = 0; i < permInfo.count; i += 1) {
            const slotIdx = Number(localAssigned[permInfo.rowIds[i]]) - 1;
            permOrder[slotIdx] = permInfo.itemIds[i];
          }
          complete[id] = permOrder;
        }
        continue;
      }
      const rawVal = /** @type {string} */ (localAssigned[id]);
      complete[id] = numericDomains[id] ? cleanNumericScalar(Number(rawVal)) : rawVal;
    }
    return complete;
  };

  /**
   * Phase 1: Single randomized DPLL probe using `rng` to diversify value/bit/permutation choices.
   * @param {() => number} rng
   * @returns {Record<string, string | number | string[]> | null}
   */
  function randomizedProbe(rng) {
    /** @type {Record<string, string | number | string[]> | null} */
    let found = null;

    /**
     * @param {Record<string, string | null>} assigned
     * @param {Record<string, string[]>} viable
     * @param {Record<string, boolean | null>} aux
     * @param {Record<string, { loIdx: number, hiIdx: number }>} numBounds
     * @returns {boolean}
     */
    function search(assigned, viable, aux, numBounds) {
      const localAssigned = { ...assigned };
      /** @type {Record<string, string[]>} */
      const localViable = {};
      for (const id of solverVarIds) {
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

      let nextId = null;
      let bestDomainSize = Infinity;
      for (const id of solverVarIds) {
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
        const nextAuxVar = auxVars.find((v) => localAux[v] === null);
        if (nextAuxVar) {
          const bitOrder = rng() < 0.5 ? [false, true] : [true, false];
          for (const val of bitOrder) {
            localAux[nextAuxVar] = val;
            if (search(localAssigned, localViable, localAux, localBounds)) {
              return true;
            }
          }
          return false;
        }
        /** @type {Record<string, string[]>} */
        const inactiveVals = {};
        for (const [id, defOrder] of Object.entries(inactivePermutations)) {
          inactiveVals[id] = /** @type {Record<string, unknown>} */ (normalizedFixed)[id] === null ? shuffleWithRng(defOrder, rng) : [...defOrder];
        }
        found = materializeLeaf(localAssigned, inactiveVals);
        return true;
      }

      const nextDom = numericDomains[nextId];
      if (nextDom && nextDom.encoding === "binary") {
        let splitBit = -1;
        for (let k = nextDom.bitCount - 1; k >= 0; k -= 1) {
          if (localAux[makeBitAuxVar(nextId, k)] === null) {
            splitBit = k;
            break;
          }
        }
        if (splitBit >= 0) {
          const bitVar = makeBitAuxVar(nextId, splitBit);
          const bitOrder = rng() < 0.5 ? [false, true] : [true, false];
          for (const bitVal of bitOrder) {
            if (search(localAssigned, localViable, { ...localAux, [bitVar]: bitVal }, localBounds)) {
              return true;
            }
          }
          return false;
        }
      }

      const candidates =
        localViable[nextId].length > 1 ? shuffleWithRng(localViable[nextId], rng) : localViable[nextId];
      for (const optId of candidates) {
        if (
          search(
            { ...localAssigned, [nextId]: optId },
            { ...localViable, [nextId]: [optId] },
            localAux,
            localBounds
          )
        ) {
          return true;
        }
      }
      return false;
    }

    const preparedState = /** @type {NonNullable<typeof prepared>} */ (prepared);
    search(preparedState.initAssigned, preparedState.initViable, preparedState.initAux, preparedState.initNumBounds);
    return found;
  }

  const rng = createSeededRng(seed);
  const maxDupStreak = Math.min(8, Math.max(4, targetCount));
  let dupStreak = 0;
  let probeAttempts = 0;
  const maxProbeAttempts = targetCount * 4 + 8;

  while (results.length < targetCount && dupStreak < maxDupStreak && probeAttempts < maxProbeAttempts) {
    probeAttempts += 1;
    const candidate = randomizedProbe(rng);
    if (!candidate) {
      // Problem is UNSAT
      return [];
    }
    const key = buildAssignmentKey(candidate, decisionIds);
    if (seen.has(key)) {
      dupStreak += 1;
    } else {
      seen.add(key);
      results.push(candidate);
      dupStreak = 0;
    }
  }

  if (results.length >= targetCount) {
    return results;
  }

  // Phase 2: Systematic DPLL enumeration fallback to collect remaining distinct solutions up to targetCount
  /**
   * @param {Record<string, string | null>} assigned
   * @param {Record<string, string[]>} viable
   * @param {Record<string, boolean | null>} aux
   * @param {Record<string, { loIdx: number, hiIdx: number }>} numBounds
   * @returns {boolean}
   */
  function hasAuxCompletion(assigned, viable, aux, numBounds) {
    const localAssigned = { ...assigned };
    /** @type {Record<string, string[]>} */
    const localViable = {};
    for (const id of solverVarIds) {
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
    const nextAux = auxVars.find((v) => localAux[v] === null);
    if (!nextAux) {
      return true;
    }
    for (const val of [false, true]) {
      localAux[nextAux] = val;
      if (hasAuxCompletion(localAssigned, localViable, localAux, localBounds)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Expands any unconstrained `inactivePermutations` lexicographically at a solver leaf.
   * @param {Record<string, string | null>} localAssigned
   * @param {number} idx
   * @param {Record<string, string[]>} curInactive
   * @returns {void}
   */
  function emitInactivePermCombinations(localAssigned, idx, curInactive) {
    if (results.length >= targetCount) return;
    if (idx >= freeInactivePermIds.length) {
      const complete = materializeLeaf(localAssigned, curInactive);
      const key = buildAssignmentKey(complete, decisionIds);
      if (!seen.has(key)) {
        seen.add(key);
        results.push(complete);
      }
      return;
    }
    const permId = freeInactivePermIds[idx];
    const baseItems = Object.keys(decisions[permId].items || {});
    const permIndices = Array.from({ length: baseItems.length }, (_, k) => k);
    do {
      curInactive[permId] = permIndices.map((k) => baseItems[k]);
      emitInactivePermCombinations(localAssigned, idx + 1, curInactive);
      if (results.length >= targetCount) return;
    } while (nextLexPermutation(permIndices));
  }

  /**
   * @param {Record<string, string | null>} assigned
   * @param {Record<string, string[]>} viable
   * @param {Record<string, boolean | null>} aux
   * @param {Record<string, { loIdx: number, hiIdx: number }>} numBounds
   * @returns {void}
   */
  function enumerateRemaining(assigned, viable, aux, numBounds) {
    if (results.length >= targetCount) return;
    const localAssigned = { ...assigned };
    /** @type {Record<string, string[]>} */
    const localViable = {};
    for (const id of solverVarIds) {
      localViable[id] = [...viable[id]];
    }
    /** @type {Record<string, { loIdx: number, hiIdx: number }>} */
    const localBounds = {};
    for (const id of binaryDecisionIds) {
      localBounds[id] = { loIdx: numBounds[id].loIdx, hiIdx: numBounds[id].hiIdx };
    }
    const localAux = { ...aux };

    if (!propagate(localAssigned, localViable, localAux, localBounds)) {
      return;
    }

    let nextId = null;
    let bestDomainSize = Infinity;
    for (const id of solverVarIds) {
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
      const nextAux = auxVars.find((v) => localAux[v] === null);
      if (nextAux && !hasAuxCompletion(localAssigned, localViable, localAux, localBounds)) {
        return;
      }
      /** @type {Record<string, string[]>} */
      const curInactive = {};
      for (const [id, defOrder] of Object.entries(inactivePermutations)) {
        curInactive[id] = [...defOrder];
      }
      emitInactivePermCombinations(localAssigned, 0, curInactive);
      return;
    }

    const nextDom = numericDomains[nextId];
    if (nextDom && nextDom.encoding === "binary") {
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
          if (results.length >= targetCount) return;
          enumerateRemaining(localAssigned, localViable, { ...localAux, [bitVar]: bitVal }, localBounds);
        }
        return;
      }
    }

    for (const optId of localViable[nextId]) {
      if (results.length >= targetCount) return;
      enumerateRemaining(
        { ...localAssigned, [nextId]: optId },
        { ...localViable, [nextId]: [optId] },
        localAux,
        localBounds
      );
    }
  }

  enumerateRemaining(prepared.initAssigned, prepared.initViable, prepared.initAux, prepared.initNumBounds);
  return results;
}
