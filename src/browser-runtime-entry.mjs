// @ts-check
/**
 * Browser/webview bundle entry point (`browser-runtime-entry.mjs`) compiled by `esbuild`
 * into the standalone `MdoRuntime` global for `src/html-renderer.mjs` and the VS Code VSIX.
 */

export {
  parseMdoDocumentWithOffsets,
  parseMdoDocument,
  formatCommentsYamlBlock,
  serializeMdoDocument,
} from "./frontmatter.mjs";

export {
  validateMdoMetadata,
  resolveDecisionState,
  computeConfidencePercentages,
  computePermutationConfidence,
  computeNumericConfidence,
  MIN_PERMUTATION_ITEMS,
  MAX_PERMUTATION_ITEMS,
} from "./schema.mjs";

export {
  tokenizeConstraintExpr,
  parseConstraintExpr,
  parseLinearExpr,
  parseValueExpr,
  collectConstraintDecisionIds,
  formatConstraintExpr,
  formatConstraintAst,
  astToCnfClauses,
  compileAstConstraints,
  compileMdoClauses,
  solveSatAssignment,
  resolveMdoSatState,
  evaluateOptionCandidate,
  explicitSelectionsFromResolved,
  canLockDecision,
  evaluateConstraintAstKleene,
  isNumericDecision,
  isPermutationDecision,
  isCyclicPermutation,
  isValidPermutationSelection,
  evalPermutationTransition,
  getDefaultSuggestedPermutation,
  makePermRowId,
  parsePermRowId,
  makePermEdgeAuxVar,
  parsePermEdgeAuxVar,
  getNumericDomainInfo,
  getNumericValueAtIndex,
  getNumericIndexOfValue,
  isNumericDecisionValueValid,
  getAdjacentNumericValue,
} from "./sat-solver.mjs";

export {
  collectExpressionDecisionIds,
  evaluateFormulaKleene,
  evaluateWhenExpression,
  analyzeWhenBranchGroup,
  simplifyWhenExpression,
  evaluateValueExpression,
  formatValueNumber,
  parseValueFormat,
} from "./when-evaluator.mjs";

export {
  remarkMathSafe,
  renderLatexToHast,
} from "./remark-math-safe.mjs";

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
  buildImpliedIconElement,
  IMPLIED_ICON_SVG,
  createMdoToHastHandlers,
  applyMdoHastTheme,
  mdastToMdoHast,
  renderMdastToHtml,
} from "./rehype-mdo.mjs";

export {
  applyOffsetEdits,
  spliceDecisionSelection,
  spliceDecisionStatus,
  spliceCommentsUpdate,
  spliceMaterializeDecisions,
} from "./persistence.mjs";

export {
  parseMdoAst,
  validateMdoBody,
  materializeDecisions,
  compileToMarkdown,
} from "./compiler.mjs";
