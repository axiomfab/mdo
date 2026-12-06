import test from "node:test";
import assert from "node:assert/strict";
import {
  validateMdoMetadata,
  resolveDecisionState,
  computeConfidencePercentages,
  computePermutationConfidence,
  computeNumericConfidence,
  MIN_PERMUTATION_ITEMS,
  MAX_PERMUTATION_ITEMS,
} from "../src/schema.mjs";
import { canLockDecision } from "../src/sat-solver.mjs";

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

test("validateMdoMetadata — happy path validates complete schema with constraints", () => {
  const validated = validateMdoMetadata(makeValidMetadata());
  assert.equal(validated.title, "Service Config");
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

test("validateMdoMetadata & resolveDecisionState — supports PB constraints", () => {
  const meta = makeValidMetadata();
  meta.decisions.lang.status = "open";
  meta.decisions.lang.selected = null;
  meta.decisions.store.selected = null;
  meta.constraints = [
    "10 * (lang == cpp) + 30 * (lang == python) + 15 * (store == rocksdb) + 5 * (store == sqlite) <= 35",
  ];

  const validated = validateMdoMetadata(meta);
  assert.equal(validated.constraints.length, 1);

  const resolved = resolveDecisionState(validated);
  assert.equal(resolved.isSatisfiable, true);
  assert.ok(resolved.validCompletion);
  assert.equal("objectiveResult" in resolved, false);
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
  assert.ok(resolved.validCompletion);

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

test("validateMdoMetadata & resolveDecisionState — supports type: boolean decisions with optional options and boolean selected/overrides", () => {
  const meta = {
    title: "Boolean Decisions Spec",
    version: "1.0.0",
    decisions: {
      has_wifi: {
        label: "Wi-Fi Module",
        type: "boolean",
        status: "open",
        selected: null,
        rationale: "Optional wireless connectivity.",
      },
      ota_enabled: {
        label: "OTA Updates",
        type: "boolean",
        status: "open",
        selected: true,
        options: {
          true: {
            label: "Enabled",
            attributes: { cost: 5 },
          },
          false: {
            attributes: { cost: 0 },
          },
        },
      },
    },
    constraints: ["ota_enabled => has_wifi"],
  };

  const validated = validateMdoMetadata(meta);
  assert.equal(validated.decisions.has_wifi.type, "boolean");
  assert.equal(validated.decisions.has_wifi.selected, null);
  assert.equal(validated.decisions.has_wifi.options.true.label, "True");
  assert.equal(validated.decisions.has_wifi.options.false.label, "False");
  assert.equal(validated.decisions.ota_enabled.selected, "true");
  assert.equal(validated.decisions.ota_enabled.options.true.label, "Enabled");
  assert.equal(validated.decisions.ota_enabled.options.false.label, "False");
  assert.deepEqual(validated.decisions.ota_enabled.options.true.attributes, { cost: 5 });

  // SAT implication propagates to undecided boolean decision
  const resolved = resolveDecisionState(validated);
  assert.equal(resolved.effectiveSelections.has_wifi, "true");
  assert.equal(resolved.impliedSelections.has_wifi, "true");

  // Boolean overrides (true/false/null) work cleanly
  const overridden = resolveDecisionState(validated, { ota_enabled: false, has_wifi: false });
  assert.equal(overridden.effectiveSelections.ota_enabled, "false");
  assert.equal(overridden.effectiveSelections.has_wifi, "false");
  assert.equal(overridden.impliedSelections.has_wifi, null);
  assert.equal(overridden.isSatisfiable, true);

  // Rejects invalid decision type
  assert.throws(
    () =>
      validateMdoMetadata({
        ...meta,
        decisions: {
          bad: { label: "Bad", type: "tristate", status: "open", selected: null },
        },
      }),
    /must be 'select', 'boolean', 'integer', 'number', or 'permutation'/
  );

  // Rejects non-boolean option keys on boolean decision
  assert.throws(
    () =>
      validateMdoMetadata({
        ...meta,
        decisions: {
          has_wifi: {
            label: "Wi-Fi",
            type: "boolean",
            status: "open",
            selected: null,
            options: { yes: { label: "Yes" } },
          },
        },
      }),
    /only allows 'true' and 'false' option keys/
  );
});

test("validateMdoMetadata & resolveDecisionState — supports bounded integer and discrete numeric decisions (min/max/step & values) and rejects invalid numeric configs", () => {
  const meta = {
    title: "Numeric Decisions Spec",
    version: "1.0.0",
    decisions: {
      replicas: {
        label: "Replica Count",
        type: "integer",
        min: 0,
        max: 10,
        step: 2,
        status: "open",
        selected: 0,
        attributes: { cost: 2.5 },
      },
      batch_size: {
        label: "Batch Size",
        values: [64, 16, 32, 8],
        status: "open",
        selected: null,
      },
      voltage: {
        label: "Rail Voltage",
        min: 1.5,
        max: 3.5,
        step: 0.5,
        status: "locked",
        selected: 2.5,
      },
    },
    constraints: [
      "replicas * 2.5 + voltage <= 15",
      "sum(cost) <= 20",
      "replicas == 0 => batch_size == 8",
    ],
  };

  const validated = validateMdoMetadata(meta);
  assert.equal(validated.decisions.replicas.type, "integer");
  assert.equal(validated.decisions.replicas.selected, 0);
  assert.equal(validated.decisions.replicas.step, 2);
  assert.equal(validated.decisions.batch_size.type, "integer");
  assert.deepEqual(validated.decisions.batch_size.values, [8, 16, 32, 64]);
  assert.equal(validated.decisions.voltage.type, "number");
  assert.equal(validated.decisions.voltage.selected, 2.5);

  // Zero selection (`replicas: 0`) triggers SAT/PB implication `batch_size == 8`
  const resolved = resolveDecisionState(validated);
  assert.equal(resolved.isSatisfiable, true);
  assert.equal(resolved.effectiveSelections.replicas, 0);
  assert.equal(resolved.effectiveSelections.batch_size, 8);
  assert.equal(resolved.impliedSelections.batch_size, 8);
  assert.deepEqual(resolved.numericBounds?.replicas, {
    min: 0,
    max: 4,
    viableValues: [0, 2, 4],
  });

  // Numeric overrides work cleanly and reject out-of-domain values
  const overridden = resolveDecisionState(validated, { replicas: 4, batch_size: 32 });
  assert.equal(overridden.effectiveSelections.replicas, 4);
  assert.equal(overridden.effectiveSelections.batch_size, 32);
  assert.equal(overridden.isSatisfiable, true);

  assert.throws(
    () => resolveDecisionState(validated, { replicas: 3 }),
    /outside allowed numeric domain/
  );
  // @ts-expect-error testing runtime check
  assert.throws(
    () => resolveDecisionState(validated, { replicas: "4" }),
    { name: "TypeError", message: /must be a valid domain number or null/ }
  );

  // Strict schema failure paths
  assert.throws(
    () =>
      validateMdoMetadata({
        title: "Bad Int",
        decisions: {
          x: { label: "X", type: "integer", min: 0.5, max: 5, status: "open", selected: null },
        },
      }),
    /min must be a safe integer/
  );
  assert.throws(
    () =>
      validateMdoMetadata({
        title: "Bad Range",
        decisions: {
          x: { label: "X", type: "integer", min: 5, max: 5, status: "open", selected: null },
        },
      }),
    /strictly greater than min/
  );
  assert.throws(
    () =>
      validateMdoMetadata({
        title: "Bad Step Alignment",
        decisions: {
          x: { label: "X", type: "integer", min: 0, max: 10, step: 3, status: "open", selected: null },
        },
      }),
    /exact multiple of step/
  );
  assert.throws(
    () =>
      validateMdoMetadata({
        title: "Mixed Values & Min",
        decisions: {
          x: { label: "X", type: "integer", min: 1, values: [1, 2], status: "open", selected: null },
        },
      }),
    /cannot combine 'values' with 'min', 'max', or 'step'/
  );
  assert.throws(
    () =>
      validateMdoMetadata({
        title: "Duplicate Values",
        decisions: {
          x: { label: "X", type: "integer", values: [2, 4, 2], status: "open", selected: null },
        },
      }),
    /duplicate value 2/
  );
  assert.throws(
    () =>
      validateMdoMetadata({
        title: "Out of Domain Selected",
        decisions: {
          x: { label: "X", type: "integer", min: 1, max: 5, status: "open", selected: 9 },
        },
      }),
    /outside allowed domain/
  );
  assert.throws(
    () =>
      validateMdoMetadata({
        title: "Locked Null",
        decisions: {
          x: { label: "X", type: "integer", min: 1, max: 5, status: "locked", selected: null },
        },
      }),
    /status 'locked' but selected is null/
  );
});

test("validateMdoMetadata — supports type: select, defaults omitted type with options to select, and aliases choice to select", () => {
  const validated = validateMdoMetadata({
    title: "Select Type Validation",
    decisions: {
      explicit_select: {
        label: "Explicit Select",
        type: "select",
        status: "open",
        selected: "a",
        options: {
          a: { label: "Option A" },
          b: { label: "Option B" },
        },
      },
      inferred_select: {
        label: "Inferred Select",
        status: "open",
        selected: null,
        options: {
          x: { label: "Option X" },
          y: { label: "Option Y" },
        },
      },
      legacy_choice: {
        label: "Legacy Choice Alias",
        // @ts-expect-error testing deprecated 'choice' alias normalization
        type: "choice",
        status: "locked",
        selected: "one",
        options: {
          one: { label: "One" },
          two: { label: "Two" },
        },
      },
    },
  });

  assert.equal(validated.decisions.explicit_select.type, "select");
  assert.equal(validated.decisions.inferred_select.type, "select");
  assert.equal(validated.decisions.legacy_choice.type, "select");

  assert.throws(
    () =>
      validateMdoMetadata({
        title: "Select Without Options",
        decisions: {
          missing_opts: {
            label: "Missing Options",
            type: "select",
            status: "open",
            selected: null,
          },
        },
      }),
    /options must be a plain object/
  );
});

test("validateMdoMetadata, computePermutationConfidence & resolveDecisionState — supports type: permutation (2 <= N <= 10) and rejects invalid configs", () => {
  assert.equal(MIN_PERMUTATION_ITEMS, 2);
  assert.equal(MAX_PERMUTATION_ITEMS, 10);

  const validated = validateMdoMetadata({
    title: "Middleware Pipeline Spec",
    version: "0.1.0",
    decisions: {
      pipeline: {
        label: "Middleware Execution Order",
        status: "open",
        selected: null,
        confidence: [
          { order: ["tls", "cors", "auth", "handler"], weight: 70 },
          { order: ["tls", "auth", "cors", "handler"], weight: 30 },
        ],
        items: {
          tls: { label: "TLS Termination", attributes: { risk: 1, latency_ms: 1.5 } },
          cors: { label: "CORS Preflight", attributes: { risk: 2, latency_ms: 0.5 } },
          auth: { label: "JWT Auth", attributes: { risk: 5, latency_ms: 2.0 } },
          handler: { label: "Route Handler", attributes: { risk: 3, latency_ms: 4.0 } },
        },
      },
      explicit_perm: {
        label: "Boot Stages",
        type: "permutation",
        status: "locked",
        selected: ["rom", "bootloader", "kernel"],
        items: {
          rom: { label: "Boot ROM" },
          bootloader: { label: "Bootloader" },
          kernel: { label: "Kernel" },
        },
      },
    },
    constraints: [
      "pipeline.tls.pos == 1",
      "pipeline.cors before pipeline.auth",
      "pipeline.handler after pipeline.auth",
    ],
  });

  // Inferred type: "permutation" when `items` is defined
  assert.equal(validated.decisions.pipeline.type, "permutation");
  assert.equal(validated.decisions.explicit_perm.type, "permutation");

  const confPct = computePermutationConfidence(validated.decisions.pipeline);
  assert.deepEqual(confPct, [
    { order: ["tls", "cors", "auth", "handler"], weight: 70, percentage: 70 },
    { order: ["tls", "auth", "cors", "handler"], weight: 30, percentage: 30 },
  ]);
  assert.equal(computeConfidencePercentages(validated.decisions.pipeline), null);

  // Full order implied by 3 constraints on 4 items!
  const resolved = resolveDecisionState(validated);
  assert.equal(resolved.isSatisfiable, true);
  assert.deepEqual(resolved.effectiveSelections.pipeline, ["tls", "cors", "auth", "handler"]);
  assert.deepEqual(resolved.impliedSelections.pipeline, ["tls", "cors", "auth", "handler"]);
  assert.deepEqual(resolved.effectiveSelections.explicit_perm, ["rom", "bootloader", "kernel"]);

  // Valid override permutation & null override
  const overridden = resolveDecisionState(validated, {
    pipeline: ["tls", "auth", "cors", "handler"],
  });
  assert.equal(overridden.isSatisfiable, false);
  assert.ok(overridden.decisionConflicts.pipeline.length >= 1);

  // Rejects < 2 items
  assert.throws(
    () =>
      validateMdoMetadata({
        title: "Too Few Items",
        decisions: {
          p: { label: "P", type: "permutation", status: "open", selected: null, items: { a: { label: "A" } } },
        },
      }),
    /must define between 2 and 10 items/
  );

  // Rejects > 10 items
  const elevenItems = Object.fromEntries(
    Array.from({ length: 11 }, (_, idx) => [`s${idx}`, { label: `Stage ${idx}` }])
  );
  assert.throws(
    () =>
      validateMdoMetadata({
        title: "Too Many Items",
        decisions: {
          p: { label: "P", type: "permutation", status: "open", selected: null, items: elevenItems },
        },
      }),
    /must define between 2 and 10 items/
  );

  // Rejects reserved `pos` attribute key on permutation item
  assert.throws(
    () =>
      validateMdoMetadata({
        title: "Reserved pos Attribute",
        decisions: {
          p: {
            label: "P",
            status: "open",
            selected: null,
            items: {
              a: { label: "A", attributes: { pos: 1 } },
              b: { label: "B", attributes: { pos: 2 } },
            },
          },
        },
      }),
    /cannot define reserved property 'pos'/
  );

  // Rejects invalid permutation in `selected` (missing/duplicate/unknown item) and locked null
  assert.throws(
    () =>
      validateMdoMetadata({
        title: "Duplicate Item in Selected",
        decisions: {
          p: {
            label: "P",
            status: "open",
            selected: ["a", "a"],
            items: { a: { label: "A" }, b: { label: "B" } },
          },
        },
      }),
    /duplicate item 'a'|exact permutation/i
  );
  assert.throws(
    () =>
      validateMdoMetadata({
        title: "Locked Null Permutation",
        decisions: {
          p: {
            label: "P",
            status: "locked",
            selected: null,
            items: { a: { label: "A" }, b: { label: "B" } },
          },
        },
      }),
    /locked.*null|is null/i
  );

  // Rejects mixing `items` and `options`, invalid `confidence`, or invalid override
  assert.throws(
    () =>
      validateMdoMetadata({
        title: "Mixed items & options",
        decisions: {
          p: {
            label: "P",
            status: "open",
            selected: null,
            items: { a: { label: "A" }, b: { label: "B" } },
            options: { a: { label: "A" }, b: { label: "B" } },
          },
        },
      }),
    /defines 'items' with type 'select'/i
  );
  assert.throws(
    () => resolveDecisionState(validated, { pipeline: ["tls", "cors"] }),
    /permutation|invalid/i
  );
});

test("validateMdoMetadata & resolveDecisionState — supports Mode B array-shorthand items on permutation decisions and rejects invalid item arrays", () => {
  const meta = validateMdoMetadata({
    title: "Mode B Permutation Array Items",
    decisions: {
      section_order: {
        label: "Document Section Order",
        type: "permutation",
        status: "open",
        selected: null,
        confidence: [
          { order: ["context", "threat_model", "architecture", "rollout"], weight: 70 },
          { order: ["context", "rollout", "threat_model", "architecture"], weight: 30 },
        ],
        items: ["context", "threat_model", "architecture", "rollout"],
      },
    },
    constraints: [
      "section_order.context.pos == 1",
      "section_order.threat_model before section_order.architecture",
    ],
  });

  assert.equal(meta.decisions.section_order.type, "permutation");
  assert.deepEqual(Object.keys(meta.decisions.section_order.items), [
    "context",
    "threat_model",
    "architecture",
    "rollout",
  ]);
  assert.equal(meta.decisions.section_order.items.context.label, "context");

  const resolved = resolveDecisionState(meta);
  assert.equal(resolved.isSatisfiable, true);
  assert.deepEqual(resolved.permutationBounds.section_order.viablePositions.context, [1]);
  assert.deepEqual(resolved.permutationBounds.section_order.viablePositions.threat_model, [2, 3]);
  assert.deepEqual(resolved.permutationBounds.section_order.viablePositions.architecture, [3, 4]);

  // Failure paths: < 2 items, > 10 items, duplicate ID, invalid ID, non-string entry, bad items type
  assert.throws(
    () =>
      validateMdoMetadata({
        title: "Too Few Array Items",
        decisions: {
          p: { label: "P", type: "permutation", status: "open", selected: null, items: ["only_one"] },
        },
      }),
    /must define between 2 and 10 items/
  );
  assert.throws(
    () =>
      validateMdoMetadata({
        title: "Too Many Array Items",
        decisions: {
          p: {
            label: "P",
            type: "permutation",
            status: "open",
            selected: null,
            items: Array.from({ length: 11 }, (_, i) => `s${i}`),
          },
        },
      }),
    /must define between 2 and 10 items/
  );
  assert.throws(
    () =>
      validateMdoMetadata({
        title: "Duplicate Array Item",
        decisions: {
          p: { label: "P", type: "permutation", status: "open", selected: null, items: ["a", "a"] },
        },
      }),
    /Duplicate item ID 'a'/
  );
  assert.throws(
    () =>
      validateMdoMetadata({
        title: "Invalid Array Item ID",
        decisions: {
          p: { label: "P", type: "permutation", status: "open", selected: null, items: ["ok", "Bad-Id"] },
        },
      }),
    /Invalid item ID/
  );
  assert.throws(
    () =>
      validateMdoMetadata({
        title: "Non-string Array Item",
        decisions: {
          p: { label: "P", type: "permutation", status: "open", selected: null, items: ["ok", 42] },
        },
      }),
    /Invalid item ID/
  );
  assert.throws(
    () =>
      validateMdoMetadata({
        title: "Invalid Items Type",
        decisions: {
          p: { label: "P", type: "permutation", status: "open", selected: null, items: "bad" },
        },
      }),
    { name: "TypeError", message: /plain object.*or an array/ }
  );
});

test("validateMdoMetadata & resolveDecisionState — supports explicit pinned slots on permutation items and rejects invalid pin configs (issue #70)", () => {
  const validMeta = validateMdoMetadata({
    title: "Pinned Midpoint Pipeline",
    decisions: {
      pipeline: {
        label: "Pipeline",
        type: "permutation",
        status: "open",
        selected: null,
        items: {
          prep: { label: "Prep" },
          build: { label: "Build" },
          checkpoint: { label: "Checkpoint", pinned: 3 },
          verify: { label: "Verify" },
          audit: { label: "Audit" },
        },
      },
    },
    constraints: [
      "pipeline.prep before pipeline.checkpoint",
      "pipeline.audit after pipeline.checkpoint",
    ],
  });

  assert.equal(validMeta.decisions.pipeline.items.checkpoint.pinned, 3);
  const resolved = resolveDecisionState(validMeta);
  assert.equal(resolved.isSatisfiable, true);
  assert.deepEqual(resolved.permutationBounds.pipeline.pinnedPositions, { checkpoint: 3 });
  assert.deepEqual(resolved.permutationBounds.pipeline.viablePositions.checkpoint, [3]);
  assert.equal(resolved.permutationBounds.pipeline.suggestedOrder[2], "checkpoint");

  // Valid selected order matching pinned slot
  const withSelected = validateMdoMetadata({
    title: "Pinned Selected OK",
    decisions: {
      pipeline: {
        label: "Pipeline",
        type: "permutation",
        status: "locked",
        selected: ["prep", "build", "checkpoint", "verify", "audit"],
        items: {
          prep: { label: "Prep" },
          build: { label: "Build" },
          checkpoint: { label: "Checkpoint", pinned: 3 },
          verify: { label: "Verify" },
          audit: { label: "Audit" },
        },
      },
    },
  });
  assert.deepEqual(withSelected.decisions.pipeline.selected, ["prep", "build", "checkpoint", "verify", "audit"]);

  // Rejects duplicate pinned slots
  assert.throws(
    () =>
      validateMdoMetadata({
        title: "Duplicate Pin",
        decisions: {
          p: {
            label: "P",
            type: "permutation",
            status: "open",
            selected: null,
            items: {
              a: { label: "A", pinned: 2 },
              b: { label: "B", pinned: 2 },
              c: { label: "C" },
              d: { label: "D" },
            },
          },
        },
      }),
    /duplicates position 2/
  );

  // Rejects < 2 unpinned items
  assert.throws(
    () =>
      validateMdoMetadata({
        title: "Too Few Unpinned",
        decisions: {
          p: {
            label: "P",
            type: "permutation",
            status: "open",
            selected: null,
            items: {
              a: { label: "A", pinned: 1 },
              b: { label: "B", pinned: 2 },
              c: { label: "C" },
            },
          },
        },
      }),
    /at least 2 unpinned items/
  );

  // Rejects out-of-range or non-integer pinned
  assert.throws(
    () =>
      validateMdoMetadata({
        title: "Out of Range Pin",
        decisions: {
          p: {
            label: "P",
            type: "permutation",
            status: "open",
            selected: null,
            items: {
              a: { label: "A", pinned: 4 },
              b: { label: "B" },
              c: { label: "C" },
            },
          },
        },
      }),
    /between 1 and 3/
  );
  assert.throws(
    () =>
      validateMdoMetadata({
        title: "Non-Integer Pin",
        decisions: {
          p: {
            label: "P",
            type: "permutation",
            status: "open",
            selected: null,
            items: {
              a: { label: "A", pinned: 1.5 },
              b: { label: "B" },
              c: { label: "C" },
            },
          },
        },
      }),
    { name: "TypeError", message: /positive integer/ }
  );

  // Rejects pinned on non-permutation select option
  assert.throws(
    () =>
      validateMdoMetadata({
        title: "Pin on Select",
        decisions: {
          s: {
            label: "S",
            status: "open",
            selected: null,
            options: {
              a: { label: "A", pinned: 1 },
              b: { label: "B" },
            },
          },
        },
      }),
    /only supported on permutation 'items'/
  );

  // Rejects selected order or override violating pinned slot
  assert.throws(
    () =>
      validateMdoMetadata({
        title: "Selected Violates Pin",
        decisions: {
          p: {
            label: "P",
            type: "permutation",
            status: "open",
            selected: ["a", "b", "c"],
            items: {
              a: { label: "A" },
              b: { label: "B" },
              c: { label: "C", pinned: 1 },
            },
          },
        },
      }),
    /must place pinned item 'c' at position 1/
  );
  assert.throws(
    () =>
      resolveDecisionState(validMeta, {
        pipeline: ["checkpoint", "prep", "build", "verify", "audit"],
      }),
    /must place pinned item 'checkpoint' at position 3/
  );
});

test("validateMdoMetadata, computeNumericConfidence & resolveDecisionState — supports optional advisory confidence on integer and number decisions (issue #80)", () => {
  const baseDecisions = {
    mode: {
      label: "Mode",
      type: "select",
      status: "locked",
      selected: "tight",
      options: {
        tight: { label: "Tight" },
        relaxed: { label: "Relaxed" },
      },
    },
    ingest_workers: {
      label: "Ingest Workers",
      type: "integer",
      status: "open",
      selected: null,
      min: 2,
      max: 16,
      step: 2,
    },
    cache_gb: {
      label: "Cache GB",
      type: "integer",
      status: "open",
      selected: null,
      values: [8, 16, 32, 64],
    },
    decay_rate: {
      label: "Decay Rate",
      type: "number",
      status: "open",
      selected: null,
      min: -1.0,
      max: 1.0,
      step: 0.5,
    },
  };
  const constraints = [
    "mode == tight => ingest_workers <= 6",
    "mode == tight => cache_gb <= 16",
  ];

  const metaWithoutConf = validateMdoMetadata({
    title: "Numeric Without Confidence",
    decisions: baseDecisions,
    constraints,
  });
  assert.equal(computeNumericConfidence(metaWithoutConf.decisions.ingest_workers), null);

  const metaWithConf = validateMdoMetadata({
    title: "Numeric With Confidence",
    decisions: {
      ...baseDecisions,
      ingest_workers: {
        ...baseDecisions.ingest_workers,
        confidence: [
          { value: 8, weight: 30 },
          { value: 4, weight: 70 },
        ],
      },
      cache_gb: {
        ...baseDecisions.cache_gb,
        confidence: [
          { value: 32, weight: 1 },
          { value: 16, weight: 1 },
          { value: 8, weight: 0 },
        ],
      },
      decay_rate: {
        ...baseDecisions.decay_rate,
        confidence: [
          { value: -0.5, weight: 25 },
          { value: 0.5, weight: 75 },
        ],
      },
    },
    constraints,
  });

  // Normalized descending order (preserving declaration order on ties) and computeConfidencePercentages returns null
  assert.deepEqual(computeNumericConfidence(metaWithConf.decisions.ingest_workers), [
    { value: 4, weight: 70, percentage: 70 },
    { value: 8, weight: 30, percentage: 30 },
  ]);
  assert.deepEqual(computeNumericConfidence(metaWithConf.decisions.cache_gb), [
    { value: 32, weight: 1, percentage: 50 },
    { value: 16, weight: 1, percentage: 50 },
    { value: 8, weight: 0, percentage: 0 },
  ]);
  assert.deepEqual(computeNumericConfidence(metaWithConf.decisions.decay_rate), [
    { value: 0.5, weight: 75, percentage: 75 },
    { value: -0.5, weight: 25, percentage: 25 },
  ]);
  assert.equal(computeConfidencePercentages(metaWithConf.decisions.ingest_workers), null);

  // Solver independence: SAT/PB state, bounds, conflicts, and lock guards are completely unaffected by numeric confidence,
  // and recommended values excluded by Phi /\ sigma (e.g. ingest_workers=8, cache_gb=32) remain pruned
  const resolvedWithout = resolveDecisionState(metaWithoutConf);
  const resolvedWith = resolveDecisionState(metaWithConf);
  assert.deepEqual(resolvedWith.effectiveSelections, resolvedWithout.effectiveSelections);
  assert.deepEqual(resolvedWith.impliedSelections, resolvedWithout.impliedSelections);
  assert.deepEqual(resolvedWith.numericBounds, resolvedWithout.numericBounds);
  assert.deepEqual(resolvedWith.conflicts, resolvedWithout.conflicts);
  assert.equal(resolvedWith.isSatisfiable, resolvedWithout.isSatisfiable);
  assert.equal(resolvedWith.effectiveSelections.ingest_workers, null);
  assert.equal(resolvedWith.numericBounds.ingest_workers.max, 6);
  assert.deepEqual(resolvedWith.numericBounds.cache_gb.viableValues, [8, 16]);
  assert.equal(canLockDecision(metaWithConf, "ingest_workers", 4).canLock, true);
  assert.equal(canLockDecision(metaWithConf, "ingest_workers", 8).canLock, false);
  assert.equal(canLockDecision(metaWithConf, "cache_gb", 32).canLock, false);

  // Failure paths: non-array, empty array, bad entry, extra key, non-integer on integer, out-of-domain, off-step, duplicate, negative/zero weight
  const makeNumericDoc = (confidence, extra = {}) => ({
    title: "Bad Numeric Confidence",
    decisions: {
      workers: {
        label: "Workers",
        type: "integer",
        status: "open",
        selected: null,
        min: 2,
        max: 16,
        step: 2,
        confidence,
        ...extra,
      },
    },
  });

  assert.throws(
    () => validateMdoMetadata(makeNumericDoc({ "4": 70 })),
    { name: "TypeError", message: /non-empty array of \{ value, weight \} objects/ }
  );
  assert.throws(
    () => validateMdoMetadata(makeNumericDoc([])),
    { name: "TypeError", message: /non-empty array of \{ value, weight \} objects/ }
  );
  assert.throws(
    () => validateMdoMetadata(makeNumericDoc([4])),
    { name: "TypeError", message: /must be a plain object with 'value' and 'weight'/ }
  );
  assert.throws(
    () => validateMdoMetadata(makeNumericDoc([{ value: 4, weight: 70, extra: 1 }])),
    /Unsupported key 'extra'/
  );
  assert.throws(
    () => validateMdoMetadata(makeNumericDoc([{ value: 4.5, weight: 70 }])),
    { name: "TypeError", message: /must be a safe integer/ }
  );
  assert.throws(
    () => validateMdoMetadata(makeNumericDoc([{ value: 5, weight: 70 }])),
    /outside allowed domain/
  );
  assert.throws(
    () => validateMdoMetadata(makeNumericDoc([{ value: 20, weight: 70 }])),
    /outside allowed domain/
  );
  assert.throws(
    () =>
      validateMdoMetadata({
        title: "Not In Values",
        decisions: {
          cache_gb: {
            label: "Cache",
            type: "integer",
            status: "open",
            selected: null,
            values: [8, 16, 32],
            confidence: [{ value: 24, weight: 100 }],
          },
        },
      }),
    /outside allowed domain/
  );
  assert.throws(
    () =>
      validateMdoMetadata(
        makeNumericDoc([
          { value: 4, weight: 50 },
          { value: 4, weight: 50 },
        ])
      ),
    /duplicates an earlier candidate value 4/
  );
  assert.throws(
    () => validateMdoMetadata(makeNumericDoc([{ value: 4, weight: -10 }])),
    { name: "TypeError", message: /must be a non-negative finite number/ }
  );
  assert.throws(
    () =>
      validateMdoMetadata(
        makeNumericDoc([
          { value: 4, weight: 0 },
          { value: 8, weight: 0 },
        ])
      ),
    /must assign a positive weight to at least one candidate value/
  );
});

test("validateMdoMetadata — supports optional boolean cyclic on permutation decisions and rejects invalid cyclic declarations (issue #81)", () => {
  const validCyclic = validateMdoMetadata({
    title: "Cyclic Tour",
    decisions: {
      city_order: {
        label: "City Tour",
        type: "permutation",
        cyclic: true,
        status: "open",
        selected: ["rome", "florence", "venice"],
        items: {
          rome: { label: "Rome" },
          florence: { label: "Florence" },
          venice: { label: "Venice" },
        },
      },
      linear_order: {
        label: "Linear Route",
        cyclic: false,
        status: "open",
        selected: null,
        items: ["rome", "florence"],
      },
    },
  });
  assert.equal(validCyclic.decisions.city_order.cyclic, true);
  assert.equal(validCyclic.decisions.linear_order.cyclic, false);

  // Rejects non-boolean cyclic on permutation
  for (const badVal of ["true", 1, null, {}]) {
    assert.throws(
      () =>
        validateMdoMetadata({
          title: "Bad Cyclic Type",
          decisions: {
            p: {
              label: "Tour",
              type: "permutation",
              cyclic: badVal,
              status: "open",
              selected: null,
              items: ["a", "b"],
            },
          },
        }),
      { name: "TypeError", message: /decisions\.p\.cyclic must be a boolean/ }
    );
  }

  // Rejects cyclic on non-permutation decisions (select, boolean, integer, number)
  assert.throws(
    () =>
      validateMdoMetadata({
        title: "Cyclic on Select",
        decisions: {
          s: {
            label: "Select",
            type: "select",
            cyclic: true,
            status: "open",
            selected: null,
            options: { a: { label: "A" }, b: { label: "B" } },
          },
        },
      }),
    /'cyclic' is only supported on 'permutation' decisions/
  );
  assert.throws(
    () =>
      validateMdoMetadata({
        title: "Cyclic on Boolean",
        decisions: {
          b: {
            label: "Flag",
            type: "boolean",
            cyclic: false,
            status: "open",
            selected: null,
          },
        },
      }),
    /'cyclic' is only supported on 'permutation' decisions/
  );
  assert.throws(
    () =>
      validateMdoMetadata({
        title: "Cyclic on Integer",
        decisions: {
          n: {
            label: "N",
            type: "integer",
            cyclic: true,
            status: "open",
            selected: null,
            min: 1,
            max: 5,
          },
        },
      }),
    /'cyclic' is only supported on 'permutation' decisions/
  );
});

test("validateMdoMetadata & resolveDecisionState — supports frontmatter values: named expression macros and rejects cycles/collisions/invalid defs (issue #82)", () => {
  const baseDecisions = {
    lang: {
      label: "Language",
      status: "open",
      selected: null,
      options: {
        cpp: { label: "C++", attributes: { cost: 100 } },
        rust: { label: "Rust", attributes: { cost: 60 } },
      },
    },
    store: {
      label: "Store",
      status: "open",
      selected: null,
      options: {
        rocksdb: { label: "RocksDB", attributes: { cost: 50 } },
        sqlite: { label: "SQLite", attributes: { cost: 20 } },
      },
    },
    people: {
      label: "People",
      type: "integer",
      status: "open",
      selected: null,
      min: 2,
      max: 5,
    },
  };

  // Happy path: DAG composition (declaration order independent), numeric literal, boolean macro, non-linear Value macro
  const validMeta = validateMdoMetadata({
    title: "Named Values Spec",
    decisions: baseDecisions,
    values: {
      total_cost: "subtotal + base_fee",
      subtotal: "sum(cost)",
      base_fee: 10,
      cost_per_person: "total_cost / people",
      is_premium: "lang == cpp && store == rocksdb",
    },
    constraints: [
      "total_cost <= 140",
      "!is_premium || people >= 3",
    ],
  });

  assert.deepEqual(validMeta.values, {
    total_cost: "subtotal + base_fee",
    subtotal: "sum(cost)",
    base_fee: "10",
    cost_per_person: "total_cost / people",
    is_premium: "lang == cpp && store == rocksdb",
  });

  // Constraint `total_cost <= 140` enforces sum(cost) + 10 <= 140 => sum(cost) <= 130, so cpp(100)+rocksdb(50)=150 is forbidden
  const resolved = resolveDecisionState(validMeta, { lang: "cpp" });
  assert.equal(resolved.isSatisfiable, true);
  assert.equal(resolved.effectiveSelections.store, "sqlite");

  // Empty values: {} is allowed and omitted
  const emptyVals = validateMdoMetadata({
    title: "Empty Values",
    decisions: baseDecisions,
    values: {},
  });
  assert.equal(emptyVals.values, undefined);

  // Failure paths:
  // 1. Non-object values
  assert.throws(
    () => validateMdoMetadata({ title: "Bad", decisions: baseDecisions, values: ["a"] }),
    { name: "TypeError", message: /metadata\.values must be a plain object/ }
  );

  // 2. Invalid value ID
  assert.throws(
    () => validateMdoMetadata({ title: "Bad", decisions: baseDecisions, values: { "Bad-Id": "10" } }),
    /Invalid value ID 'Bad-Id'/
  );

  // 3. Reserved identifier
  for (const reserved of ["sum", "pos", "before", "after", "next", "adjacent", "true", "false"]) {
    assert.throws(
      () => validateMdoMetadata({ title: "Bad", decisions: baseDecisions, values: { [reserved]: "10" } }),
      new RegExp(`reserved identifier '${reserved}'`)
    );
  }

  // 4. Collision with decision ID
  assert.throws(
    () => validateMdoMetadata({ title: "Bad", decisions: baseDecisions, values: { lang: "10" } }),
    /collides with existing decision ID 'lang'/
  );

  // 5. Invalid macro value types (empty string, boolean, null, NaN)
  for (const badExpr of ["", "   ", true, null, Number.NaN, []]) {
    assert.throws(
      () => validateMdoMetadata({ title: "Bad", decisions: baseDecisions, values: { fee: badExpr } }),
      { name: "TypeError", message: /metadata\.values\.fee must be a non-empty expression string or finite number/ }
    );
  }

  // 6. Self-referential and mutual cycles
  assert.throws(
    () => validateMdoMetadata({ title: "Self Cycle", decisions: baseDecisions, values: { a: "a + 1" } }),
    /Circular reference detected in frontmatter values: a -> a/
  );
  assert.throws(
    () =>
      validateMdoMetadata({
        title: "Mutual Cycle",
        decisions: baseDecisions,
        values: { a: "b + 1", b: "c + 1", c: "a + 1" },
      }),
    /Circular reference detected in frontmatter values: a -> b -> c -> a/
  );

  // 7. Property access on named value rejected
  assert.throws(
    () =>
      validateMdoMetadata({
        title: "Dot Access",
        decisions: baseDecisions,
        values: { subtotal: "sum(cost)" },
        constraints: ["subtotal.cost <= 100"],
      }),
    /Named value 'subtotal'.*does not support property access/
  );

  // 8. Non-linear macro used inside constraints rejected
  assert.throws(
    () =>
      validateMdoMetadata({
        title: "Non-linear in Constraint",
        decisions: baseDecisions,
        values: { cost_per_person: "sum(cost) / people" },
        constraints: ["cost_per_person <= 50"],
      }),
    /Named value 'cost_per_person' contains non-linear arithmetic and cannot be used in constraint/
  );

  // 9. Non-linear comparison inside a values macro itself rejected
  assert.throws(
    () =>
      validateMdoMetadata({
        title: "Non-linear Comparison Macro",
        decisions: baseDecisions,
        values: { cheap_per_person: "sum(cost) / people <= 50" },
      }),
    /Non-linear arithmetic is not supported inside comparison/
  );
});



