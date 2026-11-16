import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { unified } from "unified";
import rehypeStringify from "rehype-stringify";
import { parseXspecAst } from "../src/compiler.mjs";
import {
  renderFormulaHast,
  renderFormulaHtml,
  matchesWhenCondition,
  resolveChoiceValue,
  createXspecToHastHandlers,
  applyXspecHastTheme,
  mdastToXspecHast,
  renderMdastToHtml,
} from "../src/rehype-xspec.mjs";

const REHYPE_SPEC = `---
title: "Rehype Test Spec"
version: "0.1.0"
decisions:
  lang:
    label: "Programming Language"
    status: "locked"
    selected: "ts"
    rationale: "Type safety across AST plugins."
    options:
      ts:
        label: "TypeScript"
        summary: "Typed JS superset"
        pros: ["Static analysis"]
        cons: ["Compile step"]
        tokens:
          pkg: "npm"
      rust:
        label: "Rust"
        summary: "Systems language"
        pros: ["Zero GC"]
        cons: ["Slower compiles"]
        tokens:
          pkg: "cargo"
  cache:
    label: "Cache"
    status: "open"
    selected: null
    options:
      redis:
        label: "Redis"
        summary: "Shared store"
        pros: ["Clustered"]
        cons: ["Ops overhead"]
        tokens:
          mode: "remote"
      mem:
        label: "In-Memory"
        summary: "Local cache"
        pros: ["Fast"]
        cons: ["Volatile"]
        tokens:
          mode: "local"
constraints:
  - "lang == ts => cache == redis"
---

# Architecture <Decision id="lang" />

Use <Choice id="lang" field="pkg" /> with [Docs](https://example.com) and <Decision id="cache" /> (<Choice id="cache" field="mode" />).

<Constraint expr="lang == rust => cache == mem" />

<When expr="lang == ts">
TypeScript branch active.
</When>

<When expr="lang == rust">
Rust branch hidden by default.
</When>

<script>alert("xss")</script>
`;

test("matchesWhenCondition — happy path (boolean expr, SAT-entailed null, undecided) and failure paths", () => {
  const parsed = parseXspecAst(REHYPE_SPEC);
  const { metadata, constraintGraph } = parsed;

  assert.equal(
    matchesWhenCondition(
      { type: "when", expression: "lang == ts", openRaw: "", closeRaw: "</When>", children: [] },
      metadata
    ),
    true
  );
  assert.equal(
    matchesWhenCondition(
      {
        type: "when",
        expression: "lang == rust || lang == ts",
        openRaw: "",
        closeRaw: "</When>",
        children: [],
      },
      metadata
    ),
    true
  );
  assert.equal(
    matchesWhenCondition(
      { type: "when", expression: "lang != rust", openRaw: "", closeRaw: "</When>", children: [] },
      metadata
    ),
    true
  );
  // cache is open & selected: null, so under raw metadata without SAT implication it is contingent (not strictly true)
  // unless SAT constraints entail it: note lang == ts => cache == redis IS in metadata.constraints,
  // so SAT knows cache == redis is ALREADY entailed even when cache is null!
  assert.equal(
    matchesWhenCondition(
      { type: "when", expression: "cache == redis", openRaw: "", closeRaw: "</When>", children: [] },
      metadata
    ),
    true
  );
  assert.equal(
    matchesWhenCondition(
      { type: "when", expression: "cache == redis", openRaw: "", closeRaw: "</When>", children: [] },
      metadata,
      constraintGraph.resolved
    ),
    true
  );
  // With unconstrained metadata (no implication forcing cache), cache == redis is contingent -> false
  const unconstrainedMeta = { ...metadata, constraints: [] };
  assert.equal(
    matchesWhenCondition(
      { type: "when", expression: "cache == redis", openRaw: "", closeRaw: "</When>", children: [] },
      unconstrainedMeta
    ),
    false
  );

  assert.throws(
    // @ts-expect-error testing runtime check
    () => matchesWhenCondition({ type: "paragraph" }, metadata),
    { name: "TypeError", message: /requires a valid WhenNode/ }
  );
  assert.throws(
    () =>
      matchesWhenCondition(
        {
          type: "when",
          expression: "unknown_id == a",
          openRaw: "",
          closeRaw: "</When>",
          children: [],
        },
        metadata
      ),
    { message: /unknown decision 'unknown_id'/ }
  );
  assert.throws(
    () =>
      matchesWhenCondition(
        { type: "when", expression: "lang == ts", openRaw: "", closeRaw: "</When>", children: [] },
        metadata,
        // @ts-expect-error testing runtime check
        { bad: true }
      ),
    { name: "TypeError", message: /invalid resolved state/ }
  );
});

test("resolveChoiceValue — happy path (label, summary, token, undecided) and failure paths", () => {
  const parsed = parseXspecAst(REHYPE_SPEC);
  const { metadata, constraintGraph } = parsed;

  assert.equal(
    resolveChoiceValue({ type: "choice", id: "lang", field: "label", raw: "" }, metadata),
    "TypeScript"
  );
  assert.equal(
    resolveChoiceValue({ type: "choice", id: "lang", field: "summary", raw: "" }, metadata),
    "Typed JS superset"
  );
  assert.equal(
    resolveChoiceValue({ type: "choice", id: "lang", field: "pkg", raw: "" }, metadata),
    "npm"
  );
  assert.equal(
    resolveChoiceValue({ type: "choice", id: "cache", field: "mode", raw: "" }, metadata),
    null
  );
  assert.equal(
    resolveChoiceValue(
      { type: "choice", id: "cache", field: "mode", raw: "" },
      metadata,
      constraintGraph.resolved
    ),
    "remote"
  );

  assert.throws(
    // @ts-expect-error testing runtime check
    () => resolveChoiceValue({ type: "decision", id: "lang" }, metadata),
    { name: "TypeError", message: /requires a valid ChoiceNode/ }
  );
  assert.throws(
    () =>
      resolveChoiceValue({ type: "choice", id: "missing_dec", field: "label", raw: "" }, metadata),
    { message: /Unknown decision 'missing_dec'/ }
  );
  assert.throws(
    () =>
      resolveChoiceValue({ type: "choice", id: "lang", field: "missing_field", raw: "" }, metadata),
    { message: /Missing field 'missing_field'/ }
  );
});

test("createXspecToHastHandlers, applyXspecHastTheme, mdastToXspecHast, and renderMdastToHtml — happy paths and security", () => {
  const parsed = parseXspecAst(REHYPE_SPEC);
  const handlers = createXspecToHastHandlers({
    metadata: parsed.metadata,
    resolved: parsed.constraintGraph.resolved,
    highlightReactive: true,
  });
  assert.equal(typeof handlers.decision, "function");
  assert.equal(typeof handlers.choice, "function");
  assert.equal(typeof handlers.when, "function");
  assert.equal(typeof handlers.constraint, "function");

  const defaultHtml = renderMdastToHtml(parsed.tree, {
    metadata: parsed.metadata,
    resolved: parsed.constraintGraph.resolved,
    highlightReactive: true,
  });
  assert.match(defaultHtml, /<xspec-decision[^>]*data-decision-id="lang"/);
  assert.match(defaultHtml, /data-decision-trigger="lang"/);
  assert.match(defaultHtml, /aria-label="Locked"/);
  assert.doesNotMatch(defaultHtml, /🔒/);
  assert.match(defaultHtml, /<xspec-choice[^>]*data-choice-id="lang"/);
  assert.match(defaultHtml, /xspec-reactive-highlight/);
  assert.match(defaultHtml, /TypeScript branch active/);
  assert.doesNotMatch(defaultHtml, /Rust branch hidden by default/);
  assert.match(defaultHtml, /<xspec-constraint\b[\s\S]*?data-source="body" hidden><\/xspec-constraint>/);
  assert.match(defaultHtml, /xspec-heading xspec-h1/);
  assert.match(defaultHtml, /target="_blank"/);
  assert.match(defaultHtml, /rel="noopener noreferrer"/);
  // Zero allowDangerousHtml ensures raw <script> tags do not pass through
  assert.doesNotMatch(defaultHtml, /<script>alert/);

  const materializedAndInactiveHtml = renderMdastToHtml(parsed.tree, {
    metadata: parsed.metadata,
    resolved: parsed.constraintGraph.resolved,
    materializedSet: new Set(["lang"]),
    includeInactiveWhen: true,
    applyTheme: false,
  });
  assert.match(materializedAndInactiveHtml, /data-unmaterialize="lang"/);
  assert.match(materializedAndInactiveHtml, /Rust branch hidden by default/);
  assert.match(materializedAndInactiveHtml, /xspec-when-inactive/);
  assert.doesNotMatch(materializedAndInactiveHtml, /xspec-heading/);

  const unthemedHast = mdastToXspecHast(parsed.tree, {
    metadata: parsed.metadata,
    applyTheme: false,
  });
  const themedHast = applyXspecHastTheme(unthemedHast);
  assert.equal(themedHast.type, "root");
});

test("rehype-xspec exports — failure paths reject invalid trees, handlers contexts, and options", () => {
  const parsed = parseXspecAst(REHYPE_SPEC);

  assert.throws(
    // @ts-expect-error testing runtime check
    () => createXspecToHastHandlers(null),
    { name: "TypeError", message: /requires an options context object/ }
  );
  assert.throws(
    () =>
      createXspecToHastHandlers({
        metadata: parsed.metadata,
        // @ts-expect-error testing runtime check
        materializedSet: ["lang"],
      }),
    { name: "TypeError", message: /materializedSet must be a Set/ }
  );

  assert.throws(
    // @ts-expect-error testing runtime check
    () => applyXspecHastTheme({ type: "element", tagName: "p", children: [] }),
    { name: "TypeError", message: /requires a valid HAST Root tree/ }
  );
  assert.throws(
    // @ts-expect-error testing runtime check
    () => applyXspecHastTheme(null),
    { name: "TypeError", message: /requires a valid HAST Root tree/ }
  );

  assert.throws(
    // @ts-expect-error testing runtime check
    () => mdastToXspecHast({ type: "paragraph", children: [] }, { metadata: parsed.metadata }),
    { name: "TypeError", message: /requires a valid mdast Root tree/ }
  );
  assert.throws(
    () =>
      renderMdastToHtml(parsed.tree, {
        metadata: parsed.metadata,
        // @ts-expect-error testing runtime check
        highlightReactive: "yes",
      }),
    { name: "TypeError", message: /highlightReactive must be a boolean/ }
  );
});

test("renderMdastToHtml Option 2 SAT branch grouping — splits adjacent protocol/store groups, marks cardinality, and emits inline peek badges", () => {
  const groupedDoc = `---
title: "SAT Grouping Spec"
version: "0.1.0"
decisions:
  protocol:
    label: "Wire Protocol"
    status: "open"
    selected: null
    options:
      grpc:
        label: "gRPC"
        pros: ["Fast"]
        cons: ["Binary"]
      http_json:
        label: "HTTP+JSON"
        pros: ["Simple"]
        cons: ["Verbose"]
  store:
    label: "Local Store"
    status: "open"
    selected: null
    options:
      sqlite:
        label: "SQLite"
        pros: ["Zero ops"]
        cons: ["Single writer"]
      rocksdb:
        label: "RocksDB"
        pros: ["LSM"]
        cons: ["C++ deps"]
      duckdb:
        label: "DuckDB"
        pros: ["OLAP"]
        cons: ["Micro-batch"]
---

Supports <When expr="protocol == grpc">HTTP/2 streaming</When> transport.

<When expr="protocol == http_json">
HTTP JSON contract.
</When>

<When expr="protocol == grpc">
gRPC binary framing contract.
</When>

<When expr="store == sqlite">
SQLite WAL config.
</When>

<When expr="store == rocksdb">
RocksDB TTL config.
</When>
`;
  const parsed = parseXspecAst(groupedDoc);
  const html = renderMdastToHtml(parsed.tree, {
    metadata: parsed.metadata,
    resolved: parsed.constraintGraph.resolved,
  });

  // Inline contingent <When> renders collapsed ? if badge with boxed parameter pill + hidden inline preview
  assert.match(html, /class="xspec-when-inline-badge"/);
  assert.match(html, /<span class="xspec-when-inline-prefix">\? if <\/span>/);
  assert.match(html, /class="xspec-formula"/);
  assert.match(
    html,
    /<span class="xspec-formula-atom" title="Wire Protocol = gRPC" data-decision-id="protocol" data-option-id="grpc"><span class="xspec-formula-val">gRPC<\/span><\/span>/
  );
  assert.match(html, /class="xspec-when-inline-preview hidden"/);

  // Adjacent protocol (2 of 2 -> exactly_one) and store (2 of 3 -> at_most_one) split into two <xspec-when-group> elements
  const groups = Array.from(html.matchAll(/<xspec-when-group\b[^>]*>/g)).map((m) => m[0]);
  assert.equal(groups.length, 2);
  assert.match(groups[0], /data-cardinality="exactly_one"/);
  assert.match(groups[0], /data-branch-count="2"/);
  assert.match(groups[1], /data-cardinality="at_most_one"/);
  assert.match(groups[1], /data-branch-count="2"/);

  assert.match(html, /1 of 2 branches pending Wire Protocol:/);
  assert.match(html, /class="xspec-when-branch-btn" title="Wire Protocol = gRPC" data-decision-id="protocol"/);
  assert.match(html, /0–1 of 2 branches pending Local Store:/);
});

test("renderFormulaHast — happy path renders boxed atoms, operators, parentheses & failure paths reject invalid inputs", () => {
  const { metadata } = parseXspecAst(REHYPE_SPEC);
  const formulaTree = renderFormulaHast(
    "(lang == ts || lang == rust) && cache != mem",
    metadata.decisions
  );
  const formulaHtml = String(
    unified()
      .use(rehypeStringify)
      .stringify({ type: "root", children: [formulaTree] })
  );

  assert.match(formulaHtml, /class="xspec-formula"/);
  assert.match(formulaHtml, /<span class="xspec-formula-paren">\(<\/span>/);
  assert.match(
    formulaHtml,
    /<span class="xspec-formula-atom" title="Programming Language = TypeScript" data-decision-id="lang" data-option-id="ts"><span class="xspec-formula-val">TypeScript<\/span><\/span>/
  );
  assert.match(formulaHtml, /<span class="xspec-formula-op">or<\/span>/);
  assert.match(formulaHtml, /<span class="xspec-formula-op">and<\/span>/);
  assert.match(
    formulaHtml,
    /<span class="xspec-formula-atom xspec-formula-atom-neg" title="Cache ≠ In-Memory" data-decision-id="cache" data-option-id="mem"><span class="xspec-formula-val">In-Memory<\/span><\/span>/
  );

  // Failure path 1: empty / non-string expression
  assert.throws(() => renderFormulaHast("   ", metadata.decisions), {
    name: "TypeError",
    message: /requires a non-empty formula string/,
  });
  // @ts-expect-error testing runtime check
  assert.throws(() => renderFormulaHast(null, metadata.decisions), {
    name: "TypeError",
    message: /requires a non-empty formula string/,
  });

  // Failure path 2: non-object decisions or invalid decision/expression
  // @ts-expect-error testing runtime check
  assert.throws(() => renderFormulaHast("lang == ts", null), {
    name: "TypeError",
    message: /requires a decisions map/,
  });
  assert.throws(() => renderFormulaHast("ghost == opt", metadata.decisions), {
    message: /unknown decision 'ghost'/,
  });

  // renderFormulaHtml happy path & failure paths
  const directHtml = renderFormulaHtml("lang == ts => cache == redis", metadata.decisions);
  assert.match(directHtml, /<span class="xspec-formula-atom" title="Programming Language = TypeScript"/);
  assert.match(directHtml, /<span class="xspec-formula-op">⇒<\/span>/);
  assert.throws(() => renderFormulaHtml("", metadata.decisions), {
    name: "TypeError",
    message: /requires a non-empty formula string/,
  });
  // @ts-expect-error testing runtime check
  assert.throws(() => renderFormulaHtml("lang == ts", null), {
    name: "TypeError",
    message: /requires a decisions map/,
  });
});

test("starter-template.opt.md strips settled 0/1 clauses and narrows Section 3 when exposure is selected", () => {
  const starterRaw = fs.readFileSync("examples/starter-template.opt.md", "utf8");

  // With exposure = null, rate_limiter = null, auth_mode = jwt_oidc -> Section 3 shows compound boxed formulas,
  // with auth_mode == mtls eliminated and (exposure != public_edge && exposure != partner_b2b) collapsed
  const initialParsed = parseXspecAst(starterRaw, {
    overrides: { auth_mode: "jwt_oidc", rate_limiter: null, exposure: null },
  });
  const initialHtml = renderMdastToHtml(initialParsed.tree, {
    metadata: initialParsed.metadata,
    resolved: initialParsed.constraintGraph.resolved,
  });
  assert.match(initialHtml, /xspec-when-group-compound/);
  assert.match(initialHtml, /class="xspec-when-branch-btn xspec-when-branch-formula"/);
  assert.match(initialHtml, /class="xspec-when-branch-chevron"/);
  assert.match(initialHtml, /data-option-id="internal_mesh"/);
  assert.doesNotMatch(initialHtml, /Mutual TLS \(SPIFFE\)/);

  // When exposure = internal_mesh is chosen, Section 3 eliminates exposure atoms completely
  // and narrows the remaining 2 branches down to Rate Limiting Strategy chips!
  const withMeshParsed = parseXspecAst(starterRaw, {
    overrides: { auth_mode: "jwt_oidc", rate_limiter: null, exposure: "internal_mesh" },
  });
  const withMeshHtml = renderMdastToHtml(withMeshParsed.tree, {
    metadata: withMeshParsed.metadata,
    resolved: withMeshParsed.constraintGraph.resolved,
  });
  const sec3Idx = withMeshHtml.indexOf("when-group-1");
  assert.ok(sec3Idx >= 0);
  const sec3Html = withMeshHtml.slice(sec3Idx);
  assert.match(sec3Html, /1 of 2 branches pending Rate Limiting Strategy:/);
  assert.doesNotMatch(sec3Html, /xspec-when-group-compound/);
  assert.doesNotMatch(sec3Html, /Ingress Exposure/);
  assert.doesNotMatch(sec3Html, /Mutual TLS/);
});
