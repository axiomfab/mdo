// @ts-check
/**
 * SAT-backed 3-valued `<When expr="...">` evaluator, mutually exclusive/exhaustive
 * branch-group analyzer, and partial-materialization formula simplifier.
 */

import {
  parseConstraintExpr,
  parseNamedValueExpr,
  parseValueExpr,
  hasNonLinearValueAst,
  formatConstraintExpr,
  collectConstraintDecisionIds,
  normalizeLinearAst,
  compileAstConstraints,
  compileMdoClauses,
  solveSatAssignment,
  resolveMdoSatState,
  isNumericDecision,
  isPermutationDecision,
  isCyclicPermutation,
  isValidPermutationSelection,
  evalPermutationTransition,
  makePermRowId,
  parsePermRowId,
  parsePermEdgeAuxVar,
  getNumericDomainInfo,
  getNumericValueAtIndex,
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
  perm_transition: 5,
  linear_add: 6,
  linear_sub: 6,
  linear_mul: 7,
  linear_div: 7,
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
 * @param {Record<string, string | number | boolean | string[] | null> | undefined} selections
 * @param {string} caller
 * @returns {Record<string, string | number | string[] | null>}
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

  /** @type {Record<string, string | number | string[] | null>} */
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
    if (isPermutationDecision(decDef)) {
      if (!isValidPermutationSelection(decDef, raw)) {
        throw new Error(
          `CRITICAL: ${caller} selections has invalid permutation '${JSON.stringify(raw)}' for decision '${id}'.`
        );
      }
      effective[id] = [...raw];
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
 * @param {Record<string, string | number | string[] | null>} selections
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
    if (node.type === "perm_transition") {
      const decId = String(node.decisionId);
      const permSel = selections[decId];
      if (permSel === null || permSel === undefined) {
        return null;
      }
      if (!Array.isArray(permSel)) {
        throw new TypeError(`CRITICAL: Selection for permutation '${decId}' must be an array or null.`);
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
      const decId = node.decisionId;
      const optId = node.optionId;
      if (typeof decId !== "string" || typeof optId !== "string") {
        throw new TypeError("CRITICAL: Invalid atom node in evaluateFormulaKleene.");
      }
      const permInfo = parsePermRowId(decId);
      if (permInfo) {
        const permSel = selections[permInfo.decisionId];
        if (permSel === null || permSel === undefined) {
          return null;
        }
        if (!Array.isArray(permSel)) {
          throw new TypeError(`CRITICAL: Selection for permutation '${permInfo.decisionId}' must be an array or null.`);
        }
        const idx = permSel.indexOf(permInfo.itemId);
        return idx >= 0 ? String(idx + 1) === optId : null;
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
 * @param {Record<string, string | number | boolean | string[] | null>} [selections]
 * @returns {WhenEvaluationResult}
 */
export function evaluateWhenExpression(expr, metadata, selections) {
  const validMeta = assertDecisionsMetadata(metadata, "evaluateWhenExpression");
  const ast = parseConstraintExpr(expr, validMeta.decisions, validMeta.values);
  const readable = formatConstraintExpr(expr, validMeta.decisions, validMeta.values);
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
      residualReadable = formatConstraintExpr(residualExpression, validMeta.decisions, validMeta.values);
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
    residualReadable = formatConstraintExpr(residualExpression, validMeta.decisions, validMeta.values);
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
 * across all valid completions of undecided choices under global constraints (falling back to
 * domain clauses alone when current selections are in an infeasible conflict state).
 * @param {string[]} expressions
 * @param {ValidatedMdoMetadata} metadata
 * @param {Record<string, string | number | boolean | string[] | null>} [selections]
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
    const ast = parseConstraintExpr(expr, validMeta.decisions, validMeta.values);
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

  const activeConstraints = baseSat.satisfiable ? baseConstraints : domainClauses;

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
        [...activeConstraints, posCompiled[i], posCompiled[j]],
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
    [...activeConstraints, ...negCompiled],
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
 * Checks whether any decision atom, numeric variable, permutation item attribute, or `sum(attr)` contributor
 * inside `node` resolves under `resolveAtom` / `resolveNum` / `fixedCtx`.
 * @param {Record<string, unknown>} node
 * @param {(decisionId: string, optionId: string) => boolean | null} resolveAtom
 * @param {(decisionId: string) => number | null} [resolveNum]
 * @param {{ isDecisionFixed?: (decisionId: string) => boolean, hasFixedAttrContributor?: (attrName: string) => boolean, keptMacroNames?: Set<string> }} [fixedCtx]
 * @returns {boolean}
 */
function hasAnyResolvedAtom(node, resolveAtom, resolveNum = () => null, fixedCtx) {
  if (!isPlainObject(node)) {
    return false;
  }
  if (isPlainObject(node.orderMeta) && fixedCtx?.isDecisionFixed?.(String(node.orderMeta.decisionId))) {
    return true;
  }
  if (
    isPlainObject(node.attrMeta) &&
    node.attrMeta.kind === "attr_sum" &&
    fixedCtx?.hasFixedAttrContributor?.(String(node.attrMeta.attribute))
  ) {
    return true;
  }
  if (node.type === "perm_transition") {
    return resolveAtom(String(node.auxVar), "true") !== null;
  }
  if (node.type === "atom") {
    return resolveAtom(String(node.decisionId), String(node.optionId)) !== null;
  }
  if (node.type === "num_var") {
    return resolveNum(String(node.decisionId)) !== null;
  }
  if (node.type === "not" || node.type === "linear_neg") {
    return hasAnyResolvedAtom(/** @type {Record<string, unknown>} */ (node.child), resolveAtom, resolveNum, fixedCtx);
  }
  return (
    hasAnyResolvedAtom(/** @type {Record<string, unknown>} */ (node.left), resolveAtom, resolveNum, fixedCtx) ||
    hasAnyResolvedAtom(/** @type {Record<string, unknown>} */ (node.right), resolveAtom, resolveNum, fixedCtx)
  );
}

/**
 * Cofactors a boolean/value AST via an atom truth resolver (`true | false | null`) and optional numeric resolver,
 * folding algebraic identities.
 * @param {Record<string, unknown>} node
 * @param {(decisionId: string, optionId: string) => boolean | null} resolveAtom
 * @param {(decisionId: string) => number | null} [resolveNum]
 * @param {boolean} [preserveValueMacros=false]
 * @param {{ isDecisionFixed?: (decisionId: string) => boolean, hasFixedAttrContributor?: (attrName: string) => boolean, keptMacroNames?: Set<string> }} [fixedCtx]
 * @returns {Record<string, unknown>}
 */
function simplifyAstWithAtomResolver(
  node,
  resolveAtom,
  resolveNum = () => null,
  preserveValueMacros = false,
  fixedCtx
) {
  if (node.type === "perm_transition") {
    const val = resolveAtom(String(node.auxVar), "true");
    return typeof val === "boolean" ? { type: "const", value: val } : node;
  }
  if (isPlainObject(node.orderMeta)) {
    if (node.orderMeta.kind === "item_attr") {
      if (fixedCtx?.isDecisionFixed?.(String(node.orderMeta.decisionId))) {
        return { type: "number", value: Number(node.value), raw: String(node.value) };
      }
      return node;
    }
    if (node.orderMeta.kind === "item_pos") {
      const decId = String(node.orderMeta.decisionId);
      const itemId = String(node.orderMeta.itemId);
      const count = Number(node.orderMeta.count);
      const rowId = makePermRowId(decId, itemId);
      for (let p = 1; p <= count; p += 1) {
        if (resolveAtom(rowId, String(p)) === true) {
          return { type: "number", value: p, raw: String(p) };
        }
      }
      return node;
    }
    if (node.orderMeta.kind === "precedence") {
      const leftSimp = simplifyAstWithAtomResolver(
        /** @type {Record<string, unknown>} */ (node.left),
        resolveAtom,
        resolveNum,
        preserveValueMacros,
        fixedCtx
      );
      const rightSimp = simplifyAstWithAtomResolver(
        /** @type {Record<string, unknown>} */ (node.right),
        resolveAtom,
        resolveNum,
        preserveValueMacros,
        fixedCtx
      );
      if (leftSimp.type === "number" && rightSimp.type === "number") {
        const lv = Number(leftSimp.value);
        const rv = Number(rightSimp.value);
        const val = String(node.orderMeta.operator) === "before" ? lv < rv : lv > rv;
        return { type: "const", value: val };
      }
      if (isPlainObject(leftSimp.orderMeta) && isPlainObject(rightSimp.orderMeta)) {
        return node;
      }
      return { type: "pb", operator: String(node.operator), left: leftSimp, right: rightSimp };
    }
  }
  if (isPlainObject(node.valueMeta)) {
    const macroName = typeof node.valueMeta.name === "string" ? node.valueMeta.name : "";
    if (fixedCtx?.keptMacroNames?.has(macroName)) {
      return node;
    }
    if (!hasAnyResolvedAtom(node, resolveAtom, resolveNum, fixedCtx)) {
      return node;
    }
    if (preserveValueMacros) {
      const { valueMeta: _ignored, ...innerNode } = node;
      const innerSimplified = simplifyAstWithAtomResolver(innerNode, resolveAtom, resolveNum, false, fixedCtx);
      if (innerSimplified.type === "const" || innerSimplified.type === "number") {
        return innerSimplified;
      }
      return node;
    }
    const { valueMeta: _ignored, ...innerNode } = node;
    return simplifyAstWithAtomResolver(innerNode, resolveAtom, resolveNum, false, fixedCtx);
  }
  if (isPlainObject(node.attrMeta)) {
    if (!hasAnyResolvedAtom(node, resolveAtom, resolveNum, fixedCtx)) {
      return node;
    }
    const { attrMeta: _ignored, ...innerAttrNode } = node;
    return simplifyAstWithAtomResolver(innerAttrNode, resolveAtom, resolveNum, preserveValueMacros, fixedCtx);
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
      resolveNum,
      preserveValueMacros,
      fixedCtx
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
      resolveNum,
      preserveValueMacros,
      fixedCtx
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
    node.type === "linear_mul" ||
    node.type === "linear_div"
  ) {
    const rawLeft = simplifyAstWithAtomResolver(
      /** @type {Record<string, unknown>} */ (node.left),
      resolveAtom,
      resolveNum,
      preserveValueMacros,
      fixedCtx
    );
    const rawRight = simplifyAstWithAtomResolver(
      /** @type {Record<string, unknown>} */ (node.right),
      resolveAtom,
      resolveNum,
      preserveValueMacros,
      fixedCtx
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
      if (node.type === "linear_div") {
        if (rv !== 0) {
          const val = cleanComputedNumber(lv / rv);
          return { type: "number", value: val, raw: String(val) };
        }
        return { type: "linear_div", left, right };
      }
      const val =
        node.type === "linear_add" ? lv + rv : node.type === "linear_sub" ? lv - rv : lv * rv;
      return { type: "number", value: val, raw: String(val) };
    }
    if (node.type === "linear_div") {
      if (right.type === "number" && Number(right.value) === 1) return left;
      return { type: "linear_div", left, right };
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
      resolveNum,
      preserveValueMacros,
      fixedCtx
    );
    const rawRight = simplifyAstWithAtomResolver(
      /** @type {Record<string, unknown>} */ (node.right),
      resolveAtom,
      resolveNum,
      preserveValueMacros,
      fixedCtx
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
    resolveNum,
    preserveValueMacros,
    fixedCtx
  );
  const right = simplifyAstWithAtomResolver(
    /** @type {Record<string, unknown>} */ (node.right),
    resolveAtom,
    resolveNum,
    preserveValueMacros,
    fixedCtx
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
      return simplifyAstWithAtomResolver({ type: "not", child: left }, resolveAtom, resolveNum, preserveValueMacros, fixedCtx);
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
      return simplifyAstWithAtomResolver({ type: "not", child: right }, resolveAtom, resolveNum, preserveValueMacros, fixedCtx);
    }
    if (right.type === "const" && right.value === false) {
      return simplifyAstWithAtomResolver({ type: "not", child: left }, resolveAtom, resolveNum, preserveValueMacros, fixedCtx);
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
 * @param {Record<string, string | number | string[] | null>} effective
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
      node.type === "perm_transition" ||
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
 * @param {Record<string, string | number | string[] | null>} effective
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
    if (node.type === "perm_transition" && typeof node.auxVar === "string") {
      const key = `${node.auxVar}:true`;
      if (!atomMap.has(key)) {
        atomMap.set(key, { decisionId: node.auxVar, optionId: "true" });
      }
      return;
    }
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
    const edgeInfo = parsePermEdgeAuxVar(decisionId);
    if (edgeInfo) {
      const permFixed = effective[edgeInfo.decisionId];
      if (Array.isArray(permFixed)) {
        atomTruth.set(
          key,
          evalPermutationTransition(
            permFixed,
            edgeInfo.leftItemId,
            edgeInfo.rightItemId,
            edgeInfo.operator,
            edgeInfo.cyclic
          )
        );
        continue;
      }
      if (!isBaseSatisfiable) {
        atomTruth.set(key, null);
        continue;
      }
      const canBeTrue = solveSatAssignment(
        validMeta.decisions,
        [...baseClauses, [{ auxVar: decisionId, negated: false }]],
        effective
      ).satisfiable;
      if (!canBeTrue) {
        atomTruth.set(key, false);
        continue;
      }
      const canBeFalse = solveSatAssignment(
        validMeta.decisions,
        [...baseClauses, [{ auxVar: decisionId, negated: true }]],
        effective
      ).satisfiable;
      atomTruth.set(key, !canBeFalse ? true : null);
      continue;
    }

    const permInfo = parsePermRowId(decisionId);
    if (permInfo) {
      const permFixed = effective[permInfo.decisionId];
      if (Array.isArray(permFixed)) {
        const idx = permFixed.indexOf(permInfo.itemId);
        atomTruth.set(key, idx >= 0 && String(idx + 1) === optionId);
        continue;
      }
      if (!isBaseSatisfiable) {
        atomTruth.set(key, null);
        continue;
      }
      const canBeTrue = solveSatAssignment(
        validMeta.decisions,
        [...baseClauses, [{ decisionId, optionId, negated: false }]],
        effective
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
      continue;
    }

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
    (decId) => (typeof effective[decId] === "number" ? effective[decId] : null),
    true
  );
  return simplifyDomainChains(cofactored, validMeta, effective, baseClauses, isBaseSatisfiable);
}

/**
 * Checks whether a decision definition defines numeric `attrName` on its options, items, or decision attributes.
 * @param {Record<string, any> | undefined} decDef
 * @param {string} attrName
 * @returns {boolean}
 */
function decisionDefinesNumericAttribute(decDef, attrName) {
  if (!isPlainObject(decDef)) return false;
  if (isPlainObject(decDef.attributes) && typeof decDef.attributes[attrName] === "number") {
    return true;
  }
  if (isPlainObject(decDef.options)) {
    for (const opt of Object.values(decDef.options)) {
      if (isPlainObject(opt) && isPlainObject(opt.attributes) && typeof opt.attributes[attrName] === "number") {
        return true;
      }
    }
  }
  if (isPlainObject(decDef.items)) {
    for (const item of Object.values(decDef.items)) {
      if (isPlainObject(item) && isPlainObject(item.attributes) && typeof item.attributes[attrName] === "number") {
        return true;
      }
    }
  }
  return false;
}

/**
 * Builds `fixedCtx` helpers for `simplifyAstWithAtomResolver` from `fixedSelections` and optional `decisions`.
 * @param {Record<string, string | number | string[] | null>} fixedSelections
 * @param {Record<string, any>} [decisions]
 * @param {Set<string>} [keptMacroNames]
 * @returns {{ isDecisionFixed: (decId: string) => boolean, hasFixedAttrContributor: (attrName: string) => boolean, keptMacroNames?: Set<string> }}
 */
function buildFixedDecisionContext(fixedSelections, decisions, keptMacroNames) {
  return {
    isDecisionFixed: (decId) =>
      fixedSelections[decId] !== null && fixedSelections[decId] !== undefined,
    hasFixedAttrContributor: (attrName) => {
      if (!isPlainObject(decisions)) return false;
      for (const [decId, decDef] of Object.entries(decisions)) {
        if (
          fixedSelections[decId] !== null &&
          fixedSelections[decId] !== undefined &&
          decisionDefinesNumericAttribute(/** @type {Record<string, any>} */ (decDef), attrName)
        ) {
          return true;
        }
      }
      return false;
    },
    ...(keptMacroNames ? { keptMacroNames } : {}),
  };
}

/**
 * Cofactors a boolean/value AST against fixed materialized selections and applies algebraic reductions.
 * @param {Record<string, unknown>} node
 * @param {Record<string, string | number | string[] | null>} fixedSelections
 * @param {Record<string, any>} [decisions]
 * @param {Set<string>} [keptMacroNames]
 * @returns {Record<string, unknown>}
 */
function cofactorBooleanAst(node, fixedSelections, decisions, keptMacroNames) {
  const fixedCtx = buildFixedDecisionContext(fixedSelections, decisions, keptMacroNames);
  return simplifyAstWithAtomResolver(
    node,
    (decId, optId) => {
      const edgeInfo = parsePermEdgeAuxVar(decId);
      if (edgeInfo) {
        const permFixed = fixedSelections[edgeInfo.decisionId];
        if (!Array.isArray(permFixed)) {
          return null;
        }
        return evalPermutationTransition(
          permFixed,
          edgeInfo.leftItemId,
          edgeInfo.rightItemId,
          edgeInfo.operator,
          edgeInfo.cyclic
        );
      }
      const permInfo = parsePermRowId(decId);
      if (permInfo) {
        const permFixed = fixedSelections[permInfo.decisionId];
        if (!Array.isArray(permFixed)) {
          return null;
        }
        const idx = permFixed.indexOf(permInfo.itemId);
        return idx >= 0 ? String(idx + 1) === optId : null;
      }
      const fixed = fixedSelections[decId];
      return fixed !== null && fixed !== undefined ? String(fixed) === optId : null;
    },
    (decId) => (typeof fixedSelections[decId] === "number" ? fixedSelections[decId] : null),
    false,
    fixedCtx
  );
}

/**
 * Serializes a simplified boolean AST back into canonical `<When expr="...">` expression syntax.
 * @param {Record<string, unknown>} node
 * @returns {string}
 */
function serializeBooleanAst(node) {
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
   * Computes exact serialized token precedence matching `parseConstraintExpr` (`sat-solver.mjs`),
   * where bare identifiers/numbers/attributes are primary (`9`) while `a == opt` (`atom`) and `a != opt`
   * (`not(atom)`) are comparison expressions (`5`, lower than `+`, `-`, `*`, `/`, unary `-`, `!`).
   * @param {Record<string, unknown>} n
   * @returns {number}
   */
  function getSerializedPrecedence(n) {
    if (
      n.type === "number" ||
      n.type === "num_var" ||
      isPlainObject(n.valueMeta) ||
      isPlainObject(n.attrMeta) ||
      isAtomicOrderLinear(n)
    ) {
      return EXPR_PRECEDENCE.number;
    }
    if (isPlainObject(n.orderMeta)) {
      return EXPR_PRECEDENCE.pb;
    }
    if (n.type === "atom" || n.type === "perm_transition" || n.type === "pb") {
      return EXPR_PRECEDENCE.pb;
    }
    if (
      n.type === "not" &&
      isPlainObject(n.child) &&
      n.child.type === "atom" &&
      !isPlainObject(n.child.valueMeta)
    ) {
      return EXPR_PRECEDENCE.pb;
    }
    return EXPR_PRECEDENCE[String(n.type)] ?? 0;
  }

  if (isPlainObject(node.valueMeta) && typeof node.valueMeta.name === "string") {
    return node.valueMeta.name;
  }
  if (isPlainObject(node.orderMeta)) {
    const decId = String(node.orderMeta.decisionId);
    if (node.orderMeta.kind === "precedence" || node.orderMeta.kind === "transition") {
      return `${decId}.${String(node.orderMeta.leftItemId)} ${String(node.orderMeta.operator)} ${decId}.${String(node.orderMeta.rightItemId)}`;
    }
    if (node.orderMeta.kind === "item_pos") {
      return `${decId}.${String(node.orderMeta.itemId)}.pos`;
    }
    if (node.orderMeta.kind === "item_attr") {
      return `${decId}.${String(node.orderMeta.itemId)}.${String(node.orderMeta.attribute)}`;
    }
  }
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
    if (child.type === "atom" && !isPlainObject(child.valueMeta)) {
      return `${String(child.decisionId)} != ${String(child.optionId)}`;
    }
    const childPrec = getSerializedPrecedence(child);
    const inner = serializeBooleanAst(child);
    return childPrec < EXPR_PRECEDENCE.not ? `!(${inner})` : `!${inner}`;
  }
  if (node.type === "linear_neg") {
    const child = /** @type {Record<string, unknown>} */ (node.child);
    const childPrec = getSerializedPrecedence(child);
    const inner = serializeBooleanAst(child);
    return childPrec < EXPR_PRECEDENCE.linear_neg ? `-(${inner})` : `-${inner}`;
  }
  if (node.type === "linear_mul") {
    const left = /** @type {Record<string, unknown>} */ (node.left);
    const right = /** @type {Record<string, unknown>} */ (node.right);
    const lPrec = getSerializedPrecedence(left);
    const rPrec = getSerializedPrecedence(right);
    const lStr =
      lPrec < EXPR_PRECEDENCE.linear_mul ? `(${serializeBooleanAst(left)})` : serializeBooleanAst(left);
    const rStr =
      rPrec < EXPR_PRECEDENCE.linear_mul ? `(${serializeBooleanAst(right)})` : serializeBooleanAst(right);
    return `${lStr} * ${rStr}`;
  }
  if (node.type === "linear_div") {
    const left = /** @type {Record<string, unknown>} */ (node.left);
    const right = /** @type {Record<string, unknown>} */ (node.right);
    const lPrec = getSerializedPrecedence(left);
    const rPrec = getSerializedPrecedence(right);
    const lStr =
      lPrec < EXPR_PRECEDENCE.linear_div ? `(${serializeBooleanAst(left)})` : serializeBooleanAst(left);
    const rStr =
      rPrec <= EXPR_PRECEDENCE.linear_div ? `(${serializeBooleanAst(right)})` : serializeBooleanAst(right);
    return `${lStr} / ${rStr}`;
  }
  if (node.type === "linear_add" || node.type === "linear_sub") {
    const sym = node.type === "linear_add" ? "+" : "-";
    const left = /** @type {Record<string, unknown>} */ (node.left);
    const right = /** @type {Record<string, unknown>} */ (node.right);
    const opPrec = EXPR_PRECEDENCE[node.type];
    const lPrec = getSerializedPrecedence(left);
    const rPrec = getSerializedPrecedence(right);
    const needLParens = lPrec < opPrec;
    const needRParens = node.type === "linear_sub" ? rPrec <= opPrec : rPrec < opPrec;
    const lStr = needLParens ? `(${serializeBooleanAst(left)})` : serializeBooleanAst(left);
    const rStr = needRParens ? `(${serializeBooleanAst(right)})` : serializeBooleanAst(right);
    return `${lStr} ${sym} ${rStr}`;
  }
  if (node.type === "pb") {
    const left = /** @type {Record<string, unknown>} */ (node.left);
    const right = /** @type {Record<string, unknown>} */ (node.right);
    const lPrec = getSerializedPrecedence(left);
    const rPrec = getSerializedPrecedence(right);
    const lStr = lPrec <= EXPR_PRECEDENCE.pb ? `(${serializeBooleanAst(left)})` : serializeBooleanAst(left);
    const rStr = rPrec <= EXPR_PRECEDENCE.pb ? `(${serializeBooleanAst(right)})` : serializeBooleanAst(right);
    return `${lStr} ${String(node.operator)} ${rStr}`;
  }

  /** @type {Record<string, string>} */
  const symbols = { and: "&&", or: "||", implies: "=>", iff: "<=>" };
  const op = String(node.type);
  const sym = symbols[op];
  const opPrec = EXPR_PRECEDENCE[op];
  const left = /** @type {Record<string, unknown>} */ (node.left);
  const right = /** @type {Record<string, unknown>} */ (node.right);
  const leftPrec = getSerializedPrecedence(left);
  const rightPrec = getSerializedPrecedence(right);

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
 * @param {Record<string, string | number | boolean | string[] | null>} fixedSelections
 * @returns {WhenSimplificationResult}
 */
export function simplifyWhenExpression(expr, metadata, fixedSelections) {
  const validMeta = assertDecisionsMetadata(metadata, "simplifyWhenExpression");
  const ast = parseConstraintExpr(expr, validMeta.decisions, validMeta.values);
  if (!isPlainObject(fixedSelections)) {
    throw new TypeError("CRITICAL: simplifyWhenExpression requires a fixedSelections plain object.");
  }
  const normalizedFixed = normalizeSelectionMap(validMeta, fixedSelections, "simplifyWhenExpression");
  const fixedCtx = buildFixedDecisionContext(normalizedFixed, validMeta.decisions);
  const referenced = collectExpressionDecisionIds(ast);
  const touched =
    referenced.some((id) => normalizedFixed[id] !== null && normalizedFixed[id] !== undefined) ||
    hasAnyResolvedAtom(ast, () => null, () => null, fixedCtx);

  const simplified = cofactorBooleanAst(ast, normalizedFixed, validMeta.decisions);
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
 * Exact Held-Karp bitmask DP (`O(N^2 2^N)` for `N <= 10`) computing `[min, max]` bounds and witness
 * permutations over slot weights `slotWeights[item][slot]` and directed transition weights `edgeWeights[a][b]`.
 * When `wrapCyclic` is `true`, fixes slot 0 across viable starting items so wrap-around edge `(N -> 1)` is exact.
 * @param {string[]} itemIds
 * @param {Int32Array} slotAllowedMask
 * @param {Float64Array[]} slotWeights
 * @param {Float64Array[]} edgeWeights
 * @param {boolean} wrapCyclic
 * @returns {{ min: number, max: number, minPerm: string[], maxPerm: string[] } | null}
 */
function solveHeldKarpPermBounds(itemIds, slotAllowedMask, slotWeights, edgeWeights, wrapCyclic) {
  const count = itemIds.length;
  const stateCount = 1 << count;
  const fullMask = stateCount - 1;

  /** @type {number[][]} */
  const masksByPopcount = Array.from({ length: count + 1 }, () => []);
  for (let m = 1; m < stateCount; m += 1) {
    let pop = 0;
    let tmp = m;
    while (tmp !== 0) {
      tmp &= tmp - 1;
      pop += 1;
    }
    masksByPopcount[pop].push(m);
  }

  /**
   * @param {Int8Array} parent
   * @param {number} lastItem
   * @returns {string[]}
   */
  function reconstructPerm(parent, lastItem) {
    /** @type {string[]} */
    const perm = new Array(count);
    let curMask = fullMask;
    let curItem = lastItem;
    for (let slot = count - 1; slot >= 0; slot -= 1) {
      perm[slot] = itemIds[curItem];
      const prevItem = parent[curMask * count + curItem];
      curMask ^= 1 << curItem;
      curItem = prevItem;
    }
    return perm;
  }

  /**
   * @param {number} fixedStartIdx `-1` for linear / non-wrapping pass, or `0..count-1` for cyclic start anchor
   * @returns {{ min: number, max: number, minPerm: string[], maxPerm: string[] } | null}
   */
  function runPass(fixedStartIdx) {
    if (fixedStartIdx >= 0 && (slotAllowedMask[0] & (1 << fixedStartIdx)) === 0) {
      return null;
    }
    const dpMin = new Float64Array(stateCount * count).fill(Infinity);
    const dpMax = new Float64Array(stateCount * count).fill(-Infinity);
    const parentMin = new Int8Array(stateCount * count).fill(-1);
    const parentMax = new Int8Array(stateCount * count).fill(-1);

    if (fixedStartIdx >= 0) {
      const m0 = 1 << fixedStartIdx;
      const st0 = m0 * count + fixedStartIdx;
      dpMin[st0] = slotWeights[fixedStartIdx][0];
      dpMax[st0] = slotWeights[fixedStartIdx][0];
    } else {
      for (let s = 0; s < count; s += 1) {
        if ((slotAllowedMask[0] & (1 << s)) !== 0) {
          const m0 = 1 << s;
          const st0 = m0 * count + s;
          dpMin[st0] = slotWeights[s][0];
          dpMax[st0] = slotWeights[s][0];
        }
      }
    }

    const startBit = fixedStartIdx >= 0 ? 1 << fixedStartIdx : 0;
    for (let slot = 1; slot < count; slot += 1) {
      const allowedAtSlot = slotAllowedMask[slot];
      if (allowedAtSlot === 0) {
        return null;
      }
      const masks = masksByPopcount[slot];
      for (let mIdx = 0; mIdx < masks.length; mIdx += 1) {
        const mask = masks[mIdx];
        if (startBit !== 0 && (mask & startBit) === 0) continue;
        const availBase = allowedAtSlot & ~mask;
        if (availBase === 0) continue;

        let prevBits = mask;
        while (prevBits !== 0) {
          const prevLsb = prevBits & -prevBits;
          prevBits ^= prevLsb;
          const prevIdx = 31 - Math.clz32(prevLsb);
          const curState = mask * count + prevIdx;
          const cMin = dpMin[curState];
          const cMax = dpMax[curState];
          if (cMin === Infinity && cMax === -Infinity) continue;

          let avail = availBase;
          while (avail !== 0) {
            const nextLsb = avail & -avail;
            avail ^= nextLsb;
            const nextIdx = 31 - Math.clz32(nextLsb);
            const nextMask = mask | nextLsb;
            const nextState = nextMask * count + nextIdx;
            const stepW = slotWeights[nextIdx][slot] + edgeWeights[prevIdx][nextIdx];
            if (cMin !== Infinity && cMin + stepW < dpMin[nextState]) {
              dpMin[nextState] = cMin + stepW;
              parentMin[nextState] = prevIdx;
            }
            if (cMax !== -Infinity && cMax + stepW > dpMax[nextState]) {
              dpMax[nextState] = cMax + stepW;
              parentMax[nextState] = prevIdx;
            }
          }
        }
      }
    }

    let bestMin = Infinity;
    let bestMax = -Infinity;
    let bestMinLast = -1;
    let bestMaxLast = -1;
    for (let lastIdx = 0; lastIdx < count; lastIdx += 1) {
      if (fixedStartIdx >= 0 && lastIdx === fixedStartIdx) continue;
      const endState = fullMask * count + lastIdx;
      const wrapW = fixedStartIdx >= 0 ? edgeWeights[lastIdx][fixedStartIdx] : 0;
      if (dpMin[endState] !== Infinity && dpMin[endState] + wrapW < bestMin) {
        bestMin = dpMin[endState] + wrapW;
        bestMinLast = lastIdx;
      }
      if (dpMax[endState] !== -Infinity && dpMax[endState] + wrapW > bestMax) {
        bestMax = dpMax[endState] + wrapW;
        bestMaxLast = lastIdx;
      }
    }

    if (bestMinLast < 0 || bestMaxLast < 0) {
      return null;
    }
    return {
      min: bestMin,
      max: bestMax,
      minPerm: reconstructPerm(parentMin, bestMinLast),
      maxPerm: reconstructPerm(parentMax, bestMaxLast),
    };
  }

  if (!wrapCyclic) {
    return runPass(-1);
  }

  let globalMin = Infinity;
  let globalMax = -Infinity;
  /** @type {string[] | null} */
  let globalMinPerm = null;
  /** @type {string[] | null} */
  let globalMaxPerm = null;
  for (let s = 0; s < count; s += 1) {
    const res = runPass(s);
    if (!res) continue;
    if (res.min < globalMin) {
      globalMin = res.min;
      globalMinPerm = res.minPerm;
    }
    if (res.max > globalMax) {
      globalMax = res.max;
      globalMaxPerm = res.maxPerm;
    }
  }
  if (!globalMinPerm || !globalMaxPerm) {
    return null;
  }
  return {
    min: globalMin,
    max: globalMax,
    minPerm: globalMinPerm,
    maxPerm: globalMaxPerm,
  };
}

/**
 * Evaluates a normalized linear `{ constant, terms }` expression into `{ min, max }`
 * given `validMeta`, `effective` selections, and optional `satResolved` bounds.
 * @param {{ constant: number, terms: Array<{ coeff: number, expr: Record<string, unknown> }> }} linear
 * @param {ValidatedMdoMetadata} validMeta
 * @param {Record<string, string | number | string[] | null>} effective
 * @param {ReturnType<typeof resolveMdoSatState> | null} satResolved
 * @returns {{ min: number, max: number }}
 */
function evaluateLinearBounds(linear, validMeta, effective, satResolved) {
  /** @type {Map<string, Array<{ coeff: number, expr: Record<string, unknown> }>>} */
  const singleDecTerms = new Map();
  /** @type {Array<{ coeff: number, expr: Record<string, unknown> }>} */
  const multiDecTerms = [];
  /** @type {Array<{ coeff: number, expr: Record<string, unknown> }>} */
  const allPendingTerms = [];

  let baseConst = linear.constant;

  // Cofactor fixed selections out of Boolean-indicator products first so single-open-decision terms
  // (e.g. `275 * travel_by_air * (city_order.rome adjacent city_order.florence)` once `travel_by_air` is chosen)
  // fold directly into `singleDecTerms` and Held-Karp DP.
  for (const term of linear.terms) {
    if (term.coeff === 0) continue;
    if (term.expr.type === "num_var") {
      const decId = String(term.expr.decisionId);
      const fixedNum = effective[decId];
      if (typeof fixedNum === "number") {
        baseConst += term.coeff * fixedNum;
        continue;
      }
      let list = singleDecTerms.get(decId);
      if (!list) {
        list = [];
        singleDecTerms.set(decId, list);
      }
      list.push(term);
      allPendingTerms.push(term);
      continue;
    }

    const simp = cofactorBooleanAst(term.expr, effective);
    if (simp.type === "const") {
      if (simp.value === true) {
        baseConst += term.coeff;
      }
      continue;
    }

    const cofactoredTerm = { coeff: term.coeff, expr: simp };
    allPendingTerms.push(cofactoredTerm);
    const decIds = collectConstraintDecisionIds(simp);
    if (decIds.length === 1) {
      const decId = decIds[0];
      let list = singleDecTerms.get(decId);
      if (!list) {
        list = [];
        singleDecTerms.set(decId, list);
      }
      list.push(cofactoredTerm);
    } else {
      multiDecTerms.push(cofactoredTerm);
    }
  }

  /**
   * Evaluates a list of linear terms at a candidate selection map.
   * @param {Array<{ coeff: number, expr: Record<string, unknown> }>} terms
   * @param {Record<string, string | number | string[] | null>} candidateSel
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

  /** @type {Array<unknown> | null} */
  let cachedBaseConstraints = null;
  const getBaseConstraints = () => {
    if (!cachedBaseConstraints) {
      const { domainClauses, constraintRules, pbRules } = compileMdoClauses(validMeta);
      cachedBaseConstraints = [
        ...domainClauses,
        ...constraintRules.map((r) => r.literals),
        ...pbRules,
      ];
    }
    return cachedBaseConstraints;
  };

  /**
   * Tightens `[loFloat, hiFloat]` for `terms` over `Phi /\ effective` via witness-guided PB binary search.
   * @param {Array<{ coeff: number, expr: Record<string, unknown> }>} terms
   * @param {number} loFloat
   * @param {number} hiFloat
   * @param {boolean} needMin
   * @param {boolean} needMax
   * @returns {{ min: number, max: number }}
   */
  function tightenViaPbBinarySearch(terms, loFloat, hiFloat, needMin, needMax) {
    if ((!needMin && !needMax) || hiFloat - loFloat <= 1e-11 || terms.length === 0) {
      return { min: loFloat, max: hiFloat };
    }
    if (satResolved && !satResolved.isSatisfiable) {
      return { min: loFloat, max: hiFloat };
    }

    let scale = 1;
    for (let d = 0; d <= 6; d += 1) {
      const candScale = 10 ** d;
      let allInt = true;
      for (const t of terms) {
        const scaledCoeff = t.coeff * candScale;
        if (Math.abs(scaledCoeff - Math.round(scaledCoeff)) > 1e-7) {
          allInt = false;
          break;
        }
        if (t.expr.type === "num_var" && isPlainObject(t.expr.domain)) {
          const stepOrMin =
            typeof t.expr.domain.step === "number" ? t.expr.domain.step : Number(t.expr.domain.min);
          if (Math.abs(scaledCoeff * stepOrMin - Math.round(scaledCoeff * stepOrMin)) > 1e-7) {
            allInt = false;
            break;
          }
        }
      }
      scale = candScale;
      if (allInt) break;
    }

    const loInt = Math.round(loFloat * scale);
    const hiInt = Math.round(hiFloat * scale);
    if (!Number.isSafeInteger(loInt) || !Number.isSafeInteger(hiInt)) {
      return { min: loFloat, max: hiFloat };
    }

    const baseConstraints = getBaseConstraints();
    /** @type {Record<string, string | number | string[]> | null} */
    let witness =
      satResolved && satResolved.isSatisfiable && satResolved.validCompletion
        ? satResolved.validCompletion
        : null;
    if (!witness) {
      const initProbe = solveSatAssignment(validMeta.decisions, baseConstraints, effective);
      if (!initProbe.satisfiable || !initProbe.assignment) {
        return { min: loFloat, max: hiFloat };
      }
      witness = initProbe.assignment;
    }

    /** @type {Array<{ intCoeff: number, expr: Record<string, unknown> }>} */
    const intTermEntries = [];
    /** @type {Array<Record<string, unknown>>} */
    const sumNodes = [];
    for (const t of terms) {
      const iw = Math.round(t.coeff * scale);
      if (iw === 0) continue;
      intTermEntries.push({ intCoeff: iw, expr: t.expr });
      sumNodes.push({
        type: "linear_mul",
        left: { type: "number", value: iw },
        right: t.expr,
      });
    }
    if (sumNodes.length === 0) {
      return { min: 0, max: 0 };
    }
    const intTermsAst = sumNodes.reduce((acc, cur) => ({ type: "linear_add", left: acc, right: cur }));

    const evalIntAt = (/** @type {Record<string, string | number | string[] | null>} */ assign) => {
      let total = 0;
      for (const entry of intTermEntries) {
        if (entry.expr.type === "num_var") {
          const v = assign[String(entry.expr.decisionId)];
          if (typeof v === "number") {
            total += Math.round(entry.intCoeff * v);
          }
        } else if (evaluateFormulaKleene(entry.expr, assign) === true) {
          total += entry.intCoeff;
        }
      }
      return total;
    };

    const witnessVal = Math.max(loInt, Math.min(hiInt, evalIntAt(witness)));
    let refinedMin = loFloat;
    let refinedMax = hiFloat;

    if (needMin) {
      let lo = loInt;
      let hi = witnessVal;
      while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2);
        const ub = compileAstConstraints(
          { type: "pb", operator: "<=", left: intTermsAst, right: { type: "number", value: mid } },
          "__val_lin_ub",
          validMeta.decisions
        );
        const probe = solveSatAssignment(validMeta.decisions, [...baseConstraints, ub], effective);
        if (probe.satisfiable && probe.assignment) {
          hi = Math.min(mid, evalIntAt(probe.assignment));
        } else {
          lo = mid + 1;
        }
      }
      refinedMin = hi / scale;
    }

    if (needMax) {
      let lo = witnessVal;
      let hi = hiInt;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        const lb = compileAstConstraints(
          { type: "pb", operator: ">=", left: intTermsAst, right: { type: "number", value: mid } },
          "__val_lin_lb",
          validMeta.decisions
        );
        const probe = solveSatAssignment(validMeta.decisions, [...baseConstraints, lb], effective);
        if (probe.satisfiable && probe.assignment) {
          lo = Math.max(mid, evalIntAt(probe.assignment));
        } else {
          hi = mid - 1;
        }
      }
      refinedMax = lo / scale;
    }

    return { min: refinedMin, max: refinedMax };
  }

  let pendingMin = 0;
  let pendingMax = 0;

  for (const [decId, terms] of singleDecTerms.entries()) {
    const decDef = validMeta.decisions[decId];
    const selectedOpt = effective[decId];
    if (selectedOpt !== null && selectedOpt !== undefined) {
      const fixedContrib = sumAssignedTerms(terms, effective);
      baseConst += fixedContrib;
      continue;
    }

    if (isPermutationDecision(decDef)) {
      const items = isPlainObject(decDef.items) ? decDef.items : {};
      const itemIds = Object.keys(items);
      const count = itemIds.length;
      const cyclic = isCyclicPermutation(decDef);
      const permBounds = satResolved?.permutationBounds?.[decId];

      const slotWeights = Array.from({ length: count }, () => new Float64Array(count));
      const edgeWeights = Array.from({ length: count }, () => new Float64Array(count));
      let permConstOffset = 0;
      let hasEdgeWeights = false;
      let extraMin = 0;
      let extraMax = 0;
      let hasExtraTerms = false;

      for (const t of terms) {
        const isNegated = t.expr.type === "not" && isPlainObject(t.expr.child);
        const inner = isNegated ? /** @type {Record<string, unknown>} */ (t.expr.child) : t.expr;
        const effCoeff = isNegated ? -t.coeff : t.coeff;
        const negConst = isNegated ? t.coeff : 0;

        if (
          inner.type === "atom" &&
          typeof inner.decisionId === "string" &&
          typeof inner.optionId === "string"
        ) {
          const pInfo = parsePermRowId(inner.decisionId);
          if (pInfo && pInfo.decisionId === decId) {
            const iIdx = itemIds.indexOf(pInfo.itemId);
            const pIdx = Number(inner.optionId) - 1;
            if (iIdx >= 0 && pIdx >= 0 && pIdx < count) {
              permConstOffset += negConst;
              slotWeights[iIdx][pIdx] += effCoeff;
              continue;
            }
          }
        } else if (inner.type === "perm_transition" && inner.decisionId === decId) {
          const iA = itemIds.indexOf(String(inner.leftItemId));
          const iB = itemIds.indexOf(String(inner.rightItemId));
          if (iA >= 0 && iB >= 0 && iA !== iB) {
            permConstOffset += negConst;
            if (inner.operator === "next") {
              edgeWeights[iA][iB] += effCoeff;
              hasEdgeWeights = true;
            } else if (count === 2 && Boolean(inner.cyclic)) {
              // N = 2 cyclic: `a adjacent b` is Boolean `true` (1) for both orderings without double-counting
              permConstOffset += effCoeff;
            } else {
              edgeWeights[iA][iB] += effCoeff;
              edgeWeights[iB][iA] += effCoeff;
              hasEdgeWeights = true;
            }
            continue;
          }
        }

        hasExtraTerms = true;
        extraMin += Math.min(0, t.coeff);
        extraMax += Math.max(0, t.coeff);
      }

      const slotAllowedMask = new Int32Array(count);
      for (let i = 0; i < count; i += 1) {
        const vp = permBounds?.viablePositions?.[itemIds[i]];
        if (Array.isArray(vp) && vp.length > 0) {
          for (const p of vp) {
            if (p >= 1 && p <= count) {
              slotAllowedMask[p - 1] |= 1 << i;
            }
          }
        } else {
          for (let p = 0; p < count; p += 1) {
            slotAllowedMask[p] |= 1 << i;
          }
        }
      }

      const hk = solveHeldKarpPermBounds(
        itemIds,
        slotAllowedMask,
        slotWeights,
        edgeWeights,
        cyclic && hasEdgeWeights
      );

      if (hk) {
        let decMin = permConstOffset + hk.min + extraMin;
        let decMax = permConstOffset + hk.max + extraMax;

        if (decMax - decMin > 1e-11) {
          if (hasExtraTerms) {
            const tightened = tightenViaPbBinarySearch(terms, decMin, decMax, true, true);
            decMin = tightened.min;
            decMax = tightened.max;
          } else if (satResolved && satResolved.isSatisfiable) {
            const baseConstraints = getBaseConstraints();
            const minOk = solveSatAssignment(validMeta.decisions, baseConstraints, {
              ...effective,
              [decId]: hk.minPerm,
            }).satisfiable;
            const maxOk = solveSatAssignment(validMeta.decisions, baseConstraints, {
              ...effective,
              [decId]: hk.maxPerm,
            }).satisfiable;
            if (!minOk || !maxOk) {
              const tightened = tightenViaPbBinarySearch(terms, decMin, decMax, !minOk, !maxOk);
              decMin = tightened.min;
              decMax = tightened.max;
            }
          }
        }

        pendingMin += decMin;
        pendingMax += decMax;
      }
      continue;
    }

    if (isNumericDecision(decDef)) {
      const dom = getNumericDomainInfo(decDef);
      const b = satResolved?.numericBounds?.[decId];
      if (terms.every((t) => t.expr.type === "num_var")) {
        const netSlope = terms.reduce((s, t) => s + t.coeff, 0);
        const lo = b ? b.min : dom.min;
        const hi = b ? b.max : dom.max;
        pendingMin += Math.min(netSlope * lo, netSlope * hi);
        pendingMax += Math.max(netSlope * lo, netSlope * hi);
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
      if (Number.isFinite(decMin)) pendingMin += decMin;
      if (Number.isFinite(decMax)) pendingMax += decMax;
      continue;
    }

    const disabled = satResolved?.isSatisfiable ? satResolved.disabledOptions?.[decId] : null;
    const allOptions = Object.keys(decDef.options || {});
    const viableOptions = disabled ? allOptions.filter((o) => !disabled[o]) : allOptions;
    const optionIds = viableOptions.length > 0 ? viableOptions : allOptions;
    let decMin = Infinity;
    let decMax = -Infinity;
    for (const optId of optionIds) {
      const candidateSelections = { ...effective, [decId]: optId };
      const optSum = sumAssignedTerms(terms, candidateSelections);
      if (optSum < decMin) decMin = optSum;
      if (optSum > decMax) decMax = optSum;
    }
    if (Number.isFinite(decMin)) {
      pendingMin += decMin;
    }
    if (Number.isFinite(decMax)) {
      pendingMax += decMax;
    }
  }

  for (const term of multiDecTerms) {
    const val = evaluateFormulaKleene(term.expr, effective);
    if (val === true) {
      pendingMin += term.coeff;
      pendingMax += term.coeff;
    } else if (val === null) {
      pendingMin += Math.min(0, term.coeff);
      pendingMax += Math.max(0, term.coeff);
    }
  }

  // Per-decision bounds treat open decisions as independent; cross-decision global constraints
  // (e.g. `!(a == mid && b == mid)`, `sum(cost) <= 60`) can make those extremes jointly infeasible.
  const hasGlobalConstraints = Array.isArray(validMeta.constraints) && validMeta.constraints.length > 0;
  const needsJointTightening =
    multiDecTerms.length > 0 || (hasGlobalConstraints && singleDecTerms.size >= 2);
  if (needsJointTightening && pendingMax - pendingMin > 1e-11) {
    const tightenedAll = tightenViaPbBinarySearch(
      allPendingTerms,
      pendingMin,
      pendingMax,
      true,
      true
    );
    pendingMin = tightenedAll.min;
    pendingMax = tightenedAll.max;
  }

  return { min: baseConst + pendingMin, max: baseConst + pendingMax };
}

/**
 * Evaluates a value AST node at a complete selection map where all referenced decisions are assigned.
 * @param {Record<string, unknown>} node
 * @param {Record<string, string | number | string[] | null>} candidateSel
 * @param {string} expr
 * @returns {number}
 */
function evalValueAstAtSelection(node, candidateSel, expr) {
  if (node.type === "number") {
    return Number(node.value);
  }
  if (node.type === "num_var") {
    const v = candidateSel[String(node.decisionId)];
    if (typeof v !== "number" || !Number.isFinite(v)) {
      throw new Error(
        `CRITICAL: Numeric decision '${String(node.decisionId)}' is unassigned while evaluating '${expr}'.`
      );
    }
    return v;
  }
  if (node.type === "linear_neg") {
    return -evalValueAstAtSelection(/** @type {Record<string, unknown>} */ (node.child), candidateSel, expr);
  }
  if (node.type === "linear_add") {
    return (
      evalValueAstAtSelection(/** @type {Record<string, unknown>} */ (node.left), candidateSel, expr) +
      evalValueAstAtSelection(/** @type {Record<string, unknown>} */ (node.right), candidateSel, expr)
    );
  }
  if (node.type === "linear_sub") {
    return (
      evalValueAstAtSelection(/** @type {Record<string, unknown>} */ (node.left), candidateSel, expr) -
      evalValueAstAtSelection(/** @type {Record<string, unknown>} */ (node.right), candidateSel, expr)
    );
  }
  if (node.type === "linear_mul") {
    return (
      evalValueAstAtSelection(/** @type {Record<string, unknown>} */ (node.left), candidateSel, expr) *
      evalValueAstAtSelection(/** @type {Record<string, unknown>} */ (node.right), candidateSel, expr)
    );
  }
  if (node.type === "linear_div") {
    const denom = evalValueAstAtSelection(
      /** @type {Record<string, unknown>} */ (node.right),
      candidateSel,
      expr
    );
    if (denom === 0) {
      throw new Error(`CRITICAL: Division by zero in <Value> expression '${expr}'.`);
    }
    return (
      evalValueAstAtSelection(/** @type {Record<string, unknown>} */ (node.left), candidateSel, expr) /
      denom
    );
  }
  return evaluateFormulaKleene(node, candidateSel) === true ? 1 : 0;
}

/**
 * Collects candidate domain values for a decision when its domain size is at most `maxCount`.
 * Returns `null` if the domain exceeds `maxCount`.
 * @param {string} decId
 * @param {ValidatedMdoMetadata} validMeta
 * @param {Record<string, string | number | string[] | null>} effective
 * @param {ReturnType<typeof resolveMdoSatState> | null} satResolved
 * @param {number} maxCount
 * @returns {Array<string | number | string[]> | null}
 */
function getDecisionCandidateValues(decId, validMeta, effective, satResolved, maxCount) {
  const cur = effective[decId];
  if (cur !== null && cur !== undefined) {
    return [cur];
  }
  const decDef = validMeta.decisions[decId];
  if (!decDef) {
    return null;
  }
  if (isPermutationDecision(decDef)) {
    const items = isPlainObject(decDef.items) ? decDef.items : {};
    const itemIds = Object.keys(items);
    const n = itemIds.length;
    // Factorial guard: 6! = 720 <= 4096, 7! = 5040 > 4096
    let fact = 1;
    for (let k = 2; k <= n; k += 1) {
      fact *= k;
      if (fact > maxCount) return null;
    }
    const permBounds = satResolved?.permutationBounds?.[decId];
    /** @type {string[][]} */
    const perms = [];
    /** @type {string[]} */
    const acc = new Array(n);
    let usedMask = 0;
    /**
     * @param {number} posIdx
     */
    function genPerms(posIdx) {
      if (perms.length > maxCount) return;
      if (posIdx === n) {
        perms.push([...acc]);
        return;
      }
      const p1 = posIdx + 1;
      for (let i = 0; i < n; i += 1) {
        if ((usedMask & (1 << i)) !== 0) continue;
        const vp = permBounds?.viablePositions?.[itemIds[i]];
        if (Array.isArray(vp) && !vp.includes(p1)) continue;
        usedMask |= 1 << i;
        acc[posIdx] = itemIds[i];
        genPerms(posIdx + 1);
        usedMask ^= 1 << i;
      }
    }
    genPerms(0);
    return perms.length <= maxCount ? /** @type {any} */ (perms) : null;
  }
  if (isNumericDecision(decDef)) {
    const dom = getNumericDomainInfo(decDef);
    const b = satResolved?.numericBounds?.[decId];
    if (b && Array.isArray(b.viableValues)) {
      return b.viableValues.length <= maxCount ? b.viableValues : null;
    }
    const lo = b ? b.min : dom.min;
    const hi = b ? b.max : dom.max;
    if (dom.values) {
      const filtered = dom.values.filter((v) => v >= lo - 1e-11 && v <= hi + 1e-11);
      return filtered.length <= maxCount ? filtered : null;
    }
    if (dom.count > maxCount) {
      return null;
    }
    /** @type {number[]} */
    const vals = [];
    for (let i = 0; i < dom.count; i += 1) {
      const v = getNumericValueAtIndex(dom, i);
      if (v >= lo - 1e-11 && v <= hi + 1e-11) {
        vals.push(v);
      }
    }
    return vals;
  }
  const disabled = satResolved?.isSatisfiable ? satResolved.disabledOptions?.[decId] : null;
  const opts = Object.keys(decDef.options || {}).filter((o) => !disabled || !disabled[o]);
  return opts.length <= maxCount ? opts : null;
}

const MAX_NONLINEAR_ENUM_COMBINATIONS = 4096;

/**
 * Evaluates a non-linear `<Value>` AST (containing non-linear multiplication or division) into `{ min, max }`
 * using exact linear evaluation on linear subtrees, exact enumeration on small shared/zero-spanning
 * domains, and interval arithmetic on disjoint subtrees.
 * @param {Record<string, unknown>} rootNode
 * @param {ValidatedMdoMetadata} validMeta
 * @param {Record<string, string | number | string[] | null>} effective
 * @param {ReturnType<typeof resolveMdoSatState> | null} satResolved
 * @param {boolean} hasGlobalConstraints
 * @param {string} expr
 * @returns {{ min: number, max: number }}
 */
function evaluateNonLinearValueBounds(
  rootNode,
  validMeta,
  effective,
  satResolved,
  hasGlobalConstraints,
  expr
) {
  /** @type {Array<unknown> | null} */
  let baseConstraints = null;
  /** @returns {Array<unknown>} */
  const getBaseConstraints = () => {
    if (!baseConstraints) {
      const { domainClauses, constraintRules, pbRules } = compileMdoClauses(validMeta);
      baseConstraints = [...domainClauses, ...constraintRules.map((r) => r.literals), ...pbRules];
    }
    return baseConstraints;
  };

  /**
   * @param {Record<string, unknown>} n
   * @returns {string[]}
   */
  function getPendingIds(n) {
    return collectConstraintDecisionIds(n).filter(
      (id) => effective[id] === null || effective[id] === undefined
    );
  }

  /**
   * @param {Record<string, unknown>} n
   * @param {string[]} pendingIds
   * @returns {{ min: number, max: number } | null}
   */
  function enumerateNodeBounds(n, pendingIds) {
    /** @type {Array<{ id: string, values: Array<string | number | string[]> }>} */
    const dims = [];
    let total = 1;
    for (const id of pendingIds) {
      const vals = getDecisionCandidateValues(
        id,
        validMeta,
        effective,
        satResolved,
        MAX_NONLINEAR_ENUM_COMBINATIONS
      );
      if (!vals || vals.length === 0) {
        return null;
      }
      total *= vals.length;
      if (total > MAX_NONLINEAR_ENUM_COMBINATIONS) {
        return null;
      }
      dims.push({ id, values: vals });
    }

    let minVal = Infinity;
    let maxVal = -Infinity;
    /** @type {Record<string, string | number | string[] | null>} */
    const candidate = { ...effective };

    // Every fully enumerated combination must be jointly feasible under the global
    // constraints; per-decision candidate pruning alone admits cross-decision
    // combinations the constraints forbid (e.g. `!(x == 10 && y == 10)`).
    const checkFeasible = () => {
      if (!hasGlobalConstraints || pendingIds.length === 0) {
        return true;
      }
      return solveSatAssignment(validMeta.decisions, getBaseConstraints(), candidate).satisfiable;
    };

    /**
     * @param {number} idx
     */
    function walk(idx) {
      if (idx === dims.length) {
        try {
          const val = evalValueAstAtSelection(n, candidate, expr);
          if ((val < minVal || val > maxVal) && !checkFeasible()) {
            return;
          }
          if (val < minVal) minVal = val;
          if (val > maxVal) maxVal = val;
        } catch (err) {
          if (err instanceof Error && /Division by zero/.test(err.message) && !checkFeasible()) {
            return;
          }
          throw err;
        }
        return;
      }
      const { id, values } = dims[idx];
      for (const v of values) {
        candidate[id] = v;
        walk(idx + 1);
      }
      candidate[id] = null;
    }

    walk(0);
    if (!Number.isFinite(minVal) || !Number.isFinite(maxVal)) {
      return null;
    }
    return { min: minVal, max: maxVal };
  }

  /**
   * @param {Record<string, unknown>} n
   * @returns {{ min: number, max: number }}
   */
  function evalInterval(n) {
    if (!hasNonLinearValueAst(n)) {
      return evaluateLinearBounds(normalizeLinearAst(n), validMeta, effective, satResolved);
    }
    if (n.type === "linear_neg") {
      const c = evalInterval(/** @type {Record<string, unknown>} */ (n.child));
      return { min: -c.max, max: -c.min };
    }
    const leftNode = /** @type {Record<string, unknown>} */ (n.left);
    const rightNode = /** @type {Record<string, unknown>} */ (n.right);
    const lPending = getPendingIds(leftNode);
    const rPending = getPendingIds(rightNode);
    const rSet = new Set(rPending);
    // Enumerate exactly when operands share decisions, or when global constraints may
    // couple decisions across operands (interval arithmetic would treat them as independent).
    if (
      lPending.some((id) => rSet.has(id)) ||
      (hasGlobalConstraints && lPending.length > 0 && rPending.length > 0)
    ) {
      const exact = enumerateNodeBounds(n, getPendingIds(n));
      if (exact) {
        return exact;
      }
    }
    const l = evalInterval(leftNode);
    const r = evalInterval(rightNode);
    if (n.type === "linear_add") {
      return { min: l.min + r.min, max: l.max + r.max };
    }
    if (n.type === "linear_sub") {
      return { min: l.min - r.max, max: l.max - r.min };
    }
    if (n.type === "linear_mul") {
      const p = [l.min * r.min, l.min * r.max, l.max * r.min, l.max * r.max];
      return { min: Math.min(...p), max: Math.max(...p) };
    }
    if (n.type === "linear_div") {
      if (r.min <= 0 && r.max >= 0) {
        if (r.min === 0 && r.max === 0) {
          throw new Error(`CRITICAL: Division by zero in <Value> expression '${expr}'.`);
        }
        const exact = enumerateNodeBounds(n, getPendingIds(n));
        if (exact) {
          return exact;
        }
        throw new Error(
          `CRITICAL: Division by zero in <Value> expression '${expr}' (denominator range [${cleanComputedNumber(r.min)}, ${cleanComputedNumber(r.max)}] includes 0).`
        );
      }
      const q = [l.min / r.min, l.min / r.max, l.max / r.min, l.max / r.max];
      return { min: Math.min(...q), max: Math.max(...q) };
    }
    throw new Error(`CRITICAL: Unexpected AST node '${String(n.type)}' in <Value> expression '${expr}'.`);
  }

  return evalInterval(rootNode);
}

/**
 * Collects all decision IDs that contribute to a `<Value>` or named `values:` AST, including
 * decisions contributing to `sum(attr)` aggregates and `orderMeta` item attributes.
 * @param {Record<string, unknown>} rootNode
 * @param {Record<string, any>} decisions
 * @returns {string[]}
 */
export function collectValueContributorDecisionIds(rootNode, decisions) {
  /** @type {Set<string>} */
  const ids = new Set(collectExpressionDecisionIds(rootNode));
  /**
   * @param {unknown} n
   */
  function walk(n) {
    if (!isPlainObject(n)) return;
    if (isPlainObject(n.orderMeta) && typeof n.orderMeta.decisionId === "string") {
      if (Object.prototype.hasOwnProperty.call(decisions, n.orderMeta.decisionId)) {
        ids.add(n.orderMeta.decisionId);
      }
    }
    if (isPlainObject(n.attrMeta) && n.attrMeta.kind === "attr_sum") {
      const attrName = String(n.attrMeta.attribute);
      for (const [decId, decDef] of Object.entries(decisions)) {
        if (decisionDefinesNumericAttribute(/** @type {Record<string, any>} */ (decDef), attrName)) {
          ids.add(decId);
        }
      }
    }
    walk(n.child);
    walk(n.left);
    walk(n.right);
  }
  walk(rootNode);
  return Array.from(ids);
}

/**
 * Cofactors a frontmatter `values:` named expression macro against `fixedSelections` during partial materialization.
 * @param {string} expr
 * @param {ValidatedMdoMetadata} metadata
 * @param {Record<string, string | number | boolean | string[] | null>} fixedSelections
 * @param {string} [macroName]
 * @returns {{ result: "const_bool" | "expr", expression: string | null }}
 */
export function simplifyNamedValueExpression(expr, metadata, fixedSelections, macroName) {
  const validMeta = assertDecisionsMetadata(metadata, "simplifyNamedValueExpression");
  const ast = parseNamedValueExpr(expr, validMeta.decisions, validMeta.values, macroName);
  if (!isPlainObject(fixedSelections)) {
    throw new TypeError("CRITICAL: simplifyNamedValueExpression requires a fixedSelections plain object.");
  }
  const normalizedFixed = normalizeSelectionMap(validMeta, fixedSelections, "simplifyNamedValueExpression");
  const simplified = cofactorBooleanAst(ast, normalizedFixed, validMeta.decisions);
  if (simplified.type === "const") {
    return { result: "const_bool", expression: null };
  }
  return { result: "expr", expression: serializeBooleanAst(simplified) };
}

/**
 * Cofactors a `<Value>` arithmetic/attribute expression against `fixedSelections` during partial materialization:
 * - Returns `{ result: "resolved", expression: null }` when all contributing decisions are materialized (or fold to a constant).
 * - Returns `{ result: "unchanged", expression: expr }` when no contributing decision is materialized (or expression stays an intact surviving macro).
 * - Returns `{ result: "expr", expression: <serialized> }` when a proper subset of contributing decisions is materialized,
 *   folding materialized `<id>.<attr>`, numeric variables, `sum(attr)` contributors, and eliminated `const_bool` macros.
 * @param {string} expr
 * @param {ValidatedMdoMetadata} metadata
 * @param {Record<string, string | number | boolean | string[] | null>} fixedSelections
 * @returns {{ result: "resolved" | "unchanged" | "expr", expression: string | null }}
 */
export function simplifyValueExpression(expr, metadata, fixedSelections) {
  const validMeta = assertDecisionsMetadata(metadata, "simplifyValueExpression");
  if (!isPlainObject(fixedSelections)) {
    throw new TypeError("CRITICAL: simplifyValueExpression requires a fixedSelections plain object.");
  }
  const normalizedFixed = normalizeSelectionMap(validMeta, fixedSelections, "simplifyValueExpression");
  const { ast } = parseValueExpr(expr, validMeta.decisions, validMeta.values);
  const contributors = collectValueContributorDecisionIds(ast, validMeta.decisions);

  if (contributors.length === 0) {
    return { result: "resolved", expression: null };
  }
  const anyFixed = contributors.some(
    (id) => normalizedFixed[id] !== null && normalizedFixed[id] !== undefined
  );
  if (!anyFixed) {
    return { result: "unchanged", expression: expr.trim() };
  }
  const allFixed = contributors.every(
    (id) => normalizedFixed[id] !== null && normalizedFixed[id] !== undefined
  );
  if (allFixed) {
    return { result: "resolved", expression: null };
  }

  /** @type {Set<string>} */
  const keptMacroNames = new Set();
  if (isPlainObject(validMeta.values)) {
    for (const [valId, valExpr] of Object.entries(validMeta.values)) {
      const valAst = parseNamedValueExpr(valExpr, validMeta.decisions, validMeta.values, valId);
      const valContributors = collectValueContributorDecisionIds(valAst, validMeta.decisions);
      const touchesFixed = valContributors.some(
        (id) => normalizedFixed[id] !== null && normalizedFixed[id] !== undefined
      );
      if (!touchesFixed) {
        keptMacroNames.add(valId);
        continue;
      }
      const simpMacro = simplifyNamedValueExpression(valExpr, validMeta, normalizedFixed, valId);
      if (simpMacro.result === "expr" && typeof simpMacro.expression === "string") {
        keptMacroNames.add(valId);
      }
    }
  }

  const rawSimplified = cofactorBooleanAst(ast, normalizedFixed, validMeta.decisions, keptMacroNames);
  const simplified =
    rawSimplified.type === "const"
      ? { type: "number", value: rawSimplified.value ? 1 : 0, raw: rawSimplified.value ? "1" : "0" }
      : rawSimplified;

  if (simplified.type === "number" && !isPlainObject(simplified.valueMeta) && !isPlainObject(simplified.orderMeta)) {
    return { result: "resolved", expression: null };
  }

  const serialized = serializeBooleanAst(simplified);
  if (serialized === expr.trim()) {
    return { result: "unchanged", expression: serialized };
  }
  return { result: "expr", expression: serialized };
}

/**
 * Evaluates a `<Value>` arithmetic/attribute expression against `metadata` and current `selections`.
 * Returns an exact scalar when all participating decisions are resolved (or all remaining options
 * yield the same value), or a `[min, max]` range when participating decisions remain open.
 * @param {string} expr
 * @param {ValidatedMdoMetadata} metadata
 * @param {Record<string, string | number | boolean | string[] | null>} [selections]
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
  const { ast, linear } = parseValueExpr(expr, validMeta.decisions, validMeta.values);
  const referencedDecisions = collectExpressionDecisionIds(ast);
  const rawEffective = normalizeSelectionMap(validMeta, selections, "evaluateValueExpression");
  const hasGlobalConstraints = Array.isArray(validMeta.constraints) && validMeta.constraints.length > 0;
  let satResolved = null;
  if (hasGlobalConstraints) {
    if (selections === undefined) {
      satResolved = resolveMdoSatState(validMeta, {});
    } else {
      /** @type {Record<string, any>} */
      const mappedDecisions = {};
      for (const [id, dec] of Object.entries(validMeta.decisions)) {
        const sel = rawEffective[id];
        mappedDecisions[id] = {
          ...dec,
          selected: sel,
          status: sel === null ? "open" : dec.status === "open" ? "provisional" : dec.status,
        };
      }
      satResolved = resolveMdoSatState({ ...validMeta, decisions: mappedDecisions }, {});
    }
  }
  const effective =
    satResolved && satResolved.isSatisfiable ? satResolved.effectiveSelections : rawEffective;
  const pendingDecisions = referencedDecisions.filter(
    (id) => effective[id] === null || effective[id] === undefined
  );

  const { min: minVal, max: maxVal } = linear
    ? evaluateLinearBounds(linear, validMeta, effective, satResolved)
    : evaluateNonLinearValueBounds(ast, validMeta, effective, satResolved, hasGlobalConstraints, expr);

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
