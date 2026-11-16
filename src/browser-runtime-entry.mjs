// @ts-check
/**
 * Browser/webview bundle entry point (`browser-runtime-entry.mjs`) compiled by `esbuild`
 * into the standalone `XspecRuntime` global for `src/html-renderer.mjs` and the VS Code VSIX.
 */

export {
  parseXspecDocumentWithOffsets,
  parseXspecDocument,
  formatCommentsYamlBlock,
  serializeXspecDocument,
} from "./frontmatter.mjs";

export {
  validateXspecMetadata,
  resolveDecisionState,
  computeConfidencePercentages,
} from "./schema.mjs";

export {
  tokenizeConstraintExpr,
  parseConstraintExpr,
  formatConstraintExpr,
  astToCnfClauses,
  compileXspecClauses,
  solveSatAssignment,
  resolveXspecSatState,
  evaluateOptionCandidate,
  canLockDecision,
} from "./sat-solver.mjs";

export {
  collectExpressionDecisionIds,
  evaluateFormulaKleene,
  evaluateWhenExpression,
  analyzeWhenBranchGroup,
  simplifyWhenExpression,
} from "./when-evaluator.mjs";

export {
  remarkDecisions,
  isSupportedContainerType,
} from "./remark-decisions.mjs";

export {
  remarkConstraintGraph,
} from "./remark-constraint-graph.mjs";

export {
  renderFormulaHast,
  renderFormulaHtml,
  matchesWhenCondition,
  resolveChoiceValue,
  createXspecToHastHandlers,
  applyXspecHastTheme,
  mdastToXspecHast,
  renderMdastToHtml,
} from "./rehype-xspec.mjs";

export {
  applyOffsetEdits,
  spliceDecisionSelection,
  spliceDecisionStatus,
  spliceCommentsUpdate,
  spliceMaterializeDecisions,
} from "./persistence.mjs";

export {
  parseXspecAst,
  validateXspecBody,
  materializeDecisions,
  compileToMarkdown,
} from "./compiler.mjs";
