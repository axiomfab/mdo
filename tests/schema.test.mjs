import test from "node:test";
import assert from "node:assert/strict";
import {
  validateMdoMetadata,
  resolveDecisionState,
  computeConfidencePercentages,
} from "../src/schema.mjs";

function makeValidMetadata() {
  return {
    title: "Service Config",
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

test("validateMdoMetadata — happy path validates complete schema with constraints and defaults category to General", () => {
  const validated = validateMdoMetadata(makeValidMetadata());
  assert.equal(validated.title, "Service Config");
  assert.equal(validated.decisions.lang.category, "Runtime");
  assert.equal(validated.decisions.store.category, "General");
  assert.equal(Object.keys(validated.decisions).length, 3);
  assert.deepEqual(validated.constraints, [
    "lang == cpp => store == rocksdb",
    "lang == python => packaging != static_bin",
  ]);
});

test("validateMdoMetadata — failure path 1: rejects locked decision with null selected or < 2 options", () => {
  const lockedNull = makeValidMetadata();
  lockedNull.decisions.store.status = "locked";
  lockedNull.decisions.store.selected = null;
  assert.throws(() => validateMdoMetadata(lockedNull), {
    message: /has status 'locked' but selected is null/,
  });

  const singleOption = makeValidMetadata();
  delete singleOption.decisions.store.options.rocksdb;
  assert.throws(() => validateMdoMetadata(singleOption), {
    message: /must define at least 2 options/,
  });
});

test("validateMdoMetadata — failure path 2: rejects invalid constraint references or malformed pros/cons/details types", () => {
  const badConstraint = makeValidMetadata();
  badConstraint.constraints = ["unknown_decision == foo"];
  assert.throws(() => validateMdoMetadata(badConstraint), {
    message: /unknown decision 'unknown_decision'/,
  });

  const nonArrayPros = makeValidMetadata();
  // @ts-expect-error testing runtime check
  nonArrayPros.decisions.store.options.sqlite.pros = "not-an-array";
  assert.throws(() => validateMdoMetadata(nonArrayPros), {
    name: "TypeError",
    message: /pros must be an array of strings when provided/,
  });

  const blankDetail = makeValidMetadata();
  // @ts-expect-error testing runtime check
  blankDetail.decisions.store.options.sqlite.details = ["   "];
  assert.throws(() => validateMdoMetadata(blankDetail), {
    name: "TypeError",
    message: /details\[0\] must be a non-empty string/,
  });
});

test("validateMdoMetadata & computeConfidencePercentages — supports optional pros/cons, details, and relative confidence splits", () => {
  const raw = {
    title: "Optional Pros/Cons & Confidence Test",
    decisions: {
      theme: {
        label: "Theme",
        status: "open",
        selected: null,
        options: {
          light: { label: "Light" },
          dark: { label: "Dark", summary: "Low glare", pros: [], cons: [] },
        },
      },
      db: {
        label: "Database",
        status: "open",
        selected: null,
        confidence: { pg: 80, sqlite: 20 },
        options: {
          pg: {
            label: "Postgres",
            details: ["Managed Cloud SQL", "Daily PITR"],
            pros: ["Concurrent writes"],
          },
          sqlite: {
            label: "SQLite",
            details: ["Single-file embedded"],
          },
          mysql: {
            label: "MySQL",
          },
        },
      },
      tie_three: {
        label: "Three-Way Tie",
        status: "open",
        selected: null,
        confidence: { a: 1, b: 1, c: 1 },
        options: {
          a: { label: "Option A" },
          b: { label: "Option B" },
          c: { label: "Option C" },
        },
      },
    },
  };

  const validated = validateMdoMetadata(raw);
  assert.deepEqual(validated.decisions.theme.options.light.pros, []);
  assert.deepEqual(validated.decisions.theme.options.light.cons, []);
  assert.deepEqual(validated.decisions.theme.options.light.details, []);
  assert.equal(validated.decisions.theme.confidence, undefined);
  assert.equal(computeConfidencePercentages(validated.decisions.theme), null);

  assert.deepEqual(validated.decisions.db.options.pg.details, [
    "Managed Cloud SQL",
    "Daily PITR",
  ]);
  assert.deepEqual(validated.decisions.db.options.pg.cons, []);
  assert.deepEqual(validated.decisions.db.confidence, { pg: 80, sqlite: 20, mysql: 0 });
  assert.deepEqual(computeConfidencePercentages(validated.decisions.db), {
    pg: 80,
    sqlite: 20,
    mysql: 0,
  });
  assert.deepEqual(computeConfidencePercentages(validated.decisions.tie_three), {
    a: 33,
    b: 33,
    c: 33,
  });

  // Failure path 1: unknown option ID or non-object confidence in validateMdoMetadata
  const badOptConfidence = makeValidMetadata();
  // @ts-expect-error testing runtime check
  badOptConfidence.decisions.lang.confidence = { unknown_opt: 100 };
  assert.throws(() => validateMdoMetadata(badOptConfidence), {
    message: /confidence references unknown option 'unknown_opt'/,
  });

  const nonObjConfidence = makeValidMetadata();
  // @ts-expect-error testing runtime check
  nonObjConfidence.decisions.lang.confidence = [50, 50];
  assert.throws(() => validateMdoMetadata(nonObjConfidence), {
    name: "TypeError",
    message: /confidence must be a plain object/,
  });

  // Failure path 2: negative weight or zero total weight, plus computeConfidencePercentages guards
  const negativeConfidence = makeValidMetadata();
  // @ts-expect-error testing runtime check
  negativeConfidence.decisions.lang.confidence = { python: -10, cpp: 110 };
  assert.throws(() => validateMdoMetadata(negativeConfidence), {
    name: "TypeError",
    message: /must be a non-negative finite number/,
  });

  const zeroSumConfidence = makeValidMetadata();
  // @ts-expect-error testing runtime check
  zeroSumConfidence.decisions.lang.confidence = { python: 0, cpp: 0 };
  assert.throws(() => validateMdoMetadata(zeroSumConfidence), {
    message: /must assign a positive weight to at least one option/,
  });

  // @ts-expect-error testing runtime check
  assert.throws(() => computeConfidencePercentages(null), {
    name: "TypeError",
    message: /requires a decision object/,
  });
  assert.throws(
    () => computeConfidencePercentages({ options: { only_one: { label: "One" } } }),
    { message: /must contain at least 2 options/ }
  );
  assert.throws(
    () =>
      computeConfidencePercentages({
        options: { a: { label: "A" }, b: { label: "B" } },
        confidence: { a: 0, b: 0 },
      }),
    { message: /must have a positive total weight/ }
  );
});

test("resolveDecisionState — happy path propagates implications to unselected open decisions and reports conflicts when violated", () => {
  const meta = validateMdoMetadata(makeValidMetadata());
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

test("validateMdoMetadata — validates boolean constraints array", () => {
  const validWithConstraints = makeValidMetadata();
  validWithConstraints.constraints = ["lang == cpp => store == rocksdb"];
  const validated = validateMdoMetadata(validWithConstraints);
  assert.deepEqual(validated.constraints, ["lang == cpp => store == rocksdb"]);

  const invalidConstraints = makeValidMetadata();
  invalidConstraints.constraints = ["lang == unknown_option"];
  assert.throws(() => validateMdoMetadata(invalidConstraints), /unknown option 'unknown_option'/);
});

test("validateMdoMetadata — validates optional comments array", () => {
  const withComments = makeValidMetadata();
  withComments.comments = [
    { id: "c1", target: "lang", text: "Check ARM64 latency", resolved: false }
  ];
  const validated = validateMdoMetadata(withComments);
  assert.equal(validated.comments.length, 1);
  assert.equal(validated.comments[0].id, "c1");

  const nonArrayComments = makeValidMetadata();
  // @ts-expect-error testing runtime check
  nonArrayComments.comments = "bad";
  assert.throws(() => validateMdoMetadata(nonArrayComments), /metadata\.comments must be an array/);

  const missingText = makeValidMetadata();
  missingText.comments = [{ id: "c1", target: "lang", text: "" }];
  assert.throws(() => validateMdoMetadata(missingText), /metadata\.comments\[0\]\.text must be a non-empty string/);
});

test("resolveDecisionState — failure path 1: rejects non-object overrides", () => {
  const meta = validateMdoMetadata(makeValidMetadata());
  // @ts-expect-error testing runtime check
  assert.throws(() => resolveDecisionState(meta, "invalid"), {
    name: "TypeError",
    message: /overrides must be a plain object/,
  });
});

test("resolveDecisionState — failure path 2: rejects unknown decision ID or unknown option ID in overrides", () => {
  const meta = validateMdoMetadata(makeValidMetadata());
  assert.throws(() => resolveDecisionState(meta, { nonexistent: "python" }), {
    message: /Override references unknown decision 'nonexistent'/,
  });
  assert.throws(() => resolveDecisionState(meta, { lang: "rust" }), {
    message: /Override for 'lang' references unknown option 'rust'/,
  });
});

test("validateMdoMetadata & resolveDecisionState — supports PB constraints and optional objective optimization", () => {
  const meta = makeValidMetadata();
  meta.decisions.lang.status = "open";
  meta.decisions.lang.selected = null;
  meta.decisions.store.selected = null;
  meta.constraints = [
    "10 * (lang == cpp) + 30 * (lang == python) + 15 * (store == rocksdb) + 5 * (store == sqlite) <= 35",
  ];
  meta.objective = {
    minimize: "10 * (lang == cpp) + 30 * (lang == python) + 15 * (store == rocksdb) + 5 * (store == sqlite)",
  };

  const validated = validateMdoMetadata(meta);
  assert.deepEqual(validated.objective, {
    sense: "min",
    expr: meta.objective.minimize,
  });

  const resolved = resolveDecisionState(validated);
  assert.equal(resolved.isSatisfiable, true);
  assert.deepEqual(resolved.validCompletion, { lang: "cpp", store: "sqlite", packaging: "oci" });
  assert.deepEqual(resolved.objectiveResult, {
    sense: "min",
    objectiveValue: 15,
    optimal: true,
  });

  // String objective shorthand & failure paths
  const maxMeta = makeValidMetadata();
  maxMeta.objective = "max: 10 * (lang == cpp) + 30 * (lang == python)";
  assert.equal(validateMdoMetadata(maxMeta).objective?.sense, "max");

  const badObj = makeValidMetadata();
  badObj.objective = "bad_sense: lang == cpp";
  assert.throws(() => validateMdoMetadata(badObj), {
    name: "TypeError",
    message: /objective string must use 'min: <linearExpr>'/,
  });

  const badObjExpr = makeValidMetadata();
  badObjExpr.objective = { minimize: "lang == cpp <= 1" };
  assert.throws(() => validateMdoMetadata(badObjExpr), /must be a weighted linear sum/);
});

test("validateMdoMetadata & resolveDecisionState — supports arbitrary option attributes (number, string, boolean) and rejects invalid attribute maps", () => {
  const meta = makeValidMetadata();
  meta.decisions.lang.selected = null;
  meta.decisions.store.selected = null;
  meta.decisions.lang.options.cpp.attributes = {
    cost: 120,
    weight: 0.4,
    tier: "  native  ",
    fips_ready: true,
  };
  meta.decisions.lang.options.python.attributes = {
    cost: 40,
    weight: -0.25,
    tier: "managed",
    fips_ready: false,
  };
  meta.decisions.store.options.sqlite.attributes = { cost: 15 };
  meta.decisions.store.options.rocksdb.attributes = { cost: 50 };
  meta.decisions.packaging.options.oci.attributes = {};

  meta.constraints = [
    "lang == cpp => store == rocksdb",
    "sum(cost) <= 180",
  ];
  meta.objective = { minimize: "sum(cost)" };

  const validated = validateMdoMetadata(meta);
  assert.deepEqual(validated.decisions.lang.options.cpp.attributes, {
    cost: 120,
    weight: 0.4,
    tier: "native",
    fips_ready: true,
  });
  assert.deepEqual(validated.decisions.lang.options.python.attributes, {
    cost: 40,
    weight: -0.25,
    tier: "managed",
    fips_ready: false,
  });
  assert.equal(validated.decisions.packaging.options.oci.attributes, undefined);

  const resolved = resolveDecisionState(validated);
  assert.equal(resolved.isSatisfiable, true);
  // python (40) + sqlite (15) = 55 is minimal under sum(cost)
  assert.equal(resolved.objectiveResult?.objectiveValue, 55);
  assert.equal(resolved.validCompletion?.lang, "python");
  assert.equal(resolved.validCompletion?.store, "sqlite");

  // Rejects non-object attributes
  const nonObj = makeValidMetadata();
  // @ts-expect-error testing runtime check
  nonObj.decisions.lang.options.cpp.attributes = ["cost"];
  assert.throws(() => validateMdoMetadata(nonObj), {
    name: "TypeError",
    message: /attributes must be a plain object/,
  });

  // Rejects invalid attribute key identifier
  const badKey = makeValidMetadata();
  badKey.decisions.lang.options.cpp.attributes = { "max-cost": 10 };
  assert.throws(() => validateMdoMetadata(badKey), {
    message: /Invalid attribute ID 'max-cost'/,
  });

  // Rejects null, NaN/Infinity, empty string, and nested object attribute values
  for (const invalidVal of [null, Number.NaN, Number.POSITIVE_INFINITY, "   ", { nested: 1 }, [1]]) {
    const badVal = makeValidMetadata();
    // @ts-expect-error testing runtime check
    badVal.decisions.lang.options.cpp.attributes = { cost: invalidVal };
    assert.throws(() => validateMdoMetadata(badVal), TypeError);
  }
});
