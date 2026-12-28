import type { Node as UnistNode, Parent as UnistParent, Position } from "unist";
import type {
  BlockContent,
  DefinitionContent,
  PhrasingContent,
  Root as MdastRoot,
  RootContent,
} from "mdast";
import type { ElementContent, Properties, Root as HastRoot } from "hast";
import type { VFile } from "vfile";

export interface MdoHastData {
  hName?: string;
  hProperties?: Properties;
  hChildren?: ElementContent[];
  [key: string]: unknown;
}

export interface DecisionNode extends UnistNode {
  type: "decision";
  id: string;
  raw: string;
  position?: Position;
  data?: MdoHastData;
}

export interface ChoiceNode extends UnistNode {
  type: "choice";
  id: string;
  raw: string;
  position?: Position;
  data?: MdoHastData;
}

export interface WhenNode extends UnistParent {
  type: "when";
  expression: string;
  openRaw: string;
  closeRaw: string;
  children: Array<RootContent | PhrasingContent>;
  position?: Position;
  data?: MdoHastData;
}

export interface WhenEvaluationResult {
  status: "true" | "false" | "unknown";
  canBeTrue: boolean;
  canBeFalse: boolean;
  undecidableByConflict: boolean;
  referencedDecisions: string[];
  pendingDecisions: string[];
  readable: string;
  residualExpression: string | null;
  residualReadable: string | null;
}

export interface WhenBranchGroupAnalysis {
  mutuallyExclusive: boolean;
  exhaustive: boolean;
  cardinality: "exactly_one" | "at_most_one" | "independent";
  sharedDecisionId: string | null;
}

export interface WhenSimplificationResult {
  result: "true" | "false" | "unchanged" | "expr";
  expression: string | null;
}

export interface ConstraintNode extends UnistNode {
  type: "constraint";
  expression: string;
  source: "frontmatter" | "body";
  raw: string;
  position?: Position;
  data?: MdoHastData;
}

export interface ValueNode extends UnistNode {
  type: "value";
  expression: string;
  format?: string;
  raw: string;
  position?: Position;
  data?: MdoHastData;
}

export interface PermutationItemNode extends UnistParent {
  type: "permutationItem";
  id: string;
  openRaw: string;
  closeRaw: string;
  children: Array<RootContent | PhrasingContent>;
  position?: Position;
  data?: MdoHastData;
}

export interface PermutationNode extends UnistParent {
  type: "permutation";
  id: string;
  openRaw: string;
  closeRaw: string;
  children: Array<RootContent | PhrasingContent>;
  position?: Position;
  data?: MdoHastData;
}

export interface ValueEvaluationResult {
  status: "resolved" | "range";
  value: number | null;
  min: number;
  max: number;
  formatted: string;
  referencedDecisions: string[];
  pendingDecisions: string[];
}

export interface MathNode extends UnistNode {
  type: "math";
  value: string;
  meta?: string | null;
  position?: Position;
  data?: MdoHastData;
}

export interface InlineMathNode extends UnistNode {
  type: "inlineMath";
  value: string;
  position?: Position;
  data?: MdoHastData;
}

export type MdoMdastNode =
  | DecisionNode
  | ChoiceNode
  | WhenNode
  | ConstraintNode
  | ValueNode
  | PermutationItemNode
  | PermutationNode;

export interface OffsetSpan {
  startOffset: number;
  endOffset: number;
  startLine: number;
  endLine: number;
}

export interface DecisionFieldOffsets {
  block: OffsetSpan;
  status?: OffsetSpan;
  selected?: OffsetSpan;
  rationale?: OffsetSpan;
  statusLineEndOffset: number;
  /** Offset of the closing `}` when the decision is written as an inline flow map. */
  inlineMapCloseOffset?: number;
}

export interface MdoFrontmatterOffsets {
  fence: OffsetSpan;
  bodyStartOffset: number;
  eol: "\n" | "\r\n";
  decisionsBlock?: OffsetSpan;
  decisions: Record<string, DecisionFieldOffsets>;
  constraintsBlock?: OffsetSpan;
  constraintItems: OffsetSpan[];
  valuesBlock?: OffsetSpan;
  commentsBlock?: OffsetSpan;
  closingFenceStartOffset: number;
}

export interface MdoCommentEntry {
  id: string;
  target: string;
  text: string;
  quote?: string;
  author?: string;
  resolved: boolean;
  created_at?: string;
}

export type MdoAttributeValue = number | string | boolean;

export interface MdoOptionConfig {
  label: string;
  summary: string;
  details: string[];
  pros: string[];
  cons: string[];
  attributes?: Record<string, MdoAttributeValue>;
  pinned?: number;
}

export interface PermutationConfidenceEntry {
  order: string[];
  weight: number;
}

export interface PermutationConfidencePercentageEntry {
  order: string[];
  weight: number;
  percentage: number;
}

export interface NumericConfidenceEntry {
  value: number;
  weight: number;
}

export interface NumericConfidencePercentageEntry {
  value: number;
  weight: number;
  percentage: number;
}

/**
 * Selection value accepted from authors and callers (YAML `selected`, overrides, MCP/CLI input).
 * Boolean decisions accept `true` / `false`, which validation normalizes to the option IDs
 * `"true"` / `"false"`; validated and resolved state therefore never contains raw booleans.
 */
export type MdoSelectionInput = string | number | boolean | string[] | null;

/**
 * Normalized selection value after validation (`boolean` → `"true"` / `"false"`).
 */
export type MdoSelectionValue = string | number | string[] | null;

export interface MdoDecisionConfig {
  label: string;
  type?: "select" | "boolean" | "integer" | "number" | "permutation";
  status: "open" | "locked";
  /** Normalized selection; boolean decisions use the option IDs `"true"` / `"false"`. */
  selected: MdoSelectionValue;
  rationale: string;
  confidence?: Record<string, number> | PermutationConfidenceEntry[] | NumericConfidenceEntry[];
  options?: Record<string, MdoOptionConfig>;
  items?: Record<string, MdoOptionConfig>;
  cyclic?: boolean;
  min?: number;
  max?: number;
  step?: number;
  values?: number[];
  attributes?: Record<string, MdoAttributeValue>;
}

export interface NumericDecisionBounds {
  min: number;
  max: number;
  viableValues?: number[];
}

export interface PermutationDecisionBounds {
  viablePositions: Record<string, number[]>;
  pinnedPositions: Record<string, number>;
  minPos: Record<string, number>;
  maxPos: Record<string, number>;
  suggestedOrder: string[];
}

export interface ValidatedMdoMetadata {
  title: string;
  version: string;
  decisions: Record<string, MdoDecisionConfig>;
  values?: Record<string, string>;
  constraints: string[];
  comments?: MdoCommentEntry[];
}

export interface ResolvedDecisionState {
  /** Boolean decisions use the option IDs `"true"` / `"false"` (see {@link MdoSelectionValue}). */
  effectiveSelections: Record<string, MdoSelectionValue>;
  impliedSelections: Record<string, MdoSelectionValue>;
  impliedBy: Record<
    string,
    Array<{ sourceDecisionId: string; sourceOptionId: string; targetOptionId: string }>
  >;
  disabledOptions: Record<
    string,
    Record<string, Array<{ sourceDecisionId: string; sourceOptionId: string }>>
  >;
  numericBounds?: Record<string, NumericDecisionBounds>;
  permutationBounds?: Record<string, PermutationDecisionBounds>;
  conflicts: string[];
  decisionConflicts: Record<string, string[]>;
  isSatisfiable: boolean;
  validCompletion: Record<string, Exclude<MdoSelectionValue, null>> | null;
}

export interface SatLiteral {
  decisionId?: string;
  optionId?: string;
  auxVar?: string;
  negated: boolean;
}

export interface SatConstraintRule {
  id: string;
  kind: "constraint";
  message: string;
  literals: SatLiteral[];
}

export interface PbConstraintRule {
  id: string;
  kind: "pb";
  message: string;
  expression: string;
  ast: Record<string, unknown>;
  involvedDecisions: string[];
  compiled: {
    clauses: SatLiteral[][];
    pbConstraints: Array<Record<string, unknown>>;
    pbReified: Array<Record<string, unknown>>;
    auxVars: string[];
  };
}

export interface ConstraintGraphAstNodeEntry {
  expression: string;
  source: "frontmatter" | "body";
  position?: Position;
  parsedAst: Record<string, unknown>;
}

export interface MdoConstraintGraph {
  expressions: string[];
  astNodes: ConstraintGraphAstNodeEntry[];
  domainClauses: SatLiteral[][];
  constraintRules: SatConstraintRule[];
  pbRules?: PbConstraintRule[];
  resolved: ResolvedDecisionState;
  referencedDecisions: string[];
}

export interface OffsetEdit {
  startOffset: number;
  endOffset: number;
  newText: string;
}

export interface ParsedMdoAstResult {
  tree: MdastRoot;
  file: VFile;
  metadata: ValidatedMdoMetadata;
  constraintGraph: MdoConstraintGraph;
  frontmatterOffsets: MdoFrontmatterOffsets;
}

export interface MaterializeResult {
  output: string;
  edits: OffsetEdit[];
  materializedIds: string[];
  remainingIds: string[];
  isFullyMaterialized: boolean;
}

export interface HastRenderOptions {
  metadata?: ValidatedMdoMetadata;
  resolved?: ResolvedDecisionState;
  materializedSet?: Set<string>;
  collapsedPermutations?: Set<string>;
  highlightReactive?: boolean;
  includeInactiveWhen?: boolean;
  applyTheme?: boolean;
}

export type MdoMdastTree = MdastRoot;
export type MdoHastTree = HastRoot;
export type MdoContainerChild = BlockContent | DefinitionContent | RootContent | PhrasingContent;

declare module "mdast" {
  interface RootContentMap {
    decision: DecisionNode;
    choice: ChoiceNode;
    when: WhenNode;
    constraint: ConstraintNode;
    value: ValueNode;
    permutationItem: PermutationItemNode;
    permutation: PermutationNode;
    math: MathNode;
    inlineMath: InlineMathNode;
  }

  interface PhrasingContentMap {
    decision: DecisionNode;
    choice: ChoiceNode;
    when: WhenNode;
    constraint: ConstraintNode;
    value: ValueNode;
    inlineMath: InlineMathNode;
  }

  interface BlockContentMap {
    when: WhenNode;
    constraint: ConstraintNode;
    permutationItem: PermutationItemNode;
    permutation: PermutationNode;
    math: MathNode;
  }
}

declare module "vfile" {
  interface DataMap {
    mdoMetadata?: ValidatedMdoMetadata;
    mdoConstraintGraph?: MdoConstraintGraph;
    mdoFrontmatterOffsets?: MdoFrontmatterOffsets;
  }
}
