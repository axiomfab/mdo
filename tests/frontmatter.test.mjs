import test from "node:test";
import assert from "node:assert/strict";
import {
  parseXspecDocument,
  parseXspecDocumentWithOffsets,
  formatCommentsYamlBlock,
  serializeXspecDocument,
} from "../src/frontmatter.mjs";

test("parseXspecDocument — happy path parses nested YAML maps, lists, null, booleans, and body", () => {
  const raw = `---
title: "Demo Spec"
version: "1.0.0"
published: false
count: 3
selected: null
tags: ["alpha", "beta"]
nested:
  items:
    - "first item"
    - "second item"
  emptyMap: {}
  emptyList: []
---

# Heading

Body paragraph.
`;

  const { metadata, body } = parseXspecDocument(raw);
  assert.equal(metadata.title, "Demo Spec");
  assert.equal(metadata.version, "1.0.0");
  assert.equal(metadata.published, false);
  assert.equal(metadata.count, 3);
  assert.equal(metadata.selected, null);
  assert.deepEqual(metadata.tags, ["alpha", "beta"]);
  assert.deepEqual(metadata.nested, {
    items: ["first item", "second item"],
    emptyMap: {},
    emptyList: [],
  });
  assert.match(body, /^[\s]*# Heading/);
});

test("parseXspecDocument — failure path 1: throws TypeError on empty or non-string input", () => {
  assert.throws(() => parseXspecDocument(""), {
    name: "TypeError",
    message: /rawSource must be a non-empty string/,
  });
  // @ts-expect-error testing invalid input runtime check
  assert.throws(() => parseXspecDocument(null), {
    name: "TypeError",
    message: /rawSource must be a non-empty string/,
  });
});

test("parseXspecDocument — failure path 2: throws Error on missing frontmatter fences or odd indentation", () => {
  assert.throws(() => parseXspecDocument("# No Frontmatter\nHello"), {
    message: /must start with a '---' YAML frontmatter fence/,
  });
  assert.throws(() => parseXspecDocument("---\ntitle: \"Unclosed\"\n# Body"), {
    message: /missing its closing '---' fence/,
  });
  assert.throws(
    () => parseXspecDocument("---\nnested:\n   badIndent: true\n---\nBody"),
    {
      message: /Indentation must be a multiple of 2 spaces/,
    }
  );
});

test("serializeXspecDocument — happy path round-trips metadata and body deterministically", () => {
  const metadata = {
    title: "Roundtrip Spec",
    version: "0.1.0",
    decisions: {
      lang: {
        selected: null,
        pros: ["Fast", "Safe"],
        implies: {},
      },
    },
  };
  const serialized = serializeXspecDocument(metadata, "# Title\n\nHello world.\n");
  const reparsed = parseXspecDocument(serialized);
  assert.deepEqual(reparsed.metadata, metadata);
  assert.equal(reparsed.body.trim(), "# Title\n\nHello world.");
});

test("serializeXspecDocument — failure path 1: rejects invalid metadata types or empty metadata", () => {
  // @ts-expect-error testing runtime check
  assert.throws(() => serializeXspecDocument(null, "body"), {
    name: "TypeError",
    message: /metadata must be a non-null plain object/,
  });
  assert.throws(() => serializeXspecDocument({}, "body"), {
    message: /metadata cannot be empty/,
  });
});

test("serializeXspecDocument — failure path 2: rejects non-string body or non-scalar array items", () => {
  // @ts-expect-error testing runtime check
  assert.throws(() => serializeXspecDocument({ title: "X" }, 42), {
    name: "TypeError",
    message: /body must be a string/,
  });
  assert.throws(
    () => serializeXspecDocument({ title: "X", badList: [{ nested: 1 }] }, "body"),
    {
      name: "TypeError",
      message: /contains non-scalar element/,
    }
  );
});

test("parseXspecDocumentWithOffsets — happy path records LF and CRLF offsets including comments", () => {
  const lfSource = `---
title: "Offset Spec"
version: "0.1.0"
# standalone YAML comment
decisions:
  lang:
    label: "Language #1"
    status: "open" # inline status note
    selected: "ts" # inline selection note
    options:
      ts:
        label: "TypeScript"
        pros: ["Types"]
        cons: ["Compile"]
      py:
        label: "Python"
        pros: ["Fast"]
        cons: ["Dynamic"]
---

Body content.
`;

  const lfParsed = parseXspecDocumentWithOffsets(lfSource);
  assert.equal(lfParsed.offsets.eol, "\n");
  assert.equal(lfParsed.metadata.decisions.lang.label, "Language #1");
  assert.equal(lfParsed.metadata.decisions.lang.status, "open");
  assert.equal(lfParsed.metadata.decisions.lang.selected, "ts");
  assert.equal(
    lfSource.slice(
      lfParsed.offsets.decisions.lang.selected.startOffset,
      lfParsed.offsets.decisions.lang.selected.endOffset
    ),
    '"ts"'
  );
  assert.equal(
    lfSource.slice(
      lfParsed.offsets.decisions.lang.status.startOffset,
      lfParsed.offsets.decisions.lang.status.endOffset
    ),
    '"open"'
  );
  assert.equal(
    lfSource.slice(
      lfParsed.offsets.closingFenceStartOffset,
      lfParsed.offsets.fence.endOffset
    ),
    "---\n"
  );

  const crlfSource = lfSource.replace(/\n/g, "\r\n");
  const crlfParsed = parseXspecDocumentWithOffsets(crlfSource);
  assert.equal(crlfParsed.offsets.eol, "\r\n");
  assert.equal(
    crlfSource.slice(
      crlfParsed.offsets.decisions.lang.selected.startOffset,
      crlfParsed.offsets.decisions.lang.selected.endOffset
    ),
    '"ts"'
  );
  assert.equal(
    crlfSource.slice(
      crlfParsed.offsets.closingFenceStartOffset,
      crlfParsed.offsets.fence.endOffset
    ),
    "---\r\n"
  );
});

test("parseXspecDocumentWithOffsets — failure path 1 & 2: rejects invalid inputs, missing fences, tabs, and odd indentation", () => {
  assert.throws(() => parseXspecDocumentWithOffsets(""), {
    name: "TypeError",
    message: /rawSource must be a non-empty string/,
  });
  // @ts-expect-error testing invalid runtime input
  assert.throws(() => parseXspecDocumentWithOffsets(42), {
    name: "TypeError",
    message: /rawSource must be a non-empty string/,
  });
  assert.throws(() => parseXspecDocumentWithOffsets("# Missing frontmatter"), {
    message: /must start with a '---' YAML frontmatter fence/,
  });
  assert.throws(() => parseXspecDocumentWithOffsets("---\n\ttitle: Bad\n---\nBody"), {
    message: /Tabs are forbidden in YAML frontmatter/,
  });
  assert.throws(() => parseXspecDocumentWithOffsets("---\ntitle: \"A\"\n   bad: true\n---\nBody"), {
    message: /Indentation must be a multiple of 2 spaces/,
  });
});

test("formatCommentsYamlBlock — happy path and failure paths", () => {
  assert.equal(formatCommentsYamlBlock([]), "");
  const formattedLf = formatCommentsYamlBlock(
    [{ id: "c1", target: "lang", text: "Check #1", resolved: false }],
    "\n"
  );
  assert.match(formattedLf, /^comments:\n {2}- id: "c1"/);
  const formattedCrlf = formatCommentsYamlBlock(
    [{ id: "c2", target: "general", text: "Note", resolved: true }],
    "\r\n"
  );
  assert.ok(formattedCrlf.includes("\r\n"));

  // @ts-expect-error testing runtime check
  assert.throws(() => formatCommentsYamlBlock("not-an-array"), {
    name: "TypeError",
    message: /comments must be an array/,
  });
  // @ts-expect-error testing runtime check
  assert.throws(() => formatCommentsYamlBlock([], "\r"), {
    name: "TypeError",
    message: /eol must be/,
  });
  assert.throws(() => formatCommentsYamlBlock([{}]), {
    name: "TypeError",
    message: /Each comment entry must be a non-empty plain object/,
  });
});

test("parseXspecDocument — inline YAML flow mappings support happy path and fail fast on invalid syntax", () => {
  const raw = `---
title: "Flow Map Spec"
confidence: { cpp: 80, python: 15, java: 5 }
tokens: { port: "4317/tcp", mode: 'strict' }
emptyInline: {   }
---

Body.
`;
  const { metadata } = parseXspecDocument(raw);
  assert.deepEqual(metadata.confidence, { cpp: 80, python: 15, java: 5 });
  assert.deepEqual(metadata.tokens, { port: "4317/tcp", mode: "strict" });
  assert.deepEqual(metadata.emptyInline, {});

  // Failure path 1: missing colon or duplicate key
  assert.throws(
    () => parseXspecDocument("---\nconfidence: { cpp }\n---\nBody"),
    /Inline mapping entry must use 'key: value'/
  );
  assert.throws(
    () => parseXspecDocument("---\nconfidence: { cpp: 50, cpp: 50 }\n---\nBody"),
    /Duplicate inline mapping key 'cpp'/
  );

  // Failure path 2: nested non-scalar value or invalid key
  assert.throws(
    () => parseXspecDocument("---\nconfidence: { cpp: [10, 20] }\n---\nBody"),
    /Inline mapping values must be scalars/
  );
  assert.throws(
    () => parseXspecDocument("---\nconfidence: { bad key: 50 }\n---\nBody"),
    /Invalid inline mapping key/
  );
});
