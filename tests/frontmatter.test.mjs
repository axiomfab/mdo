import test from "node:test";
import assert from "node:assert/strict";
import { parseXspecDocument, serializeXspecDocument } from "../src/frontmatter.mjs";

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
