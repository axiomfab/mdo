import test from "node:test";
import assert from "node:assert/strict";
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkFrontmatter from "remark-frontmatter";
import remarkGfm from "remark-gfm";
import { VFile } from "vfile";
import { remarkDecisions } from "../src/remark-decisions.mjs";
import { remarkConstraintGraph } from "../src/remark-constraint-graph.mjs";

const GRAPH_DOC = `---
title: "Constraint Graph Test"
version: "0.1.0"
decisions:
  runtime:
    label: "Runtime"
    status: "open"
    selected: "edge"
    options:
      edge:
        label: "Edge Worker"
        summary: "V8 Isolate runtime"
        pros: ["Zero cold start"]
        cons: ["Limited native bindings"]
      container:
        label: "Linux Container"
        summary: "Full POSIX host"
        pros: ["Any binary"]
        cons: ["Container image size"]
  store:
    label: "State Store"
    status: "open"
    selected: null
    options:
      kv:
        label: "Edge KV"
        pros: ["Global low latency"]
        cons: ["Eventual consistency"]
      postgres:
        label: "PostgreSQL"
        pros: ["ACID transactions"]
        cons: ["Connection pooling needed"]
constraints:
  - "runtime == container => store == postgres"
---

# Deployment

Deploy on <Decision id="runtime" /> (<Choice id="runtime" />) with <Decision id="store" />.

<Constraint expr="runtime == edge => store == kv" />

<When expr="runtime == edge && store == kv">
Edge mode enabled.
</When>
`;

function runGraphPipeline(rawSource, pluginOptions = {}) {
  const processor = unified()
    .use(remarkParse)
    .use(remarkFrontmatter, ["yaml"])
    .use(remarkGfm)
    .use(remarkDecisions)
    .use(remarkConstraintGraph, pluginOptions);

  const file = new VFile(rawSource);
  const tree = processor.parse(file);
  const transformed = processor.runSync(tree, file);
  return { tree: transformed, file };
}

test("remarkConstraintGraph — happy path attaches metadata, offsets, and SAT graph to file.data", () => {
  const { file } = runGraphPipeline(GRAPH_DOC);
  assert.ok(file.data.mdoFrontmatterOffsets);
  assert.ok(file.data.mdoMetadata);
  assert.ok(file.data.mdoConstraintGraph);

  const graph = /** @type {import("../src/ast-types.d.ts").MdoConstraintGraph} */ (
    file.data.mdoConstraintGraph
  );
  assert.deepEqual(graph.expressions, [
    "runtime == container => store == postgres",
    "runtime == edge => store == kv",
  ]);
  assert.equal(graph.astNodes.length, 2);
  assert.equal(graph.astNodes[0].source, "frontmatter");
  assert.equal(graph.astNodes[1].source, "body");
  assert.ok(graph.domainClauses.length > 0);
  assert.ok(graph.constraintRules.length > 0);
  assert.deepEqual(new Set(graph.referencedDecisions), new Set(["runtime", "store"]));
  // runtime == edge + body constraint implies store == kv
  assert.equal(graph.resolved.effectiveSelections.store, "kv");
});

test("remarkConstraintGraph — happy path supports explicit metadata and overrides", () => {
  const { file } = runGraphPipeline(GRAPH_DOC, {
    overrides: { runtime: "container" },
  });
  const graph = /** @type {import("../src/ast-types.d.ts").MdoConstraintGraph} */ (
    file.data.mdoConstraintGraph
  );
  assert.equal(graph.resolved.effectiveSelections.runtime, "container");
  assert.equal(graph.resolved.effectiveSelections.store, "postgres");

  const parsed = runGraphPipeline(GRAPH_DOC);
  const bodyProcessor = unified()
    .use(remarkParse)
    .use(remarkDecisions)
    .use(remarkConstraintGraph, { metadata: parsed.file.data.mdoMetadata });
  const bodyFile = new VFile('Body only <Decision id="runtime" />.');
  const bodyTree = bodyProcessor.parse(bodyFile);
  bodyProcessor.runSync(bodyTree, bodyFile);
  assert.ok(bodyFile.data.mdoConstraintGraph);
  assert.deepEqual(
    /** @type {import("../src/ast-types.d.ts").MdoConstraintGraph} */ (
      bodyFile.data.mdoConstraintGraph
    ).referencedDecisions,
    ["runtime", "store"]
  );
});

test("remarkConstraintGraph — failure path 1: rejects invalid plugin options, tree, or VFile", () => {
  // @ts-expect-error testing runtime check
  assert.throws(() => remarkConstraintGraph(null), {
    name: "TypeError",
    message: /remarkConstraintGraph options must be a plain object/,
  });
  // @ts-expect-error testing runtime check
  assert.throws(() => remarkConstraintGraph({ metadata: "bad" }), {
    name: "TypeError",
    message: /options\.metadata must be a plain object/,
  });
  // @ts-expect-error testing runtime check
  assert.throws(() => remarkConstraintGraph({ overrides: [] }), {
    name: "TypeError",
    message: /options\.overrides must be a plain object/,
  });

  const transformer = remarkConstraintGraph();
  // @ts-expect-error testing runtime check
  assert.throws(() => transformer({ type: "paragraph", children: [] }, new VFile("hi")), {
    name: "TypeError",
    message: /expected a valid mdast Root tree/,
  });
  // @ts-expect-error testing runtime check
  assert.throws(() => transformer({ type: "root", children: [] }, { data: null }), {
    name: "TypeError",
    message: /requires a valid VFile with a data map/,
  });
});

test("remarkConstraintGraph — failure path 2: rejects unknown decisions, options, and invalid Constraint expressions", () => {
  assert.throws(
    () => runGraphPipeline(GRAPH_DOC.replace('<Decision id="store" />', '<Decision id="ghost" />')),
    { message: /<Decision id="ghost" \/> references unknown decision 'ghost'/ }
  );
  assert.throws(
    () => runGraphPipeline(GRAPH_DOC.replace('<Choice id="runtime" />', '<Choice id="ghost" />')),
    { message: /<Choice id="ghost" \/> references unknown decision 'ghost'/ }
  );
  assert.throws(
    () => runGraphPipeline(GRAPH_DOC.replace('<When expr="runtime == edge && store == kv">', '<When expr="runtime == bogus">')),
    { message: /references unknown option 'bogus'/ }
  );
  assert.throws(
    () => runGraphPipeline(GRAPH_DOC.replace('<When expr="runtime == edge && store == kv">', '<When expr="unknown_dec == edge">')),
    { message: /references unknown decision 'unknown_dec'/ }
  );
  assert.throws(
    () => runGraphPipeline(GRAPH_DOC.replace('runtime == edge => store == kv', 'unknown == edge')),
    { message: /CRITICAL:/ }
  );
});

test("remarkConstraintGraph — validates 1-to-1 <Permutation>/<Item> mapping and extracts leading heading labels", () => {
  const modeBDoc = `---
title: "Mode B Validation"
version: "0.1.0"
decisions:
  section_order:
    label: "Document Section Order"
    type: permutation
    status: open
    selected: null
    items: [context, threat_model, architecture]
constraints:
  - "section_order.context.pos == 1"
  - "section_order.threat_model before section_order.architecture"
---

<Permutation id="section_order">
  <Item id="context">
  ## Context & Goals
  Baseline goals.
  </Item>
  <Item id="threat_model">
  ## Threat Model
  Trust boundaries.
  </Item>
  <Item id="architecture">
  ## Architecture
  Core topology.
  </Item>
</Permutation>
`;

  const { file } = runGraphPipeline(modeBDoc);
  const items = file.data.mdoMetadata.decisions.section_order.items;
  assert.equal(items.context.label, "Context & Goals");
  assert.equal(items.threat_model.label, "Threat Model");
  assert.equal(items.architecture.label, "Architecture");
  assert.ok(file.data.mdoConstraintGraph.referencedDecisions.includes("section_order"));

  // Explicit Mode A labels take precedence over heading text
  const explicitLabelDoc = modeBDoc.replace(
    "    items: [context, threat_model, architecture]",
    '    items:\n      context:\n        label: "Explicit Context"\n      threat_model:\n        label: "Threat Model"\n      architecture:\n        label: "Architecture"'
  );
  assert.equal(
    runGraphPipeline(explicitLabelDoc).file.data.mdoMetadata.decisions.section_order.items.context.label,
    "Explicit Context"
  );

  // Failure paths: unknown decision, non-permutation decision, unknown item, duplicate item, missing item
  assert.throws(
    () => runGraphPipeline(modeBDoc.replace('<Permutation id="section_order">', '<Permutation id="ghost">')),
    { message: /references unknown decision 'ghost'/ }
  );
  assert.throws(
    () =>
      runGraphPipeline(
        modeBDoc.replace(
          '  section_order:',
          '  other:\n    label: "Other"\n    status: open\n    selected: null\n    options:\n      a: { label: "A" }\n      b: { label: "B" }\n  section_order:'
        ).replace('<Permutation id="section_order">', '<Permutation id="other">')
      ),
    { message: /requires decision 'other' to have type 'permutation'/ }
  );
  assert.throws(
    () => runGraphPipeline(modeBDoc.replace('<Item id="rollout">', '<Item id="unknown">').replace('<Item id="architecture">', '<Item id="unknown_item">')),
    { message: /references unknown item 'unknown_item'/ }
  );
  assert.throws(
    () => runGraphPipeline(modeBDoc.replace('<Item id="architecture">', '<Item id="context">')),
    { message: /Duplicate <Item id="context">/ }
  );
  assert.throws(
    () => runGraphPipeline(modeBDoc.replace(/  <Item id="architecture">[\s\S]*?<\/Item>\n/, "")),
    { message: /is missing <Item> block\(s\) for \[architecture\]/ }
  );
});
