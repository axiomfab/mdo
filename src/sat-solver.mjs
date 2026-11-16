/**
 * Zero-dependency boolean/SAT constraint compiler and DPLL solver for .mdo and .opt.md.
 * Shared as the single source of truth between Node validation/CLI and the browser explorer.
 */

/**
 * Checks whether a value is a non-null plain object.
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function satIsPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Tokenizes a boolean constraint expression (e.g., "(lang == cpp) => state_store == rocksdb").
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
    if (ch === "!") {
      tokens.push({ type: "NOT", value: "!" });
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
 * Parses a boolean constraint expression into an AST and validates decision/option references.
 * @param {string} expr
 * @param {Record<string, { options: Record<string, unknown> }>} decisions
 * @returns {Record<string, unknown>}
 */
export function parseConstraintExpr(expr, decisions) {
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

  /** @returns {Record<string, unknown>} */
  function parseIff() {
    let left = parseImplies();
    while (peek() && peek().type === "IFF") {
      consume();
      const right = parseImplies();
      left = { type: "iff", left, right };
    }
    return left;
  }

  /** @returns {Record<string, unknown>} */
  function parseImplies() {
    const left = parseOr();
    if (peek() && peek().type === "IMPLIES") {
      consume();
      const right = parseImplies();
      return { type: "implies", left, right };
    }
    return left;
  }

  /** @returns {Record<string, unknown>} */
  function parseOr() {
    let left = parseAnd();
    while (peek() && peek().type === "OR") {
      consume();
      const right = parseAnd();
      left = { type: "or", left, right };
    }
    return left;
  }

  /** @returns {Record<string, unknown>} */
  function parseAnd() {
    let left = parseUnary();
    while (peek() && peek().type === "AND") {
      consume();
      const right = parseUnary();
      left = { type: "and", left, right };
    }
    return left;
  }

  /** @returns {Record<string, unknown>} */
  function parseUnary() {
    if (peek() && peek().type === "NOT") {
      consume();
      return { type: "not", child: parseUnary() };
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
    if (tok.type === "IDENT") {
      const decTok = consume();
      const opTok = peek();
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

      const decisionSpec = decisions[decTok.value];
      if (!decisionSpec) {
        throw new Error(
          `CRITICAL: Constraint '${expr}' references unknown decision '${decTok.value}'.`
        );
      }
      if (!Object.prototype.hasOwnProperty.call(decisionSpec.options, optTok.value)) {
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
  return ast;
}

/**
 * Formats a boolean constraint expression into human-readable prose using decision and option labels.
 * @param {string} expr
 * @param {Record<string, { label?: string, options: Record<string, { label?: string }> }>} decisions
 * @returns {string}
 */
export function formatConstraintExpr(expr, decisions) {
  if (!satIsPlainObject(decisions)) {
    throw new TypeError("CRITICAL: decisions must be a plain object in formatConstraintExpr.");
  }
  const ast = parseConstraintExpr(expr, decisions);

  /**
   * @param {Record<string, unknown>} node
   * @param {string | null} parentType
   * @returns {string}
   */
  function fmt(node, parentType) {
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
 * Converts a boolean AST into Negation Normal Form (NNF), then distributes OR over AND to produce CNF clauses.
 * @param {Record<string, unknown>} ast
 * @returns {Array<Array<{ decisionId: string, optionId: string, negated: boolean }>>}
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
    if (node.type === "atom") {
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
   * @returns {Array<Array<{ decisionId: string, optionId: string, negated: boolean }>>}
   */
  function distribute(node) {
    if (node.type === "lit") {
      return [[/** @type {{ decisionId: string, optionId: string, negated: boolean }} */ (node)]];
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
      /** @type {Array<Array<{ decisionId: string, optionId: string, negated: boolean }>>} */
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
  /** @type {Array<Array<{ decisionId: string, optionId: string, negated: boolean }>>} */
  const cleanClauses = [];
  for (const clause of rawClauses) {
    /** @type {Map<string, { decisionId: string, optionId: string, negated: boolean }>} */
    const seen = new Map();
    let isTautology = false;
    for (const lit of clause) {
      const key = `${lit.decisionId}:${lit.optionId}`;
      const prev = seen.get(key);
      if (prev) {
        if (prev.negated !== lit.negated) {
          isTautology = true;
          break;
        }
      } else {
        seen.set(key, {
          decisionId: lit.decisionId,
          optionId: lit.optionId,
          negated: lit.negated,
        });
      }
    }
    if (!isTautology) {
      cleanClauses.push(Array.from(seen.values()));
    }
  }
  return cleanClauses;
}

/**
 * Compiles top-level `constraints` and per-decision domain axioms into tagged CNF clauses.
 * @param {{ decisions: Record<string, any>, constraints?: string[] }} metadata
 * @returns {{ domainClauses: Array<Array<{ decisionId: string, optionId: string, negated: boolean }>>, constraintRules: Array<{ id: string, kind: "constraint", message: string, literals: Array<{ decisionId: string, optionId: string, negated: boolean }> }> }}
 */
export function compileXspecClauses(metadata) {
  if (!satIsPlainObject(metadata) || !satIsPlainObject(metadata.decisions)) {
    throw new TypeError("CRITICAL: metadata.decisions must be a plain object.");
  }

  const decisions = metadata.decisions;
  /** @type {Array<Array<{ decisionId: string, optionId: string, negated: boolean }>>} */
  const domainClauses = [];
  /** @type {Array<{ id: string, kind: "constraint", message: string, literals: Array<{ decisionId: string, optionId: string, negated: boolean }> }>} */
  const constraintRules = [];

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
    const readable = formatConstraintExpr(expr, decisions);
    const clauses = astToCnfClauses(ast);
    for (let cIdx = 0; cIdx < clauses.length; cIdx += 1) {
      constraintRules.push({
        id: `constraint:${idx}:${cIdx}`,
        kind: "constraint",
        message: readable,
        literals: clauses[cIdx],
      });
    }
  }

  return { domainClauses, constraintRules };
}

/**
 * Evaluates a literal under a partial decision assignment.
 * @param {{ decisionId: string, optionId: string, negated: boolean }} lit
 * @param {Record<string, string | null>} selections
 * @returns {boolean | null}
 */
function evalLiteral(lit, selections) {
  const assigned = selections[lit.decisionId];
  if (assigned === null || assigned === undefined) {
    return null;
  }
  const isTrue = assigned === lit.optionId;
  return lit.negated ? !isTrue : isTrue;
}

/**
 * DPLL SAT solver over decision-option assignments.
 * @param {Record<string, { options: Record<string, unknown> }>} decisions
 * @param {Array<Array<{ decisionId: string, optionId: string, negated: boolean }>>} allClauses
 * @param {Record<string, string | null>} fixedSelections
 * @returns {{ satisfiable: boolean, assignment: Record<string, string> | null }}
 */
export function solveSatAssignment(decisions, allClauses, fixedSelections) {
  const decisionIds = Object.keys(decisions);
  /** @type {Record<string, string | null>} */
  const assignment = {};
  for (const id of decisionIds) {
    const fixed = fixedSelections[id];
    assignment[id] = fixed !== undefined ? fixed : null;
  }

  /**
   * @param {Record<string, string | null>} current
   * @returns {{ satisfiable: boolean, assignment: Record<string, string> | null }}
   */
  function search(current) {
    /** @type {Record<string, string | null>} */
    const local = { ...current };

    // Unit propagation loop over domain + constraint clauses
    let propagated = true;
    while (propagated) {
      propagated = false;
      for (const clause of allClauses) {
        let satisfied = false;
        /** @type {Array<{ decisionId: string, optionId: string, negated: boolean }>} */
        const unassigned = [];

        for (const lit of clause) {
          const val = evalLiteral(lit, local);
          if (val === true) {
            satisfied = true;
            break;
          }
          if (val === null) {
            unassigned.push(lit);
          }
        }

        if (satisfied) {
          continue;
        }
        if (unassigned.length === 0) {
          return { satisfiable: false, assignment: null };
        }
        if (unassigned.length === 1) {
          const unit = unassigned[0];
          if (!unit.negated) {
            local[unit.decisionId] = unit.optionId;
            propagated = true;
          }
        }
      }
    }

    // Pick first unassigned decision
    const nextId = decisionIds.find((id) => local[id] === null);
    if (!nextId) {
      return {
        satisfiable: true,
        assignment: /** @type {Record<string, string>} */ (local),
      };
    }

    for (const optId of Object.keys(decisions[nextId].options)) {
      local[nextId] = optId;
      const res = search(local);
      if (res.satisfiable) {
        return res;
      }
    }
    return { satisfiable: false, assignment: null };
  }

  return search(assignment);
}

/**
 * Resolves effective selections, unit-propagated implications, symmetric lock-aware conflicts,
 * and option-level lookahead warnings using the unified boolean/SAT model.
 * @param {{ decisions: Record<string, any>, constraints?: string[] }} metadata
 * @param {Record<string, string | null>} [overrides={}]
 * @returns {{ effectiveSelections: Record<string, string | null>, impliedBy: Record<string, Array<{ sourceDecisionId: string, sourceOptionId: string, targetOptionId: string }>>, disabledOptions: Record<string, Record<string, Array<{ sourceDecisionId: string, sourceOptionId: string }>>>, conflicts: string[], decisionConflicts: Record<string, string[]>, isSatisfiable: boolean, validCompletion: Record<string, string> | null }}
 */
export function resolveXspecSatState(metadata, overrides = {}) {
  const { domainClauses, constraintRules } = compileXspecClauses(metadata);
  const decisions = metadata.decisions;
  const decisionIds = Object.keys(decisions);
  const allClauses = [
    ...domainClauses,
    ...constraintRules.map((r) => r.literals),
  ];

  /** @type {Record<string, string | null>} */
  const effectiveSelections = {};
  for (const id of decisionIds) {
    effectiveSelections[id] = Object.prototype.hasOwnProperty.call(overrides, id)
      ? overrides[id]
      : decisions[id].selected;
  }

  // Unit-propagate positive implications onto unselected open decisions without explicit overrides
  for (let pass = 0; pass < Math.max(1, decisionIds.length); pass += 1) {
    let changed = false;
    for (const rule of constraintRules) {
      let satisfied = false;
      /** @type {Array<{ decisionId: string, optionId: string, negated: boolean }>} */
      const unassigned = [];
      for (const lit of rule.literals) {
        const val = evalLiteral(lit, effectiveSelections);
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
          changed = true;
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
    const allFalse = rule.literals.every((lit) => evalLiteral(lit, effectiveSelections) === false);
    if (!allFalse) {
      continue;
    }
    conflicts.push(rule.message);

    const involvedIds = Array.from(new Set(rule.literals.map((l) => l.decisionId)));
    const openInvolved = involvedIds.filter((id) => decisions[id].status === "open");
    // Respect locked anchors: if at least one involved decision is open, flag all open sides symmetrically;
    // if all involved decisions are locked, flag all of them.
    const blameIds = openInvolved.length > 0 ? openInvolved : involvedIds;
    for (const id of blameIds) {
      conflictSets[id].add(rule.message);
    }
  }

  // Also check if current selections have no valid SAT completion (multi-way deadlock)
  const satCheck = solveSatAssignment(decisions, allClauses, effectiveSelections);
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

  return {
    effectiveSelections,
    impliedBy,
    disabledOptions,
    conflicts,
    decisionConflicts,
    isSatisfiable: satCheck.satisfiable,
    validCompletion: satCheck.assignment,
  };
}

/**
 * Checks whether picking `candidateOptionId` for `decisionId` would conflict with other
 * currently selected decisions or leave the spec unsatisfiable.
 * @param {{ decisions: Record<string, any>, constraints?: string[] }} metadata
 * @param {Record<string, string | null>} currentSelections
 * @param {string} decisionId
 * @param {string} candidateOptionId
 * @returns {{ wouldConflict: boolean, reasons: string[] }}
 */
export function evaluateOptionCandidate(metadata, currentSelections, decisionId, candidateOptionId) {
  const { domainClauses, constraintRules } = compileXspecClauses(metadata);
  const allClauses = [
    ...domainClauses,
    ...constraintRules.map((r) => r.literals),
  ];

  /** @type {Record<string, string | null>} */
  const testSelections = { ...currentSelections, [decisionId]: candidateOptionId };
  /** @type {string[]} */
  const reasons = [];

  for (const rule of constraintRules) {
    const touchesCandidate = rule.literals.some((l) => l.decisionId === decisionId);
    if (!touchesCandidate) continue;
    const allFalse = rule.literals.every((lit) => evalLiteral(lit, testSelections) === false);
    if (allFalse) {
      reasons.push(rule.message);
    }
  }

  if (reasons.length === 0) {
    const baselineWithoutDecision = { ...currentSelections, [decisionId]: null };
    const baselineSat = solveSatAssignment(metadata.decisions, allClauses, baselineWithoutDecision);
    if (baselineSat.satisfiable) {
      const sat = solveSatAssignment(metadata.decisions, allClauses, testSelections);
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
 * the constraint system unsatisfiable together with all already-locked decisions.
 * @param {{ decisions: Record<string, any>, constraints?: string[] }} metadata
 * @param {string} decisionId
 * @param {string} candidateOptionId
 * @returns {{ canLock: boolean, reason: string | null }}
 */
export function canLockDecision(metadata, decisionId, candidateOptionId) {
  const { domainClauses, constraintRules } = compileXspecClauses(metadata);
  const decisionSpec = metadata.decisions[decisionId];
  if (!decisionSpec) {
    throw new Error(`CRITICAL: Unknown decision '${decisionId}' in canLockDecision.`);
  }
  if (typeof candidateOptionId !== "string" || !Object.prototype.hasOwnProperty.call(decisionSpec.options, candidateOptionId)) {
    throw new Error(
      `CRITICAL: Unknown option '${String(candidateOptionId)}' for decision '${decisionId}' in canLockDecision.`
    );
  }

  const allClauses = [
    ...domainClauses,
    ...constraintRules.map((r) => r.literals),
  ];

  /** @type {Record<string, string>} */
  const lockedFixed = {};
  for (const [id, d] of Object.entries(metadata.decisions)) {
    if (d.status === "locked" && typeof d.selected === "string") {
      lockedFixed[id] = d.selected;
    }
  }
  lockedFixed[decisionId] = candidateOptionId;

  const sat = solveSatAssignment(metadata.decisions, allClauses, lockedFixed);
  if (!sat.satisfiable) {
    return {
      canLock: false,
      reason: "Cannot lock: no valid assignment satisfies all constraints with existing locked choices.",
    };
  }
  return { canLock: true, reason: null };
}
