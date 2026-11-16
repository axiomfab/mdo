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

export interface XspecHastData {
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
  data?: XspecHastData;
}

export interface ChoiceNode extends UnistNode {
  type: "choice";
  id: string;
  field: string;
  raw: string;
  position?: Position;
  data?: XspecHastData;
}

export interface WhenNode extends UnistParent {
  type: "when";
  expression: string;
  openRaw: string;
  closeRaw: string;
  children: Array<RootContent | PhrasingContent>;
  position?: Position;
  data?: XspecHastData;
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
  data?: XspecHastData;
}

export type XspecMdastNode = DecisionNode | ChoiceNode | WhenNode | ConstraintNode;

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
}

export interface XspecFrontmatterOffsets {
  fence: OffsetSpan;
  bodyStartOffset: number;
  eol: "\n" | "\r\n";
  decisionsBlock?: OffsetSpan;
  decisions: Record<string, DecisionFieldOffsets>;
  constraintsBlock?: OffsetSpan;
  constraintItems: OffsetSpan[];
  commentsBlock?: OffsetSpan;
  closingFenceStartOffset: number;
}

export interface XspecCommentEntry {
  id: string;
  target: string;
  text: string;
  quote?: string;
  author?: string;
  resolved: boolean;
  created_at?: string;
}

export interface XspecOptionSpec {
  label: string;
  summary: string;
  details: string[];
  pros: string[];
  cons: string[];
  tokens: Record<string, string>;
}

export interface XspecDecisionSpec {
  label: string;
  category: string;
  status: "open" | "locked";
  selected: string | null;
  rationale: string;
  confidence?: Record<string, number>;
  options: Record<string, XspecOptionSpec>;
}

export interface ValidatedXspecMetadata {
  title: string;
  version: string;
  decisions: Record<string, XspecDecisionSpec>;
  constraints: string[];
  comments?: XspecCommentEntry[];
}

export interface ResolvedDecisionState {
  effectiveSelections: Record<string, string | null>;
  impliedBy: Record<
    string,
    Array<{ sourceDecisionId: string; sourceOptionId: string; targetOptionId: string }>
  >;
  disabledOptions: Record<
    string,
    Record<string, Array<{ sourceDecisionId: string; sourceOptionId: string }>>
  >;
  conflicts: string[];
  decisionConflicts: Record<string, string[]>;
  isSatisfiable: boolean;
  validCompletion: Record<string, string> | null;
}

export interface SatLiteral {
  decisionId: string;
  optionId: string;
  negated: boolean;
}

export interface SatConstraintRule {
  id: string;
  kind: "constraint";
  message: string;
  literals: SatLiteral[];
}

export interface ConstraintGraphAstNodeEntry {
  expression: string;
  source: "frontmatter" | "body";
  position?: Position;
  parsedAst: Record<string, unknown>;
}

export interface XspecConstraintGraph {
  expressions: string[];
  astNodes: ConstraintGraphAstNodeEntry[];
  domainClauses: SatLiteral[][];
  constraintRules: SatConstraintRule[];
  resolved: ResolvedDecisionState;
  referencedDecisions: string[];
}

export interface OffsetEdit {
  startOffset: number;
  endOffset: number;
  newText: string;
}

export interface ParsedXspecAstResult {
  tree: MdastRoot;
  file: VFile;
  metadata: ValidatedXspecMetadata;
  constraintGraph: XspecConstraintGraph;
  frontmatterOffsets: XspecFrontmatterOffsets;
}

export interface MaterializeResult {
  output: string;
  edits: OffsetEdit[];
  materializedIds: string[];
  remainingIds: string[];
  isFullyMaterialized: boolean;
}

export interface HastRenderOptions {
  metadata?: ValidatedXspecMetadata;
  resolved?: ResolvedDecisionState;
  materializedSet?: Set<string>;
  highlightReactive?: boolean;
  includeInactiveWhen?: boolean;
  applyTheme?: boolean;
}

export type XspecMdastTree = MdastRoot;
export type XspecHastTree = HastRoot;
export type XspecContainerChild = BlockContent | DefinitionContent | RootContent | PhrasingContent;

declare module "mdast" {
  interface RootContentMap {
    decision: DecisionNode;
    choice: ChoiceNode;
    when: WhenNode;
    constraint: ConstraintNode;
  }

  interface PhrasingContentMap {
    decision: DecisionNode;
    choice: ChoiceNode;
    when: WhenNode;
    constraint: ConstraintNode;
  }

  interface BlockContentMap {
    when: WhenNode;
    constraint: ConstraintNode;
  }
}

declare module "vfile" {
  interface DataMap {
    xspecMetadata?: ValidatedXspecMetadata;
    xspecConstraintGraph?: XspecConstraintGraph;
    xspecFrontmatterOffsets?: XspecFrontmatterOffsets;
  }
}
