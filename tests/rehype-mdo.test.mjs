import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { unified } from "unified";
import rehypeStringify from "rehype-stringify";
import { parseMdoAst } from "../src/compiler.mjs";
import { resolveDecisionState } from "../src/schema.mjs";
import {
  renderFormulaHast,
  renderFormulaHtml,
  matchesWhenCondition,
  resolveChoiceValue,
  createMdoToHastHandlers,
  applyMdoHastTheme,
  mdastToMdoHast,
  renderMdastToHtml,
  buildImpliedIconElement,
  IMPLIED_ICON_SVG,
} from "../src/rehype-mdo.mjs";

const REHYPE_DOC = `---
title: "Rehype Test Document"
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
      rust:
        label: "Rust"
        summary: "Systems language"
        pros: ["Zero GC"]
        cons: ["Slower compiles"]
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
      mem:
        label: "In-Memory"
        summary: "Local cache"
        pros: ["Fast"]
        cons: ["Volatile"]
constraints:
  - "lang == ts => cache == redis"
---

# Architecture <Decision id="lang" />

Use <Choice id="lang" /> with [Docs](https://example.com) and <Decision id="cache" /> (<Choice id="cache" />).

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
  const parsed = parseMdoAst(REHYPE_DOC);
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

test("resolveChoiceValue — happy path (label, undecided) and failure paths", () => {
  const parsed = parseMdoAst(REHYPE_DOC);
  const { metadata, constraintGraph } = parsed;

  assert.equal(
    resolveChoiceValue({ type: "choice", id: "lang", raw: "" }, metadata),
    "TypeScript"
  );
  assert.equal(
    resolveChoiceValue({ type: "choice", id: "cache", raw: "" }, metadata),
    null
  );
  assert.equal(
    resolveChoiceValue(
      { type: "choice", id: "cache", raw: "" },
      metadata,
      constraintGraph.resolved
    ),
    "Redis"
  );

  assert.throws(
    // @ts-expect-error testing runtime check
    () => resolveChoiceValue({ type: "decision", id: "lang" }, metadata),
    { name: "TypeError", message: /requires a valid ChoiceNode/ }
  );
  assert.throws(
    () =>
      resolveChoiceValue({ type: "choice", id: "missing_dec", raw: "" }, metadata),
    { message: /Unknown decision 'missing_dec'/ }
  );
});

test("createMdoToHastHandlers, applyMdoHastTheme, mdastToMdoHast, and renderMdastToHtml — happy paths and security", () => {
  const parsed = parseMdoAst(REHYPE_DOC);
  const handlers = createMdoToHastHandlers({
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
  assert.match(defaultHtml, /<mdo-decision[^>]*data-decision-id="lang"/);
  assert.match(defaultHtml, /data-decision-trigger="lang"/);
  assert.match(defaultHtml, /aria-label="Locked"/);
  assert.doesNotMatch(defaultHtml, /🔒/);
  assert.match(defaultHtml, /<mdo-choice[^>]*data-choice-id="lang"/);
  assert.match(defaultHtml, /mdo-reactive-highlight/);
  assert.match(defaultHtml, /TypeScript branch active/);
  assert.doesNotMatch(defaultHtml, /Rust branch hidden by default/);
  assert.match(defaultHtml, /<mdo-constraint\b[\s\S]*?data-source="body" hidden><\/mdo-constraint>/);
  assert.match(defaultHtml, /mdo-heading mdo-h1/);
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
  assert.match(materializedAndInactiveHtml, /mdo-when-inactive/);
  assert.doesNotMatch(materializedAndInactiveHtml, /mdo-heading/);

  const unthemedHast = mdastToMdoHast(parsed.tree, {
    metadata: parsed.metadata,
    applyTheme: false,
  });
  const themedHast = applyMdoHastTheme(unthemedHast);
  assert.equal(themedHast.type, "root");
});

test("renderMdastToHtml — renders <Value> as live range when open and resolved scalar when selected", () => {
  const valueDoc = `---
title: "BOM Live Value"
version: "1.0"
decisions:
  mcu:
    label: "MCU"
    status: open
    selected: null
    rationale: ""
    options:
      stm32:
        label: "STM32"
        summary: "ARM"
        attributes:
          cost_usd: 4.5
      esp32:
        label: "ESP32"
        summary: "WiFi"
        attributes:
          cost_usd: 2.0
  storage:
    label: "Storage"
    status: locked
    selected: flash
    rationale: "Fixed"
    options:
      flash:
        label: "Flash"
        summary: "NOR"
        attributes:
          cost_usd: 1.5
      sd:
        label: "SD"
        summary: "Card"
        attributes:
          cost_usd: 3.0
---
Total BOM cost: $<Value>sum(cost_usd)</Value>
`;

  const openParsed = parseMdoAst(valueDoc);
  const openHtml = renderMdastToHtml(openParsed.tree, {
    metadata: openParsed.metadata,
    resolved: openParsed.constraintGraph.resolved,
  });
  assert.match(openHtml, /<mdo-value[^>]*data-status="range"[^>]*data-min="3\.5"[^>]*data-max="6"/);
  assert.match(openHtml, /mdo-value-chip mdo-value-range[^>]*>3\.5 – 6<\/span>/);

  const selectedParsed = parseMdoAst(valueDoc, { overrides: { mcu: "stm32" } });
  const selectedHtml = renderMdastToHtml(selectedParsed.tree, {
    metadata: selectedParsed.metadata,
    resolved: selectedParsed.constraintGraph.resolved,
  });
  assert.match(selectedHtml, /<mdo-value[^>]*data-status="resolved"[^>]*data-value="6"/);
  assert.match(selectedHtml, /mdo-value-chip mdo-value-resolved[^>]*>6<\/span>/);

  const formattedDoc = valueDoc.replace(
    "Total BOM cost: $<Value>sum(cost_usd)</Value>",
    "Total BOM cost: $<Value format=\"0.00\">sum(cost_usd)</Value> (MCU: <Value expr=\"mcu.cost_usd\" format=\"$0.00\" />)"
  );
  const formattedOpenParsed = parseMdoAst(formattedDoc);
  const formattedOpenHtml = renderMdastToHtml(formattedOpenParsed.tree, {
    metadata: formattedOpenParsed.metadata,
    resolved: formattedOpenParsed.constraintGraph.resolved,
  });
  assert.match(formattedOpenHtml, /<mdo-value[^>]*data-format="0\.00"[^>]*>.*>3\.50 – 6\.00<\/span>/);
  assert.match(formattedOpenHtml, /<mdo-value[^>]*data-format="\$0\.00"[^>]*>.*>\$2\.00 – \$4\.50<\/span>/);

  const formattedResolvedParsed = parseMdoAst(formattedDoc, { overrides: { mcu: "stm32" } });
  const formattedResolvedHtml = renderMdastToHtml(formattedResolvedParsed.tree, {
    metadata: formattedResolvedParsed.metadata,
    resolved: formattedResolvedParsed.constraintGraph.resolved,
    materializedSet: new Set(["mcu", "storage"]),
  });
  assert.match(formattedResolvedHtml, /<mdo-value[^>]*data-format="0\.00"[^>]*data-materialized="true"[^>]*>6\.00<\/mdo-value>/);
  assert.match(formattedResolvedHtml, /<mdo-value[^>]*data-format="\$0\.00"[^>]*data-materialized="true"[^>]*>\$4\.50<\/mdo-value>/);
});

test("rehype-mdo exports — failure paths reject invalid trees, handlers contexts, and options", () => {
  const parsed = parseMdoAst(REHYPE_DOC);

  assert.throws(
    // @ts-expect-error testing runtime check
    () => createMdoToHastHandlers(null),
    { name: "TypeError", message: /requires an options context object/ }
  );
  assert.throws(
    () =>
      createMdoToHastHandlers({
        metadata: parsed.metadata,
        // @ts-expect-error testing runtime check
        materializedSet: ["lang"],
      }),
    { name: "TypeError", message: /materializedSet must be a Set/ }
  );

  assert.throws(
    // @ts-expect-error testing runtime check
    () => applyMdoHastTheme({ type: "element", tagName: "p", children: [] }),
    { name: "TypeError", message: /requires a valid HAST Root tree/ }
  );
  assert.throws(
    // @ts-expect-error testing runtime check
    () => applyMdoHastTheme(null),
    { name: "TypeError", message: /requires a valid HAST Root tree/ }
  );

  assert.throws(
    // @ts-expect-error testing runtime check
    () => mdastToMdoHast({ type: "paragraph", children: [] }, { metadata: parsed.metadata }),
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
title: "SAT Grouping Document"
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
  const parsed = parseMdoAst(groupedDoc);
  const html = renderMdastToHtml(parsed.tree, {
    metadata: parsed.metadata,
    resolved: parsed.constraintGraph.resolved,
  });

  // Inline contingent <When> renders collapsed ? if badge with boxed parameter pill + hidden inline preview
  assert.match(html, /class="mdo-when-inline-badge"/);
  assert.match(html, /<span class="mdo-when-inline-prefix">\? if <\/span>/);
  assert.match(html, /class="mdo-formula"/);
  assert.match(
    html,
    /<span class="mdo-formula-atom" title="Wire Protocol = gRPC" data-decision-id="protocol" data-option-id="grpc"><span class="mdo-formula-val">gRPC<\/span><\/span>/
  );
  assert.match(html, /class="mdo-when-inline-preview hidden"/);

  // Adjacent protocol (2 of 2 -> exactly_one) and store (2 of 3 -> at_most_one) split into two <mdo-when-group> elements
  const groups = Array.from(html.matchAll(/<mdo-when-group\b[^>]*>/g)).map((m) => m[0]);
  assert.equal(groups.length, 2);
  assert.match(groups[0], /data-cardinality="exactly_one"/);
  assert.match(groups[0], /data-branch-count="2"/);
  assert.match(groups[1], /data-cardinality="at_most_one"/);
  assert.match(groups[1], /data-branch-count="2"/);

  assert.match(html, /<span class="mdo-when-group-title"[^>]*><span class="mdo-when-amber-dot" aria-hidden="true"><\/span>Wire Protocol<\/span>/);
  assert.match(html, /class="mdo-when-branch-btn" data-decision-id="protocol"/);
  assert.doesNotMatch(html, /class="mdo-when-branch-btn"[^>]*\btitle=/);
  assert.match(html, /<span class="mdo-when-group-title"[^>]*><span class="mdo-when-amber-dot" aria-hidden="true"><\/span>Local Store<\/span>/);
  assert.doesNotMatch(html, /◇/);
  assert.doesNotMatch(html, /mdo-when-branch-caption/);
  assert.doesNotMatch(html, /Previewing undecided branch/);
});

test("renderFormulaHast — happy path renders boxed atoms, operators, parentheses & failure paths reject invalid inputs", () => {
  const { metadata } = parseMdoAst(REHYPE_DOC);
  const formulaTree = renderFormulaHast(
    "(lang == ts || lang == rust) && cache != mem",
    metadata.decisions
  );
  const formulaHtml = String(
    unified()
      .use(rehypeStringify)
      .stringify({ type: "root", children: [formulaTree] })
  );

  assert.match(formulaHtml, /class="mdo-formula"/);
  assert.match(formulaHtml, /<span class="mdo-formula-paren">\(<\/span>/);
  assert.match(
    formulaHtml,
    /<span class="mdo-formula-atom" title="Programming Language = TypeScript" data-decision-id="lang" data-option-id="ts"><span class="mdo-formula-val">TypeScript<\/span><\/span>/
  );
  assert.match(formulaHtml, /<span class="mdo-formula-op">or<\/span>/);
  assert.match(formulaHtml, /<span class="mdo-formula-op">and<\/span>/);
  assert.match(
    formulaHtml,
    /<span class="mdo-formula-atom mdo-formula-atom-neg" title="Cache ≠ In-Memory" data-decision-id="cache" data-option-id="mem"><span class="mdo-formula-val">In-Memory<\/span><\/span>/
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
  assert.match(directHtml, /<span class="mdo-formula-atom" title="Programming Language = TypeScript"/);
  assert.match(directHtml, /<span class="mdo-formula-op">⇒<\/span>/);
  assert.throws(() => renderFormulaHtml("", metadata.decisions), {
    name: "TypeError",
    message: /requires a non-empty formula string/,
  });
  // @ts-expect-error testing runtime check
  assert.throws(() => renderFormulaHtml("lang == ts", null), {
    name: "TypeError",
    message: /requires a decisions map/,
  });

  // Pseudo-Boolean weighted linear formula HAST rendering
  const pbHtml = renderFormulaHtml("2 * (lang == ts) + (cache == redis) <= 2", metadata.decisions);
  assert.match(pbHtml, /<span class="mdo-formula-num">2<\/span>/);
  assert.match(pbHtml, /<span class="mdo-formula-op">×<\/span>/);
  assert.match(pbHtml, /<span class="mdo-formula-op">\+<\/span>/);
  assert.match(pbHtml, /<span class="mdo-formula-op">≤<\/span>/);
  assert.match(pbHtml, /data-decision-id="lang" data-option-id="ts"/);

  // Attribute expressions `decision.attr` and `sum(attr)` render compact `.mdo-formula-attr` pills
  const attrDecisions = structuredClone(metadata.decisions);
  attrDecisions.lang.options.ts.attributes = { cost: 20 };
  attrDecisions.lang.options.rust.attributes = { cost: 50 };
  attrDecisions.cache.options.redis.attributes = { cost: 30 };
  attrDecisions.cache.options.mem.attributes = { cost: 5 };

  const attrFormulaHtml = renderFormulaHtml(
    "2 * lang.cost + sum(cost) - cache.cost <= 100",
    attrDecisions
  );
  assert.match(
    attrFormulaHtml,
    /<span class="mdo-formula-atom mdo-formula-attr" title="Programming Language\.cost" data-decision-id="lang"><span class="mdo-formula-val">Programming Language\.cost<\/span><\/span>/
  );
  assert.match(
    attrFormulaHtml,
    /<span class="mdo-formula-atom mdo-formula-attr" title="sum\(cost\)"><span class="mdo-formula-val">sum\(cost\)<\/span><\/span>/
  );
  assert.doesNotMatch(attrFormulaHtml, /\(sum\(cost\)\)/);
});

test("starter-template.opt.md strips settled 0/1 clauses and narrows Section 3 when exposure is selected", () => {
  const starterRaw = fs.readFileSync("examples/starter-template.opt.md", "utf8");

  const initialParsed = parseMdoAst(starterRaw, {
    overrides: { auth_mode: "jwt_oidc", rate_limiter: null, exposure: null },
  });
  const initialHtml = renderMdastToHtml(initialParsed.tree, {
    metadata: initialParsed.metadata,
    resolved: initialParsed.constraintGraph.resolved,
  });
  assert.match(initialHtml, /mdo-when-group-compound/);
  assert.match(initialHtml, /class="mdo-when-branch-btn mdo-when-branch-formula"/);
  assert.match(initialHtml, /class="mdo-when-branch-chevron"/);
  assert.match(initialHtml, /data-option-id="internal_mesh"/);
  assert.doesNotMatch(initialHtml, /Mutual TLS \(SPIFFE\)/);

  const withMeshParsed = parseMdoAst(starterRaw, {
    overrides: { auth_mode: "jwt_oidc", rate_limiter: null, exposure: "internal_mesh" },
  });
  const withMeshHtml = renderMdastToHtml(withMeshParsed.tree, {
    metadata: withMeshParsed.metadata,
    resolved: withMeshParsed.constraintGraph.resolved,
  });
  const sec3Idx = withMeshHtml.indexOf("when-group-1");
  assert.ok(sec3Idx >= 0);
  const sec3Html = withMeshHtml.slice(sec3Idx);
  assert.match(sec3Html, /<span class="mdo-when-group-title"[^>]*><span class="mdo-when-amber-dot" aria-hidden="true"><\/span>Rate Limiting Strategy<\/span>/);
  assert.doesNotMatch(sec3Html, /mdo-when-group-compound/);
  assert.doesNotMatch(sec3Html, /Ingress Exposure/);
  assert.doesNotMatch(sec3Html, /Mutual TLS/);
});

test("renderMdastToHtml collapses contiguous inline <When> groups matching a single decision into <mdo-when-inline-group>", () => {
  const inlineGroupDoc = `---
title: "Inline When Group Test"
version: "0.1.0"
decisions:
  potatoes:
    label: "Potatoes"
    status: "open"
    selected: null
    options:
      no_potatoes:
        label: "No Potatoes"
      diced_pan_fried:
        label: "Diced Pan-Fried"
      crispy_hashbrowns:
        label: "Crispy Hashbrowns"
  style:
    label: "Omelette Style"
    status: "open"
    selected: null
    options:
      french:
        label: "French Rolled"
      country:
        label: "Country Folded"
---

- **Potatoes (<Decision id="potatoes" />):** <When expr="potatoes == no_potatoes">No potato prep needed.</When><When expr="potatoes == diced_pan_fried">Pan-fry \`1 cm\` cubes.</When><When expr="potatoes == crispy_hashbrowns">Crisp grated russet.</When>
- **Subset (<Decision id="potatoes" />):** <When expr="potatoes == diced_pan_fried">Diced</When> <When expr="potatoes == crispy_hashbrowns">Hashbrowns</When>
- **Single:** <When expr="style == french">Smooth exterior</When>.
- **Prose-separated:** <When expr="style == french">French</When> or <When expr="style == country">Country</When>.
- **Compound:** <When expr="potatoes == diced_pan_fried && style == french">Pan-fried + French</When><When expr="potatoes == crispy_hashbrowns && style == country">Hashbrowns + Country</When>.
`;

  const parsed = parseMdoAst(inlineGroupDoc);
  const html = renderMdastToHtml(parsed.tree, {
    metadata: parsed.metadata,
    resolved: parsed.constraintGraph.resolved,
  });

  // Two collapsed inline groups: 3-of-3 (exactly_one) and 2-of-3 subset (at_most_one)
  const inlineGroups = Array.from(html.matchAll(/<mdo-when-inline-group\b[^>]*>/g)).map((m) => m[0]);
  assert.equal(inlineGroups.length, 2);
  assert.match(inlineGroups[0], /data-decision-id="potatoes"/);
  assert.match(inlineGroups[0], /data-cardinality="exactly_one"/);
  assert.match(inlineGroups[0], /data-branch-count="3"/);
  assert.match(inlineGroups[1], /data-decision-id="potatoes"/);
  assert.match(inlineGroups[1], /data-cardinality="at_most_one"/);
  assert.match(inlineGroups[1], /data-branch-count="2"/);

  // Compact unobtrusive inline badge linked to Potatoes + hidden hover-to-preview spans
  assert.match(html, /class="mdo-when-inline-group-trigger"[^>]*data-decision-id="potatoes"[^>]*data-when-inline-group-trigger="potatoes"/);
  assert.match(html, /title="Depends on Potatoes \(3 variants\)"/);
  assert.doesNotMatch(html, /class="mdo-when-inline-group-trigger"[^>]*aria-haspopup="listbox"/);
  assert.match(html, /<span class="mdo-when-inline-group-icon" aria-hidden="true"><\/span><span class="mdo-when-inline-group-count">3 variants<\/span>/);
  assert.doesNotMatch(html, /mdo-when-inline-group-peek|mdo-when-inline-group-drawer/);
  assert.match(html, /data-when-preview-decision="potatoes"[^>]*data-when-preview-option="diced_pan_fried"/);
  assert.match(html, /<code class="mdo-inline-code">1 cm<\/code>/);

  // Single, prose-separated, and compound inline <When>s remain uncollapsed .mdo-when-inline-badge
  const singleBadges = Array.from(html.matchAll(/class="mdo-when-inline-badge"/g));
  assert.equal(singleBadges.length, 5);

  // Once an option is selected, the inline group collapses away into the active branch prose
  const selectedParsed = parseMdoAst(inlineGroupDoc, {
    overrides: { potatoes: "diced_pan_fried" },
  });
  const selectedHtml = renderMdastToHtml(selectedParsed.tree, {
    metadata: selectedParsed.metadata,
    resolved: selectedParsed.constraintGraph.resolved,
  });
  assert.doesNotMatch(selectedHtml, /<mdo-when-inline-group\b/);
  assert.match(selectedHtml, /Pan-fry <code class="mdo-inline-code">1 cm<\/code> cubes\./);
  assert.doesNotMatch(selectedHtml, /No potato prep needed\./);
});

test("renderMdastToHtml renders standalone Conditional section without disclosure triangle and with selectable condition chip", () => {
  const singleWhenDoc = `---
title: "Standalone Conditional Section"
version: "0.1.0"
decisions:
  toast_side:
    label: "Toast"
    type: boolean
    status: "open"
    selected: null
    options:
      true:
        summary: "1 toasted slice of sourdough."
      false:
        summary: "Skip the toast."
---

Toast: <Decision id="toast_side" />

<When expr="toast_side == true">
- **Toast Prep:** Toast sourdough until golden.
</When>
`;
  const parsed = parseMdoAst(singleWhenDoc);
  const html = renderMdastToHtml(parsed.tree, {
    metadata: parsed.metadata,
    resolved: parsed.constraintGraph.resolved,
  });

  assert.match(html, /class="mdo-when-group mdo-when-group-single"/);
  assert.match(html, /<span class="mdo-when-group-title"[^>]*><span class="mdo-when-amber-dot" aria-hidden="true"><\/span>WHEN<\/span>/);
  assert.doesNotMatch(html, /◇/);
  assert.doesNotMatch(html, /mdo-when-branch-chevron/);
  assert.doesNotMatch(html, /mdo-when-single-toggle/);
  assert.match(
    html,
    /<button[^>]*class="mdo-when-branch-btn"[^>]*data-decision-id="toast_side"[^>]*data-option-id="true"[^>]*>Toast<\/button>/
  );
});

test("renderFormulaHtml & renderMdastToHtml — boolean condition chips use parent decision label with strikethrough for false", () => {
  const boolWhenDoc = `---
title: "Boolean Chips Spec"
version: "0.1.0"
decisions:
  toast_side:
    label: "Buttered Sourdough Toast"
    type: boolean
    status: "open"
    selected: null
    options:
      true:
        summary: "1 toasted slice."
      false:
        summary: "Skip toast."
---

<When expr="toast_side == false">
No toast today.
</When>
`;
  const parsed = parseMdoAst(boolWhenDoc);
  const html = renderMdastToHtml(parsed.tree, {
    metadata: parsed.metadata,
    resolved: parsed.constraintGraph.resolved,
  });
  assert.match(
    html,
    /<button[^>]*class="mdo-when-branch-btn mdo-when-branch-btn-neg"[^>]*data-decision-id="toast_side"[^>]*data-option-id="false"[^>]*>Buttered Sourdough Toast<\/button>/
  );

  const bangWhenDoc = boolWhenDoc.replace('expr="toast_side == false"', 'expr="!toast_side"');
  const bangParsed = parseMdoAst(bangWhenDoc);
  const bangHtml = renderMdastToHtml(bangParsed.tree, {
    metadata: bangParsed.metadata,
    resolved: bangParsed.constraintGraph.resolved,
  });
  assert.match(
    bangHtml,
    /<button[^>]*class="mdo-when-branch-btn mdo-when-branch-btn-neg"[^>]*data-decision-id="toast_side"[^>]*data-option-id="false"[^>]*>Buttered Sourdough Toast<\/button>/
  );

  const bareWhenDoc = boolWhenDoc.replace('expr="toast_side == false"', 'expr="toast_side"');
  const bareParsed = parseMdoAst(bareWhenDoc);
  const bareHtml = renderMdastToHtml(bareParsed.tree, {
    metadata: bareParsed.metadata,
    resolved: bareParsed.constraintGraph.resolved,
  });
  assert.match(
    bareHtml,
    /<button[^>]*class="mdo-when-branch-btn"[^>]*data-decision-id="toast_side"[^>]*data-option-id="true"[^>]*>Buttered Sourdough Toast<\/button>/
  );

  const multiBranchBoolDoc = `${boolWhenDoc.replace(
    '<When expr="toast_side == false">\nNo toast today.\n</When>',
    '<When expr="toast_side">\nWith toast.\n</When>\n\n<When expr="!toast_side">\nNo toast today.\n</When>'
  )}`;
  const multiParsed = parseMdoAst(multiBranchBoolDoc);
  const multiHtml = renderMdastToHtml(multiParsed.tree, {
    metadata: multiParsed.metadata,
    resolved: multiParsed.constraintGraph.resolved,
  });
  assert.match(
    multiHtml,
    /<button[^>]*class="mdo-when-branch-btn"[^>]*data-decision-id="toast_side"[^>]*data-option-id="true"[^>]*>Buttered Sourdough Toast<\/button>/
  );
  assert.match(
    multiHtml,
    /<button[^>]*class="mdo-when-branch-btn mdo-when-branch-btn-neg"[^>]*data-decision-id="toast_side"[^>]*data-option-id="false"[^>]*>Buttered Sourdough Toast<\/button>/
  );

  const posFormula = renderFormulaHtml("toast_side == true", parsed.metadata.decisions);
  assert.match(posFormula, /class="mdo-formula-atom"/);
  assert.doesNotMatch(posFormula, /mdo-formula-atom-neg/);
  assert.match(posFormula, />Buttered Sourdough Toast</);

  const bareFormula = renderFormulaHtml("toast_side", parsed.metadata.decisions);
  assert.match(bareFormula, /class="mdo-formula-atom"/);
  assert.doesNotMatch(bareFormula, /mdo-formula-atom-neg/);
  assert.match(bareFormula, />Buttered Sourdough Toast</);

  const negEqFormula = renderFormulaHtml("toast_side == false", parsed.metadata.decisions);
  assert.match(negEqFormula, /class="mdo-formula-atom mdo-formula-atom-neg"/);
  assert.match(negEqFormula, />Buttered Sourdough Toast</);

  const negBangFormula = renderFormulaHtml("!toast_side", parsed.metadata.decisions);
  assert.match(negBangFormula, /class="mdo-formula-atom mdo-formula-atom-neg"/);
  assert.match(negBangFormula, />Buttered Sourdough Toast</);

  const doubleNegFormula = renderFormulaHtml("toast_side != false", parsed.metadata.decisions);
  assert.match(doubleNegFormula, /class="mdo-formula-atom"/);
  assert.doesNotMatch(doubleNegFormula, /mdo-formula-atom-neg/);
  assert.match(doubleNegFormula, />Buttered Sourdough Toast</);
});

test("renderMdastToHtml & renderFormulaHtml — renders numeric stepper/slider pills with feasible [min, max] bounds and implied vs. explicit states", () => {
  const numDoc = `---
title: "Numeric Stepper HAST Spec"
version: "0.1.0"
decisions:
  replicas:
    label: "Replicas"
    type: integer
    min: 1
    max: 10
    status: open
    selected: null
  shards:
    label: "Shards"
    type: integer
    min: 1
    max: 100
    status: open
    selected: null
  mode:
    label: "Mode"
    status: open
    selected: single
    options:
      single:
        label: "Single"
      cluster:
        label: "Cluster"
constraints:
  - "replicas * 2.5 <= 15"
  - "mode == single => shards == 1"
---

Deploy <Decision id="replicas" /> replicas and <Decision id="shards" /> shards (<Choice id="shards" />).
`;

  const parsed = parseMdoAst(numDoc);
  const html = renderMdastToHtml(parsed.tree, {
    metadata: parsed.metadata,
    resolved: parsed.constraintGraph.resolved,
  });

  // Undecided replicas uses trailing "?" ("Replicas?"), omits inline [min, max] bounds, and preserves feasible bounds data/stepper buttons
  assert.match(html, /data-decision-id="replicas"[^>]*data-min="1"[^>]*data-max="10"[^>]*data-feasible-min="1"[^>]*data-feasible-max="6"/);
  assert.match(html, /class="mdo-decision-pill mdo-numeric-pill mdo-pill-undecided"[^>]*data-decision-id="replicas"/);
  assert.match(html, /<span class="mdo-pill-title">Replicas\?<\/span>/);
  assert.doesNotMatch(html, /<span class="mdo-pill-title">Replicas: <\/span>/);
  assert.doesNotMatch(html, /mdo-numeric-bounds/);
  assert.match(html, /data-decision-id="replicas"[^>]*data-numeric-step="dec"/);
  assert.match(html, /data-decision-id="replicas"[^>]*data-numeric-step="inc"/);

  // Implied shards == 1 omits label prefix and inline bounds, renders mdo-pill-implied with left-side implication arrow icon (no "(implied)" suffix) and disabled boundary steppers
  assert.match(html, /class="mdo-decision-pill mdo-numeric-pill mdo-pill-implied"[^>]*data-decision-id="shards"/);
  assert.match(
    html,
    /data-decision-id="shards"[^>]*><span class="mdo-implied-icon"[^>]*title="Implied by constraints"[^>]*><svg[^>]*width="12" height="12"[^>]*>.*?<\/svg><\/span><span class="mdo-pill-value mdo-numeric-value">1<\/span><\/button>/
  );
  assert.doesNotMatch(html, /1 \(implied\)/);
  assert.doesNotMatch(html, /<span class="mdo-pill-title">Shards: <\/span>/);
  assert.match(html, /<mdo-choice[^>]*data-choice-id="shards"[^>]*data-resolved="true"/);

  // Explicit selection omits label prefix and inline bounds while preserving feasible [1, 6] bounds in data attributes and stepper disabled states
  const parsedExplicit = parseMdoAst(numDoc, { overrides: { replicas: 6 } });
  const htmlExplicit = renderMdastToHtml(parsedExplicit.tree, {
    metadata: parsedExplicit.metadata,
    resolved: parsedExplicit.constraintGraph.resolved,
  });
  assert.match(htmlExplicit, /class="mdo-decision-pill mdo-numeric-pill mdo-pill-open"[^>]*data-decision-id="replicas"/);
  assert.match(htmlExplicit, /<span class="mdo-pill-value mdo-numeric-value">6<\/span><\/button>/);
  assert.doesNotMatch(htmlExplicit, /<span class="mdo-pill-title">Replicas: <\/span>/);
  assert.doesNotMatch(htmlExplicit, /mdo-numeric-bounds/);
  assert.match(htmlExplicit, /data-decision-id="replicas" data-numeric-step="inc"[^>]*disabled/);

  // Dropdown / enum pills: undecided uses "Label?", selected omits "Label: " prefix
  const parsedEnumUndecided = parseMdoAst(`---
title: "Enum Pill Readability"
decisions:
  fat:
    label: "Cooking Fat"
    status: open
    selected: null
    options:
      butter:
        label: "Unsalted Butter (1 tbsp)"
      oil:
        label: "Olive Oil (1 tbsp)"
---

Cook with <Decision id="fat" />.
`);
  const htmlEnumUndecided = renderMdastToHtml(parsedEnumUndecided.tree, {
    metadata: parsedEnumUndecided.metadata,
    resolved: parsedEnumUndecided.constraintGraph.resolved,
  });
  assert.match(htmlEnumUndecided, /<span class="mdo-pill-title">Cooking Fat\?<\/span>/);
  assert.doesNotMatch(htmlEnumUndecided, /Choose\.\.\./);

  const parsedEnumSelected = parseMdoAst(`---
title: "Enum Pill Readability"
decisions:
  fat:
    label: "Cooking Fat"
    status: open
    selected: butter
    options:
      butter:
        label: "Unsalted Butter (1 tbsp)"
      oil:
        label: "Olive Oil (1 tbsp)"
---

Cook with <Decision id="fat" />.
`);
  const htmlEnumSelected = renderMdastToHtml(parsedEnumSelected.tree, {
    metadata: parsedEnumSelected.metadata,
    resolved: parsedEnumSelected.constraintGraph.resolved,
  });
  assert.match(htmlEnumSelected, /<span class="mdo-pill-value">Unsalted Butter \(1 tbsp\)<\/span>/);
  assert.doesNotMatch(htmlEnumSelected, /<span class="mdo-pill-title">Cooking Fat: <\/span>/);

  // Formula rendering for numeric decision variable
  const fHtml = renderFormulaHtml("replicas * 2.5 <= 15", parsed.metadata.decisions);
  assert.match(fHtml, /data-decision-id="replicas"/);
  assert.match(fHtml, /Replicas/);
});

test("buildImpliedIconElement & IMPLIED_ICON_SVG — unified implied arrow icon for pills and dropdown rows", () => {
  const hastIcon = buildImpliedIconElement();
  assert.equal(hastIcon.type, "element");
  assert.equal(hastIcon.tagName, "span");
  assert.deepEqual(hastIcon.properties.className, ["mdo-implied-icon"]);
  assert.equal(hastIcon.properties.title, "Implied by constraints");

  const svg = hastIcon.children[0];
  assert.equal(svg.tagName, "svg");
  assert.equal(svg.properties.width, "12");
  assert.equal(svg.properties.height, "12");
  assert.equal(svg.properties.strokeWidth, "2.25");

  const polyline = svg.children.find((c) => c.tagName === "polyline");
  const path = svg.children.find((c) => c.tagName === "path");
  assert.equal(polyline.properties.points, "15 10 20 15 15 20");
  assert.equal(path.properties.d, "M4 4v7a4 4 0 0 0 4 4h12");

  // String constant for dropdown option rows contains the exact same SVG polyline & path
  assert.match(IMPLIED_ICON_SVG, /class="mdo-implied-icon mdo-opt-implied-sym"/);
  assert.match(IMPLIED_ICON_SVG, /points="15 10 20 15 15 20"/);
  assert.match(IMPLIED_ICON_SVG, /d="M4 4v7a4 4 0 0 0 4 4h12"/);
  assert.doesNotMatch(IMPLIED_ICON_SVG, /→/);
});

test("renderMdastToHtml — renders conflict icon (!) inside conflicted select, boolean, and numeric pills", () => {
  const src = `---
mdo: 1
title: Conflict Test
decisions:
  power:
    label: Power Rail
    status: open
    selected: coin
    options:
      coin: { label: "CR2032 Coin Cell" }
      usb: { label: "USB-C" }
  flag:
    label: High Current
    type: boolean
    status: open
    selected: true
  count:
    label: Count
    type: integer
    min: 1
    max: 5
    status: open
    selected: 4
constraints:
  - "power == coin => !flag"
  - "count <= 2"
---

Use <Decision id="power" />, <Decision id="flag" />, and <Decision id="count" />.
`;
  const parsed = parseMdoAst(src);
  const resolved = resolveDecisionState(parsed.metadata);
  const html = renderMdastToHtml(parsed.tree, { metadata: parsed.metadata, resolved });
  assert.match(html, /class="mdo-decision-pill mdo-pill-conflict"[^>]*data-decision-id="power"[^>]*><span class="mdo-conflict-icon"[^>]*><svg[^>]*>[\s\S]*?<\/svg><\/span>/);
  assert.match(html, /class="mdo-decision-pill mdo-boolean-pill mdo-boolean-true mdo-pill-conflict"[^>]*data-decision-id="flag"[^>]*><span class="mdo-conflict-icon"[^>]*><svg[^>]*>[\s\S]*?<\/svg><\/span>/);
  assert.match(html, /class="mdo-decision-pill mdo-numeric-pill mdo-pill-conflict"[^>]*data-decision-id="count"[^>]*>[\s\S]*?<span class="mdo-conflict-icon"[^>]*><svg[^>]*>[\s\S]*?<\/svg><\/span>/);
});

test("renderMdastToHtml keeps mutually exclusive inline and block <When> groups collapsed during a conflict state", () => {
  const src = `---
title: "Conflict When Group Collapsing Test"
version: "0.1.0"
decisions:
  lang:
    label: "Language"
    status: "open"
    selected: "cpp"
    options:
      cpp:
        label: "C++20"
      python:
        label: "Python 3.12"
  state_store:
    label: "State Store"
    status: "open"
    selected: "duckdb"
    options:
      rocksdb:
        label: "RocksDB"
      duckdb:
        label: "DuckDB"
  protocol:
    label: "Protocol"
    status: "open"
    selected: null
    options:
      grpc:
        label: "gRPC"
      http_json:
        label: "HTTP/1.1"
constraints:
  - "lang == cpp => state_store == rocksdb"
---

- **Protocol (<Decision id="protocol" />):** <When expr="protocol == grpc">Uses HTTP/2 framing.</When><When expr="protocol == http_json">Uses text headers.</When>

<When expr="protocol == grpc">

gRPC block details.

</When>
<When expr="protocol == http_json">

HTTP/1.1 block details.

</When>
`;

  const parsed = parseMdoAst(src);
  assert.ok(parsed.constraintGraph.resolved.conflicts.length > 0);

  const html = renderMdastToHtml(parsed.tree, {
    metadata: parsed.metadata,
    resolved: parsed.constraintGraph.resolved,
  });

  const inlineGroups = Array.from(html.matchAll(/<mdo-when-inline-group\b[^>]*>/g)).map((m) => m[0]);
  assert.equal(inlineGroups.length, 1);
  assert.match(inlineGroups[0], /data-decision-id="protocol"/);
  assert.match(inlineGroups[0], /data-cardinality="exactly_one"/);
  assert.match(inlineGroups[0], /data-branch-count="2"/);
  assert.match(html, /<span class="mdo-when-inline-group-count">2 variants<\/span>/);

  const blockGroups = Array.from(html.matchAll(/<mdo-when-group\b[^>]*>/g)).map((m) => m[0]);
  assert.equal(blockGroups.length, 1);
  assert.match(blockGroups[0], /data-cardinality="exactly_one"/);
  assert.match(blockGroups[0], /data-branch-count="2"/);
});

test("renderMdastToHtml adds mdo-when-inline-group-code when all inline branches are code elements", () => {
  const codeInlineDoc = `---
title: Code Inline Test
decisions:
  protocol:
    label: Wire Protocol
    status: open
    selected: null
    options:
      grpc:
        label: gRPC
      http1:
        label: HTTP/1.1
---

Listen on <When expr="protocol == grpc">\`4317/tcp\`</When><When expr="protocol == http1">\`8080/tcp\`</When>.
`;
  const parsed = parseMdoAst(codeInlineDoc);
  const html = renderMdastToHtml(parsed.tree, {
    metadata: parsed.metadata,
    resolved: parsed.constraintGraph.resolved,
  });
  assert.match(html, /class="mdo-when-inline-group-trigger mdo-when-inline-group-code"/);
});

test("renderMdastToHtml & renderFormulaHtml — renders phrasing-safe permutation reorderable card, pinned/reactive bounds, presets, and before/after/.pos formulas", () => {
  const permDoc = `---
title: "Permutation HAST Spec"
decisions:
  pipeline:
    label: "Middleware Order"
    type: permutation
    status: open
    selected: null
    confidence:
      - order: [tls, cors, auth]
        weight: 75
      - order: [tls, auth, cors]
        weight: 25
    items:
      tls:
        label: "TLS Termination"
        summary: "Terminate HTTPS"
        attributes:
          ms: 1.5
      cors:
        label: "CORS Preflight"
      auth:
        label: "JWT Auth"
constraints:
  - "pipeline.tls.pos == 1"
---

Inline paragraph <Decision id="pipeline" /> and summary <Choice id="pipeline" />.
`;

  const parsed = parseMdoAst(permDoc);
  const html = renderMdastToHtml(parsed.tree, {
    metadata: parsed.metadata,
    resolved: parsed.constraintGraph.resolved,
    highlightReactive: true,
  });

  // Phrasing-safe inside <p> (no block <div>/<ol> tags inside <mdo-decision> that would prematurely close <p>)
  assert.match(html, /<p class="mdo-prose-p">Inline paragraph <mdo-decision[^>]*class="mdo-decision mdo-decision-permutation"[\s\S]*?and summary <mdo-choice/);
  assert.match(html, /data-perm-confirm="pipeline"[^>]*>Confirm<\/button>/);
  // Default resting view shows only labels (no inline summary or attribute pills; reactive bounds only when highlightReactive is true)
  assert.doesNotMatch(html, /mdo-perm-item-summary/);
  assert.doesNotMatch(html, /mdo-perm-attr-pill/);
  // Pinned #1 badge for TLS and reactive #2–3 bounds for CORS/Auth appear when highlightReactive is enabled
  assert.match(html, /#1<\/span>/);
  assert.match(html, />#2–3<\/span>/);
  // Move buttons & drag attributes
  assert.match(html, /draggable="true"/);
  assert.match(html, /data-perm-move="down"/);
  // Undecided <Choice> shows pending chip
  assert.match(html, /<mdo-choice[^>]*data-choice-id="pipeline"[^>]*data-resolved="false"/);

  // Non-reactive resting render omits range slot badges while keeping pinned item indicator & non-draggable lock (issue #70)
  const calmHtml = renderMdastToHtml(parsed.tree, {
    metadata: parsed.metadata,
    resolved: parsed.constraintGraph.resolved,
    highlightReactive: false,
  });
  assert.match(calmHtml, /mdo-perm-pin-badge/);
  assert.match(calmHtml, /draggable="false"[^>]*data-perm-pinned="true"[^>]*data-perm-row="pipeline"[^>]*data-perm-item="tls"/);
  assert.doesNotMatch(calmHtml, /mdo-perm-bounds-badge/);

  // Selected / conflict states
  const parsedConflict = parseMdoAst(permDoc, { overrides: { pipeline: ["cors", "tls", "auth"] } });
  const conflictHtml = renderMdastToHtml(parsedConflict.tree, {
    metadata: parsedConflict.metadata,
    resolved: parsedConflict.constraintGraph.resolved,
  });
  assert.match(conflictHtml, /mdo-perm-card-conflict/);
  assert.doesNotMatch(conflictHtml, /mdo-perm-conflict-banner/);
  assert.match(conflictHtml, /CORS Preflight → TLS Termination → JWT Auth/);

  // Formula rendering for before / after / .pos
  const fBefore = renderFormulaHtml("pipeline.cors before pipeline.auth", parsed.metadata.decisions);
  assert.match(fBefore, /Middleware Order: CORS Preflight/);
  assert.match(fBefore, /before/);
  assert.match(fBefore, /JWT Auth/);

  const fPos = renderFormulaHtml("pipeline.tls.pos == 1", parsed.metadata.decisions);
  assert.match(fPos, /TLS Termination \(pos\)/);
});

test("renderMdastToHtml — renders Mode B <Permutation>/<Item> Option A blocks without top header, with per-element controls, stationary prose, Outline fold, and Materialized unwrap", () => {
  const modeBDoc = `---
title: "Mode B HAST Spec"
decisions:
  slo:
    label: "Latency SLO"
    status: open
    selected: p99_50ms
    options:
      p99_50ms:
        label: "p99 < 50ms"
      best_effort:
        label: "Best-effort"
  section_order:
    label: "Document Section Order"
    type: permutation
    status: open
    selected: null
    items: [context, threat_model, architecture, rollout]
constraints:
  - "section_order.context.pos == 1"
  - "section_order.threat_model before section_order.architecture"
---

<Permutation id="section_order">
  <Item id="context">
  ## Context & Goals
  Target <Decision id="slo" /> latency.
  </Item>

Transition paragraph stays stationary here.

  <Item id="threat_model">
  ## Threat Model
  Trust boundaries.
  </Item>
  <Item id="architecture">
  ## Architecture
  Core services.
  </Item>
  <Item id="rollout">
  ## Rollout Plan
  Canary traffic.
  </Item>
</Permutation>
`;

  const parsed = parseMdoAst(modeBDoc);
  const calmHtml = renderMdastToHtml(parsed.tree, {
    metadata: parsed.metadata,
    resolved: parsed.constraintGraph.resolved,
    highlightReactive: false,
  });

  // No top container header ("Section Order · Suggested" removed per Option A design)
  assert.doesNotMatch(calmHtml, /mdo-perm-header/);
  assert.match(calmHtml, /<mdo-permutation[^>]*data-decision-id="section_order"[^>]*data-perm-mode="block"/);

  // Per-element controls on every <mdo-perm-item> (handle without static draggable="true", move, outline, confirm, ⋯ menu)
  const items = Array.from(calmHtml.matchAll(/<mdo-perm-item\b[^>]*>/g)).map((m) => m[0]);
  assert.equal(items.length, 4);
  for (const tag of items) {
    assert.doesNotMatch(tag, /draggable="true"/);
  }
  assert.match(calmHtml, /class="mdo-perm-block-handle"/);
  assert.match(calmHtml, /data-perm-outline-toggle="section_order"/);
  assert.match(calmHtml, /data-perm-confirm="section_order"/);
  assert.match(calmHtml, /data-decision-menu-trigger="section_order"[^>]*data-perm-menu-item="context"/);
  assert.match(calmHtml, /data-decision-menu-trigger="section_order"[^>]*data-perm-menu-item="threat_model"/);
  assert.match(calmHtml, /data-decision-menu-trigger="section_order"[^>]*data-perm-menu-item="architecture"/);
  assert.match(calmHtml, /data-decision-menu-trigger="section_order"[^>]*data-perm-menu-item="rollout"/);

  // Stationary intervening prose rendered inside .mdo-perm-block-sep
  assert.match(calmHtml, /<div class="mdo-perm-block-sep" data-perm-sep="0"><p class="mdo-prose-p">Transition paragraph stays stationary here\.<\/p><\/div>/);
  // Nested <Decision id="slo" /> remains interactive inside Item #1
  assert.match(calmHtml, /data-decision-id="slo"/);

  // Reactive highlight surfaces pinned #1 for context and #2–3 / #3–4 bounds badges
  const reactiveHtml = renderMdastToHtml(parsed.tree, {
    metadata: parsed.metadata,
    resolved: parsed.constraintGraph.resolved,
    highlightReactive: true,
  });
  assert.match(reactiveHtml, /class="mdo-perm-pin-badge"[^>]*>[\s\S]*?#1<\/span>/);
  assert.match(reactiveHtml, /class="mdo-perm-bounds-badge"[^>]*>#2–3<\/span>/);
  assert.match(reactiveHtml, /class="mdo-perm-bounds-badge"[^>]*>#3–4<\/span>/);

  // Outline collapsed view renders heading-derived 1-line labels
  const collapsedHtml = renderMdastToHtml(parsed.tree, {
    metadata: parsed.metadata,
    resolved: parsed.constraintGraph.resolved,
    collapsedPermutations: new Set(["section_order"]),
  });
  assert.match(collapsedHtml, /data-collapsed="true"/);
  assert.match(collapsedHtml, /<span class="mdo-perm-block-outline-title">Context (?:&amp;|&#x26;) Goals<\/span>/);
  assert.match(collapsedHtml, /<span class="mdo-perm-block-outline-title">Threat Model<\/span>/);
  assert.doesNotMatch(collapsedHtml, /Trust boundaries\./);

  // Conflict state highlights offending block item with persistent conflict badge
  const parsedConflict = parseMdoAst(modeBDoc, {
    overrides: { section_order: ["context", "architecture", "threat_model", "rollout"] },
  });
  const conflictHtml = renderMdastToHtml(parsedConflict.tree, {
    metadata: parsedConflict.metadata,
    resolved: parsedConflict.constraintGraph.resolved,
  });
  assert.match(conflictHtml, /mdo-perm-block-item-conflict/);
  assert.match(conflictHtml, /mdo-perm-block-item-row-conflict/);
  assert.match(conflictHtml, /mdo-perm-block-badge-conflict/);

  // Materialized state unwraps blocks in resolved order and includes Re-open button
  const parsedOrdered = parseMdoAst(modeBDoc, {
    overrides: { section_order: ["context", "rollout", "threat_model", "architecture"] },
  });
  const matHtml = renderMdastToHtml(parsedOrdered.tree, {
    metadata: parsedOrdered.metadata,
    resolved: parsedOrdered.constraintGraph.resolved,
    materializedSet: new Set(["section_order"]),
  });
  assert.match(matHtml, /data-materialized="true"/);
  assert.doesNotMatch(matHtml, /mdo-perm-block-controls/);
  assert.ok(matHtml.indexOf("Rollout Plan") < matHtml.indexOf("Threat Model"));
  assert.match(matHtml, /data-unmaterialize="section_order"/);
});

test("renderMdastToHtml collapses single-decision numeric <When> groups into 1-line horizontal switcher (issue #69)", () => {
  const numericWhenDoc = `---
title: "Numeric When Switcher Test"
version: "0.1.0"
decisions:
  paid_show_tickets:
    label: "Evening Headliner / Cirque Show Nights"
    type: "integer"
    min: 0
    max: 5
    step: 1
    status: "open"
    selected: null
  weight:
    label: "Package Weight"
    type: "number"
    values: [1.5, 2.5, 4.0]
    status: "open"
    selected: null
  vip:
    label: "VIP Lounge"
    type: "boolean"
    status: "open"
    selected: null
---

## Equality Group

<When expr="paid_show_tickets == 0">

No paid show nights.

</When>
<When expr="paid_show_tickets == 1">

One paid show night.

</When>
<When expr="paid_show_tickets == 2">

Two paid show nights.

</When>

## Mixed Inequality and Range Group

<When expr="paid_show_tickets == 0">

Zero nights.

</When>
<When expr="paid_show_tickets >= 1 && paid_show_tickets <= 3">

One to three nights.

</When>
<When expr="paid_show_tickets > 3">

Four or more nights.

</When>

## Float Inequality Group

<When expr="weight < 2.5">

Light parcel.

</When>
<When expr="weight >= 2.5">

Heavy parcel.

</When>

## Multi-Decision Compound Group

<When expr="paid_show_tickets == 0 && !vip">

Standard no-show.

</When>
<When expr="paid_show_tickets >= 1 && vip">

VIP show bundle.

</When>

## Single Numeric Branch

<When expr="paid_show_tickets >= 2">

Includes multi-night discount.

</When>
`;

  const parsed = parseMdoAst(numericWhenDoc);
  const html = renderMdastToHtml(parsed.tree, {
    metadata: parsed.metadata,
    resolved: parsed.constraintGraph.resolved,
  });

  // 1. Equality group collapses into .mdo-when-group-multi without .mdo-when-group-compound
  const eqStart = html.indexOf("Equality Group");
  const rangeStart = html.indexOf("Mixed Inequality and Range Group");
  const floatStart = html.indexOf("Float Inequality Group");
  const compoundStart = html.indexOf("Multi-Decision Compound Group");
  const singleStart = html.indexOf("Single Numeric Branch");
  assert.ok(eqStart >= 0 && rangeStart > eqStart && floatStart > rangeStart && compoundStart > floatStart && singleStart > compoundStart);

  const eqHtml = html.slice(eqStart, rangeStart);
  assert.match(eqHtml, /class="mdo-when-group mdo-when-group-multi"/);
  assert.doesNotMatch(eqHtml, /mdo-when-group-compound/);
  assert.doesNotMatch(eqHtml, /mdo-when-branch-formula/);
  assert.doesNotMatch(eqHtml, /mdo-when-branch-chevron/);
  assert.match(eqHtml, /Evening Headliner \/ Cirque Show Nights/);
  assert.match(eqHtml, /data-decision-id="paid_show_tickets"[^>]*data-option-id="0"[^>]*>0<\/button>/);
  assert.match(eqHtml, /data-decision-id="paid_show_tickets"[^>]*data-option-id="1"[^>]*>1<\/button>/);
  assert.match(eqHtml, /data-decision-id="paid_show_tickets"[^>]*data-option-id="2"[^>]*>2<\/button>/);

  // 2. Mixed equality, range, and inequality group collapses into 1-line switcher
  const rangeHtml = html.slice(rangeStart, floatStart);
  assert.match(rangeHtml, /class="mdo-when-group mdo-when-group-multi"/);
  assert.doesNotMatch(rangeHtml, /mdo-when-group-compound/);
  assert.match(rangeHtml, /data-decision-id="paid_show_tickets"[^>]*data-option-id="0"[^>]*>0<\/button>/);
  assert.match(rangeHtml, /data-decision-id="paid_show_tickets"[^>]*>1–3<\/button>/);
  assert.match(rangeHtml, /data-decision-id="paid_show_tickets"[^>]*>(?:>|&gt;) 3<\/button>/);

  // 3. Float numeric inequalities collapse into 1-line switcher
  const floatHtml = html.slice(floatStart, compoundStart);
  assert.match(floatHtml, /class="mdo-when-group mdo-when-group-multi"/);
  assert.doesNotMatch(floatHtml, /mdo-when-group-compound/);
  assert.match(floatHtml, /Package Weight/);
  assert.match(floatHtml, />(?:<|&lt;|&#x3C;) 2\.5<\/button>/);
  assert.match(floatHtml, />≥ 2\.5<\/button>/);

  // 4. Genuinely multi-decision group remains .mdo-when-group-compound
  const compoundHtml = html.slice(compoundStart, singleStart);
  assert.match(compoundHtml, /class="mdo-when-group mdo-when-group-multi mdo-when-group-compound"/);
  assert.match(compoundHtml, /mdo-when-branch-formula/);

  // 5. Single numeric branch preserves formula chip with decision label
  const singleHtml = html.slice(singleStart);
  assert.match(singleHtml, /class="mdo-when-group mdo-when-group-single"/);
  assert.match(singleHtml, /mdo-when-branch-formula/);
  assert.match(singleHtml, /Evening Headliner \/ Cirque Show Nights/);
});

test("renderMdastToHtml — marks explicitly pinned and conditionally pinned permutation items non-draggable in Mode A and Mode B (issue #70)", () => {
  const modeADoc = `---
title: "Pinned Mode A & Conditional Pin"
decisions:
  strict_mode:
    label: "Strict Mode"
    type: boolean
    status: open
    selected: null
  pipeline:
    label: "Pipeline"
    type: permutation
    status: open
    selected: null
    items:
      prep: { label: "Prep" }
      build: { label: "Build" }
      checkpoint: { label: "Checkpoint", pinned: 3 }
      verify: { label: "Verify" }
      audit: { label: "Audit" }
constraints:
  - "strict_mode == true => pipeline.prep.pos == 1"
---

<Decision id="strict_mode" />

<Decision id="pipeline" />
`;

  const parsedOpen = parseMdoAst(modeADoc);
  const htmlOpen = renderMdastToHtml(parsedOpen.tree, {
    metadata: parsedOpen.metadata,
    resolved: parsedOpen.constraintGraph.resolved,
    highlightReactive: false,
  });
  // Explicit pinned: 3 is non-draggable with pin badge, no grip, no move buttons
  assert.match(htmlOpen, /class="mdo-perm-row mdo-perm-row-pinned"[^>]*draggable="false"[^>]*data-perm-pinned="true"[^>]*data-perm-row="pipeline"[^>]*data-perm-item="checkpoint"/);
  assert.match(htmlOpen, /title="Pinned to position #3"/);
  // Prep is still draggable when strict_mode is undecided
  assert.match(htmlOpen, /draggable="true"[^>]*data-perm-row="pipeline"[^>]*data-perm-item="prep"/);

  // Once strict_mode = true is selected, prep becomes dynamically pinned & non-draggable too
  const parsedStrict = parseMdoAst(modeADoc, { overrides: { strict_mode: true } });
  const htmlStrict = renderMdastToHtml(parsedStrict.tree, {
    metadata: parsedStrict.metadata,
    resolved: parsedStrict.constraintGraph.resolved,
    highlightReactive: false,
  });
  assert.match(htmlStrict, /class="mdo-perm-row mdo-perm-row-pinned"[^>]*draggable="false"[^>]*data-perm-pinned="true"[^>]*data-perm-row="pipeline"[^>]*data-perm-item="prep"/);
  assert.match(htmlStrict, /title="Forced to position #1 by constraints"/);

  // Mode B <Permutation>/<Item> also locks pinned items with draggable="false", data-perm-pinned="true", persistent pin badge, and omits drag handle
  const modeBDoc = `---
title: "Pinned Mode B"
decisions:
  sections:
    label: "Sections"
    type: permutation
    status: open
    selected: null
    items:
      intro: { label: "Intro" }
      anchor: { label: "Anchor", pinned: 2 }
      outro: { label: "Outro" }
---

<Permutation id="sections">
<Item id="intro">
Intro prose.
</Item>
<Item id="anchor">
Anchor prose.
</Item>
<Item id="outro">
Outro prose.
</Item>
</Permutation>
`;
  const parsedB = parseMdoAst(modeBDoc);
  const htmlB = renderMdastToHtml(parsedB.tree, {
    metadata: parsedB.metadata,
    resolved: parsedB.constraintGraph.resolved,
    highlightReactive: false,
  });
  const anchorMatch = htmlB.match(/<mdo-perm-item[^>]*data-perm-item="anchor"[^>]*>[\s\S]*?<\/mdo-perm-item>/);
  assert.ok(anchorMatch, "Expected anchor <mdo-perm-item>");
  assert.match(anchorMatch[0], /draggable="false"/);
  assert.match(anchorMatch[0], /data-perm-pinned="true"/);
  assert.match(anchorMatch[0], /mdo-perm-pin-badge/);
  assert.doesNotMatch(anchorMatch[0], /mdo-perm-block-handle/);
  assert.doesNotMatch(anchorMatch[0], /data-perm-move=/);
});

test("cyclic permutation Choice loop closure, UI header badge, and next/adjacent formula HAST rendering (issue #81)", () => {
  const cyclicDoc = `---
title: "Italian Loop Tour"
decisions:
  travel_by_air:
    label: "Travel by Air"
    type: boolean
    status: open
    selected: null
  city_order:
    label: "City Loop"
    type: permutation
    cyclic: true
    status: open
    selected: [rome, florence, venice, milan]
    items:
      rome: { label: "Rome" }
      florence: { label: "Florence" }
      venice: { label: "Venice" }
      milan: { label: "Milan" }
  linear_route:
    label: "Linear Route"
    type: permutation
    cyclic: false
    status: open
    selected: [rome, florence, venice, milan]
    items:
      rome: { label: "Rome" }
      florence: { label: "Florence" }
      venice: { label: "Venice" }
      milan: { label: "Milan" }
---

Loop summary: <Choice id="city_order" />

Linear summary: <Choice id="linear_route" />

<Decision id="city_order" />
`;

  const parsed = parseMdoAst(cyclicDoc);
  const html = renderMdastToHtml(parsed.tree, {
    metadata: parsed.metadata,
    resolved: parsed.constraintGraph.resolved,
  });

  // Cyclic <Choice /> closes the loop back to Rome; linear <Choice /> does not
  assert.match(html, /Rome → Florence → Venice → Milan → Rome/);
  assert.match(html, /Linear summary:[\s\S]*?>Rome → Florence → Venice → Milan<\/button>/);

  // Mode A card carries data-cyclic="true", mdo-perm-card-cyclic, and ↻ Cyclic header badge
  assert.match(html, /data-cyclic="true"/);
  assert.match(html, /mdo-perm-card mdo-perm-card-cyclic/);
  assert.match(html, /class="mdo-perm-cyclic-badge"[^>]*>↻ Cyclic<\/span>/);

  // Formula HAST rendering supports next, adjacent, and Boolean-indicator multiplication
  const formulaHtml = renderFormulaHtml(
    "275 * travel_by_air * (city_order.rome adjacent city_order.florence) <= 900",
    parsed.metadata.decisions
  );
  assert.match(formulaHtml, /adjacent/);
  assert.match(formulaHtml, /Rome/);
  assert.match(formulaHtml, /Florence/);
});

test("HIGH-01: applyMdoHastTheme strips javascript:, data:, and vbscript: link/image XSS vectors while preserving safe URIs", () => {
  const doc = [
    "---",
    'title: "URI Sanitization"',
    "decisions:",
    "  a:",
    '    label: "A"',
    "    type: boolean",
    "    status: open",
    "    selected: null",
    "---",
    "",
    "[JS Link](javascript:alert(document.domain))",
    "[Obfuscated JS](jav&#x09;ascript:alert(1))",
    "[Data HTML](data:text/html,<script>alert(1)</script>)",
    "[VBScript](vbscript:msgbox(1))",
    "[Safe HTTPS](https://example.com/docs)",
    "[Safe Mailto](mailto:security@example.com)",
    "[Safe Hash](#overview)",
    "[Safe Relative](./guide.md)",
    "![Bad Img](javascript:alert(1))",
    "![Raw SVG Data](data:image/svg+xml,%3Csvg%20onload=alert(1)%3E)",
    "![Safe Base64 PNG](data:image/png;base64,AAAA)",
    "",
  ].join("\n");

  const parsed = parseMdoAst(doc);
  const html = renderMdastToHtml(parsed.tree, {
    metadata: parsed.metadata,
    resolved: parsed.constraintGraph.resolved,
  });

  assert.doesNotMatch(html, /javascript:/i);
  assert.doesNotMatch(html, /vbscript:/i);
  assert.doesNotMatch(html, /data:text\/html/i);
  assert.doesNotMatch(html, /onload=/i);
  assert.match(html, /<a class="mdo-link">JS Link<\/a>/);
  assert.match(html, /<a class="mdo-link">Obfuscated JS<\/a>/);
  assert.match(html, /<a class="mdo-link">Data HTML<\/a>/);
  assert.match(html, /<a class="mdo-link">VBScript<\/a>/);
  assert.match(html, /href="https:\/\/example\.com\/docs"[^>]*target="_blank"/);
  assert.match(html, /href="mailto:security@example\.com"/);
  assert.match(html, /href="#overview"/);
  assert.match(html, /href="\.\/guide\.md"/);
  assert.match(html, /<img alt="Bad Img">/);
  assert.match(html, /<img alt="Raw SVG Data">/);
  assert.match(html, /<img src="data:image\/png;base64,AAAA" alt="Safe Base64 PNG">/);
});





test("HIGH-11: renderFormulaHast renders division (linear_div) with correct parenthesization", () => {
  const doc = [
    "---",
    'title: "Division Formula"',
    'version: "1.0.0"',
    "decisions:",
    "  replicas:",
    '    label: "Replicas"',
    "    type: integer",
    "    min: 1",
    "    max: 12",
    "    status: open",
    "    selected: null",
    "  shards:",
    '    label: "Shards"',
    "    type: integer",
    "    min: 1",
    "    max: 4",
    "    status: open",
    "    selected: null",
    "---",
    "",
    'Replicas: <Decision id="replicas" /> Shards: <Decision id="shards" />',
    "",
  ].join("\n");
  const { metadata } = parseMdoAst(doc);
  const toHtml = (/** @type {string} */ expr) =>
    String(
      unified()
        .use(rehypeStringify)
        .stringify({ type: "root", children: [renderFormulaHast(expr, metadata.decisions)] })
    );
  const text = (/** @type {string} */ html) => html.replace(/<[^>]+>/g, "");

  const simple = toHtml("replicas / 2 >= shards");
  assert.match(simple, /<span class="mdo-formula-op">÷<\/span>/);
  assert.match(text(simple), /Replicas ÷ 2/);

  const grouped = toHtml("replicas / (2 + 1) >= shards");
  assert.match(text(grouped), /Replicas ÷ \(2 \+ 1\)/);

  const sumNumerator = toHtml("(replicas + shards) / 2 >= 3");
  assert.match(text(sumNumerator), /\(Replicas \+ Shards\) ÷ 2/);
});

test("MED-08: boolean <When> switcher buttons honor custom option labels and have distinct accessible names", () => {
  const base = `---
title: "Bool Labels"
version: "0.1.0"
decisions:
  tls:
    label: "TLS"
    type: boolean
    status: "open"
    selected: null
---

<When expr="tls">
On.
</When>

<When expr="!tls">
Off.
</When>
`;
  const render = (doc) => {
    const parsed = parseMdoAst(doc);
    return renderMdastToHtml(parsed.tree, { metadata: parsed.metadata, resolved: parsed.constraintGraph.resolved });
  };
  const defaultHtml = render(base);
  assert.match(defaultHtml, /<button[^>]*class="mdo-when-branch-btn"[^>]*data-option-id="true"[^>]*>TLS<\/button>/);
  assert.match(
    defaultHtml,
    /<button[^>]*class="mdo-when-branch-btn mdo-when-branch-btn-neg"[^>]*data-option-id="false"[^>]*aria-label="Not TLS"[^>]*>TLS<\/button>/
  );

  const customHtml = render(
    base.replace(
      "    selected: null\n",
      '    selected: null\n    options:\n      true:\n        label: "Encrypted"\n      false:\n        label: "Plaintext"\n'
    )
  );
  assert.match(customHtml, /<button[^>]*data-option-id="true"[^>]*>Encrypted<\/button>/);
  assert.match(customHtml, /<button[^>]*class="mdo-when-branch-btn"[^>]*data-option-id="false"[^>]*>Plaintext<\/button>/);
  assert.doesNotMatch(customHtml, /aria-label="Not /);
});
