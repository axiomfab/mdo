// @ts-check
/**
 * Unified transform plugin (`remark-constraint-graph`) that validates custom `mdast`
 * decision/choice/when/constraint nodes against schema metadata, compiles boolean CNF clauses
 * via `sat-solver.mjs`, and attaches the resolved constraint graph to `file.data`.
 */

import { visit } from "unist-util-visit";
import { parseMdoDocumentWithOffsets } from "./frontmatter.mjs";
import { validateMdoMetadata, resolveDecisionState } from "./schema.mjs";
import {
  parseConstraintExpr,
  parseValueExpr,
  compileMdoClauses,
  collectConstraintDecisionIds,
  isPermutationDecision,
} from "./sat-solver.mjs";

/**
 * @typedef {import("mdast").Root} MdastRoot
 * @typedef {import("vfile").VFile} VFile
 * @typedef {import("./ast-types.d.ts").DecisionNode} DecisionNode
 * @typedef {import("./ast-types.d.ts").ChoiceNode} ChoiceNode
 * @typedef {import("./ast-types.d.ts").WhenNode} WhenNode
 * @typedef {import("./ast-types.d.ts").ConstraintNode} ConstraintNode
 * @typedef {import("./ast-types.d.ts").ValueNode} ValueNode
 * @typedef {import("./ast-types.d.ts").PermutationNode} PermutationNode
 * @typedef {import("./ast-types.d.ts").PermutationItemNode} PermutationItemNode
 * @typedef {import("./ast-types.d.ts").ValidatedMdoMetadata} ValidatedMdoMetadata
 * @typedef {import("./ast-types.d.ts").MdoConstraintGraph} MdoConstraintGraph
 * @typedef {import("./ast-types.d.ts").ConstraintGraphAstNodeEntry} ConstraintGraphAstNodeEntry
 */

/**
 * Extracts concatenated plain text from an mdast node tree.
 * @param {unknown} node
 * @returns {string}
 */
function extractPlainText(node) {
  if (!isPlainObject(node)) {
    return "";
  }
  if (typeof node.value === "string") {
    return node.value;
  }
  if (Array.isArray(node.children)) {
    return node.children.map(extractPlainText).join("");
  }
  return "";
}

/**
 * Extracts a heading title when the first child of `<Item>` is a Markdown heading.
 * @param {PermutationItemNode} itemNode
 * @returns {string}
 */
function extractLeadingHeadingText(itemNode) {
  if (!Array.isArray(itemNode.children) || itemNode.children.length === 0) {
    return "";
  }
  const first = itemNode.children[0];
  if (!first || first.type !== "heading") {
    return "";
  }
  return extractPlainText(first).trim();
}

/**
 * Checks whether a value is a non-null plain object.
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Adds decision IDs referenced in a parsed boolean or PB AST to `targetSet`.
 * @param {Record<string, unknown>} astNode
 * @param {Set<string>} targetSet
 * @returns {void}
 */
function addConstraintDecisionIds(astNode, targetSet) {
  for (const id of collectConstraintDecisionIds(astNode)) {
    targetSet.add(id);
  }
}

/**
 * Unified transform plugin validating custom MDO AST nodes and attaching `mdoConstraintGraph` to `file.data`.
 * @param {{ metadata?: unknown, overrides?: Record<string, string | number | boolean | string[] | null> }} [options={}]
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

    /** @type {ValidatedMdoMetadata} */
    let validatedMeta;
    if (options.metadata !== undefined) {
      validatedMeta = validateMdoMetadata(options.metadata);
    } else {
      const rawSource = typeof file.value === "string" ? file.value : String(file);
      const parsed = parseMdoDocumentWithOffsets(rawSource);
      file.data.mdoFrontmatterOffsets = parsed.offsets;
      validatedMeta = validateMdoMetadata(parsed.metadata);
    }

    /** @type {Set<string>} */
    const referencedSet = new Set();
    /** @type {ConstraintGraphAstNodeEntry[]} */
    const astNodes = [];
    /** @type {string[]} */
    const bodyConstraintExprs = [];
    /** @type {Map<string, Record<string, string>>} */
    const headingLabelOverrides = new Map();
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

      if (node.type === "permutation") {
        const permNode = /** @type {PermutationNode} */ (node);
        const decDef = Object.prototype.hasOwnProperty.call(validatedMeta.decisions, permNode.id)
          ? validatedMeta.decisions[permNode.id]
          : undefined;
        if (!decDef) {
          throw new Error(
            `CRITICAL: Body line ${line}: <Permutation id="${permNode.id}"> references unknown decision '${permNode.id}'.`
          );
        }
        if (!isPermutationDecision(decDef) || !decDef.items) {
          throw new Error(
            `CRITICAL: Body line ${line}: <Permutation id="${permNode.id}"> requires decision '${permNode.id}' to have type 'permutation'.`
          );
        }
        const declaredIds = Object.keys(decDef.items);
        /** @type {Set<string>} */
        const seenItemIds = new Set();
        /** @type {Record<string, string>} */
        const labelMap = {};

        for (const child of permNode.children) {
          if (child.type !== "permutationItem") {
            continue;
          }
          const itemLine = child.position?.start?.line ?? line;
          if (!Object.prototype.hasOwnProperty.call(decDef.items, child.id)) {
            throw new Error(
              `CRITICAL: Body line ${itemLine}: <Item id="${child.id}"> inside <Permutation id="${permNode.id}"> references unknown item '${child.id}'.`
            );
          }
          if (seenItemIds.has(child.id)) {
            throw new Error(
              `CRITICAL: Body line ${itemLine}: Duplicate <Item id="${child.id}"> inside <Permutation id="${permNode.id}">.`
            );
          }
          seenItemIds.add(child.id);

          const itemCfg = decDef.items && Object.prototype.hasOwnProperty.call(decDef.items, child.id)
            ? decDef.items[child.id]
            : undefined;
          if (
            itemCfg &&
            itemCfg.label === child.id &&
            !itemCfg.summary &&
            itemCfg.details.length === 0 &&
            itemCfg.pros.length === 0 &&
            itemCfg.cons.length === 0
          ) {
            const headingText = extractLeadingHeadingText(child);
            if (headingText) {
              labelMap[child.id] = headingText;
            }
          }
        }

        const missingIds = declaredIds.filter((id) => !seenItemIds.has(id));
        if (missingIds.length > 0) {
          throw new Error(
            `CRITICAL: Body line ${line}: <Permutation id="${permNode.id}"> is missing <Item> block(s) for [${missingIds.join(", ")}].`
          );
        }

        if (Object.keys(labelMap).length > 0) {
          headingLabelOverrides.set(permNode.id, labelMap);
        }
        referencedSet.add(permNode.id);
        return;
      }

      if (node.type === "choice") {
        const choiceNode = /** @type {ChoiceNode} */ (node);
        const decisionDef = Object.prototype.hasOwnProperty.call(validatedMeta.decisions, choiceNode.id)
          ? validatedMeta.decisions[choiceNode.id]
          : undefined;
        if (!decisionDef) {
          throw new Error(
            `CRITICAL: Body line ${line}: <Choice id="${choiceNode.id}" /> references unknown decision '${choiceNode.id}'.`
          );
        }
        referencedSet.add(choiceNode.id);
        return;
      }

      if (node.type === "when") {
        const whenNode = /** @type {WhenNode} */ (node);
        let parsedWhenAst;
        try {
          parsedWhenAst = parseConstraintExpr(whenNode.expression, validatedMeta.decisions, validatedMeta.values);
        } catch (err) {
          const msg = err instanceof Error ? err.message.replace(/^CRITICAL:\s*/, "") : String(err);
          throw new Error(
            `CRITICAL: Body line ${line}: <When expr="${whenNode.expression}"> ${msg}`
          );
        }
        addConstraintDecisionIds(parsedWhenAst, referencedSet);
        return;
      }

      if (node.type === "value") {
        const valNode = /** @type {ValueNode} */ (node);
        let parsedValue;
        try {
          parsedValue = parseValueExpr(valNode.expression, validatedMeta.decisions, validatedMeta.values);
        } catch (err) {
          const msg = err instanceof Error ? err.message.replace(/^CRITICAL:\s*/, "") : String(err);
          throw new Error(
            `CRITICAL: Body line ${line}: <Value>${valNode.expression}</Value> ${msg}`
          );
        }
        addConstraintDecisionIds(parsedValue.ast, referencedSet);
        return;
      }

      if (node.type === "constraint") {
        const cNode = /** @type {ConstraintNode} */ (node);
        const parsedAst = parseConstraintExpr(cNode.expression, validatedMeta.decisions, validatedMeta.values);
        addConstraintDecisionIds(parsedAst, referencedSet);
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
        const parsedAst = parseConstraintExpr(expr, validatedMeta.decisions, validatedMeta.values);
        addConstraintDecisionIds(parsedAst, referencedSet);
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

    const mergedDecisions = { ...validatedMeta.decisions };
    for (const [permId, labelMap] of headingLabelOverrides.entries()) {
      const origDec = mergedDecisions[permId];
      if (!origDec || !origDec.items) {
        continue;
      }
      const nextItems = { ...origDec.items };
      for (const [itemId, headingLabel] of Object.entries(labelMap)) {
        if (nextItems[itemId]) {
          nextItems[itemId] = { ...nextItems[itemId], label: headingLabel };
        }
      }
      mergedDecisions[permId] = { ...origDec, items: nextItems };
    }

    /** @type {ValidatedMdoMetadata} */
    const mergedMeta = {
      ...validatedMeta,
      decisions: mergedDecisions,
      constraints: expressions,
    };

    const { domainClauses, constraintRules, pbRules } = compileMdoClauses(mergedMeta);
    const resolved = resolveDecisionState(
      mergedMeta,
      /** @type {Record<string, string | number | boolean | string[] | null>} */ (options.overrides || {})
    );

    /** @type {MdoConstraintGraph} */
    const constraintGraph = {
      expressions,
      astNodes,
      domainClauses,
      constraintRules,
      pbRules,
      resolved,
      referencedDecisions: Array.from(referencedSet),
    };

    file.data.mdoMetadata = mergedMeta;
    file.data.mdoConstraintGraph = constraintGraph;
  };
}

export default remarkConstraintGraph;
