import test from "node:test";
import assert from "node:assert/strict";
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkFrontmatter from "remark-frontmatter";
import remarkGfm from "remark-gfm";
import { VFile } from "vfile";
import { visit } from "unist-util-visit";
import { remarkDecisions, isSupportedContainerType } from "../src/remark-decisions.mjs";

const SAMPLE_DOC_LF = `---
title: "Remark Decisions Test"
version: "0.1.0"
decisions:
  lang:
    label: "Language"
    status: "open"
    selected: "ts"
    options:
      ts:
        label: "TypeScript"
        pros: ["Type safe"]
        cons: ["Build step"]
      go:
        label: "Go"
        pros: ["Fast binary"]
        cons: ["Verbose errors"]
  store:
    label: "Store"
    status: "open"
    selected: "sqlite"
    options:
      sqlite:
        label: "SQLite"
        pros: ["Embedded"]
        cons: ["Single writer"]
      pg:
        label: "Postgres"
        pros: ["MVCC"]
        cons: ["Service op"]
constraints:
  - "lang == go => store == pg"
---

# Architecture

Using <Decision id="lang" /> (<Choice id="lang" />).

<Constraint expr="lang == ts => store == sqlite" />

<When expr="lang == ts">
Paragraph 1 inside When.

<When expr="store == sqlite || store == pg">
> Quoted <Decision id="store" /> note.
</When>
</When>

\`\`\`ts
const ignored: Array<Decision> = [];
// <When expr="lang == go">ignored
\`\`\`

And inline \`std::vector<When>\` stays literal.
`;

function parseWithRemarkDecisions(rawSource) {
  const processor = unified()
    .use(remarkParse)
    .use(remarkFrontmatter, ["yaml"])
    .use(remarkGfm)
    .use(remarkDecisions);
  const file = new VFile(rawSource);
  const tree = processor.parse(file);
  const transformed = processor.runSync(tree, file);
  return { tree: transformed, file };
}

test("isSupportedContainerType — happy path and failure paths", () => {
  assert.equal(isSupportedContainerType("root"), true);
  assert.equal(isSupportedContainerType("paragraph"), true);
  assert.equal(isSupportedContainerType("blockquote"), true);
  assert.equal(isSupportedContainerType("listItem"), true);
  assert.equal(isSupportedContainerType("heading"), true);
  assert.equal(isSupportedContainerType("code"), false);
  assert.equal(isSupportedContainerType("inlineCode"), false);
  assert.equal(isSupportedContainerType(""), false);
});

test("remarkDecisions — happy path transforms LF & CRLF documents and preserves exact offsets", () => {
  for (const rawSource of [SAMPLE_DOC_LF, SAMPLE_DOC_LF.replace(/\n/g, "\r\n")]) {
    const { tree, file } = parseWithRemarkDecisions(rawSource);
    assert.ok(file.data.mdoFrontmatterOffsets);

    /** @type {Array<{ type: string, source?: string, expression?: string, id?: string, position?: { start: { line: number, column: number, offset?: number }, end: { line: number, column: number, offset?: number } } }>} */
    const custom = [];
    visit(tree, (node) => {
      if (
        node.type === "decision" ||
        node.type === "choice" ||
        node.type === "when" ||
        node.type === "constraint"
      ) {
        custom.push(/** @type {typeof custom[number]} */ (node));
      }
    });

    const fmConstraint = custom.find((n) => n.type === "constraint" && n.source === "frontmatter");
    const bodyConstraint = custom.find((n) => n.type === "constraint" && n.source === "body");
    const langDecision = custom.find((n) => n.type === "decision" && n.id === "lang");
    const langChoice = custom.find((n) => n.type === "choice" && n.id === "lang");
    const whenOuter = custom.find((n) => n.type === "when" && n.expression === "lang == ts");
    const whenInner = custom.find(
      (n) => n.type === "when" && n.expression === "store == sqlite || store == pg"
    );

    assert.ok(fmConstraint);
    assert.equal(fmConstraint.expression, "lang == go => store == pg");
    assert.ok(bodyConstraint);
    assert.equal(bodyConstraint.expression, "lang == ts => store == sqlite");
    assert.ok(langDecision?.position?.start?.offset !== undefined);
    assert.equal(
      rawSource.slice(langDecision.position.start.offset, langDecision.position.end.offset),
      '<Decision id="lang" />'
    );
    assert.ok(langChoice?.position?.start?.offset !== undefined);
    assert.equal(
      rawSource.slice(langChoice.position.start.offset, langChoice.position.end.offset),
      '<Choice id="lang" />'
    );
    assert.ok(whenOuter);
    assert.equal(whenOuter.expression, "lang == ts");
    assert.ok(whenInner);
    assert.equal(whenInner.expression, "store == sqlite || store == pg");
    assert.equal(custom.filter((n) => n.type === "when").length, 2);
  }
});

test("remarkDecisions — happy path lifts paragraph-absorbed </When> cleanly", () => {
  const tightClose = `---
title: "Tight Close"
version: "0.1.0"
decisions:
  lang:
    label: "Lang"
    status: "open"
    selected: "ts"
    options:
      ts:
        label: "TS"
        pros: ["Types"]
        cons: ["Build"]
      go:
        label: "Go"
        pros: ["Fast"]
        cons: ["Verbose"]
---

<When expr="lang != go">
Paragraph without blank line before closing tag.
</When>
`;
  const { tree } = parseWithRemarkDecisions(tightClose);
  const whenNodes = tree.children.filter((n) => n.type === "when");
  assert.equal(whenNodes.length, 1);
  const whenNode = /** @type {import("../src/ast-types.d.ts").WhenNode} */ (whenNodes[0]);
  assert.equal(whenNode.expression, "lang != go");
  assert.equal(whenNode.children.length, 1);
  assert.equal(whenNode.children[0].type, "paragraph");
  assert.ok(
    tightClose.slice(whenNode.position.start.offset, whenNode.position.end.offset).endsWith("</When>")
  );
});

test("remarkDecisions — failure path 1: rejects invalid options and non-root trees", () => {
  // @ts-expect-error testing runtime check
  assert.throws(() => remarkDecisions("bad"), {
    name: "TypeError",
    message: /remarkDecisions options must be a plain object/,
  });
  const transformer = remarkDecisions();
  // @ts-expect-error testing runtime check
  assert.throws(() => transformer({ type: "paragraph", children: [] }, new VFile("hi")), {
    name: "TypeError",
    message: /expected a valid mdast Root tree/,
  });
});

test("remarkDecisions — failure path 2: rejects malformed MDO JSX tags and mismatched When blocks", () => {
  const wrap = (body) => `---
title: "Invalid"
version: "0.1.0"
decisions:
  a:
    label: "A"
    status: "open"
    selected: "x"
    options:
      x:
        label: "X"
        pros: ["p"]
        cons: ["c"]
      y:
        label: "Y"
        pros: ["p"]
        cons: ["c"]
---

${body}
`;
  assert.throws(() => parseWithRemarkDecisions(wrap('<Decision id="a">')), {
    message: /<Decision \/> must be self-closing/,
  });
  assert.throws(() => parseWithRemarkDecisions(wrap('<When expr="a == x" />')), {
    message: /<When> cannot be self-closing/,
  });
  assert.throws(() => parseWithRemarkDecisions(wrap('<When expr="a == x">\nOpen')), {
    message: /Unclosed <When expr="a == x">/,
  });
  assert.throws(() => parseWithRemarkDecisions(wrap('Orphan\n</When>')), {
    message: /Unexpected closing <\/When>/,
  });
  assert.throws(() => parseWithRemarkDecisions(wrap('<When decision="a" is="x">\nHi\n</When>')), {
    message: /Unsupported attribute 'decision' on <When>/,
  });
  assert.throws(() => parseWithRemarkDecisions(wrap('<When expr="   ">\nHi\n</When>')), {
    message: /requires a non-empty expr=/,
  });
  assert.throws(() => parseWithRemarkDecisions(wrap('<Decision id="a" id="a" />')), {
    message: /Duplicate attribute 'id'/,
  });
  assert.throws(() => parseWithRemarkDecisions(wrap('<Choice id="a" field="label" />')), {
    message: /Unsupported attribute 'field' on <Choice \/> \(allowed: id\)/,
  });
});

test("remarkDecisions — parses <Value>...</Value> and <Value expr=... /> and rejects malformed <Value> tags", () => {
  const doc = [
    "# Cost",
    "",
    "Total: $<Value>sum(cost_usd)</Value> and weighted: <Value>2 * mcu.cost_usd + 1.5</Value>",
    "",
    "Self-closing: <Value expr=\"mcu.cost_usd\" />",
    "",
    "<When expr=\"mcu == stm32\">",
    "Branch cost: $<Value>sum(cost_usd)</Value>",
    "</When>",
    "",
    "`<Value>ignored_in_backticks</Value>`",
  ].join("\n");

  const { tree } = parseWithRemarkDecisions(doc);
  /** @type {Array<{ type: string, expression?: string }>} */
  const valueNodes = [];
  visit(tree, "value", (node) => {
    valueNodes.push(/** @type {{ type: string, expression: string }} */ (node));
  });

  assert.equal(valueNodes.length, 4);
  assert.equal(valueNodes[0].expression, "sum(cost_usd)");
  assert.equal(valueNodes[1].expression, "2 * mcu.cost_usd + 1.5");
  assert.equal(valueNodes[2].expression, "mcu.cost_usd");
  assert.equal(valueNodes[3].expression, "sum(cost_usd)");

  const wrapBody = (body) => `---\ntitle: "T"\nversion: "1.0"\ndecisions: {}\n---\n${body}\n`;
  assert.throws(() => parseWithRemarkDecisions(wrapBody("Open <Value>sum(cost_usd)")), {
    message: /Unclosed <Value> tag/,
  });
  assert.throws(() => parseWithRemarkDecisions(wrapBody("Orphan </Value>")), {
    message: /Unexpected closing <\/Value>/,
  });
  assert.throws(() => parseWithRemarkDecisions(wrapBody("Empty <Value>   </Value>")), {
    message: /must contain a non-empty expression/,
  });
  assert.throws(() => parseWithRemarkDecisions(wrapBody("<Value expr=\"sum(cost_usd)\">extra</Value>")), {
    message: /Unsupported attribute 'expr' on opening <Value>/,
  });
  assert.throws(() => parseWithRemarkDecisions(wrapBody("<Value />")), {
    message: /Self-closing <Value \/> requires a non-empty attribute: expr=/,
  });
});

test("remarkDecisions — parses optional format attribute on <Value> and rejects invalid format or unknown attributes", () => {
  const doc = [
    "# Formatted Cost",
    "",
    "Paired: $<Value format=\"0.00\">sum(cost_usd)</Value>",
    "Self-closing: <Value expr=\"mcu.cost_usd\" format=\"$0.00\" />",
    "Printf: <Value format=\".2f\">2 * mcu.cost_usd</Value>",
  ].join("\n");

  const { tree } = parseWithRemarkDecisions(doc);
  /** @type {Array<{ type: string, expression?: string, format?: string }>} */
  const valueNodes = [];
  visit(tree, "value", (node) => {
    valueNodes.push(/** @type {{ type: string, expression: string, format?: string }} */ (node));
  });

  assert.equal(valueNodes.length, 3);
  assert.equal(valueNodes[0].expression, "sum(cost_usd)");
  assert.equal(valueNodes[0].format, "0.00");
  assert.equal(valueNodes[1].expression, "mcu.cost_usd");
  assert.equal(valueNodes[1].format, "$0.00");
  assert.equal(valueNodes[2].expression, "2 * mcu.cost_usd");
  assert.equal(valueNodes[2].format, ".2f");

  const wrapBody = (body) => `---\ntitle: "T"\nversion: "1.0"\ndecisions: {}\n---\n${body}\n`;
  assert.throws(() => parseWithRemarkDecisions(wrapBody('<Value format="bogus">sum(cost_usd)</Value>')), {
    message: /Unsupported <Value> format 'bogus'/,
  });
  assert.throws(() => parseWithRemarkDecisions(wrapBody('<Value format="">sum(cost_usd)</Value>')), {
    message: /attribute 'format' must be a non-empty format specifier/,
  });
  assert.throws(() => parseWithRemarkDecisions(wrapBody('<Value expr="sum(cost_usd)" format="bogus" />')), {
    message: /Unsupported <Value> format 'bogus'/,
  });
  assert.throws(() => parseWithRemarkDecisions(wrapBody('<Value expr="sum(cost_usd)" extra="1" />')), {
    message: /Unsupported attribute 'extra' on <Value \/>/,
  });
});

test("remarkDecisions — keeps inline <Value> inside block-level <When> list items and paragraphs", () => {
  const doc = [
    "# Inline Value in When",
    "",
    '<When expr="mcu == stm32">',
    '- **Herbs & Cheese:** Finely grate 30 g (<Value format="$0.00">mcu.cost_usd</Value>).',
    "</When>",
    "",
    '<When expr="mcu == nrf52">',
    'Self-closing inline: <Value expr="mcu.cost_usd" format="$0.00" />.',
    "</When>",
    "",
    '<When expr="mcu == esp32">',
    "Multiline inline: <Value>",
    "  2 * mcu.cost_usd",
    "</Value>.",
    "</When>",
    "",
    '<When expr="mcu == rp2040">',
    "<Value>",
    "  sum(cost_usd)",
    "</Value>",
    "</When>",
  ].join("\n");

  const { tree } = parseWithRemarkDecisions(doc);
  const whenNodes = tree.children.filter((node) => node.type === "when");
  assert.equal(whenNodes.length, 4);

  // 1. List item inside <When> keeps <Value> inline inside the listItem paragraph
  const listWhen = whenNodes[0];
  assert.equal(listWhen.children.length, 1);
  assert.equal(listWhen.children[0].type, "list");
  const listPara = listWhen.children[0].children[0].children[0];
  assert.equal(listPara.type, "paragraph");
  const listParaTypes = listPara.children.map((c) => c.type);
  assert.deepEqual(listParaTypes, ["strong", "text", "value", "text"]);
  assert.equal(listPara.children[2].expression, "mcu.cost_usd");
  assert.equal(listPara.children[2].format, "$0.00");

  // 2. Self-closing <Value /> inside <When> paragraph stays inline
  const selfClosingWhen = whenNodes[1];
  assert.equal(selfClosingWhen.children.length, 1);
  assert.equal(selfClosingWhen.children[0].type, "paragraph");
  assert.deepEqual(
    selfClosingWhen.children[0].children.map((c) => c.type),
    ["text", "value", "text"]
  );
  assert.equal(selfClosingWhen.children[0].children[1].expression, "mcu.cost_usd");

  // 3. Multiline <Value> starting inline inside <When> stays paired inline
  const multilineInlineWhen = whenNodes[2];
  assert.equal(multilineInlineWhen.children.length, 1);
  assert.equal(multilineInlineWhen.children[0].type, "paragraph");
  assert.deepEqual(
    multilineInlineWhen.children[0].children.map((c) => c.type),
    ["text", "value", "text"]
  );
  assert.equal(multilineInlineWhen.children[0].children[1].expression, "2 * mcu.cost_usd");

  // 4. Standalone multiline <Value> on its own lines inside <When> still parses
  const standaloneWhen = whenNodes[3];
  assert.equal(standaloneWhen.children.length, 1);
  assert.equal(standaloneWhen.children[0].type, "value");
  assert.equal(standaloneWhen.children[0].expression, "sum(cost_usd)");
});

test("remarkDecisions — parses <Permutation> / <Item> body blocks with intervening prose, nested MDO tags, and skip zones", () => {
  const doc = [
    "# Section Reordering",
    "",
    "<Permutation id=\"section_order\">",
    "  <Item id=\"context\">",
    "  ## Context & Goals",
    "  Latency target: <Decision id=\"slo\" />.",
    "  </Item>",
    "",
    "Transition prose anchored between slots.",
    "",
    "  <Item id=\"architecture\">",
    "  ## Architecture",
    "  <When expr=\"slo == tight\">",
    "  Strict p99 budget enabled.",
    "  </When>",
    "  </Item>",
    "</Permutation>",
    "",
    "```mdo",
    "<Permutation id=\"ignored_in_fence\">",
    "  <Item id=\"a\">Ignored</Item>",
    "</Permutation>",
    "```",
    "",
    "Inline code `<Permutation id=\"ignored_inline\">` stays literal.",
  ].join("\n");

  const { tree } = parseWithRemarkDecisions(doc);
  const permNodes = tree.children.filter((n) => n.type === "permutation");
  assert.equal(permNodes.length, 1);
  const perm = permNodes[0];
  assert.equal(perm.id, "section_order");
  assert.equal(perm.children.length, 3);
  assert.equal(perm.children[0].type, "permutationItem");
  assert.equal(perm.children[0].id, "context");
  assert.equal(perm.children[1].type, "paragraph");
  assert.equal(perm.children[2].type, "permutationItem");
  assert.equal(perm.children[2].id, "architecture");

  // Nested <Decision /> inside <Item id="context"> and <When> inside <Item id="architecture">
  /** @type {string[]} */
  const nestedDecisions = [];
  visit(perm.children[0], "decision", (d) => {
    nestedDecisions.push(d.id);
  });
  assert.deepEqual(nestedDecisions, ["slo"]);
  assert.equal(perm.children[2].children[1].type, "when");

  // Exact offsets cover opening <Permutation> through closing </Permutation>
  const sliced = doc.slice(perm.position.start.offset, perm.position.end.offset);
  assert.match(sliced, /^<Permutation id="section_order">/);
  assert.match(sliced, /<\/Permutation>$/);
});

test("remarkDecisions — rejects malformed, nested, unclosed, and non-block <Permutation> / <Item> tags", () => {
  const wrapBody = (body) => `---\ntitle: "T"\nversion: "1.0"\ndecisions: {}\n---\n${body}\n`;

  assert.throws(() => parseWithRemarkDecisions(wrapBody('<Permutation id="p" />')), {
    message: /<Permutation> cannot be self-closing/,
  });
  assert.throws(() => parseWithRemarkDecisions(wrapBody('<Permutation id="p"><Item id="a" /></Permutation>')), {
    message: /<Item> cannot be self-closing/,
  });
  assert.throws(() => parseWithRemarkDecisions(wrapBody('<Permutation><Item id="a">A</Item></Permutation>')), {
    message: /<Permutation> requires a non-empty id=/,
  });
  assert.throws(() => parseWithRemarkDecisions(wrapBody('<Permutation id="p" extra="1"><Item id="a">A</Item></Permutation>')), {
    message: /Unsupported attribute 'extra' on <Permutation>/,
  });
  assert.throws(() => parseWithRemarkDecisions(wrapBody('<Permutation id="p"><Item id="a" extra="1">A</Item></Permutation>')), {
    message: /Unsupported attribute 'extra' on <Item>/,
  });
  assert.throws(() => parseWithRemarkDecisions(wrapBody('<Item id="a">\nA\n</Item>')), {
    message: /<Item> must be a direct child of <Permutation>/,
  });
  assert.throws(
    () => parseWithRemarkDecisions(wrapBody('<Permutation id="p">\n<When expr="a == b">\n<Item id="a">A</Item>\n</When>\n</Permutation>')),
    { message: /<Item> must be a direct child of <Permutation>/ }
  );
  assert.throws(
    () => parseWithRemarkDecisions(wrapBody('<Permutation id="p">\n<Item id="a">\n<Item id="b">B</Item>\n</Item>\n</Permutation>')),
    { message: /<Item> must be a direct child of <Permutation>/ }
  );
  assert.throws(
    () => parseWithRemarkDecisions(wrapBody('<Permutation id="p1">\n<Permutation id="p2"></Permutation>\n</Permutation>')),
    { message: /<Permutation> cannot be nested/ }
  );
  assert.throws(() => parseWithRemarkDecisions(wrapBody('<Permutation id="p">\n<Item id="a">\nA\n</Item>')), {
    message: /Unclosed <Permutation id="p">/,
  });
  assert.throws(() => parseWithRemarkDecisions(wrapBody('<Permutation id="p">\n<Item id="a">\nA\n</Permutation>')), {
    message: /Unexpected closing <\/Permutation>/,
  });
  assert.throws(() => parseWithRemarkDecisions(wrapBody('# Heading <Permutation id="p">')), {
    message: /<Permutation> must be used as a block-level tag/,
  });
});

test("HIGH-04: multiline <When> inside Markdown list items and blockquotes preserves exact rawSource offsets and compiles cleanly", async () => {
  const { compileToMarkdown } = await import("../src/compiler.mjs");
  const doc = [
    "---",
    'title: "Nested List and Blockquote When"',
    "decisions:",
    "  lang:",
    '    label: "Language"',
    "    status: locked",
    "    selected: ts",
    "    options:",
    "      ts:",
    '        label: "TypeScript"',
    "      go:",
    '        label: "Go"',
    "---",
    "",
    '- <When expr="lang == ts">',
    '  Nested bullet detail for <Decision id="lang" />.',
    "  </When>",
    '- <When expr="lang == go">',
    "  Hidden Go bullet.",
    "  </When>",
    "",
    '> <When expr="lang == ts">',
    '> Quoted note for <Choice id="lang" />.',
    "> </When>",
    "",
  ].join("\n");

  const compiled = compileToMarkdown(doc, { appendDecisionRecords: false });
  assert.doesNotMatch(compiled, /hen>|\/>/);
  assert.doesNotMatch(compiled, /Hidden Go bullet/);
  assert.match(compiled, /Nested bullet detail for \*\*TypeScript\*\*\./);
  assert.match(compiled, /Quoted note for TypeScript\./);
});

test("remarkDecisions — MED-06: MDO tags inside HTML comments are skip zones", () => {
  const doc = `---
title: "Comments"
version: "0.1.0"
decisions:
  lang:
    label: "Lang"
    status: "open"
    selected: "ts"
    options:
      ts:
        label: "TS"
        pros: ["Types"]
        cons: ["Build"]
      go:
        label: "Go"
        pros: ["Fast"]
        cons: ["Verbose"]
---

<!-- <Decision id="missing" /> -->

<!--
<When expr="lang == go">
Old draft.
-->

Inline <!-- <Choice id="nope" /> --> text and <Decision id="lang" />.

<When expr="lang == ts">
Kept <!-- </When> --> inside.
</When>
`;
  const { tree } = parseWithRemarkDecisions(doc);
  const custom = [];
  visit(tree, (node) => {
    if (["decision", "choice", "when"].includes(node.type)) custom.push(node);
  });
  assert.deepEqual(
    custom.map((n) => `${n.type}:${n.id ?? n.expression}`),
    ["decision:lang", "when:lang == ts"]
  );
  const htmlValues = [];
  visit(tree, "html", (node) => {
    htmlValues.push(node.value);
  });
  assert.ok(htmlValues.some((v) => v.includes('<!-- <Decision id="missing" /> -->')));
  assert.ok(htmlValues.some((v) => v.includes('<When expr="lang == go">')));
  assert.ok(htmlValues.some((v) => v.includes('<!-- <Choice id="nope" /> -->')));
  assert.ok(htmlValues.some((v) => v.includes("<!-- </When> -->")));
});
