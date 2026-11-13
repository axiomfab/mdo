import test from "node:test";
import assert from "node:assert/strict";
import { validateXspecMetadata, resolveDecisionState } from "../src/schema.mjs";

function makeValidMetadata() {
  return {
    title: "Service Spec",
    version: "0.1.0",
    decisions: {
      lang: {
        label: "Language",
        category: "Runtime",
        status: "open",
        selected: "cpp",
        options: {
          python: {
            label: "Python",
            pros: ["Fast dev"],
            cons: ["Slower runtime"],
          },
          cpp: {
            label: "C++20",
            pros: ["Low latency"],
            cons: ["Manual memory complexity"],
          },
        },
      },
      store: {
        label: "Store",
        status: "open",
        selected: null,
        options: {
          sqlite: {
            label: "SQLite",
            pros: ["Simple"],
            cons: ["Single writer"],
          },
          rocksdb: {
            label: "RocksDB",
            pros: ["High write throughput"],
            cons: ["Compaction tuning"],
          },
        },
      },
      packaging: {
        label: "Packaging",
        status: "open",
        selected: "oci",
        options: {
          oci: {
            label: "OCI Container",
            pros: ["Standardized"],
            cons: ["Daemon needed"],
          },
          static_bin: {
            label: "Static Binary",
            pros: ["Zero deps"],
            cons: ["Native only"],
          },
        },
      },
    },
    constraints: [
      "lang == cpp => store == rocksdb",
      "lang == python => packaging != static_bin",
    ],
  };
}

test("validateXspecMetadata — happy path validates complete schema with constraints", () => {
  const validated = validateXspecMetadata(makeValidMetadata());
  assert.equal(validated.title, "Service Spec");
  assert.equal(Object.keys(validated.decisions).length, 3);
  assert.deepEqual(validated.constraints, [
    "lang == cpp => store == rocksdb",
    "lang == python => packaging != static_bin",
  ]);
});

test("validateXspecMetadata — failure path 1: rejects locked decision with null selected or < 2 options", () => {
  const lockedNull = makeValidMetadata();
  lockedNull.decisions.store.status = "locked";
  lockedNull.decisions.store.selected = null;
  assert.throws(() => validateXspecMetadata(lockedNull), {
    message: /has status 'locked' but selected is null/,
  });

  const singleOption = makeValidMetadata();
  delete singleOption.decisions.store.options.rocksdb;
  assert.throws(() => validateXspecMetadata(singleOption), {
    message: /must define at least 2 options/,
  });
});

test("validateXspecMetadata — failure path 2: rejects invalid constraint references or missing pros/cons", () => {
  const badConstraint = makeValidMetadata();
  badConstraint.constraints = ["unknown_decision == foo"];
  assert.throws(() => validateXspecMetadata(badConstraint), {
    message: /unknown decision 'unknown_decision'/,
  });

  const emptyPros = makeValidMetadata();
  emptyPros.decisions.store.options.sqlite.pros = [];
  assert.throws(() => validateXspecMetadata(emptyPros), {
    name: "TypeError",
    message: /pros must be a non-empty array of strings/,
  });
});

test("resolveDecisionState — happy path propagates implications to unselected open decisions and reports conflicts when violated", () => {
  const meta = validateXspecMetadata(makeValidMetadata());
  const resolved = resolveDecisionState(meta);
  assert.equal(resolved.effectiveSelections.lang, "cpp");
  assert.equal(resolved.effectiveSelections.store, "rocksdb");
  assert.equal(resolved.conflicts.length, 0);

  // Override lang=python + packaging=static_bin triggers SAT conflict
  const conflicted = resolveDecisionState(meta, {
    lang: "python",
    packaging: "static_bin",
  });
  assert.equal(conflicted.isSatisfiable, false);
  assert.ok(conflicted.conflicts.length >= 1);
  assert.equal(typeof conflicted.conflicts[0], "string");
  assert.ok(conflicted.decisionConflicts.lang.length >= 1);
  assert.ok(conflicted.decisionConflicts.packaging.length >= 1);
});

test("validateXspecMetadata — validates boolean constraints array", () => {
  const validWithConstraints = makeValidMetadata();
  validWithConstraints.constraints = ["lang == cpp => store == rocksdb"];
  const validated = validateXspecMetadata(validWithConstraints);
  assert.deepEqual(validated.constraints, ["lang == cpp => store == rocksdb"]);

  const invalidConstraints = makeValidMetadata();
  invalidConstraints.constraints = ["lang == unknown_option"];
  assert.throws(() => validateXspecMetadata(invalidConstraints), /unknown option 'unknown_option'/);
});

test("validateXspecMetadata — validates optional comments array", () => {
  const withComments = makeValidMetadata();
  withComments.comments = [
    { id: "c1", target: "lang", text: "Check ARM64 latency", resolved: false }
  ];
  const validated = validateXspecMetadata(withComments);
  assert.equal(validated.comments.length, 1);
  assert.equal(validated.comments[0].id, "c1");

  const nonArrayComments = makeValidMetadata();
  // @ts-expect-error testing runtime check
  nonArrayComments.comments = "bad";
  assert.throws(() => validateXspecMetadata(nonArrayComments), /metadata\.comments must be an array/);

  const missingText = makeValidMetadata();
  missingText.comments = [{ id: "c1", target: "lang", text: "" }];
  assert.throws(() => validateXspecMetadata(missingText), /metadata\.comments\[0\]\.text must be a non-empty string/);
});

test("resolveDecisionState — failure path 1: rejects non-object overrides", () => {
  const meta = validateXspecMetadata(makeValidMetadata());
  // @ts-expect-error testing runtime check
  assert.throws(() => resolveDecisionState(meta, "invalid"), {
    name: "TypeError",
    message: /overrides must be a plain object/,
  });
});

test("resolveDecisionState — failure path 2: rejects unknown decision ID or unknown option ID in overrides", () => {
  const meta = validateXspecMetadata(makeValidMetadata());
  assert.throws(() => resolveDecisionState(meta, { nonexistent: "python" }), {
    message: /Override references unknown decision 'nonexistent'/,
  });
  assert.throws(() => resolveDecisionState(meta, { lang: "rust" }), {
    message: /Override for 'lang' references unknown option 'rust'/,
  });
});
