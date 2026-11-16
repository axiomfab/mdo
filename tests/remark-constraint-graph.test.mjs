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
        tokens:
          target: "wasm32"
      container:
        label: "Linux Container"
        summary: "Full POSIX host"
        pros: ["Any binary"]
        cons: ["Container image size"]
        tokens:
          target: "linux/amd64"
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

Deploy on <Decision id="runtime" /> targeting <Choice id="runtime" field="target" /> with <Decision id="store" />.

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
  assert.ok(file.data.xspecFrontmatterOffsets);
  assert.ok(file.data.xspecMetadata);
  assert.ok(file.data.xspecConstraintGraph);

  const graph = /** @type {import("../src/ast-types.d.ts").XspecConstraintGraph} */ (
    file.data.xspecConstraintGraph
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
  const graph = /** @type {import("../src/ast-types.d.ts").XspecConstraintGraph} */ (
    file.data.xspecConstraintGraph
  );
  assert.equal(graph.resolved.effectiveSelections.runtime, "container");
  assert.equal(graph.resolved.effectiveSelections.store, "postgres");

  const parsed = runGraphPipeline(GRAPH_DOC);
  const bodyProcessor = unified()
    .use(remarkParse)
    .use(remarkDecisions)
    .use(remarkConstraintGraph, { metadata: parsed.file.data.xspecMetadata });
  const bodyFile = new VFile('Body only <Decision id="runtime" />.');
  const bodyTree = bodyProcessor.parse(bodyFile);
  bodyProcessor.runSync(bodyTree, bodyFile);
  assert.ok(bodyFile.data.xspecConstraintGraph);
  assert.deepEqual(
    /** @type {import("../src/ast-types.d.ts").XspecConstraintGraph} */ (
      bodyFile.data.xspecConstraintGraph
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

test("remarkConstraintGraph — failure path 2: rejects unknown decisions, options, missing Choice fields, and invalid Constraint expressions", () => {
  assert.throws(
    () => runGraphPipeline(GRAPH_DOC.replace('<Decision id="store" />', '<Decision id="ghost" />')),
    { message: /<Decision id="ghost" \/> references unknown decision 'ghost'/ }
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
    () => runGraphPipeline(GRAPH_DOC.replace('field="target"', 'field="missing_tok"')),
    { message: /requires token 'missing_tok' on every option/ }
  );
  assert.throws(
    () => runGraphPipeline(GRAPH_DOC.replace('runtime == edge => store == kv', 'unknown == edge')),
    { message: /CRITICAL:/ }
  );
});
