// @ts-check
/**
 * SAT-backed 3-valued `<When expr="...">` evaluator, mutually exclusive/exhaustive
 * branch-group analyzer, and partial-materialization formula simplifier.
 */

import {
  parseConstraintExpr,
  parseLinearExpr,
  formatConstraintExpr,
  collectConstraintDecisionIds,
  normalizeLinearAst,
  compileAstConstraints,
  compileMdoClauses,
  solveSatAssignment,
  resolveMdoSatState,
  isNumericDecision,
  getNumericDomainInfo,
  isNumericDecisionValueValid,
} from "./sat-solver.mjs";

/**
 * @typedef {import("./ast-types.d.ts").ValidatedMdoMetadata} ValidatedMdoMetadata
 * @typedef {import("./ast-types.d.ts").WhenEvaluationResult} WhenEvaluationResult
 * @typedef {import("./ast-types.d.ts").WhenBranchGroupAnalysis} WhenBranchGroupAnalysis
 * @typedef {import("./ast-types.d.ts").WhenSimplificationResult} WhenSimplificationResult
 * @typedef {import("./ast-types.d.ts").ValueEvaluationResult} ValueEvaluationResult
 * @typedef {import("./ast-types.d.ts").SatLiteral} SatLiteral
 */

/** @type {Record<string, number>} */
const EXPR_PRECEDENCE = {
  iff: 1,
  implies: 2,
  or: 3,
  and: 4,
  pb: 5,
  linear_add: 6,
  linear_sub: 6,
  linear_mul: 7,
  linear_neg: 8,
  not: 8,
  number: 9,
  num_var: 9,
  atom: 9,
};

/**
 * Checks whether a value is a non-null plain object.
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Type guard verifying a metadata object containing a `decisions` map.
 * @param {unknown} value
 * @returns {value is ValidatedMdoMetadata}
 */
function isDecisionsMetadata(value) {
  return isPlainObject(value) && isPlainObject(value.decisions);
}

/**
 * Validates metadata and returns a normalized `decisions` map.
 * @param {unknown} metadata
 * @param {string} caller
 * @returns {ValidatedMdoMetadata}
 */
function assertDecisionsMetadata(metadata, caller) {
  if (!isDecisionsMetadata(metadata)) {
    throw new TypeError(`CRITICAL: ${caller} requires a valid metadata object with 'decisions'.`);
  }
  return metadata;
}

/**
 * Normalizes a partial selection map against `metadata.decisions`, failing fast on unknown options.
 * @param {ValidatedMdoMetadata} metadata
 * @param {Record<string, string | number | boolean | null> | undefined} selections
 * @param {string} caller
 * @returns {Record<string, string | number | null>}
 */
function normalizeSelectionMap(metadata, selections, caller) {
  if (selections !== undefined && !isPlainObject(selections)) {
    throw new TypeError(`CRITICAL: ${caller} selections must be a plain object when provided.`);
  }
  const decisions = metadata.decisions;
  if (selections !== undefined) {
    for (const key of Object.keys(selections)) {
      if (!Object.prototype.hasOwnProperty.call(decisions, key)) {
        throw new Error(`CRITICAL: ${caller} selections references unknown decision '${key}'.`);
      }
    }
  }

  /** @type {Record<string, string | number | null>} */
  const effective = {};
  for (const [id, decDef] of Object.entries(decisions)) {
    const raw =
      selections !== undefined
        ? Object.prototype.hasOwnProperty.call(selections, id)
          ? selections[id]
          : null
        : decDef.selected ?? null;
    if (raw === null || raw === undefined) {
      effective[id] = null;
      continue;
    }
    if (isNumericDecision(decDef)) {
      if (typeof raw !== "number" || !isNumericDecisionValueValid(decDef, raw)) {
        throw new Error(
          `CRITICAL: ${caller} selections has invalid option '${String(raw)}' for decision '${id}'.`
        );
      }
      effective[id] = Object.is(raw, -0) ? 0 : raw;
      continue;
    }
    if (decDef.type === "boolean" && typeof raw === "boolean") {
      effective[id] = raw ? "true" : "false";
      continue;
    }
    if (
      typeof raw !== "string" ||
      !decDef.options ||
      !Object.prototype.hasOwnProperty.call(decDef.options, raw)
    ) {
      throw new Error(
        `CRITICAL: ${caller} selections has invalid option '${String(raw)}' for decision '${id}'.`
      );
    }
    effective[id] = raw;
  }
  return effective;
}

/**
 * Collects deduplicated decision IDs referenced anywhere in a parsed boolean or PB AST.
 * @param {Record<string, unknown>} ast
 * @returns {string[]}
 */
export function collectExpressionDecisionIds(ast) {
  if (!isPlainObject(ast)) {
    throw new TypeError("CRITICAL: collectExpressionDecisionIds requires a parsed AST object.");
  }
  return collectConstraintDecisionIds(ast);
}

/**
 * Evaluates a parsed boolean or PB formula AST under strong Kleene 3-valued logic (`true | false | null`).
 * @param {Record<string, unknown>} ast
 * @param {Record<string, string | number | null>} selections
 * @returns {boolean | null}
 */
export function evaluateFormulaKleene(ast, selections) {
  if (!isPlainObject(ast)) {
    throw new TypeError("CRITICAL: evaluateFormulaKleene requires a parsed AST object.");
  }
  if (!isPlainObject(selections)) {
    throw new TypeError("CRITICAL: evaluateFormulaKleene requires a selections object.");
  }

  /**
   * @param {Record<string, unknown>} node
   * @returns {boolean | null}
   */
  function evalNode(node) {
    if (node.type === "atom") {
      const decId = node.decisionId;
      const optId = node.optionId;
      if (typeof decId !== "string" || typeof optId !== "string") {
        throw new TypeError("CRITICAL: Invalid atom node in evaluateFormulaKleene.");
      }
      const sel = selections[decId];
      if (sel === null || sel === undefined) {
        return null;
      }
      if (typeof sel !== "string" && typeof sel !== "number") {
        throw new TypeError(`CRITICAL: Selection for '${decId}' must be a string, number, or null.`);
      }
      return String(sel) === optId;
    }

    if (node.type === "not") {
      if (!isPlainObject(node.child)) {
        throw new TypeError("CRITICAL: Invalid 'not' node in evaluateFormulaKleene.");
      }
      const c = evalNode(node.child);
      return c === null ? null : !c;
    }

    if (node.type === "pb") {
      if (!isPlainObject(node.left) || !isPlainObject(node.right)) {
        throw new TypeError("CRITICAL: Invalid 'pb' node in evaluateFormulaKleene.");
      }
      const linear = normalizeLinearAst({
        type: "linear_sub",
        left: node.left,
        right: node.right,
      });
      let minSum = linear.constant;
      let maxSum = linear.constant;
      for (const term of linear.terms) {
        if (term.expr.type === "num_var") {
          const decId = String(term.expr.decisionId);
          const sel = selections[decId];
          if (typeof sel === "number") {
            minSum += term.coeff * sel;
            maxSum += term.coeff * sel;
          } else {
            const dom = isPlainObject(term.expr.domain) ? term.expr.domain : null;
            const dMin = dom ? Number(dom.min) : 0;
            const dMax = dom ? Number(dom.max) : 0;
            const c1 = term.coeff * dMin;
            const c2 = term.coeff * dMax;
            minSum += Math.min(c1, c2);
            maxSum += Math.max(c1, c2);
          }
          continue;
        }
        const val = evalNode(term.expr);
        if (val === true) {
          minSum += term.coeff;
          maxSum += term.coeff;
        } else if (val === null) {
          minSum += Math.min(0, term.coeff);
          maxSum += Math.max(0, term.coeff);
        }
      }
      const eps = 1e-12;
      const op = String(node.operator);
      if (op === "<=") return maxSum <= eps ? true : minSum > eps ? false : null;
      if (op === "<") return maxSum < -eps ? true : minSum >= -eps ? false : null;
      if (op === ">=") return minSum >= -eps ? true : maxSum < -eps ? false : null;
      if (op === ">") return minSum > eps ? true : maxSum <= eps ? false : null;
      if (op === "==") {
        if (Math.abs(minSum) <= eps && Math.abs(maxSum) <= eps) return true;
        if (minSum > eps || maxSum < -eps) return false;
        return null;
      }
      if (op === "!=") {
        if (minSum > eps || maxSum < -eps) return true;
        if (Math.abs(minSum) <= eps && Math.abs(maxSum) <= eps) return false;
        return null;
      }
      throw new Error(`CRITICAL: Unexpected PB operator '${op}' in evaluateFormulaKleene.`);
    }

    if (!isPlainObject(node.left) || !isPlainObject(node.right)) {
      throw new TypeError(`CRITICAL: Invalid binary node '${String(node.type)}' in evaluateFormulaKleene.`);
    }
    const left = evalNode(node.left);
    const right = evalNode(node.right);

    if (node.type === "and") {
      if (left === false || right === false) return false;
      if (left === true && right === true) return true;
      return null;
    }
    if (node.type === "or") {
      if (left === true || right === true) return true;
      if (left === false && right === false) return false;
      return null;
    }
    if (node.type === "implies") {
      if (left === false || right === true) return true;
      if (left === true && right === false) return false;
      return null;
    }
    if (node.type === "iff") {
      if (left === null || right === null) return null;
      return left === right;
    }

    throw new Error(`CRITICAL: Unexpected AST node type '${String(node.type)}' in evaluateFormulaKleene.`);
  }

  return evalNode(ast);
}

/**
 * Evaluates a `<When expr="...">` formula against global constraints and current partial selections
 * using SAT modal truth (`true` = entailed, `false` = impossible, `unknown` = contingent),
 * falling back to 3-valued Kleene evaluation if current selections already conflict globally.
 * @param {string} expr
 * @param {ValidatedMdoMetadata} metadata
 * @param {Record<string, string | number | boolean | null>} [selections]
 * @returns {WhenEvaluationResult}
 */
export function evaluateWhenExpression(expr, metadata, selections) {
  const validMeta = assertDecisionsMetadata(metadata, "evaluateWhenExpression");
  const ast = parseConstraintExpr(expr, validMeta.decisions);
  const readable = formatConstraintExpr(expr, validMeta.decisions);
  const referencedDecisions = collectExpressionDecisionIds(ast);
  const effective = normalizeSelectionMap(validMeta, selections, "evaluateWhenExpression");
  const pendingDecisions = referencedDecisions.filter((id) => effective[id] === null);

  const { domainClauses, constraintRules, pbRules } = compileMdoClauses(validMeta);
  /** @type {Array<unknown>} */
  const baseConstraints = [
    ...domainClauses,
    ...constraintRules.map((r) => r.literals),
    ...pbRules,
  ];
  const baseSat = solveSatAssignment(validMeta.decisions, baseConstraints, effective);

  if (!baseSat.satisfiable) {
    const k = evaluateFormulaKleene(ast, effective);
    const status = k === true ? "true" : k === false ? "false" : "unknown";
    /** @type {string | null} */
    let residualExpression = null;
    /** @type {string | null} */
    let residualReadable = null;
    if (status === "unknown") {
      const reduced = reduceContingentAst(ast, validMeta, effective, baseConstraints, false);
      residualExpression = reduced.type === "const" ? expr.trim() : serializeBooleanAst(reduced);
      residualReadable = formatConstraintExpr(residualExpression, validMeta.decisions);
    }
    return {
      status,
      canBeTrue: k !== false,
      canBeFalse: k !== true,
      undecidableByConflict: true,
      referencedDecisions,
      pendingDecisions,
      readable,
      residualExpression,
      residualReadable,
    };
  }

  const posCompiled = compileAstConstraints(ast, "__when_pos", validMeta.decisions);
  const negCompiled = compileAstConstraints({ type: "not", child: ast }, "__when_neg", validMeta.decisions);
  const canBeTrue = solveSatAssignment(
    validMeta.decisions,
    [...baseConstraints, posCompiled],
    effective
  ).satisfiable;
  const canBeFalse = solveSatAssignment(
    validMeta.decisions,
    [...baseConstraints, negCompiled],
    effective
  ).satisfiable;

  const status = canBeTrue && !canBeFalse ? "true" : !canBeTrue ? "false" : "unknown";
  /** @type {string | null} */
  let residualExpression = null;
  /** @type {string | null} */
  let residualReadable = null;
  if (status === "unknown") {
    const reduced = reduceContingentAst(ast, validMeta, effective, baseConstraints, true);
    residualExpression = reduced.type === "const" ? expr.trim() : serializeBooleanAst(reduced);
    residualReadable = formatConstraintExpr(residualExpression, validMeta.decisions);
  }

  return {
    status,
    canBeTrue,
    canBeFalse,
    undecidableByConflict: false,
    referencedDecisions,
    pendingDecisions,
    readable,
    residualExpression,
    residualReadable,
  };
}

/**
 * Verifies via DPLL SAT whether `expressions` are pairwise mutually exclusive and/or exhaustive
 * across all valid completions of undecided choices under global constraints.
 * @param {string[]} expressions
 * @param {ValidatedMdoMetadata} metadata
 * @param {Record<string, string | number | boolean | null>} [selections]
 * @returns {WhenBranchGroupAnalysis}
 */
export function analyzeWhenBranchGroup(expressions, metadata, selections) {
  const validMeta = assertDecisionsMetadata(metadata, "analyzeWhenBranchGroup");
  if (!Array.isArray(expressions) || expressions.length === 0) {
    throw new TypeError("CRITICAL: analyzeWhenBranchGroup requires a non-empty array of expressions.");
  }

  const effective = normalizeSelectionMap(validMeta, selections, "analyzeWhenBranchGroup");
  const { domainClauses, constraintRules, pbRules } = compileMdoClauses(validMeta);
  /** @type {Array<unknown>} */
  const baseConstraints = [
    ...domainClauses,
    ...constraintRules.map((r) => r.literals),
    ...pbRules,
  ];
  const baseSat = solveSatAssignment(validMeta.decisions, baseConstraints, effective);

  /** @type {Array<Record<string, unknown>>} */
  const asts = [];
  /** @type {Set<string>} */
  const unionRefs = new Set();
  for (let i = 0; i < expressions.length; i += 1) {
    const expr = expressions[i];
    if (typeof expr !== "string" || !expr.trim()) {
      throw new TypeError(`CRITICAL: expressions[${i}] must be a non-empty string.`);
    }
    const ast = parseConstraintExpr(expr, validMeta.decisions);
    asts.push(ast);
    const reduced = reduceContingentAst(ast, validMeta, effective, baseConstraints, baseSat.satisfiable);
    if (reduced.type !== "const") {
      for (const id of collectExpressionDecisionIds(reduced)) {
        unionRefs.add(id);
      }
    }
  }

  const sharedDecisionId = unionRefs.size === 1 ? Array.from(unionRefs)[0] : null;

  if (expressions.length === 1) {
    const ev = evaluateWhenExpression(expressions[0], validMeta, effective);
    const exhaustive = !ev.canBeFalse;
    return {
      mutuallyExclusive: true,
      exhaustive,
      cardinality: exhaustive ? "exactly_one" : "at_most_one",
      sharedDecisionId,
    };
  }

  if (!baseSat.satisfiable) {
    return {
      mutuallyExclusive: false,
      exhaustive: false,
      cardinality: "independent",
      sharedDecisionId: null,
    };
  }

  const posCompiled = asts.map((ast, idx) =>
    compileAstConstraints(ast, `__grp_pos_${idx}`, validMeta.decisions)
  );
  const negCompiled = asts.map((ast, idx) =>
    compileAstConstraints({ type: "not", child: ast }, `__grp_neg_${idx}`, validMeta.decisions)
  );

  for (let i = 0; i < posCompiled.length; i += 1) {
    for (let j = i + 1; j < posCompiled.length; j += 1) {
      const pairSat = solveSatAssignment(
        validMeta.decisions,
        [...baseConstraints, posCompiled[i], posCompiled[j]],
        effective
      );
      if (pairSat.satisfiable) {
        return {
          mutuallyExclusive: false,
          exhaustive: false,
          cardinality: "independent",
          sharedDecisionId: null,
        };
      }
    }
  }

  const canAllBeFalse = solveSatAssignment(
    validMeta.decisions,
    [...baseConstraints, ...negCompiled],
    effective
  ).satisfiable;
  const exhaustive = !canAllBeFalse;

  return {
    mutuallyExclusive: true,
    exhaustive,
    cardinality: exhaustive ? "exactly_one" : "at_most_one",
    sharedDecisionId,
  };
}

/**
 * Checks whether any decision atom or numeric variable inside `node` resolves under `resolveAtom` / `resolveNum`.
 * @param {Record<string, unknown>} node
 * @param {(decisionId: string, optionId: string) => boolean | null} resolveAtom
 * @param {(decisionId: string) => number | null} [resolveNum]
 * @returns {boolean}
 */
function hasAnyResolvedAtom(node, resolveAtom, resolveNum = () => null) {
  if (!isPlainObject(node)) {
    return false;
  }
  if (node.type === "atom") {
    return resolveAtom(String(node.decisionId), String(node.optionId)) !== null;
  }
  if (node.type === "num_var") {
    return resolveNum(String(node.decisionId)) !== null;
  }
  if (node.type === "not" || node.type === "linear_neg") {
    return hasAnyResolvedAtom(/** @type {Record<string, unknown>} */ (node.child), resolveAtom, resolveNum);
  }
  return (
    hasAnyResolvedAtom(/** @type {Record<string, unknown>} */ (node.left), resolveAtom, resolveNum) ||
    hasAnyResolvedAtom(/** @type {Record<string, unknown>} */ (node.right), resolveAtom, resolveNum)
  );
}

/**
 * Cofactors a boolean AST via an atom truth resolver (`true | false | null`) and optional numeric resolver,
 * folding algebraic identities.
 * @param {Record<string, unknown>} node
 * @param {(decisionId: string, optionId: string) => boolean | null} resolveAtom
 * @param {(decisionId: string) => number | null} [resolveNum]
 * @returns {Record<string, unknown>}
 */
function simplifyAstWithAtomResolver(node, resolveAtom, resolveNum = () => null) {
  if (isPlainObject(node.attrMeta) && !hasAnyResolvedAtom(node, resolveAtom, resolveNum)) {
    return node;
  }
  if (node.type === "const" || node.type === "number") {
    return node;
  }
  if (node.type === "num_var") {
    const decId = /** @type {string} */ (node.decisionId);
    const numVal = resolveNum(decId);
    return typeof numVal === "number" ? { type: "number", value: numVal, raw: String(numVal) } : node;
  }
  if (node.type === "atom") {
    const decId = /** @type {string} */ (node.decisionId);
    const optId = /** @type {string} */ (node.optionId);
    const val = resolveAtom(decId, optId);
    return typeof val === "boolean" ? { type: "const", value: val } : node;
  }

  if (node.type === "not") {
    const child = simplifyAstWithAtomResolver(
      /** @type {Record<string, unknown>} */ (node.child),
      resolveAtom,
      resolveNum
    );
    if (child.type === "const") {
      return { type: "const", value: !child.value };
    }
    if (child.type === "not") {
      return /** @type {Record<string, unknown>} */ (child.child);
    }
    return { type: "not", child };
  }

  if (node.type === "linear_neg") {
    const child = simplifyAstWithAtomResolver(
      /** @type {Record<string, unknown>} */ (node.child),
      resolveAtom,
      resolveNum
    );
    if (child.type === "const") {
      const v = child.value ? -1 : 0;
      return { type: "number", value: v, raw: String(v) };
    }
    if (child.type === "number") {
      const v = -Number(child.value);
      return { type: "number", value: v, raw: String(v) };
    }
    return { type: "linear_neg", child };
  }

  if (
    node.type === "linear_add" ||
    node.type === "linear_sub" ||
    node.type === "linear_mul"
  ) {
    const rawLeft = simplifyAstWithAtomResolver(
      /** @type {Record<string, unknown>} */ (node.left),
      resolveAtom,
      resolveNum
    );
    const rawRight = simplifyAstWithAtomResolver(
      /** @type {Record<string, unknown>} */ (node.right),
      resolveAtom,
      resolveNum
    );
    const left =
      rawLeft.type === "const"
        ? { type: "number", value: rawLeft.value ? 1 : 0, raw: rawLeft.value ? "1" : "0" }
        : rawLeft;
    const right =
      rawRight.type === "const"
        ? { type: "number", value: rawRight.value ? 1 : 0, raw: rawRight.value ? "1" : "0" }
        : rawRight;
    if (left.type === "number" && right.type === "number") {
      const lv = Number(left.value);
      const rv = Number(right.value);
      const val =
        node.type === "linear_add" ? lv + rv : node.type === "linear_sub" ? lv - rv : lv * rv;
      return { type: "number", value: val, raw: String(val) };
    }
    if (node.type === "linear_mul") {
      if ((left.type === "number" && Number(left.value) === 0) || (right.type === "number" && Number(right.value) === 0)) {
        return { type: "number", value: 0, raw: "0" };
      }
      if (left.type === "number" && Number(left.value) === 1) return right;
      if (right.type === "number" && Number(right.value) === 1) return left;
    }
    if (node.type === "linear_add") {
      if (left.type === "number" && Number(left.value) === 0) return right;
      if (right.type === "number" && Number(right.value) === 0) return left;
    }
    if (node.type === "linear_sub") {
      if (right.type === "number" && Number(right.value) === 0) return left;
    }
    return { type: node.type, left, right };
  }

  if (node.type === "pb") {
    const rawLeft = simplifyAstWithAtomResolver(
      /** @type {Record<string, unknown>} */ (node.left),
      resolveAtom,
      resolveNum
    );
    const rawRight = simplifyAstWithAtomResolver(
      /** @type {Record<string, unknown>} */ (node.right),
      resolveAtom,
      resolveNum
    );
    const left =
      rawLeft.type === "const"
        ? { type: "number", value: rawLeft.value ? 1 : 0, raw: rawLeft.value ? "1" : "0" }
        : rawLeft;
    const right =
      rawRight.type === "const"
        ? { type: "number", value: rawRight.value ? 1 : 0, raw: rawRight.value ? "1" : "0" }
        : rawRight;
    const linear = normalizeLinearAst({ type: "linear_sub", left, right });
    let minSum = linear.constant;
    let maxSum = linear.constant;
    for (const t of linear.terms) {
      if (t.expr.type === "num_var" && isPlainObject(t.expr.domain)) {
        const c1 = t.coeff * Number(t.expr.domain.min);
        const c2 = t.coeff * Number(t.expr.domain.max);
        minSum += Math.min(c1, c2);
        maxSum += Math.max(c1, c2);
      } else {
        minSum += Math.min(0, t.coeff);
        maxSum += Math.max(0, t.coeff);
      }
    }
    const eps = 1e-12;
    const op = String(node.operator);
    if (op === "<=") {
      if (maxSum <= eps) return { type: "const", value: true };
      if (minSum > eps) return { type: "const", value: false };
    } else if (op === "<") {
      if (maxSum < -eps) return { type: "const", value: true };
      if (minSum >= -eps) return { type: "const", value: false };
    } else if (op === ">=") {
      if (minSum >= -eps) return { type: "const", value: true };
      if (maxSum < -eps) return { type: "const", value: false };
    } else if (op === ">") {
      if (minSum > eps) return { type: "const", value: true };
      if (maxSum <= eps) return { type: "const", value: false };
    } else if (op === "==") {
      if (Math.abs(minSum) <= eps && Math.abs(maxSum) <= eps) return { type: "const", value: true };
      if (minSum > eps || maxSum < -eps) return { type: "const", value: false };
    } else if (op === "!=") {
      if (minSum > eps || maxSum < -eps) return { type: "const", value: true };
      if (Math.abs(minSum) <= eps && Math.abs(maxSum) <= eps) return { type: "const", value: false };
    }
    return { type: "pb", operator: op, left, right };
  }

  const left = simplifyAstWithAtomResolver(
    /** @type {Record<string, unknown>} */ (node.left),
    resolveAtom,
    resolveNum
  );
  const right = simplifyAstWithAtomResolver(
    /** @type {Record<string, unknown>} */ (node.right),
    resolveAtom,
    resolveNum
  );

  if (node.type === "and") {
    if ((left.type === "const" && left.value === false) || (right.type === "const" && right.value === false)) {
      return { type: "const", value: false };
    }
    if (left.type === "const" && left.value === true) return right;
    if (right.type === "const" && right.value === true) return left;
    return { type: "and", left, right };
  }

  if (node.type === "or") {
    if ((left.type === "const" && left.value === true) || (right.type === "const" && right.value === true)) {
      return { type: "const", value: true };
    }
    if (left.type === "const" && left.value === false) return right;
    if (right.type === "const" && right.value === false) return left;
    return { type: "or", left, right };
  }

  if (node.type === "implies") {
    if ((left.type === "const" && left.value === false) || (right.type === "const" && right.value === true)) {
      return { type: "const", value: true };
    }
    if (left.type === "const" && left.value === true) return right;
    if (right.type === "const" && right.value === false) {
      return simplifyAstWithAtomResolver({ type: "not", child: left }, resolveAtom, resolveNum);
    }
    return { type: "implies", left, right };
  }

  if (node.type === "iff") {
    if (left.type === "const" && right.type === "const") {
      return { type: "const", value: left.value === right.value };
    }
    if (left.type === "const" && left.value === true) return right;
    if (right.type === "const" && right.value === true) return left;
    if (left.type === "const" && left.value === false) {
      return simplifyAstWithAtomResolver({ type: "not", child: right }, resolveAtom, resolveNum);
    }
    if (right.type === "const" && right.value === false) {
      return simplifyAstWithAtomResolver({ type: "not", child: left }, resolveAtom, resolveNum);
    }
    return { type: "iff", left, right };
  }

  throw new Error(`CRITICAL: Unexpected AST node type '${String(node.type)}' in simplifyAstWithAtomResolver.`);
}

/**
 * Extracts literal info if `node` is `decisionId == optionId` or `decisionId != optionId`.
 * @param {Record<string, unknown>} node
 * @returns {{ decisionId: string, optionId: string, negated: boolean } | null}
 */
function extractLiteralInfo(node) {
  if (node.type === "atom" && typeof node.decisionId === "string" && typeof node.optionId === "string") {
    return { decisionId: node.decisionId, optionId: node.optionId, negated: false };
  }
  if (
    node.type === "not" &&
    isPlainObject(node.child) &&
    node.child.type === "atom" &&
    typeof node.child.decisionId === "string" &&
    typeof node.child.optionId === "string"
  ) {
    return { decisionId: node.child.decisionId, optionId: node.child.optionId, negated: true };
  }
  return null;
}

/**
 * Flattens nested binary chains matching `op` (`"and"` or `"or"`).
 * @param {Record<string, unknown>} node
 * @param {"and" | "or"} op
 * @returns {Array<Record<string, unknown>>}
 */
function flattenBinaryChain(node, op) {
  if (node.type === op && isPlainObject(node.left) && isPlainObject(node.right)) {
    return [...flattenBinaryChain(node.left, op), ...flattenBinaryChain(node.right, op)];
  }
  return [node];
}

/**
 * Reduces associative `and` / `or` chains using per-decision domain mutual-exclusion
 * and SAT-viable options (e.g., collapsing redundant `!=` or multi-exclusion chains).
 * @param {Record<string, unknown>} ast
 * @param {ValidatedMdoMetadata} validMeta
 * @param {Record<string, string | number | null>} effective
 * @param {Array<unknown>} baseClauses
 * @param {boolean} isBaseSatisfiable
 * @returns {Record<string, unknown>}
 */
function simplifyDomainChains(ast, validMeta, effective, baseClauses, isBaseSatisfiable) {
  /** @type {Map<string, string[]>} */
  const viableCache = new Map();

  /**
   * @param {string} decisionId
   * @returns {string[]}
   */
  function getViableOptions(decisionId) {
    const cached = viableCache.get(decisionId);
    if (cached) {
      return cached;
    }
    const fixed = effective[decisionId];
    if (typeof fixed === "string") {
      const only = [fixed];
      viableCache.set(decisionId, only);
      return only;
    }
    const decOpts = validMeta.decisions[decisionId].options || {};
    const allOpts = Object.keys(decOpts);
    if (!isBaseSatisfiable) {
      viableCache.set(decisionId, allOpts);
      return allOpts;
    }
    const viable = allOpts.filter(
      (optId) =>
        solveSatAssignment(validMeta.decisions, baseClauses, { ...effective, [decisionId]: optId })
          .satisfiable
    );
    viableCache.set(decisionId, viable);
    return viable;
  }

  /**
   * @param {Record<string, unknown>} node
   * @returns {Record<string, unknown>}
   */
  function visit(node) {
    if (
      node.type === "const" ||
      node.type === "atom" ||
      node.type === "pb" ||
      node.type === "number" ||
      node.type === "num_var"
    ) {
      return node;
    }

    if (node.type === "not") {
      const child = visit(/** @type {Record<string, unknown>} */ (node.child));
      if (child.type === "const") {
        return { type: "const", value: !child.value };
      }
      if (child.type === "not") {
        return /** @type {Record<string, unknown>} */ (child.child);
      }
      return { type: "not", child };
    }

    if (node.type === "implies" || node.type === "iff") {
      const left = visit(/** @type {Record<string, unknown>} */ (node.left));
      const right = visit(/** @type {Record<string, unknown>} */ (node.right));
      return simplifyAstWithAtomResolver(
        { type: node.type, left, right },
        () => null
      );
    }

    if (node.type !== "and" && node.type !== "or") {
      throw new Error(`CRITICAL: Unexpected AST node type '${String(node.type)}' in simplifyDomainChains.`);
    }

    const op = /** @type {"and" | "or"} */ (node.type);
    const annihilator = op === "or";
    /** @type {Array<Record<string, unknown>>} */
    const flat = [];
    for (const rawItem of flattenBinaryChain(node, op)) {
      const simplifiedItem = visit(rawItem);
      for (const piece of flattenBinaryChain(simplifiedItem, op)) {
        if (piece.type === "const") {
          if (piece.value === annihilator) {
            return { type: "const", value: annihilator };
          }
          continue;
        }
        flat.push(piece);
      }
    }

    /** @type {Set<string>} */
    const seenLitKeys = new Set();
    /** @type {Map<string, { pos: Set<string>, neg: Set<string>, literals: Array<{ decisionId: string, optionId: string, negated: boolean }>, firstIdx: number }>} */
    const groups = new Map();
    /** @type {Array<{ kind: "lit", decisionId: string } | { kind: "node", node: Record<string, unknown> }>} */
    const orderedSlots = [];

    for (const item of flat) {
      const info = extractLiteralInfo(item);
      if (!info) {
        orderedSlots.push({ kind: "node", node: item });
        continue;
      }
      const litKey = `${info.negated ? "neg" : "pos"}:${info.decisionId}:${info.optionId}`;
      if (seenLitKeys.has(litKey)) {
        continue;
      }
      seenLitKeys.add(litKey);

      let group = groups.get(info.decisionId);
      if (!group) {
        group = {
          pos: new Set(),
          neg: new Set(),
          literals: [],
          firstIdx: orderedSlots.length,
        };
        groups.set(info.decisionId, group);
        orderedSlots.push({ kind: "lit", decisionId: info.decisionId });
      }
      group.literals.push(info);
      if (info.negated) {
        group.neg.add(info.optionId);
      } else {
        group.pos.add(info.optionId);
      }
    }

    /** @type {Map<string, Array<Record<string, unknown>>>} */
    const replacements = new Map();
    for (const [decId, group] of groups.entries()) {
      if (op === "and") {
        if (group.pos.size >= 2) {
          return { type: "const", value: false };
        }
        if (group.pos.size === 1) {
          const onlyPos = Array.from(group.pos)[0];
          if (group.neg.has(onlyPos)) {
            return { type: "const", value: false };
          }
          replacements.set(decId, [{ type: "atom", decisionId: decId, optionId: onlyPos }]);
          continue;
        }
        const remaining = getViableOptions(decId).filter((optId) => !group.neg.has(optId));
        if (remaining.length === 0) {
          return { type: "const", value: false };
        }
        if (remaining.length === 1 && group.neg.size >= 2) {
          replacements.set(decId, [{ type: "atom", decisionId: decId, optionId: remaining[0] }]);
          continue;
        }
      } else {
        for (const posOpt of group.pos) {
          if (group.neg.has(posOpt)) {
            return { type: "const", value: true };
          }
        }
        if (group.neg.size >= 2) {
          return { type: "const", value: true };
        }
        if (group.neg.size === 1) {
          const onlyNeg = Array.from(group.neg)[0];
          replacements.set(decId, [
            { type: "not", child: { type: "atom", decisionId: decId, optionId: onlyNeg } },
          ]);
          continue;
        }
        const viable = getViableOptions(decId);
        if (viable.length > 0 && viable.every((optId) => group.pos.has(optId))) {
          return { type: "const", value: true };
        }
      }

      replacements.set(
        decId,
        group.literals.map((lit) =>
          lit.negated
            ? { type: "not", child: { type: "atom", decisionId: lit.decisionId, optionId: lit.optionId } }
            : { type: "atom", decisionId: lit.decisionId, optionId: lit.optionId }
        )
      );
    }

    /** @type {Array<Record<string, unknown>>} */
    const resultItems = [];
    for (const slot of orderedSlots) {
      if (slot.kind === "node") {
        resultItems.push(slot.node);
      } else {
        const rep = replacements.get(slot.decisionId);
        if (rep) {
          resultItems.push(...rep);
        }
      }
    }

    if (resultItems.length === 0) {
      return { type: "const", value: !annihilator };
    }
    let acc = resultItems[0];
    for (let k = 1; k < resultItems.length; k += 1) {
      acc = { type: op, left: acc, right: resultItems[k] };
    }
    return acc;
  }

  return visit(ast);
}

/**
 * Eliminates SAT-determined (`0` / `1`) clauses from a contingent boolean formula
 * and simplifies remaining domain chains.
 * @param {Record<string, unknown>} ast
 * @param {ValidatedMdoMetadata} validMeta
 * @param {Record<string, string | number | null>} effective
 * @param {Array<unknown>} baseClauses
 * @param {boolean} isBaseSatisfiable
 * @returns {Record<string, unknown>}
 */
function reduceContingentAst(ast, validMeta, effective, baseClauses, isBaseSatisfiable) {
  /** @type {Map<string, { decisionId: string, optionId: string }>} */
  const atomMap = new Map();

  /**
   * @param {Record<string, unknown>} node
   * @returns {void}
   */
  function collectAtoms(node) {
    if (node.type === "atom" && typeof node.decisionId === "string" && typeof node.optionId === "string") {
      const key = `${node.decisionId}:${node.optionId}`;
      if (!atomMap.has(key)) {
        atomMap.set(key, { decisionId: node.decisionId, optionId: node.optionId });
      }
      return;
    }
    if (node.type === "not" || node.type === "linear_neg") {
      if (isPlainObject(node.child)) {
        collectAtoms(node.child);
      }
      return;
    }
    if (isPlainObject(node.left)) collectAtoms(node.left);
    if (isPlainObject(node.right)) collectAtoms(node.right);
  }

  collectAtoms(ast);

  /** @type {Map<string, boolean | null>} */
  const atomTruth = new Map();
  for (const [key, { decisionId, optionId }] of atomMap.entries()) {
    const fixed = effective[decisionId];
    if (fixed !== null && fixed !== undefined) {
      atomTruth.set(key, String(fixed) === optionId);
      continue;
    }
    if (!isBaseSatisfiable) {
      atomTruth.set(key, null);
      continue;
    }
    const canBeTrue = solveSatAssignment(
      validMeta.decisions,
      baseClauses,
      { ...effective, [decisionId]: optionId }
    ).satisfiable;
    if (!canBeTrue) {
      atomTruth.set(key, false);
      continue;
    }
    const canBeFalse = solveSatAssignment(
      validMeta.decisions,
      [...baseClauses, [{ decisionId, optionId, negated: true }]],
      effective
    ).satisfiable;
    atomTruth.set(key, !canBeFalse ? true : null);
  }

  const cofactored = simplifyAstWithAtomResolver(
    ast,
    (decId, optId) => atomTruth.get(`${decId}:${optId}`) ?? null,
    (decId) => (typeof effective[decId] === "number" ? effective[decId] : null)
  );
  return simplifyDomainChains(cofactored, validMeta, effective, baseClauses, isBaseSatisfiable);
}

/**
 * Cofactors a boolean AST against fixed materialized selections and applies algebraic boolean reductions.
 * @param {Record<string, unknown>} node
 * @param {Record<string, string | number | null>} fixedSelections
 * @returns {Record<string, unknown>}
 */
function cofactorBooleanAst(node, fixedSelections) {
  return simplifyAstWithAtomResolver(
    node,
    (decId, optId) => {
      const fixed = fixedSelections[decId];
      return fixed !== null && fixed !== undefined ? String(fixed) === optId : null;
    },
    (decId) => (typeof fixedSelections[decId] === "number" ? fixedSelections[decId] : null)
  );
}

/**
 * Serializes a simplified boolean AST back into canonical `<When expr="...">` expression syntax.
 * @param {Record<string, unknown>} node
 * @returns {string}
 */
function serializeBooleanAst(node) {
  if (isPlainObject(node.attrMeta)) {
    if (node.attrMeta.kind === "attr_ref") {
      return `${String(node.attrMeta.decisionId)}.${String(node.attrMeta.attribute)}`;
    }
    if (node.attrMeta.kind === "attr_sum") {
      return `sum(${String(node.attrMeta.attribute)})`;
    }
  }
  if (node.type === "number") {
    return String(node.value);
  }
  if (node.type === "num_var") {
    return String(node.decisionId);
  }
  if (node.type === "atom") {
    return `${String(node.decisionId)} == ${String(node.optionId)}`;
  }
  if (node.type === "not") {
    const child = /** @type {Record<string, unknown>} */ (node.child);
    if (child.type === "atom") {
      return `${String(child.decisionId)} != ${String(child.optionId)}`;
    }
    const childPrec = EXPR_PRECEDENCE[String(child.type)] ?? 0;
    const inner = serializeBooleanAst(child);
    return childPrec < EXPR_PRECEDENCE.not ? `!(${inner})` : `!${inner}`;
  }
  if (node.type === "linear_neg") {
    const child = /** @type {Record<string, unknown>} */ (node.child);
    const childPrec =
      isPlainObject(child.attrMeta) || child.type === "num_var"
        ? EXPR_PRECEDENCE.number
        : EXPR_PRECEDENCE[String(child.type)] ?? 0;
    const inner = serializeBooleanAst(child);
    return childPrec < EXPR_PRECEDENCE.linear_neg ? `-(${inner})` : `-${inner}`;
  }
  if (node.type === "linear_mul") {
    const left = /** @type {Record<string, unknown>} */ (node.left);
    const right = /** @type {Record<string, unknown>} */ (node.right);
    const lAtomic =
      left.type === "number" || left.type === "num_var" || isPlainObject(left.attrMeta);
    const rAtomic =
      right.type === "number" || right.type === "num_var" || isPlainObject(right.attrMeta);
    const lStr = lAtomic ? serializeBooleanAst(left) : `(${serializeBooleanAst(left)})`;
    const rStr = rAtomic ? serializeBooleanAst(right) : `(${serializeBooleanAst(right)})`;
    return `${lStr} * ${rStr}`;
  }
  if (node.type === "linear_add" || node.type === "linear_sub") {
    const sym = node.type === "linear_add" ? "+" : "-";
    const left = /** @type {Record<string, unknown>} */ (node.left);
    const right = /** @type {Record<string, unknown>} */ (node.right);
    const lStr = serializeBooleanAst(left);
    const rPrec =
      isPlainObject(right.attrMeta) || right.type === "num_var"
        ? EXPR_PRECEDENCE.number
        : EXPR_PRECEDENCE[String(right.type)] ?? 0;
    const needRParens =
      node.type === "linear_sub" && rPrec <= EXPR_PRECEDENCE.linear_sub;
    const rStr = needRParens ? `(${serializeBooleanAst(right)})` : serializeBooleanAst(right);
    return `${lStr} ${sym} ${rStr}`;
  }
  if (node.type === "pb") {
    const left = /** @type {Record<string, unknown>} */ (node.left);
    const right = /** @type {Record<string, unknown>} */ (node.right);
    return `${serializeBooleanAst(left)} ${String(node.operator)} ${serializeBooleanAst(right)}`;
  }

  /** @type {Record<string, string>} */
  const symbols = { and: "&&", or: "||", implies: "=>", iff: "<=>" };
  const op = String(node.type);
  const sym = symbols[op];
  const opPrec = EXPR_PRECEDENCE[op];
  const left = /** @type {Record<string, unknown>} */ (node.left);
  const right = /** @type {Record<string, unknown>} */ (node.right);
  const leftPrec =
    left.type === "not" && isPlainObject(left.child) && left.child.type === "atom"
      ? EXPR_PRECEDENCE.atom
      : EXPR_PRECEDENCE[String(left.type)] ?? 0;
  const rightPrec =
    right.type === "not" && isPlainObject(right.child) && right.child.type === "atom"
      ? EXPR_PRECEDENCE.atom
      : EXPR_PRECEDENCE[String(right.type)] ?? 0;

  const leftStr = leftPrec < opPrec ? `(${serializeBooleanAst(left)})` : serializeBooleanAst(left);
  const needRightParens =
    rightPrec < opPrec || ((op === "implies" || op === "iff") && rightPrec <= opPrec);
  const rightStr = needRightParens
    ? `(${serializeBooleanAst(right)})`
    : serializeBooleanAst(right);

  return `${leftStr} ${sym} ${rightStr}`;
}

/**
 * Simplifies (cofactors) a `<When expr="...">` expression given `fixedSelections` for decisions
 * being materialized, collapsing tautologies (`"true"`), contradictions (`"false"`), and partial expressions.
 * @param {string} expr
 * @param {ValidatedMdoMetadata} metadata
 * @param {Record<string, string | number | boolean | null>} fixedSelections
 * @returns {WhenSimplificationResult}
 */
export function simplifyWhenExpression(expr, metadata, fixedSelections) {
  const validMeta = assertDecisionsMetadata(metadata, "simplifyWhenExpression");
  const ast = parseConstraintExpr(expr, validMeta.decisions);
  if (!isPlainObject(fixedSelections)) {
    throw new TypeError("CRITICAL: simplifyWhenExpression requires a fixedSelections plain object.");
  }
  const normalizedFixed = normalizeSelectionMap(validMeta, fixedSelections, "simplifyWhenExpression");
  const referenced = collectExpressionDecisionIds(ast);
  const touched = referenced.some(
    (id) => normalizedFixed[id] !== null && normalizedFixed[id] !== undefined
  );

  const simplified = cofactorBooleanAst(ast, normalizedFixed);
  if (simplified.type === "const") {
    return {
      result: simplified.value ? "true" : "false",
      expression: null,
    };
  }

  const serialized = serializeBooleanAst(simplified);
  const { domainClauses } = compileMdoClauses({
    decisions: validMeta.decisions,
    constraints: [],
  });
  const canBeTrue = solveSatAssignment(
    validMeta.decisions,
    [...domainClauses, compileAstConstraints(simplified, "__simp_pos", validMeta.decisions)],
    normalizedFixed
  ).satisfiable;
  if (!canBeTrue) {
    return { result: "false", expression: null };
  }
  const canBeFalse = solveSatAssignment(
    validMeta.decisions,
    [
      ...domainClauses,
      compileAstConstraints({ type: "not", child: simplified }, "__simp_neg", validMeta.decisions),
    ],
    normalizedFixed
  ).satisfiable;
  if (!canBeFalse) {
    return { result: "true", expression: null };
  }

  if (!touched) {
    return { result: "unchanged", expression: expr.trim() };
  }
  return { result: "expr", expression: serialized };
}

/**
 * Rounds tiny IEEE-754 floating-point noise and normalizes `-0` to `0`.
 * @param {number} num
 * @returns {number}
 */
function cleanComputedNumber(num) {
  const rounded = Math.round(num * 1e10) / 1e10;
  return Object.is(rounded, -0) ? 0 : rounded;
}

/**
 * Parses a `<Value format="...">` specifier into `{ prefix, decimals }`.
 * Supported formats:
 * - Decimal pattern: `0`, `0.0`, `0.00`, ... (optionally prefixed with `$`, e.g. `$0.00`)
 * - Printf-style fixed decimals: `.0f`, `.1f`, `.2f`, ... (optionally prefixed with `$`, e.g. `$.2f`)
 * - Explicit fixed decimals: `fixed:0`, `fixed:2`, ...
 * @param {string} format
 * @returns {{ prefix: string, decimals: number }}
 */
export function parseValueFormat(format) {
  if (typeof format !== "string" || !format.trim()) {
    throw new TypeError("CRITICAL: Value format must be a non-empty string.");
  }
  const trimmed = format.trim();

  let prefix = "";
  let decimals = -1;

  const decimalMatch = /^(\$)?0(?:\.(0+))?$/.exec(trimmed);
  if (decimalMatch) {
    prefix = decimalMatch[1] ?? "";
    decimals = decimalMatch[2] ? decimalMatch[2].length : 0;
  } else {
    const printfMatch = /^(\$)?\.(\d+)f$/.exec(trimmed);
    if (printfMatch) {
      prefix = printfMatch[1] ?? "";
      decimals = Number(printfMatch[2]);
    } else {
      const fixedMatch = /^fixed:(\d+)$/.exec(trimmed);
      if (fixedMatch) {
        decimals = Number(fixedMatch[1]);
      }
    }
  }

  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 20) {
    throw new Error(
      `CRITICAL: Unsupported <Value> format '${trimmed}' (expected e.g. '0.00', '$0.00', '.2f', or 'fixed:2' with 0–20 decimals).`
    );
  }

  return { prefix, decimals };
}

/**
 * Formats a numeric value using an optional `<Value format="...">` specifier.
 * @param {number} num
 * @param {string} [format]
 * @returns {string}
 */
export function formatValueNumber(num, format) {
  if (typeof num !== "number" || !Number.isFinite(num)) {
    throw new TypeError("CRITICAL: formatValueNumber requires a finite number.");
  }
  if (format === undefined) {
    return String(cleanComputedNumber(num));
  }
  const { prefix, decimals } = parseValueFormat(format);
  const cleaned = cleanComputedNumber(num);
  let fixed = cleaned.toFixed(decimals);
  if (Number(fixed) === 0) {
    fixed = (0).toFixed(decimals);
  }
  return `${prefix}${fixed}`;
}

/**
 * Evaluates a `<Value>` linear/attribute expression against `metadata` and current `selections`.
 * Returns an exact scalar when all participating decisions are resolved (or all remaining options
 * yield the same value), or a `[min, max]` range when participating decisions remain open.
 * @param {string} expr
 * @param {ValidatedMdoMetadata} metadata
 * @param {Record<string, string | number | boolean | null>} [selections]
 * @param {{ format?: string }} [options]
 * @returns {ValueEvaluationResult}
 */
export function evaluateValueExpression(expr, metadata, selections, options) {
  if (options !== undefined && (typeof options !== "object" || options === null || Array.isArray(options))) {
    throw new TypeError("CRITICAL: evaluateValueExpression options must be a plain object.");
  }
  const format = options?.format;
  if (format !== undefined) {
    parseValueFormat(format);
  }
  const validMeta = assertDecisionsMetadata(metadata, "evaluateValueExpression");
  const { ast, linear } = parseLinearExpr(expr, validMeta.decisions);
  const referencedDecisions = collectExpressionDecisionIds(ast);
  const rawEffective = normalizeSelectionMap(validMeta, selections, "evaluateValueExpression");
  const hasGlobalConstraints = Array.isArray(validMeta.constraints) && validMeta.constraints.length > 0;
  const satResolved = hasGlobalConstraints ? resolveMdoSatState(validMeta, rawEffective) : null;
  const effective =
    satResolved && satResolved.isSatisfiable ? satResolved.effectiveSelections : rawEffective;
  const pendingDecisions = referencedDecisions.filter(
    (id) => effective[id] === null || effective[id] === undefined
  );

  /** @type {Map<string, Array<{ coeff: number, expr: Record<string, unknown> }>>} */
  const singleDecTerms = new Map();
  /** @type {Array<{ coeff: number, expr: Record<string, unknown> }>} */
  const multiDecTerms = [];

  for (const term of linear.terms) {
    const decIds = collectConstraintDecisionIds(term.expr);
    if (decIds.length === 1) {
      const decId = decIds[0];
      let list = singleDecTerms.get(decId);
      if (!list) {
        list = [];
        singleDecTerms.set(decId, list);
      }
      list.push(term);
    } else {
      multiDecTerms.push(term);
    }
  }

  /**
   * Evaluates a list of linear terms at a candidate selection map where `decId` is fixed.
   * @param {Array<{ coeff: number, expr: Record<string, unknown> }>} terms
   * @param {Record<string, string | number | null>} candidateSel
   * @returns {number}
   */
  function sumAssignedTerms(terms, candidateSel) {
    let sum = 0;
    for (const term of terms) {
      if (term.expr.type === "num_var") {
        const v = candidateSel[String(term.expr.decisionId)];
        if (typeof v === "number") {
          sum += term.coeff * v;
        }
      } else if (evaluateFormulaKleene(term.expr, candidateSel) === true) {
        sum += term.coeff;
      }
    }
    return sum;
  }

  let minVal = linear.constant;
  let maxVal = linear.constant;

  for (const [decId, terms] of singleDecTerms.entries()) {
    const decDef = validMeta.decisions[decId];
    const selectedOpt = effective[decId];
    if (selectedOpt !== null && selectedOpt !== undefined) {
      const fixedContrib = sumAssignedTerms(terms, effective);
      minVal += fixedContrib;
      maxVal += fixedContrib;
      continue;
    }

    if (isNumericDecision(decDef)) {
      const dom = getNumericDomainInfo(decDef);
      const b = satResolved?.numericBounds?.[decId];
      if (terms.every((t) => t.expr.type === "num_var")) {
        const netSlope = terms.reduce((s, t) => s + t.coeff, 0);
        const lo = b ? b.min : dom.min;
        const hi = b ? b.max : dom.max;
        minVal += Math.min(netSlope * lo, netSlope * hi);
        maxVal += Math.max(netSlope * lo, netSlope * hi);
        continue;
      }
      const sampleVals = b?.viableValues || dom.values || [b ? b.min : dom.min, b ? b.max : dom.max];
      let decMin = Infinity;
      let decMax = -Infinity;
      for (const v of sampleVals) {
        const candidateSelections = { ...effective, [decId]: v };
        const valSum = sumAssignedTerms(terms, candidateSelections);
        if (valSum < decMin) decMin = valSum;
        if (valSum > decMax) decMax = valSum;
      }
      if (Number.isFinite(decMin)) minVal += decMin;
      if (Number.isFinite(decMax)) maxVal += decMax;
      continue;
    }

    const optionIds = Object.keys(decDef.options || {});
    let decMin = Infinity;
    let decMax = -Infinity;
    for (const optId of optionIds) {
      const candidateSelections = { ...effective, [decId]: optId };
      const optSum = sumAssignedTerms(terms, candidateSelections);
      if (optSum < decMin) decMin = optSum;
      if (optSum > decMax) decMax = optSum;
    }
    if (Number.isFinite(decMin)) {
      minVal += decMin;
    }
    if (Number.isFinite(decMax)) {
      maxVal += decMax;
    }
  }

  for (const term of multiDecTerms) {
    const val = evaluateFormulaKleene(term.expr, effective);
    if (val === true) {
      minVal += term.coeff;
      maxVal += term.coeff;
    } else if (val === null) {
      minVal += Math.min(0, term.coeff);
      maxVal += Math.max(0, term.coeff);
    }
  }

  const cleanMin = cleanComputedNumber(minVal);
  const cleanMax = cleanComputedNumber(maxVal);

  if (Math.abs(cleanMax - cleanMin) <= 1e-10) {
    return {
      status: "resolved",
      value: cleanMin,
      min: cleanMin,
      max: cleanMin,
      formatted: formatValueNumber(cleanMin, format),
      referencedDecisions,
      pendingDecisions,
    };
  }

  return {
    status: "range",
    value: null,
    min: cleanMin,
    max: cleanMax,
    formatted: `${formatValueNumber(cleanMin, format)} – ${formatValueNumber(cleanMax, format)}`,
    referencedDecisions,
    pendingDecisions,
  };
}
