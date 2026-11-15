// @ts-check
/**
 * Unified transform plugin (`remark-constraint-graph`) that validates custom `mdast`
 * decision/choice/when/constraint nodes against schema metadata, compiles boolean CNF clauses
 * via `sat-solver.mjs`, and attaches the resolved constraint graph to `file.data`.
 */

import { visit } from "unist-util-visit";
import { parseXspecDocumentWithOffsets } from "./frontmatter.mjs";
import { validateXspecMetadata, resolveDecisionState } from "./schema.mjs";
import { parseConstraintExpr, compileXspecClauses } from "./sat-solver.mjs";

/**
 * @typedef {import("mdast").Root} MdastRoot
 * @typedef {import("vfile").VFile} VFile
 * @typedef {import("./ast-types.d.ts").DecisionNode} DecisionNode
 * @typedef {import("./ast-types.d.ts").ChoiceNode} ChoiceNode
 * @typedef {import("./ast-types.d.ts").WhenNode} WhenNode
 * @typedef {import("./ast-types.d.ts").ConstraintNode} ConstraintNode
 * @typedef {import("./ast-types.d.ts").ValidatedXspecMetadata} ValidatedXspecMetadata
 * @typedef {import("./ast-types.d.ts").XspecConstraintGraph} XspecConstraintGraph
 * @typedef {import("./ast-types.d.ts").ConstraintGraphAstNodeEntry} ConstraintGraphAstNodeEntry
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
 * Recursively collects decision IDs referenced in a parsed boolean constraint AST.
 * @param {Record<string, unknown>} astNode
 * @param {Set<string>} targetSet
 * @returns {void}
 */
function collectConstraintDecisionIds(astNode, targetSet) {
  if (!isPlainObject(astNode)) {
    return;
  }
  if (astNode.type === "atom" && typeof astNode.decisionId === "string") {
    targetSet.add(astNode.decisionId);
    return;
  }
  if (astNode.type === "not" && isPlainObject(astNode.child)) {
    collectConstraintDecisionIds(astNode.child, targetSet);
    return;
  }
  if (isPlainObject(astNode.left)) {
    collectConstraintDecisionIds(astNode.left, targetSet);
  }
  if (isPlainObject(astNode.right)) {
    collectConstraintDecisionIds(astNode.right, targetSet);
  }
}

/**
 * Unified transform plugin validating custom xspec AST nodes and attaching `xspecConstraintGraph` to `file.data`.
 * @param {{ metadata?: unknown, overrides?: Record<string, string | null> }} [options={}]
 * @returns {(tree: MdastRoot, file: VFile) => void}
 */
export function remarkConstraintGraph(options = {}) {
  if (!isPlainObject(options)) {
    throw new TypeError("CRITICAL: remarkConstraintGraph options must be a plain object.");
  }
  if (options.metadata !== undefined && !isPlainObject(options.metadata)) {
    throw new TypeError("CRITICAL: options.metadata must be a plain object when provided.");
  }
  if (options.overrides !== undefined && !isPlainObject(options.overrides)) {
    throw new TypeError("CRITICAL: options.overrides must be a plain object when provided.");
  }

  return function transformer(tree, file) {
    if (!tree || tree.type !== "root" || !Array.isArray(tree.children)) {
      throw new TypeError("CRITICAL: remarkConstraintGraph expected a valid mdast Root tree.");
    }
    if (!file || !isPlainObject(file.data)) {
      throw new TypeError("CRITICAL: remarkConstraintGraph requires a valid VFile with a data map.");
    }

    /** @type {ValidatedXspecMetadata} */
    let validatedMeta;
    if (options.metadata !== undefined) {
      validatedMeta = validateXspecMetadata(options.metadata);
    } else {
      const rawSource = typeof file.value === "string" ? file.value : String(file);
      const parsed = parseXspecDocumentWithOffsets(rawSource);
      file.data.xspecFrontmatterOffsets = parsed.offsets;
      validatedMeta = validateXspecMetadata(parsed.metadata);
    }

    /** @type {Set<string>} */
    const referencedSet = new Set();
    /** @type {ConstraintGraphAstNodeEntry[]} */
    const astNodes = [];
    /** @type {string[]} */
    const bodyConstraintExprs = [];
    let sawFrontmatterConstraintNodes = false;

    visit(tree, (node) => {
      const line = node.position?.start?.line ?? 1;

      if (node.type === "decision") {
        const decNode = /** @type {DecisionNode} */ (node);
        if (!Object.prototype.hasOwnProperty.call(validatedMeta.decisions, decNode.id)) {
          throw new Error(
            `CRITICAL: Body line ${line}: <Decision id="${decNode.id}" /> references unknown decision '${decNode.id}'.`
          );
        }
        referencedSet.add(decNode.id);
        return;
      }

      if (node.type === "choice") {
        const choiceNode = /** @type {ChoiceNode} */ (node);
        const decisionSpec = validatedMeta.decisions[choiceNode.id];
        if (!decisionSpec) {
          throw new Error(
            `CRITICAL: Body line ${line}: <Choice id="${choiceNode.id}" /> references unknown decision '${choiceNode.id}'.`
          );
        }
        referencedSet.add(choiceNode.id);

        if (choiceNode.field !== "label") {
          for (const [optId, optSpec] of Object.entries(decisionSpec.options)) {
            if (choiceNode.field === "summary") {
              if (!optSpec.summary) {
                throw new Error(
                  `CRITICAL: Body line ${line}: <Choice id="${choiceNode.id}" field="summary" /> requires 'summary' on option '${optId}'.`
                );
              }
            } else if (!Object.prototype.hasOwnProperty.call(optSpec.tokens, choiceNode.field)) {
              throw new Error(
                `CRITICAL: Body line ${line}: <Choice id="${choiceNode.id}" field="${choiceNode.field}" /> requires token '${choiceNode.field}' on every option of '${choiceNode.id}' (missing on '${optId}').`
              );
            }
          }
        }
        return;
      }

      if (node.type === "when") {
        const whenNode = /** @type {WhenNode} */ (node);
        const decisionSpec = validatedMeta.decisions[whenNode.decision];
        if (!decisionSpec) {
          throw new Error(
            `CRITICAL: Body line ${line}: <When decision="${whenNode.decision}"> references unknown decision '${whenNode.decision}'.`
          );
        }
        referencedSet.add(whenNode.decision);

        for (const optId of whenNode.values) {
          if (!Object.prototype.hasOwnProperty.call(decisionSpec.options, optId)) {
            throw new Error(
              `CRITICAL: Body line ${line}: <When decision="${whenNode.decision}"> references unknown option '${optId}'.`
            );
          }
        }
        return;
      }

      if (node.type === "constraint") {
        const cNode = /** @type {ConstraintNode} */ (node);
        const parsedAst = parseConstraintExpr(cNode.expression, validatedMeta.decisions);
        collectConstraintDecisionIds(parsedAst, referencedSet);
        astNodes.push({
          expression: cNode.expression,
          source: cNode.source,
          position: cNode.position,
          parsedAst,
        });
        if (cNode.source === "frontmatter") {
          sawFrontmatterConstraintNodes = true;
        } else {
          bodyConstraintExprs.push(cNode.expression);
        }
      }
    });

    // Ensure frontmatter constraints are included even on body-only validation calls
    if (!sawFrontmatterConstraintNodes && validatedMeta.constraints.length > 0) {
      /** @type {ConstraintGraphAstNodeEntry[]} */
      const fmEntries = [];
      for (const expr of validatedMeta.constraints) {
        const parsedAst = parseConstraintExpr(expr, validatedMeta.decisions);
        collectConstraintDecisionIds(parsedAst, referencedSet);
        fmEntries.push({
          expression: expr,
          source: "frontmatter",
          parsedAst,
        });
      }
      astNodes.unshift(...fmEntries);
    }

    /** @type {string[]} */
    const expressions = [...validatedMeta.constraints];
    for (const expr of bodyConstraintExprs) {
      if (!expressions.includes(expr)) {
        expressions.push(expr);
      }
    }

    /** @type {ValidatedXspecMetadata} */
    const mergedMeta = {
      ...validatedMeta,
      constraints: expressions,
    };

    const { domainClauses, constraintRules } = compileXspecClauses(mergedMeta);
    const resolved = resolveDecisionState(
      mergedMeta,
      /** @type {Record<string, string | null>} */ (options.overrides || {})
    );

    /** @type {XspecConstraintGraph} */
    const constraintGraph = {
      expressions,
      astNodes,
      domainClauses,
      constraintRules,
      resolved,
      referencedDecisions: Array.from(referencedSet),
    };

    file.data.xspecMetadata = mergedMeta;
    file.data.xspecConstraintGraph = constraintGraph;
  };
}

export default remarkConstraintGraph;
