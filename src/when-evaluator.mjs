// @ts-check
/**
 * SAT-backed 3-valued `<When expr="...">` evaluator, mutually exclusive/exhaustive
 * branch-group analyzer, and partial-materialization formula simplifier.
 */

import {
  parseConstraintExpr,
  formatConstraintExpr,
  astToCnfClauses,
  compileXspecClauses,
  solveSatAssignment,
} from "./sat-solver.mjs";

/**
 * @typedef {import("./ast-types.d.ts").ValidatedXspecMetadata} ValidatedXspecMetadata
 * @typedef {import("./ast-types.d.ts").WhenEvaluationResult} WhenEvaluationResult
 * @typedef {import("./ast-types.d.ts").WhenBranchGroupAnalysis} WhenBranchGroupAnalysis
 * @typedef {import("./ast-types.d.ts").WhenSimplificationResult} WhenSimplificationResult
 * @typedef {import("./ast-types.d.ts").SatLiteral} SatLiteral
 */

/** @type {Record<string, number>} */
const EXPR_PRECEDENCE = {
  iff: 1,
  implies: 2,
  or: 3,
  and: 4,
  not: 5,
  atom: 6,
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
 * @returns {value is ValidatedXspecMetadata}
 */
function isDecisionsMetadata(value) {
  return isPlainObject(value) && isPlainObject(value.decisions);
}

/**
 * Validates metadata and returns a normalized `decisions` map.
 * @param {unknown} metadata
 * @param {string} caller
 * @returns {ValidatedXspecMetadata}
 */
function assertDecisionsMetadata(metadata, caller) {
  if (!isDecisionsMetadata(metadata)) {
    throw new TypeError(`CRITICAL: ${caller} requires a valid metadata object with 'decisions'.`);
  }
  return metadata;
}

/**
 * Normalizes a partial selection map against `metadata.decisions`, failing fast on unknown options.
 * @param {ValidatedXspecMetadata} metadata
 * @param {Record<string, string | null> | undefined} selections
 * @param {string} caller
 * @returns {Record<string, string | null>}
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

  /** @type {Record<string, string | null>} */
  const effective = {};
  for (const [id, decSpec] of Object.entries(decisions)) {
    const raw =
      selections !== undefined
        ? Object.prototype.hasOwnProperty.call(selections, id)
          ? selections[id]
          : null
        : decSpec.selected ?? null;
    if (raw === null || raw === undefined) {
      effective[id] = null;
      continue;
    }
    if (typeof raw !== "string" || !Object.prototype.hasOwnProperty.call(decSpec.options, raw)) {
      throw new Error(
        `CRITICAL: ${caller} selections has invalid option '${String(raw)}' for decision '${id}'.`
      );
    }
    effective[id] = raw;
  }
  return effective;
}

/**
 * Collects deduplicated decision IDs referenced anywhere in a parsed boolean AST.
 * @param {Record<string, unknown>} ast
 * @returns {string[]}
 */
export function collectExpressionDecisionIds(ast) {
  if (!isPlainObject(ast)) {
    throw new TypeError("CRITICAL: collectExpressionDecisionIds requires a parsed AST object.");
  }
  /** @type {Set<string>} */
  const ids = new Set();

  /**
   * @param {Record<string, unknown>} node
   * @returns {void}
   */
  function visitNode(node) {
    if (node.type === "atom" && typeof node.decisionId === "string") {
      ids.add(node.decisionId);
      return;
    }
    if (node.type === "not" && isPlainObject(node.child)) {
      visitNode(node.child);
      return;
    }
    if (isPlainObject(node.left)) {
      visitNode(node.left);
    }
    if (isPlainObject(node.right)) {
      visitNode(node.right);
    }
  }

  visitNode(ast);
  return Array.from(ids);
}

/**
 * Evaluates a parsed boolean formula AST under strong Kleene 3-valued logic (`true | false | null`).
 * @param {Record<string, unknown>} ast
 * @param {Record<string, string | null>} selections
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
      if (typeof sel !== "string") {
        throw new TypeError(`CRITICAL: Selection for '${decId}' must be a string or null.`);
      }
      return sel === optId;
    }

    if (node.type === "not") {
      if (!isPlainObject(node.child)) {
        throw new TypeError("CRITICAL: Invalid 'not' node in evaluateFormulaKleene.");
      }
      const c = evalNode(node.child);
      return c === null ? null : !c;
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
 * @param {ValidatedXspecMetadata} metadata
 * @param {Record<string, string | null>} [selections]
 * @returns {WhenEvaluationResult}
 */
export function evaluateWhenExpression(expr, metadata, selections) {
  const validMeta = assertDecisionsMetadata(metadata, "evaluateWhenExpression");
  const ast = parseConstraintExpr(expr, validMeta.decisions);
  const readable = formatConstraintExpr(expr, validMeta.decisions);
  const referencedDecisions = collectExpressionDecisionIds(ast);
  const effective = normalizeSelectionMap(validMeta, selections, "evaluateWhenExpression");
  const pendingDecisions = referencedDecisions.filter((id) => effective[id] === null);

  const { domainClauses, constraintRules } = compileXspecClauses(validMeta);
  /** @type {SatLiteral[][]} */
  const baseClauses = [...domainClauses, ...constraintRules.map((r) => r.literals)];
  const baseSat = solveSatAssignment(validMeta.decisions, baseClauses, effective);

  if (!baseSat.satisfiable) {
    const k = evaluateFormulaKleene(ast, effective);
    const status = k === true ? "true" : k === false ? "false" : "unknown";
    /** @type {string | null} */
    let residualExpression = null;
    /** @type {string | null} */
    let residualReadable = null;
    if (status === "unknown") {
      const reduced = reduceContingentAst(ast, validMeta, effective, baseClauses, false);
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

  const posClauses = astToCnfClauses(ast);
  const negClauses = astToCnfClauses({ type: "not", child: ast });
  const canBeTrue = solveSatAssignment(
    validMeta.decisions,
    [...baseClauses, ...posClauses],
    effective
  ).satisfiable;
  const canBeFalse = solveSatAssignment(
    validMeta.decisions,
    [...baseClauses, ...negClauses],
    effective
  ).satisfiable;

  const status = canBeTrue && !canBeFalse ? "true" : !canBeTrue ? "false" : "unknown";
  /** @type {string | null} */
  let residualExpression = null;
  /** @type {string | null} */
  let residualReadable = null;
  if (status === "unknown") {
    const reduced = reduceContingentAst(ast, validMeta, effective, baseClauses, true);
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
 * @param {ValidatedXspecMetadata} metadata
 * @param {Record<string, string | null>} [selections]
 * @returns {WhenBranchGroupAnalysis}
 */
export function analyzeWhenBranchGroup(expressions, metadata, selections) {
  const validMeta = assertDecisionsMetadata(metadata, "analyzeWhenBranchGroup");
  if (!Array.isArray(expressions) || expressions.length === 0) {
    throw new TypeError("CRITICAL: analyzeWhenBranchGroup requires a non-empty array of expressions.");
  }

  const effective = normalizeSelectionMap(validMeta, selections, "analyzeWhenBranchGroup");
  const { domainClauses, constraintRules } = compileXspecClauses(validMeta);
  /** @type {SatLiteral[][]} */
  const baseClauses = [...domainClauses, ...constraintRules.map((r) => r.literals)];
  const baseSat = solveSatAssignment(validMeta.decisions, baseClauses, effective);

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
    const reduced = reduceContingentAst(ast, validMeta, effective, baseClauses, baseSat.satisfiable);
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

  const posCnfs = asts.map((ast) => astToCnfClauses(ast));
  const negCnfs = asts.map((ast) => astToCnfClauses({ type: "not", child: ast }));

  for (let i = 0; i < posCnfs.length; i += 1) {
    for (let j = i + 1; j < posCnfs.length; j += 1) {
      const pairSat = solveSatAssignment(
        validMeta.decisions,
        [...baseClauses, ...posCnfs[i], ...posCnfs[j]],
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

  const allNegatedClauses = negCnfs.flat();
  const canAllBeFalse = solveSatAssignment(
    validMeta.decisions,
    [...baseClauses, ...allNegatedClauses],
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
 * Cofactors a boolean AST via an atom truth resolver (`true | false | null`) and folds algebraic identities.
 * @param {Record<string, unknown>} node
 * @param {(decisionId: string, optionId: string) => boolean | null} resolveAtom
 * @returns {Record<string, unknown>}
 */
function simplifyAstWithAtomResolver(node, resolveAtom) {
  if (node.type === "const") {
    return node;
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
      resolveAtom
    );
    if (child.type === "const") {
      return { type: "const", value: !child.value };
    }
    if (child.type === "not") {
      return /** @type {Record<string, unknown>} */ (child.child);
    }
    return { type: "not", child };
  }

  const left = simplifyAstWithAtomResolver(
    /** @type {Record<string, unknown>} */ (node.left),
    resolveAtom
  );
  const right = simplifyAstWithAtomResolver(
    /** @type {Record<string, unknown>} */ (node.right),
    resolveAtom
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
      return simplifyAstWithAtomResolver({ type: "not", child: left }, resolveAtom);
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
      return simplifyAstWithAtomResolver({ type: "not", child: right }, resolveAtom);
    }
    if (right.type === "const" && right.value === false) {
      return simplifyAstWithAtomResolver({ type: "not", child: left }, resolveAtom);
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
 * @param {ValidatedXspecMetadata} validMeta
 * @param {Record<string, string | null>} effective
 * @param {SatLiteral[][]} baseClauses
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
    const allOpts = Object.keys(validMeta.decisions[decisionId].options);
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
    if (node.type === "const" || node.type === "atom") {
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
 * @param {ValidatedXspecMetadata} validMeta
 * @param {Record<string, string | null>} effective
 * @param {SatLiteral[][]} baseClauses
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
    if (node.type === "not" && isPlainObject(node.child)) {
      collectAtoms(node.child);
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
    if (typeof fixed === "string") {
      atomTruth.set(key, fixed === optionId);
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
    (decId, optId) => atomTruth.get(`${decId}:${optId}`) ?? null
  );
  return simplifyDomainChains(cofactored, validMeta, effective, baseClauses, isBaseSatisfiable);
}

/**
 * Cofactors a boolean AST against fixed materialized selections and applies algebraic boolean reductions.
 * @param {Record<string, unknown>} node
 * @param {Record<string, string | null>} fixedSelections
 * @returns {Record<string, unknown>}
 */
function cofactorBooleanAst(node, fixedSelections) {
  return simplifyAstWithAtomResolver(node, (decId, optId) => {
    const fixed = fixedSelections[decId];
    return typeof fixed === "string" ? fixed === optId : null;
  });
}

/**
 * Serializes a simplified boolean AST back into canonical `<When expr="...">` expression syntax.
 * @param {Record<string, unknown>} node
 * @returns {string}
 */
function serializeBooleanAst(node) {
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
 * @param {ValidatedXspecMetadata} metadata
 * @param {Record<string, string | null>} fixedSelections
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
  const touched = referenced.some((id) => typeof normalizedFixed[id] === "string");

  const simplified = cofactorBooleanAst(ast, normalizedFixed);
  if (simplified.type === "const") {
    return {
      result: simplified.value ? "true" : "false",
      expression: null,
    };
  }

  const serialized = serializeBooleanAst(simplified);
  const { domainClauses } = compileXspecClauses({
    decisions: validMeta.decisions,
    constraints: [],
  });
  const canBeTrue = solveSatAssignment(
    validMeta.decisions,
    [...domainClauses, ...astToCnfClauses(simplified)],
    normalizedFixed
  ).satisfiable;
  if (!canBeTrue) {
    return { result: "false", expression: null };
  }
  const canBeFalse = solveSatAssignment(
    validMeta.decisions,
    [...domainClauses, ...astToCnfClauses({ type: "not", child: simplified })],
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
