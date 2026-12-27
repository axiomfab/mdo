import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseMdoAst, compileToMarkdown, materializeDecisions } from "../src/compiler.mjs";
import { renderMdastToHtml } from "../src/rehype-mdo.mjs";
import { parseMathmlHtmlToHast } from "../src/remark-math-safe.mjs";
import { renderInteractiveHtml } from "../src/html-renderer.mjs";
import { spliceDecisionSelection } from "../src/persistence.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

const MATH_DOC = `---
title: "Scheduling & Cost Spec"
version: "1.0"
decisions:
  mode:
    label: "Weighting Mode"
    status: open
    selected: weighted
    options:
      weighted:
        label: "Duration-Weighted"
        summary: "Weight progress by duration D_i"
        attributes:
          cost: 125
      uniform:
        label: "Uniform"
        summary: "Equal weight per task"
        attributes:
          cost: 80
  order:
    label: "Execution Order"
    type: permutation
    status: open
    selected: [prep, run]
    items:
      prep:
        label: "Preparation"
      run:
        label: "Execution"
---

# Scheduling Metrics

Inline symbol $D_i$ and weighted formula $\\text{Program \\%} = \\frac{\\sum (D_i \\times P_i)}{\\sum D_i}$ alongside <Decision id="mode" /> (<Value format="$0.00">mode.cost</Value>).

$$
\\text{Program \\%} = \\frac{\\sum_{i=1}^{n} (D_i \\times P_i)}{\\sum_{i=1}^{n} D_i}
$$

Single-line display formula:

$$E = mc^2$$

| Metric | Symbol | Formula | Cost |
| --- | --- | --- | --- |
| Duration | $D_i$ | $D_i > 0$ | $100 |
| Progress | $P_i$ | $\\frac{D_i \\times P_i}{\\sum D_i}$ | $200 |

<When expr="mode == weighted">
Weighted average uses $D_i$ and block formula:

$$
W = \\sum_{i=1}^{n} D_i
$$
</When>

<When expr="mode == uniform">
Uniform average uses $\\frac{1}{n} \\sum P_i$.
</When>

<Permutation id="order">
<Item id="prep">
Compute baseline $D_i$ before execution.
</Item>
<Item id="run">
Evaluate $$S = \\sum D_i \\times P_i$$ at completion.
</Item>
</Permutation>
`;

test("LaTeX math rendering — inline $...$, display $$...$$, table cells, <When>, and <Permutation> items", () => {
  const parsed = parseMdoAst(MATH_DOC);
  const html = renderMdastToHtml(parsed.tree, {
    metadata: parsed.metadata,
    resolved: parsed.constraintGraph.resolved,
  });

  // Inline math renders as MathML inside .mdo-math-inline and does not turn underscores into <em>
  assert.match(html, /class="mdo-math mdo-math-inline"/);
  assert.match(html, /<math xmlns="http:\/\/www\.w3\.org\/1998\/Math\/MathML">/);
  assert.match(html, /<msub><mi>D<\/mi><mi>i<\/mi><\/msub>/);
  assert.match(html, /<mfrac>/);
  assert.doesNotMatch(html, /<em>i/);

  // Block display math renders inside .mdo-math-display with display="block"
  assert.match(html, /<div class="mdo-math mdo-math-display">/);
  assert.match(html, /<math xmlns="http:\/\/www\.w3\.org\/1998\/Math\/MathML" display="block">/);

  // Single-line $$E = mc^2$$ renders in display mode
  assert.match(html, /class="mdo-math mdo-math-display-inline"/);
  assert.match(html, /<annotation encoding="application\/x-tex">E = mc\^2<\/annotation>/);

  // Table cells contain rendered MathML and literal currency values ($100, $200)
  assert.match(html, /<td[^>]*>[\s\S]*?<msub><mi>D<\/mi><mi>i<\/mi><\/msub>[\s\S]*?<\/td>/);
  assert.match(html, /<td[^>]*>\$100<\/td>/);
  assert.match(html, /<td[^>]*>\$200<\/td>/);

  // Active <When> block contains rendered inline & block MathML
  assert.match(html, /<annotation encoding="application\/x-tex">W = \\sum_\{i=1\}\^\{n\} D_i<\/annotation>/);

  // <Permutation> <Item> blocks contain rendered MathML
  assert.match(html, /<annotation encoding="application\/x-tex">S = \\sum D_i \\times P_i<\/annotation>/);

  // <Value format="$0.00"> renders currency chip without interfering with math
  assert.match(html, /\$125\.00/);
});

test("LaTeX math currency $ safety — literal dollar amounts and <Value format=\"$0.00\"> are never misparsed as math", () => {
  const doc = `---
title: "Budget Spec"
version: "1.0"
decisions:
  tier:
    label: "Tier"
    status: open
    selected: std
    options:
      std:
        label: "Standard"
        summary: "Standard tier"
        attributes:
          price: 1300
      pro:
        label: "Pro"
        summary: "Pro tier"
        attributes:
          price: 2400
---

Budget range is $100 and $200 per seat, or $1,300.00–$2,400.00 annually.

Costs $50 (was $80) stays literal text.

Trailing dollar amounts 100$+200$ stay literal text.

Escaped dollar \\$50 and \\$80 stay literal.

Two value chips on one line: <Value format="$0.00">tier.price</Value> vs <Value format="$0.00">tier.price + 100</Value>.

Mixed currency and math on one line: Price is $100 and formula is $x + y$ with escaped currency $\\text{\\$50} + z$.
`;

  const parsed = parseMdoAst(doc);
  const html = renderMdastToHtml(parsed.tree, {
    metadata: parsed.metadata,
    resolved: parsed.constraintGraph.resolved,
  });

  // Currency paragraphs remain literal text
  assert.ok(html.includes("Budget range is $100 and $200 per seat, or $1,300.00–$2,400.00 annually."));
  assert.ok(html.includes("Costs $50 (was $80) stays literal text."));
  assert.ok(html.includes("Trailing dollar amounts 100$+200$ stay literal text."));
  assert.ok(html.includes("$1300.00"));
  assert.ok(html.includes("$1400.00"));

  // Mixed line keeps $100 literal while rendering $x + y$ and $\text{\$50} + z$ as MathML
  assert.ok(html.includes("Price is $100 and formula is "));
  const mathMatches = html.match(/<math\b/g) || [];
  assert.equal(mathMatches.length, 2, "Expected exactly 2 <math> elements on the mixed line");
  assert.match(html, /<annotation encoding="application\/x-tex">x \+ y<\/annotation>/);
  assert.match(html, /<annotation encoding="application\/x-tex">\\text\{\\\$50\} \+ z<\/annotation>/);
});

test("LaTeX math currency safety — existing examples with $ currency values render with zero math false positives", () => {
  for (const exampleName of ["omelette-recipe.mdo", "pcb-sensor-node.mdo"]) {
    const raw = fs.readFileSync(path.join(ROOT_DIR, "examples", exampleName), "utf8");
    const parsed = parseMdoAst(raw);
    const html = renderMdastToHtml(parsed.tree, {
      metadata: parsed.metadata,
      resolved: parsed.constraintGraph.resolved,
    });
    assert.doesNotMatch(
      html,
      /<math\b/,
      `${exampleName} contains only currency $ signs and must not produce <math> elements`
    );
  }
});

test("LaTeX math skip zones & AST offsets — MDO tags inside math are ignored and persistence/compilation preserve raw LaTeX", () => {
  const doc = `---
title: "Roundtrip Math Spec"
version: "1.0"
decisions:
  solver:
    label: "Solver"
    status: open
    selected: exact
    options:
      exact:
        label: "Exact"
        summary: "Exact solver"
      approx:
        label: "Approx"
        summary: "Approx solver"
---

Use <Decision id="solver" /> to compute $\\text{Program \\%} = \\frac{\\sum (D_i \\times P_i)}{\\sum D_i}$ and skip $<Decision id="nonexistent" />$ inside math.

$$
x_{k+1} = x_k - \\frac{f(x_k)}{f'(x_k)}
$$
`;

  // Must parse without throwing unknown decision error for the tag inside math
  const parsed = parseMdoAst(doc);
  assert.equal(parsed.metadata.decisions.solver.selected, "exact");

  // Incremental offset splicing works cleanly alongside math
  const updated = spliceDecisionSelection(doc, "solver", "approx", parsed);
  assert.ok(updated.output.includes("selected: approx"));
  assert.ok(
    updated.output.includes("$\\text{Program \\%} = \\frac{\\sum (D_i \\times P_i)}{\\sum D_i}$")
  );

  // Compiled .md preserves raw $...$ and $$...$$ syntax verbatim
  const compiled = compileToMarkdown(doc);
  assert.ok(compiled.includes("Use **Exact** to compute $\\text{Program \\%} = \\frac{\\sum (D_i \\times P_i)}{\\sum D_i}$"));
  assert.ok(compiled.includes("$$\nx_{k+1} = x_k - \\frac{f(x_k)}{f'(x_k)}\n$$"));
  assert.ok(compiled.includes('$<Decision id="nonexistent" />$'));
  assert.doesNotMatch(compiled, /<Decision id="solver"/);

  // Partial materialization preserves raw LaTeX
  const mat = materializeDecisions(doc, { decisionIds: ["solver"] });
  assert.ok(mat.output.includes("x_{k+1} = x_k - \\frac{f(x_k)}{f'(x_k)}"));
});

test("LaTeX math offline rendering — renderInteractiveHtml embeds MathML with zero external CDN requests and handles malformed LaTeX gracefully", () => {
  const docWithBadMath = `${MATH_DOC}\nMalformed formula: $\\frac{1}{$\n`;
  const html = renderInteractiveHtml(docWithBadMath);

  // Contains offline MathML output and .mdo-math styles
  assert.match(html, /class="mdo-math mdo-math-inline"/);
  assert.match(html, /class="mdo-math mdo-math-display"/);
  assert.match(html, /\.mdo-math-display\s*\{/);

  // Malformed LaTeX does not crash and renders an error class
  assert.match(html, /mdo-math-error/);
  assert.match(html, /katex-error/);

  // Zero external CDN stylesheet/script/font requests
  assert.doesNotMatch(html, /cdn\.jsdelivr\.net/i);
  assert.doesNotMatch(html, /unpkg\.com/i);
  assert.doesNotMatch(html, /cdnjs\.cloudflare\.com/i);
  assert.doesNotMatch(html, /<link[^>]+rel="stylesheet"[^>]+https?:\/\//i);
});

test("MED-07: tabs adjacent to $ delimiters are whitespace and invalid code points decode to U+FFFD", () => {
  const tabDoc = "---\ntitle: \"Tabs\"\nversion: \"0.1.0\"\ndecisions: {}\n---\n\nCosts $\t5 and $\t10 today.\n\nAlso $a\t$ and $b\t$ here.\n\nReal $x$ math.\n";
  const parsed = parseMdoAst(tabDoc);
  const mathNodes = [];
  const walk = (node) => {
    if (node.type === "inlineMath") mathNodes.push(node.value);
    for (const child of node.children ?? []) walk(child);
  };
  walk(parsed.tree);
  assert.deepEqual(mathNodes, ["x"]);

  for (const ref of ["&#x110000;", "&#99999999999;", "&#xD800;", "&#0;"]) {
    const nodes = parseMathmlHtmlToHast(`<mi>${ref}</mi>`);
    assert.equal(JSON.stringify(nodes).includes("\uFFFD"), true, ref);
  }
  const ok = parseMathmlHtmlToHast("<mi>&#x3B1;&#946;</mi>");
  assert.match(JSON.stringify(ok), /αβ/);
});
