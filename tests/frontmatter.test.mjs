import test from "node:test";
import assert from "node:assert/strict";
import {
  parseMdoDocument,
  parseMdoDocumentWithOffsets,
  formatCommentsYamlBlock,
  serializeMdoDocument,
} from "../src/frontmatter.mjs";

test("parseMdoDocument — happy path parses nested YAML maps, lists, null, booleans, and body", () => {
  const raw = `---
title: "Demo Document"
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

  const { metadata, body } = parseMdoDocument(raw);
  assert.equal(metadata.title, "Demo Document");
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

test("parseMdoDocument — failure path 1: throws TypeError on empty or non-string input", () => {
  assert.throws(() => parseMdoDocument(""), {
    name: "TypeError",
    message: /rawSource must be a non-empty string/,
  });
  // @ts-expect-error testing invalid input runtime check
  assert.throws(() => parseMdoDocument(null), {
    name: "TypeError",
    message: /rawSource must be a non-empty string/,
  });
});

test("parseMdoDocument — failure path 2: throws Error on missing frontmatter fences or odd indentation", () => {
  assert.throws(() => parseMdoDocument("# No Frontmatter\nHello"), {
    message: /must start with a '---' YAML frontmatter fence/,
  });
  assert.throws(() => parseMdoDocument("---\ntitle: \"Unclosed\"\n# Body"), {
    message: /missing its closing '---' fence/,
  });
  assert.throws(
    () => parseMdoDocument("---\nnested:\n   badIndent: true\n---\nBody"),
    {
      message: /Indentation must be a multiple of 2 spaces/,
    }
  );
});

test("serializeMdoDocument — happy path round-trips metadata and body deterministically", () => {
  const metadata = {
    title: "Roundtrip Document",
    version: "0.1.0",
    decisions: {
      lang: {
        selected: null,
        pros: ["Fast", "Safe"],
        implies: {},
      },
    },
  };
  const serialized = serializeMdoDocument(metadata, "# Title\n\nHello world.\n");
  const reparsed = parseMdoDocument(serialized);
  assert.deepEqual(reparsed.metadata, metadata);
  assert.equal(reparsed.body.trim(), "# Title\n\nHello world.");
});

test("serializeMdoDocument — failure path 1: rejects invalid metadata types or empty metadata", () => {
  // @ts-expect-error testing runtime check
  assert.throws(() => serializeMdoDocument(null, "body"), {
    name: "TypeError",
    message: /metadata must be a non-null plain object/,
  });
  assert.throws(() => serializeMdoDocument({}, "body"), {
    message: /metadata cannot be empty/,
  });
});

test("serializeMdoDocument — failure path 2: rejects non-string body or non-scalar array items", () => {
  // @ts-expect-error testing runtime check
  assert.throws(() => serializeMdoDocument({ title: "X" }, 42), {
    name: "TypeError",
    message: /body must be a string/,
  });
  assert.throws(
    () => serializeMdoDocument({ title: "X", badList: [{ nested: 1 }] }, "body"),
    {
      name: "TypeError",
      message: /contains non-scalar element/,
    }
  );
});

test("parseMdoDocumentWithOffsets — happy path records LF and CRLF offsets including comments", () => {
  const lfSource = `---
title: "Offset Document"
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

  const lfParsed = parseMdoDocumentWithOffsets(lfSource);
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
  const crlfParsed = parseMdoDocumentWithOffsets(crlfSource);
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

test("parseMdoDocumentWithOffsets — failure path 1 & 2: rejects invalid inputs, missing fences, tabs, and odd indentation", () => {
  assert.throws(() => parseMdoDocumentWithOffsets(""), {
    name: "TypeError",
    message: /rawSource must be a non-empty string/,
  });
  // @ts-expect-error testing invalid runtime input
  assert.throws(() => parseMdoDocumentWithOffsets(42), {
    name: "TypeError",
    message: /rawSource must be a non-empty string/,
  });
  assert.throws(() => parseMdoDocumentWithOffsets("# Missing frontmatter"), {
    message: /must start with a '---' YAML frontmatter fence/,
  });
  assert.throws(() => parseMdoDocumentWithOffsets("---\n\ttitle: Bad\n---\nBody"), {
    message: /Tabs are forbidden in YAML frontmatter/,
  });
  assert.throws(() => parseMdoDocumentWithOffsets("---\ntitle: \"A\"\n   bad: true\n---\nBody"), {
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

test("parseMdoDocument — inline YAML flow mappings support happy path and fail fast on invalid syntax", () => {
  const raw = `---
title: "Flow Map Document"
confidence: { cpp: 80, python: 15, java: 5 }
tokens: { port: "4317/tcp", mode: 'strict' }
emptyInline: {   }
---

Body.
`;
  const { metadata } = parseMdoDocument(raw);
  assert.deepEqual(metadata.confidence, { cpp: 80, python: 15, java: 5 });
  assert.deepEqual(metadata.tokens, { port: "4317/tcp", mode: "strict" });
  assert.deepEqual(metadata.emptyInline, {});

  // Failure path 1: missing colon or duplicate key
  assert.throws(
    () => parseMdoDocument("---\nconfidence: { cpp }\n---\nBody"),
    /Inline mapping entry must use 'key: value'/
  );
  assert.throws(
    () => parseMdoDocument("---\nconfidence: { cpp: 50, cpp: 50 }\n---\nBody"),
    /Duplicate inline mapping key 'cpp'/
  );

  // Failure path 2: nested non-scalar value or invalid key
  assert.throws(
    () => parseMdoDocument("---\nconfidence: { cpp: [10, 20] }\n---\nBody"),
    /Inline mapping values must be scalars/
  );
  assert.throws(
    () => parseMdoDocument("---\nconfidence: { bad key: 50 }\n---\nBody"),
    /Invalid inline mapping key/
  );
});

test("parseMdoDocument & serializeMdoDocument — supports numeric inline arrays for discrete decision values and rejects invalid inline array items", () => {
  const raw = `---
title: "Numeric Inline Arrays"
decisions:
  replicas:
    label: "Replicas"
    type: integer
    status: open
    selected: 4
    values: [1, 2, 4, 8, 16]
  voltage:
    label: "Supply Voltage"
    type: number
    status: open
    selected: null
    values: [-2.5, 0, 3.3, 5.0]
---

Body.
`;
  const { metadata, body } = parseMdoDocument(raw);
  assert.deepEqual(metadata.decisions.replicas.values, [1, 2, 4, 8, 16]);
  assert.equal(metadata.decisions.replicas.selected, 4);
  assert.deepEqual(metadata.decisions.voltage.values, [-2.5, 0, 3.3, 5]);
  assert.equal(metadata.decisions.voltage.selected, null);

  const roundtripped = parseMdoDocument(serializeMdoDocument(metadata, body));
  assert.deepEqual(roundtripped.metadata, metadata);

  assert.throws(
    () => parseMdoDocument("---\ntitle: \"Bad\"\nvalues: [1, true]\n---\nBody"),
    /Inline array elements must be strings or numbers/
  );
  assert.throws(
    () => parseMdoDocument("---\ntitle: \"Bad\"\nvalues: [1, [2, 3]]\n---\nBody"),
    /Inline array elements must be string or number scalars/
  );
});

test("parseMdoDocument, serializeMdoDocument & parseMdoDocumentWithOffsets — supports permutation inline/multiline selected arrays and confidence preset objects", () => {
  const inlineRaw = `---
title: "Permutation Frontmatter"
decisions:
  pipeline:
    label: "Middleware Order"
    type: permutation
    status: open
    selected: [tls, cors, auth] # preserve trailing comment
    confidence:
      - order: [tls, cors, auth]
        weight: 75
      - order: [cors, tls, auth]
        weight: 25
    items:
      tls:
        label: "TLS"
      cors:
        label: "CORS"
      auth:
        label: "Auth"
---

Body.
`;
  const parsedInline = parseMdoDocument(inlineRaw);
  assert.deepEqual(parsedInline.metadata.decisions.pipeline.selected, ["tls", "cors", "auth"]);
  assert.deepEqual(parsedInline.metadata.decisions.pipeline.confidence, [
    { order: ["tls", "cors", "auth"], weight: 75 },
    { order: ["cors", "tls", "auth"], weight: 25 },
  ]);

  const roundtripped = parseMdoDocument(
    serializeMdoDocument(parsedInline.metadata, parsedInline.body)
  );
  assert.deepEqual(roundtripped.metadata, parsedInline.metadata);

  const inlineOffsets = parseMdoDocumentWithOffsets(inlineRaw).offsets.decisions.pipeline;
  assert.ok(inlineOffsets.selected);
  assert.equal(
    inlineRaw.slice(inlineOffsets.selected.startOffset, inlineOffsets.selected.endOffset),
    "[tls, cors, auth]"
  );

  const multilineRaw = `---
title: "Multiline Permutation Selected"
decisions:
  pipeline:
    label: "Middleware Order"
    status: open
    selected:
      - auth
      - tls
      - cors
    items:
      tls:
        label: "TLS"
      cors:
        label: "CORS"
      auth:
        label: "Auth"
---

Body.
`;
  const withOffsets = parseMdoDocumentWithOffsets(multilineRaw);
  assert.deepEqual(withOffsets.metadata.decisions.pipeline.selected, ["auth", "tls", "cors"]);
  const selSpan = withOffsets.offsets.decisions.pipeline.selected;
  assert.ok(selSpan);
  assert.match(multilineRaw.slice(selSpan.startOffset, selSpan.endOffset), /- auth[\s\S]*- cors$/);
});

test("parseMdoDocument & serializeMdoDocument — supports inline YAML flow objects and block objects in numeric confidence lists (issue #80)", () => {
  const raw = `---
title: "Numeric Confidence Frontmatter"
decisions:
  ingest_workers:
    label: "Ingest Workers"
    type: integer
    status: open
    selected: null
    min: 2
    max: 16
    step: 2
    confidence:
      - { value: 4, weight: 70 } # primary recommendation
      - { value: 8, weight: 30 }
  threshold:
    label: "Threshold"
    type: number
    status: open
    selected: null
    min: -1.5
    max: 1.5
    step: 0.5
    confidence:
      - value: -0.5
        weight: 60
      - { value: 0.5, weight: 40 }
---

Body.
`;
  const parsed = parseMdoDocument(raw);
  assert.deepEqual(parsed.metadata.decisions.ingest_workers.confidence, [
    { value: 4, weight: 70 },
    { value: 8, weight: 30 },
  ]);
  assert.deepEqual(parsed.metadata.decisions.threshold.confidence, [
    { value: -0.5, weight: 60 },
    { value: 0.5, weight: 40 },
  ]);

  const roundtripped = parseMdoDocument(serializeMdoDocument(parsed.metadata, parsed.body));
  assert.deepEqual(roundtripped.metadata, parsed.metadata);

  // Failure path: malformed inline YAML object in list fails fast
  assert.throws(
    () =>
      parseMdoDocument(
        "---\ntitle: Bad\nconfidence:\n  - { value: }\n---\nBody"
      ),
    /Invalid inline object in list/
  );
});

test("parseMdoDocument & parseMdoDocumentWithOffsets — accepts quoted Boolean override keys ('true' / \"true\" / 'false' / \"false\") and rejects malformed/duplicate keys (issue #88)", () => {
  const raw = `---
title: "Quoted Boolean Keys"
decisions:
  enable_cache:
    label: "Enable Cache"
    type: boolean
    status: open
    selected: null
    confidence:
      "true": 75
      'false': 25
    options:
      "true": # double-quoted override key
        summary: "Use distributed Redis cache"
        attributes:
          cost: 20
      "false":
        summary: "Skip external cache"
        attributes:
          cost: 0
  strict_tls:
    label: "Strict TLS"
    type: boolean
    status: open
    selected: true
    confidence: { "true": 90, 'false': 10 }
    options:
      'true':
        summary: "Require TLS 1.3"
      'false':
        summary: "Allow TLS 1.2 fallback"
---

Body.
`;
  const parsed = parseMdoDocumentWithOffsets(raw);
  assert.deepEqual(parsed.metadata.decisions.enable_cache.confidence, { true: 75, false: 25 });
  assert.equal(
    parsed.metadata.decisions.enable_cache.options.true.summary,
    "Use distributed Redis cache"
  );
  assert.equal(parsed.metadata.decisions.enable_cache.options.true.attributes.cost, 20);
  assert.equal(
    parsed.metadata.decisions.enable_cache.options.false.summary,
    "Skip external cache"
  );
  assert.deepEqual(parsed.metadata.decisions.strict_tls.confidence, { true: 90, false: 10 });
  assert.equal(parsed.metadata.decisions.strict_tls.options.true.summary, "Require TLS 1.3");
  assert.equal(
    parsed.metadata.decisions.strict_tls.options.false.summary,
    "Allow TLS 1.2 fallback"
  );

  // Offsets still accurately locate decision fields
  const selSpan = parsed.offsets.decisions.enable_cache.selected;
  assert.ok(selSpan);
  assert.equal(raw.slice(selSpan.startOffset, selSpan.endOffset), "null");

  // Round-trip serialization remains deterministic
  const roundtripped = parseMdoDocument(serializeMdoDocument(parsed.metadata, parsed.body));
  assert.deepEqual(roundtripped.metadata, parsed.metadata);

  // Failure path 1: duplicate key mixing quoted and bare forms
  assert.throws(
    () =>
      parseMdoDocument(
        '---\ntitle: "Dup"\noptions:\n  "true":\n    summary: "A"\n  true:\n    summary: "B"\n---\nBody'
      ),
    /Duplicate key 'true'/
  );
  assert.throws(
    () => parseMdoDocument('---\ntitle: "DupInline"\nconfidence: { "true": 50, true: 50 }\n---\nBody'),
    /Duplicate inline mapping key 'true'/
  );

  // Failure path 2: mismatched quotes, empty quotes, or whitespace inside quoted key
  assert.throws(
    () => parseMdoDocument('---\ntitle: "Bad"\noptions:\n  "true\':\n    summary: "A"\n---\nBody'),
    /Invalid mapping key/
  );
  assert.throws(
    () => parseMdoDocument('---\ntitle: "Bad"\noptions:\n  "":\n    summary: "A"\n---\nBody'),
    /Invalid mapping key/
  );
  assert.throws(
    () => parseMdoDocument('---\ntitle: "Bad"\noptions:\n  " true ":\n    summary: "A"\n---\nBody'),
    /Invalid mapping key/
  );
  assert.throws(
    () => parseMdoDocument('---\ntitle: "Bad"\nconfidence: { " true ": 50 }\n---\nBody'),
    /Invalid inline mapping key/
  );
});

test("HIGH-05: UTF-8 BOM (\\uFEFF) documents keep body AST offsets aligned with frontmatter offsets during materialization and compilation", async () => {
  const { compileToMarkdown, materializeDecisions } = await import("../src/compiler.mjs");
  const bomDoc =
    "\uFEFF" +
    [
      "---",
      'title: "UTF-8 BOM Alignment"',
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
      "  cache:",
      '    label: "Cache"',
      "    status: open",
      "    selected: redis",
      "    options:",
      "      redis:",
      '        label: "Redis"',
      "      mem:",
      '        label: "In-Memory"',
      "---",
      "",
      'Hello <Decision id="lang" /> with <Choice id="cache" />!',
      "",
      '<When expr="lang == ts">',
      "TS block intact.",
      "</When>",
      "",
    ].join("\n");

  const partial = materializeDecisions(bomDoc);
  assert.match(partial.output, /Hello \*\*TypeScript\*\* with <Choice id="cache" \/>!/);
  assert.doesNotMatch(partial.output, /\*\*TypeScript\*\*>/);

  const compiled = compileToMarkdown(bomDoc, { appendDecisionRecords: false });
  assert.equal(compiled.trim(), "Hello **TypeScript** with Redis!\n\nTS block intact.");
});



