import test from "node:test";
import assert from "node:assert/strict";
import { parseXspecAst } from "../src/compiler.mjs";
import {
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

<When decision="lang" is="ts">
TypeScript branch active.
</When>

<When decision="lang" is="rust">
Rust branch hidden by default.
</When>

<script>alert("xss")</script>
`;

test("matchesWhenCondition — happy path (is, in, not, undecided, resolved override) and failure paths", () => {
  const parsed = parseXspecAst(REHYPE_SPEC);
  const { metadata, constraintGraph } = parsed;

  assert.equal(
    matchesWhenCondition(
      { type: "when", decision: "lang", operator: "is", values: ["ts"], children: [] },
      metadata
    ),
    true
  );
  assert.equal(
    matchesWhenCondition(
      { type: "when", decision: "lang", operator: "in", values: ["rust", "ts"], children: [] },
      metadata
    ),
    true
  );
  assert.equal(
    matchesWhenCondition(
      { type: "when", decision: "lang", operator: "not", values: ["rust"], children: [] },
      metadata
    ),
    true
  );
  // cache is open & selected: null, implied to redis by constraintGraph.resolved
  assert.equal(
    matchesWhenCondition(
      { type: "when", decision: "cache", operator: "is", values: ["redis"], children: [] },
      metadata
    ),
    false
  );
  assert.equal(
    matchesWhenCondition(
      { type: "when", decision: "cache", operator: "is", values: ["redis"], children: [] },
      metadata,
      constraintGraph.resolved
    ),
    true
  );

  assert.throws(
    // @ts-expect-error testing runtime check
    () => matchesWhenCondition({ type: "paragraph" }, metadata),
    { name: "TypeError", message: /requires a valid WhenNode/ }
  );
  assert.throws(
    () =>
      matchesWhenCondition(
        { type: "when", decision: "unknown_id", operator: "is", values: ["a"], children: [] },
        metadata
      ),
    { message: /Unknown decision 'unknown_id'/ }
  );
  assert.throws(
    () =>
      matchesWhenCondition(
        { type: "when", decision: "lang", operator: "is", values: ["ts"], children: [] },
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
