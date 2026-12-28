import test from "node:test";
import assert from "node:assert/strict";
import { validateMdoMetadata } from "../src/schema.mjs";
import { parseConstraintExpr } from "../src/sat-solver.mjs";
import {
  collectExpressionDecisionIds,
  evaluateFormulaKleene,
  evaluateWhenExpression,
  analyzeWhenBranchGroup,
  simplifyWhenExpression,
  evaluateValueExpression,
  parseValueFormat,
  formatValueNumber,
} from "../src/when-evaluator.mjs";

const BASE_META = validateMdoMetadata({
  title: "When Evaluator Test Document",
  version: "0.1.0",
  decisions: {
    lang: {
      label: "Programming Language",
      status: "open",
      selected: null,
      options: {
        python: { label: "Python 3.12", pros: ["Fast"], cons: ["GIL"] },
        cpp: { label: "C++20", pros: ["Fastest"], cons: ["Complex"] },
        java: { label: "Java 21", pros: ["Virtual threads"], cons: ["Memory"] },
      },
    },
    protocol: {
      label: "Wire Protocol",
      status: "open",
      selected: null,
      options: {
        grpc: { label: "gRPC", pros: ["Typed"], cons: ["Build"] },
        http_json: { label: "HTTP+JSON", pros: ["Simple"], cons: ["Larger"] },
      },
    },
    state_store: {
      label: "Local Store",
      status: "open",
      selected: null,
      options: {
        sqlite_wal: { label: "SQLite WAL", pros: ["Embedded"], cons: ["Single writer"] },
        rocksdb: { label: "RocksDB", pros: ["High write"], cons: ["C++ deps"] },
        duckdb: { label: "DuckDB", pros: ["OLAP"], cons: ["Batch oriented"] },
      },
    },
    packaging: {
      label: "Packaging",
      status: "open",
      selected: null,
      options: {
        distroless_oci: { label: "OCI Container", pros: ["Uniform"], cons: ["Daemon"] },
        single_static_binary: { label: "Static Binary", pros: ["Tiny"], cons: ["Native only"] },
      },
    },
  },
  constraints: [
    "lang == cpp => state_store == rocksdb",
    "(lang == python || lang == java) => packaging != single_static_binary",
  ],
});

test("collectExpressionDecisionIds & evaluateFormulaKleene — happy path & failure paths", () => {
  const ast = parseConstraintExpr("lang == cpp && state_store != duckdb", BASE_META.decisions);
  assert.deepEqual(collectExpressionDecisionIds(ast), ["lang", "state_store"]);
  assert.equal(evaluateFormulaKleene(ast, { lang: "cpp", state_store: "rocksdb" }), true);
  assert.equal(evaluateFormulaKleene(ast, { lang: "python", state_store: null }), false);
  assert.equal(evaluateFormulaKleene(ast, { lang: "cpp", state_store: null }), null);

  const implAst = parseConstraintExpr("lang == cpp => state_store == rocksdb", BASE_META.decisions);
  assert.equal(evaluateFormulaKleene(implAst, { lang: "python", state_store: null }), true);

  // Failure path 1: non-object AST
  assert.throws(
    // @ts-expect-error testing runtime validation
    () => collectExpressionDecisionIds(null),
    { name: "TypeError", message: /requires a parsed AST object/ }
  );
  assert.throws(
    // @ts-expect-error testing runtime validation
    () => evaluateFormulaKleene("bad", {}),
    { name: "TypeError", message: /requires a parsed AST object/ }
  );

  // Failure path 2: non-object selections or unexpected AST node type
  assert.throws(
    // @ts-expect-error testing runtime validation
    () => evaluateFormulaKleene(ast, null),
    { name: "TypeError", message: /requires a selections object/ }
  );
  assert.throws(
    () => evaluateFormulaKleene({ type: "xor", left: ast, right: ast }, {}),
    { message: /Unexpected AST node type 'xor'/ }
  );
});

test("evaluateWhenExpression — happy path (entailed true, impossible false, contingent unknown, conflict fallback) & failure paths", () => {
  // Cross-decision SAT entailment: even with lang: null, packaging == single_static_binary entails lang == cpp!
  const entailed = evaluateWhenExpression("lang == cpp", BASE_META, {
    lang: null,
    protocol: null,
    state_store: null,
    packaging: "single_static_binary",
  });
  assert.equal(entailed.status, "true");
  assert.equal(entailed.canBeTrue, true);
  assert.equal(entailed.canBeFalse, false);
  assert.equal(entailed.undecidableByConflict, false);
  assert.equal(entailed.residualExpression, null);
  assert.equal(entailed.residualReadable, null);

  const impossible = evaluateWhenExpression("lang == python || lang == java", BASE_META, {
    lang: null,
    protocol: null,
    state_store: null,
    packaging: "single_static_binary",
  });
  assert.equal(impossible.status, "false");
  assert.equal(impossible.canBeTrue, false);
  assert.equal(impossible.canBeFalse, true);
  assert.equal(impossible.residualExpression, null);
  assert.equal(impossible.residualReadable, null);

  const contingent = evaluateWhenExpression("lang == cpp", BASE_META, {
    lang: null,
    protocol: null,
    state_store: null,
    packaging: null,
  });
  assert.equal(contingent.status, "unknown");
  assert.equal(contingent.canBeTrue, true);
  assert.equal(contingent.canBeFalse, true);
  assert.deepEqual(contingent.pendingDecisions, ["lang"]);
  assert.equal(contingent.residualExpression, "lang == cpp");
  assert.equal(contingent.residualReadable, "Programming Language = C++20");

  // Residual 0/1 elimination for selected decisions + SAT entailment + multi-exclusion reduction
  const partialSelected = evaluateWhenExpression(
    "(lang == java && state_store == rocksdb) || lang == cpp",
    BASE_META,
    { lang: "java", protocol: null, state_store: null, packaging: null }
  );
  assert.equal(partialSelected.status, "unknown");
  assert.equal(partialSelected.residualExpression, "state_store == rocksdb");
  assert.equal(partialSelected.residualReadable, "Local Store = RocksDB");

  const satEliminated = evaluateWhenExpression(
    "lang == cpp && protocol == grpc",
    BASE_META,
    { lang: null, protocol: null, state_store: null, packaging: "single_static_binary" }
  );
  assert.equal(satEliminated.status, "unknown");
  assert.equal(satEliminated.residualExpression, "protocol == grpc");

  const domainReduced = evaluateWhenExpression(
    "state_store != duckdb && state_store != sqlite_wal && protocol == grpc",
    BASE_META,
    { lang: null, protocol: null, state_store: null, packaging: null }
  );
  assert.equal(domainReduced.status, "unknown");
  assert.equal(domainReduced.residualExpression, "state_store == rocksdb && protocol == grpc");

  // Global conflict fallback uses Kleene 3-valued logic so matching branch stays visible
  const conflictFallback = evaluateWhenExpression("lang == python", BASE_META, {
    lang: "python",
    protocol: null,
    state_store: null,
    packaging: "single_static_binary",
  });
  assert.equal(conflictFallback.status, "true");
  assert.equal(conflictFallback.undecidableByConflict, true);

  // Failure path 1: empty / malformed expression or unknown decision/option
  assert.throws(() => evaluateWhenExpression("", BASE_META), {
    name: "TypeError",
    message: /must be a non-empty string/,
  });
  assert.throws(() => evaluateWhenExpression("missing_dec == a", BASE_META), {
    message: /unknown decision 'missing_dec'/,
  });

  // Failure path 2: invalid metadata or invalid selections option
  assert.throws(
    // @ts-expect-error testing runtime validation
    () => evaluateWhenExpression("lang == cpp", null),
    { name: "TypeError", message: /requires a valid metadata object/ }
  );
  assert.throws(
    () => evaluateWhenExpression("lang == cpp", BASE_META, { lang: "rust" }),
    { message: /invalid option 'rust' for decision 'lang'/ }
  );
});

test("analyzeWhenBranchGroup — happy path (exactly_one, at_most_one, independent) & failure paths", () => {
  // Exhaustive 3-way partition
  const langPartition = analyzeWhenBranchGroup(
    ["lang == python", "lang == cpp", "lang == java"],
    BASE_META
  );
  assert.equal(langPartition.mutuallyExclusive, true);
  assert.equal(langPartition.exhaustive, true);
  assert.equal(langPartition.cardinality, "exactly_one");
  assert.equal(langPartition.sharedDecisionId, "lang");

  // Partial disjoint (only 2 of 3 options covered)
  const partialDisjoint = analyzeWhenBranchGroup(
    ["lang == python", "lang == cpp"],
    BASE_META
  );
  assert.equal(partialDisjoint.mutuallyExclusive, true);
  assert.equal(partialDisjoint.exhaustive, false);
  assert.equal(partialDisjoint.cardinality, "at_most_one");
  assert.equal(partialDisjoint.sharedDecisionId, "lang");

  // Two independent decisions adjacent -> NOT mutually exclusive!
  const crossDecision = analyzeWhenBranchGroup(
    ["protocol == grpc", "state_store == rocksdb"],
    BASE_META
  );
  assert.equal(crossDecision.mutuallyExclusive, false);
  assert.equal(crossDecision.exhaustive, false);
  assert.equal(crossDecision.cardinality, "independent");
  assert.equal(crossDecision.sharedDecisionId, null);

  // Cross-decision mutually exclusive pair via constraints:
  // lang == cpp => state_store == rocksdb, so (lang == cpp) and (state_store == duckdb) cannot both hold!
  const constrainedDisjoint = analyzeWhenBranchGroup(
    ["lang == cpp", "state_store == duckdb"],
    BASE_META
  );
  assert.equal(constrainedDisjoint.mutuallyExclusive, true);
  assert.equal(constrainedDisjoint.sharedDecisionId, null);

  // Selecting lang & protocol narrows both residual formulas down to state_store alone
  const narrowedGroup = analyzeWhenBranchGroup(
    [
      "(lang == java && state_store == rocksdb) || lang == cpp",
      "(lang == java && state_store == sqlite_wal) || (protocol == http_json && state_store == duckdb)",
    ],
    BASE_META,
    { lang: "java", protocol: "grpc", state_store: null, packaging: null }
  );
  assert.equal(narrowedGroup.mutuallyExclusive, true);
  assert.equal(narrowedGroup.exhaustive, false);
  assert.equal(narrowedGroup.cardinality, "at_most_one");
  assert.equal(narrowedGroup.sharedDecisionId, "state_store");

  // Failure path 1: empty / non-array expressions or empty expression entry
  assert.throws(() => analyzeWhenBranchGroup([], BASE_META), {
    name: "TypeError",
    message: /non-empty array of expressions/,
  });
  assert.throws(() => analyzeWhenBranchGroup(["lang == cpp", "   "], BASE_META), {
    name: "TypeError",
    message: /expressions\[1\] must be a non-empty string/,
  });

  // Failure path 2: invalid metadata or bad selection override
  assert.throws(
    // @ts-expect-error testing runtime validation
    () => analyzeWhenBranchGroup(["lang == cpp"], {}),
    { name: "TypeError", message: /requires a valid metadata object/ }
  );
  assert.throws(
    () => analyzeWhenBranchGroup(["lang == cpp"], BASE_META, { ghost: "x" }),
    { message: /unknown decision 'ghost'/ }
  );
});

test("simplifyWhenExpression — happy path (cofactoring, tautology/contradiction collapse) & failure paths", () => {
  // Partial cofactoring: lang=java fixed, state_store still unmaterialized
  const partial = simplifyWhenExpression(
    "lang == java && state_store == duckdb",
    BASE_META,
    { lang: "java", state_store: null }
  );
  assert.equal(partial.result, "expr");
  assert.equal(partial.expression, "state_store == duckdb");

  // Falsified conjunction collapses to "false"
  const falsified = simplifyWhenExpression(
    "lang == cpp && state_store == rocksdb",
    BASE_META,
    { lang: "java", state_store: null }
  );
  assert.equal(falsified.result, "false");
  assert.equal(falsified.expression, null);

  // Disjunction satisfied by fixed decision collapses to "true"
  const satisfied = simplifyWhenExpression(
    "lang == java || state_store == duckdb",
    BASE_META,
    { lang: "java", state_store: null }
  );
  assert.equal(satisfied.result, "true");
  assert.equal(satisfied.expression, null);

  // Unreferenced decisions stay "unchanged"
  const untouched = simplifyWhenExpression(
    "protocol == grpc || protocol == http_json",
    BASE_META,
    { lang: "java" }
  );
  // Note: domainClauses knows (protocol == grpc || protocol == http_json) is a domain tautology!
  assert.equal(untouched.result, "true");

  const kept = simplifyWhenExpression("protocol == grpc", BASE_META, { lang: "java" });
  assert.equal(kept.result, "unchanged");
  assert.equal(kept.expression, "protocol == grpc");

  // Failure path 1: non-object fixedSelections or unknown fixed decision
  assert.throws(
    // @ts-expect-error testing runtime validation
    () => simplifyWhenExpression("lang == java", BASE_META, null),
    { name: "TypeError", message: /requires a fixedSelections plain object/ }
  );
  assert.throws(
    () => simplifyWhenExpression("lang == java", BASE_META, { ghost: "a" }),
    { message: /unknown decision 'ghost'/ }
  );

  // Failure path 2: invalid expression or invalid option in fixedSelections
  assert.throws(
    () => simplifyWhenExpression("lang ==", BASE_META, {}),
    { message: /Expected option identifier/ }
  );
  assert.throws(
    () => simplifyWhenExpression("lang == java", BASE_META, { lang: "bogus" }),
    { message: /invalid option 'bogus'/ }
  );
});

test("evaluateWhenExpression, analyzeWhenBranchGroup, and simplifyWhenExpression support Pseudo-Boolean expressions", () => {
  const pbMeta = {
    ...BASE_META,
    constraints: [
      ...BASE_META.constraints,
      "2 * (lang == cpp) + 2 * (protocol == grpc) <= 4",
    ],
  };

  // Contingent PB expression when lang & protocol are open/unselected
  const contingent = evaluateWhenExpression(
    "2 * (lang == cpp) + (protocol == grpc) >= 2",
    pbMeta,
    { lang: null, protocol: null }
  );
  assert.equal(contingent.status, "unknown");
  assert.equal(contingent.canBeTrue, true);
  assert.equal(contingent.canBeFalse, true);
  assert.deepEqual(contingent.referencedDecisions.sort(), ["lang", "protocol"]);

  // Entailed true when lang == cpp
  const entailed = evaluateWhenExpression(
    "2 * (lang == cpp) + (protocol == grpc) >= 2",
    pbMeta,
    { lang: "cpp", protocol: null }
  );
  assert.equal(entailed.status, "true");

  // Impossible false when lang == java (0 + at most 1 < 2)
  const impossible = evaluateWhenExpression(
    "2 * (lang == cpp) + (protocol == grpc) >= 2",
    pbMeta,
    { lang: "java", protocol: null }
  );
  assert.equal(impossible.status, "false");

  // Complementary PB branches form an exhaustive mutually-exclusive branch group
  const group = analyzeWhenBranchGroup(
    [
      "2 * (lang == cpp) + (protocol == grpc) >= 2",
      "2 * (lang == cpp) + (protocol == grpc) < 2",
    ],
    pbMeta,
    { lang: null, protocol: null }
  );
  assert.equal(group.mutuallyExclusive, true);
  assert.equal(group.exhaustive, true);
  assert.equal(group.cardinality, "exactly_one");

  // Cofactoring PB <When> expression during partial materialization
  const cofactored = simplifyWhenExpression(
    "2 * (lang == cpp) + (protocol == grpc) >= 3",
    pbMeta,
    { lang: "cpp" }
  );
  assert.equal(cofactored.result, "expr");
  assert.ok(cofactored.expression && cofactored.expression.includes("protocol == grpc"));

  const collapsed = simplifyWhenExpression(
    "2 * (lang == cpp) + (protocol == grpc) >= 2",
    pbMeta,
    { lang: "cpp" }
  );
  assert.equal(collapsed.result, "true");

  // Option attributes `decision.attr` and `sum(attr)` in <When> evaluation and partial cofactoring
  const attrMeta = structuredClone(BASE_META);
  attrMeta.decisions.lang.options.cpp.attributes = { cost: 120 };
  attrMeta.decisions.lang.options.python.attributes = { cost: 40 };
  attrMeta.decisions.lang.options.java.attributes = { cost: 80 };
  attrMeta.decisions.state_store.options.rocksdb.attributes = { cost: 50 };
  attrMeta.decisions.state_store.options.sqlite_wal.attributes = { cost: 0 };
  attrMeta.decisions.state_store.options.duckdb.attributes = { cost: 1 };

  // Global constraint `lang == cpp => state_store == rocksdb` forces 120 + 50 = 170 > 150 -> entailed "false"
  const evEntailedFalse = evaluateWhenExpression("sum(cost) <= 150", attrMeta, {
    lang: "cpp",
    state_store: null,
  });
  assert.equal(evEntailedFalse.status, "false");
  assert.equal(evEntailedFalse.readable, "sum(cost) ≤ 150");

  // Under `lang == java` (cost 80), `sum(cost) <= 100` is contingent (sqlite_wal=0 -> 80 <= 100, rocksdb=50 -> 130 > 100)
  const evContingent = evaluateWhenExpression("sum(cost) <= 100", attrMeta, {
    lang: "java",
    state_store: null,
  });
  assert.equal(evContingent.status, "unknown");
  assert.equal(evContingent.readable, "sum(cost) ≤ 100");
  assert.equal(evContingent.residualExpression, "80 + state_store.cost <= 100");

  // Partial cofactoring preserves `state_store.cost` cleanly even when options have 0 or 1 weights
  const partialAttr = simplifyWhenExpression("sum(cost) <= 150", attrMeta, { lang: "cpp" });
  assert.equal(partialAttr.result, "expr");
  assert.equal(partialAttr.expression, "120 + state_store.cost <= 150");

  // Untouched `sum(cost)` stays unchanged when an unrelated decision is materialized
  const untouchedSum = simplifyWhenExpression("sum(cost) <= 150", attrMeta, { protocol: "grpc" });
  assert.equal(untouchedSum.result, "unchanged");
  assert.equal(untouchedSum.expression, "sum(cost) <= 150");
});

test("evaluateValueExpression — computes exact ranges for open decisions, resolved scalars, and rejects invalid expressions", () => {
  const bomMeta = {
    title: "BOM Test",
    version: "1.0",
    decisions: {
      mcu: {
        label: "MCU",
        category: "HW",
        status: "open",
        selected: null,
        rationale: "",
        options: {
          stm32: { label: "STM32", summary: "", details: [], pros: [], cons: [], attributes: { cost_usd: 4.5 } },
          esp32: { label: "ESP32", summary: "", details: [], pros: [], cons: [], attributes: { cost_usd: 2.0 } },
        },
      },
      storage: {
        label: "Storage",
        category: "HW",
        status: "open",
        selected: null,
        rationale: "",
        options: {
          flash: { label: "Flash", summary: "", details: [], pros: [], cons: [], attributes: { cost_usd: 1.5 } },
          sd: { label: "SD", summary: "", details: [], pros: [], cons: [], attributes: { cost_usd: 3.0 } },
        },
      },
    },
    constraints: [],
  };

  // Both open: min = 2.0 + 1.5 = 3.5, max = 4.5 + 3.0 = 7.5
  const bothOpen = evaluateValueExpression("sum(cost_usd)", bomMeta, { mcu: null, storage: null });
  assert.equal(bothOpen.status, "range");
  assert.equal(bothOpen.value, null);
  assert.equal(bothOpen.min, 3.5);
  assert.equal(bothOpen.max, 7.5);
  assert.equal(bothOpen.formatted, "3.5 – 7.5");
  assert.deepEqual(bothOpen.referencedDecisions, ["mcu", "storage"]);
  assert.deepEqual(bothOpen.pendingDecisions, ["mcu", "storage"]);

  // Partial: mcu=esp32 (2.0), storage open -> [3.5, 5]
  const partial = evaluateValueExpression("sum(cost_usd)", bomMeta, { mcu: "esp32", storage: null });
  assert.equal(partial.status, "range");
  assert.equal(partial.min, 3.5);
  assert.equal(partial.max, 5);
  assert.equal(partial.formatted, "3.5 – 5");
  assert.deepEqual(partial.pendingDecisions, ["storage"]);

  // Fully resolved: mcu=stm32 (4.5), storage=flash (1.5) -> 6
  const resolved = evaluateValueExpression("sum(cost_usd)", bomMeta, { mcu: "stm32", storage: "flash" });
  assert.equal(resolved.status, "resolved");
  assert.equal(resolved.value, 6);
  assert.equal(resolved.formatted, "6");
  assert.deepEqual(resolved.pendingDecisions, []);

  // Weighted expression + IEEE-754 cleanup
  const weighted = evaluateValueExpression("0.1 + 0.2 + 2 * (mcu == stm32)", bomMeta, { mcu: "stm32", storage: null });
  assert.equal(weighted.status, "resolved");
  assert.equal(weighted.value, 2.3);
  assert.equal(weighted.formatted, "2.3");

  // Failure paths
  assert.throws(() => evaluateValueExpression("sum(cost_usd) <= 10", bomMeta), {
    message: /must be a weighted linear sum/,
  });
  assert.throws(() => evaluateValueExpression("mcu == stm32 && storage == flash", bomMeta), {
    message: /must be a weighted linear sum/,
  });
  assert.throws(() => evaluateValueExpression("sum(missing_attr)", bomMeta), {
    message: /no decision defines attribute 'missing_attr'/,
  });
});

test("parseValueFormat, formatValueNumber, and evaluateValueExpression({ format }) — formats scalars and ranges and rejects invalid specifiers", () => {
  assert.deepEqual(parseValueFormat("0.00"), { prefix: "", decimals: 2 });
  assert.deepEqual(parseValueFormat("$0.00"), { prefix: "$", decimals: 2 });
  assert.deepEqual(parseValueFormat(".2f"), { prefix: "", decimals: 2 });
  assert.deepEqual(parseValueFormat("$.1f"), { prefix: "$", decimals: 1 });
  assert.deepEqual(parseValueFormat("fixed:3"), { prefix: "", decimals: 3 });
  assert.deepEqual(parseValueFormat("0"), { prefix: "", decimals: 0 });

  assert.equal(formatValueNumber(4.8, "0.00"), "4.80");
  assert.equal(formatValueNumber(4.8, "$0.00"), "$4.80");
  assert.equal(formatValueNumber(4.8, ".2f"), "4.80");
  assert.equal(formatValueNumber(4.8, "fixed:3"), "4.800");
  assert.equal(formatValueNumber(-0.001, "0.00"), "0.00");

  const meta = validateMdoMetadata({
    title: "Format Value Test",
    version: "1.0",
    decisions: {
      mcu: {
        label: "MCU",
        status: "open",
        options: {
          esp32: { label: "ESP32", summary: "Wi-Fi", attributes: { cost_usd: 2.3 } },
          stm32: { label: "STM32", summary: "ARM", attributes: { cost_usd: 4.8 } },
        },
      },
    },
  });

  const openRange = evaluateValueExpression("mcu.cost_usd", meta, { mcu: null }, { format: "0.00" });
  assert.equal(openRange.status, "range");
  assert.equal(openRange.formatted, "2.30 – 4.80");

  const openCurrency = evaluateValueExpression("mcu.cost_usd", meta, { mcu: null }, { format: "$0.00" });
  assert.equal(openCurrency.formatted, "$2.30 – $4.80");

  const resolvedFixed = evaluateValueExpression("mcu.cost_usd", meta, { mcu: "stm32" }, { format: ".2f" });
  assert.equal(resolvedFixed.status, "resolved");
  assert.equal(resolvedFixed.formatted, "4.80");

  assert.throws(() => parseValueFormat(""), { message: /non-empty string/ });
  assert.throws(() => parseValueFormat("bogus"), { message: /Unsupported <Value> format/ });
  assert.throws(() => parseValueFormat("fixed:25"), { message: /Unsupported <Value> format/ });
  assert.throws(() => evaluateValueExpression("mcu.cost_usd", meta, { mcu: "stm32" }, { format: "invalid" }), {
    message: /Unsupported <Value> format/,
  });
});

test("when-evaluator & evaluateValueExpression — supports bounded integer/numeric decisions, branch exhaustiveness, cofactoring, and constrained <Value> ranges", () => {
  const meta = validateMdoMetadata({
    title: "Numeric When & Value Spec",
    version: "1.0.0",
    decisions: {
      replicas: {
        label: "Replicas",
        type: "integer",
        min: 1,
        max: 50,
        step: 1,
        status: "open",
        selected: null,
        attributes: { cost_usd: 2.5 },
      },
      workers: {
        label: "Workers",
        type: "integer",
        values: [2, 4, 8],
        status: "open",
        selected: null,
        attributes: { cost_usd: 1.0 },
      },
    },
    constraints: ["replicas * 2.5 <= 15"],
  });

  // Global constraint `replicas * 2.5 <= 15` caps replicas at 6, so `replicas <= 6` is entailed true and `replicas >= 10` is impossible false!
  assert.equal(evaluateWhenExpression("replicas <= 6", meta).status, "true");
  assert.equal(evaluateWhenExpression("replicas >= 10", meta).status, "false");
  assert.equal(evaluateWhenExpression("replicas >= 3", meta).status, "unknown");

  // Complementary numeric branches `replicas == 1` and `replicas >= 2` are mutually exclusive & exhaustive on [1, 50]
  const branchAnalysis = analyzeWhenBranchGroup(["replicas == 1", "replicas >= 2"], meta);
  assert.equal(branchAnalysis.mutuallyExclusive, true);
  assert.equal(branchAnalysis.exhaustive, true);
  assert.equal(branchAnalysis.cardinality, "exactly_one");
  assert.equal(branchAnalysis.sharedDecisionId, "replicas");

  // Partial materialization cofactoring folds fixed numeric decision into linear PB expression
  const cofactored = simplifyWhenExpression("2 * replicas + workers <= 12", meta, { replicas: 3 });
  assert.equal(cofactored.result, "expr");
  assert.equal(cofactored.expression, "6 + workers <= 12");

  const collapsedTrue = simplifyWhenExpression("2 * replicas + workers <= 20", meta, { replicas: 3 });
  assert.equal(collapsedTrue.result, "true");

  // <Value> reflects feasible [1, 6] bounds from global constraint `replicas * 2.5 <= 15`
  // sum(cost_usd) = 2.5 * replicas + 1.0 * workers -> min = 2.5*1 + 2 = 4.5, max = 2.5*6 + 8 = 23.0
  const valOpen = evaluateValueExpression("sum(cost_usd)", meta, undefined, { format: "$0.00" });
  assert.equal(valOpen.status, "range");
  assert.equal(valOpen.min, 4.5);
  assert.equal(valOpen.max, 23);
  assert.equal(valOpen.formatted, "$4.50 – $23.00");

  const valResolved = evaluateValueExpression("replicas * 2.5 + workers", meta, { replicas: 4, workers: 8 }, { format: "0.00" });
  assert.equal(valResolved.status, "resolved");
  assert.equal(valResolved.value, 18);
  assert.equal(valResolved.formatted, "18.00");
});

test("evaluateValueExpression — supports division (/) in <Value> expressions (e.g., kcal per person)", () => {
  const meta = validateMdoMetadata({
    version: "0.1",
    id: "meal-plan",
    title: "Meal Plan",
    decisions: {
      main_dish: {
        label: "Main Dish",
        status: "open",
        options: {
          salad: { label: "Salad", attributes: { kcal: 400 } },
          pasta: { label: "Pasta", attributes: { kcal: 1200 } },
        },
        selected: null,
      },
      dessert: {
        label: "Dessert",
        status: "open",
        options: {
          none: { label: "None", attributes: { kcal: 0 } },
          cake: { label: "Cake", attributes: { kcal: 600 } },
        },
        selected: null,
      },
      people: {
        label: "People",
        type: "integer",
        status: "open",
        min: 1,
        max: 4,
        selected: null,
      },
      zero_capable: {
        label: "Zero Capable",
        type: "integer",
        status: "open",
        min: 0,
        max: 3,
        selected: null,
      },
      nonzero_split: {
        label: "Nonzero Split",
        type: "number",
        status: "open",
        values: [-2, 2],
        selected: null,
      },
    },
    constraints: ["zero_capable >= 1"],
  });

  // Linear division by constant: sum(kcal) / 2 -> min 400/2 = 200, max 1800/2 = 900
  const halfKcalOpen = evaluateValueExpression("sum(kcal) / 2", meta, undefined, { format: "0.0" });
  assert.equal(halfKcalOpen.status, "range");
  assert.equal(halfKcalOpen.min, 200);
  assert.equal(halfKcalOpen.max, 900);
  assert.equal(halfKcalOpen.formatted, "200.0 – 900.0");

  // Non-linear division: sum(kcal) / people -> min 400/4 = 100, max 1800/1 = 1800
  const perPersonOpen = evaluateValueExpression("sum(kcal) / people", meta, undefined, { format: "0" });
  assert.equal(perPersonOpen.status, "range");
  assert.equal(perPersonOpen.min, 100);
  assert.equal(perPersonOpen.max, 1800);
  assert.equal(perPersonOpen.formatted, "100 – 1800");
  assert.deepEqual(perPersonOpen.referencedDecisions, ["main_dish", "dessert", "people"]);
  assert.deepEqual(perPersonOpen.pendingDecisions, ["main_dish", "dessert", "people"]);

  // Partial selection: pasta (1200) + dessert open (0..600), people = 3 -> [400, 600]
  const perPersonPartial = evaluateValueExpression(
    "sum(kcal) / people",
    meta,
    { main_dish: "pasta", people: 3 },
    { format: ".1f" }
  );
  assert.equal(perPersonPartial.status, "range");
  assert.equal(perPersonPartial.min, 400);
  assert.equal(perPersonPartial.max, 600);
  assert.equal(perPersonPartial.formatted, "400.0 – 600.0");

  // Fully resolved: pasta (1200) + cake (600) = 1800 / 4 = 450
  const perPersonResolved = evaluateValueExpression(
    "sum(kcal) / people",
    meta,
    { main_dish: "pasta", dessert: "cake", people: 4 },
    { format: "0.00" }
  );
  assert.equal(perPersonResolved.status, "resolved");
  assert.equal(perPersonResolved.value, 450);
  assert.equal(perPersonResolved.formatted, "450.00");

  // Shared decision in numerator & denominator: (people + 10) / people for people in [1..4] -> [3.5, 11]
  const sharedOpen = evaluateValueExpression("(people + 10) / people", meta, undefined, { format: "0.0" });
  assert.equal(sharedOpen.status, "range");
  assert.equal(sharedOpen.min, 3.5);
  assert.equal(sharedOpen.max, 11);

  // Constrained denominator: zero_capable has min: 0, max: 3, but constraint `zero_capable >= 1` excludes 0
  const constrainedDenom = evaluateValueExpression("120 / zero_capable", meta);
  assert.equal(constrainedDenom.status, "range");
  assert.equal(constrainedDenom.min, 40);
  assert.equal(constrainedDenom.max, 120);

  // Discrete domain spanning 0 without containing 0: [-2, 2] -> 10 / nonzero_split is [-5, 5]
  const spanZeroDiscrete = evaluateValueExpression("10 / nonzero_split", meta);
  assert.equal(spanZeroDiscrete.status, "range");
  assert.equal(spanZeroDiscrete.min, -5);
  assert.equal(spanZeroDiscrete.max, 5);

  // Division by zero when denominator can be 0
  const metaWithZero = validateMdoMetadata({
    version: "0.1",
    id: "zero-test",
    title: "Zero Test",
    decisions: {
      servings: { label: "Servings", type: "integer", status: "open", min: 0, max: 4, selected: null },
    },
  });
  assert.throws(() => evaluateValueExpression("100 / servings", metaWithZero), /Division by zero/);
  assert.throws(
    () => evaluateValueExpression("100 / servings", metaWithZero, { servings: 0 }),
    /Division by zero/
  );
});

test("evaluateValueExpression — supports non-linear multiplication (var * var) in <Value> expressions", () => {
  const meta = validateMdoMetadata({
    version: "0.1",
    id: "mul-test",
    title: "Non-linear Multiplication Test",
    decisions: {
      main_dish: {
        label: "Main Dish",
        type: "select",
        status: "open",
        selected: null,
        options: {
          salad: { label: "Salad", attributes: { kcal: 400 } },
          pasta: { label: "Pasta", attributes: { kcal: 1200 } },
        },
      },
      dessert: {
        label: "Dessert",
        type: "select",
        status: "open",
        selected: null,
        options: {
          none: { label: "None", attributes: { kcal: 0 } },
          cake: { label: "Cake", attributes: { kcal: 600 } },
        },
      },
      cadence: {
        label: "Cadence",
        type: "integer",
        status: "open",
        min: 1,
        max: 4,
        selected: null,
      },
      signed_a: {
        label: "Signed A",
        type: "integer",
        status: "open",
        min: -2,
        max: 3,
        selected: null,
      },
      signed_b: {
        label: "Signed B",
        type: "integer",
        status: "open",
        min: -4,
        max: 5,
        selected: null,
      },
    },
  });

  // Open: (sum(kcal) * cadence) / 4 -> min (400 * 1) / 4 = 100, max (1800 * 4) / 4 = 1800
  const openRes = evaluateValueExpression("(sum(kcal) * cadence) / 4", meta, undefined, { format: "0" });
  assert.equal(openRes.status, "range");
  assert.equal(openRes.min, 100);
  assert.equal(openRes.max, 1800);
  assert.equal(openRes.formatted, "100 – 1800");
  assert.deepEqual(openRes.referencedDecisions, ["main_dish", "dessert", "cadence"]);
  assert.deepEqual(openRes.pendingDecisions, ["main_dish", "dessert", "cadence"]);

  // Partially resolved: pasta (1200) + dessert open (0..600), cadence = 2 -> [600, 900]
  const partialRes = evaluateValueExpression(
    "(sum(kcal) * cadence) / 4",
    meta,
    { main_dish: "pasta", cadence: 2 },
    { format: "0.0" }
  );
  assert.equal(partialRes.status, "range");
  assert.equal(partialRes.min, 600);
  assert.equal(partialRes.max, 900);
  assert.equal(partialRes.formatted, "600.0 – 900.0");

  // Fully resolved: pasta (1200) + cake (600) = 1800, cadence = 3 -> 1800 * 3 / 4 = 1350
  const resolvedRes = evaluateValueExpression(
    "(sum(kcal) * cadence) / 4",
    meta,
    { main_dish: "pasta", dessert: "cake", cadence: 3 },
    { format: "0.00" }
  );
  assert.equal(resolvedRes.status, "resolved");
  assert.equal(resolvedRes.value, 1350);
  assert.equal(resolvedRes.formatted, "1350.00");

  // Negative bounds: signed_a in [-2, 3], signed_b in [-4, 5] -> [-12, 15]
  const signedOpen = evaluateValueExpression("signed_a * signed_b", meta);
  assert.equal(signedOpen.status, "range");
  assert.equal(signedOpen.min, -12);
  assert.equal(signedOpen.max, 15);

  const signedResolved = evaluateValueExpression("signed_a * signed_b", meta, {
    signed_a: -2,
    signed_b: -4,
  });
  assert.equal(signedResolved.status, "resolved");
  assert.equal(signedResolved.value, 8);

  // Shared pending decision: cadence * (5 - cadence) for cadence in [1..4] -> exact [4, 6]
  const sharedMul = evaluateValueExpression("cadence * (5 - cadence)", meta);
  assert.equal(sharedMul.status, "range");
  assert.equal(sharedMul.min, 4);
  assert.equal(sharedMul.max, 6);

  // Non-linear multiplication remains rejected in constraints and <When> guards
  assert.throws(
    () => evaluateWhenExpression("signed_a * signed_b > 0", meta),
    /Non-linear multiplication/
  );
  assert.throws(
    () =>
      validateMdoMetadata({
        version: "0.1",
        id: "bad-constraint",
        title: "Bad Constraint",
        decisions: {
          a: { label: "A", type: "integer", status: "open", min: 1, max: 3, selected: null },
          b: { label: "B", type: "integer", status: "open", min: 1, max: 3, selected: null },
        },
        constraints: ["a * b <= 4"],
      }),
    /Non-linear multiplication/
  );
});

test("analyzeWhenBranchGroup falls back to domainClauses when selections are in an infeasible conflict state", () => {
  // Global conflict: lang == cpp requires state_store == rocksdb, so selecting duckdb is UNSAT
  const conflictSelections = { lang: "cpp", state_store: "duckdb" };

  // Unrelated exhaustive 2-way partition remains collapsed (exactly_one)
  const protocolPartition = analyzeWhenBranchGroup(
    ["protocol == grpc", "protocol == http_json"],
    BASE_META,
    conflictSelections
  );
  assert.equal(protocolPartition.mutuallyExclusive, true);
  assert.equal(protocolPartition.exhaustive, true);
  assert.equal(protocolPartition.cardinality, "exactly_one");
  assert.equal(protocolPartition.sharedDecisionId, "protocol");

  // Unrelated partial disjoint group remains collapsed (at_most_one)
  const conflictWithPackaging = { lang: "python", packaging: "single_static_binary" };
  const partialStore = analyzeWhenBranchGroup(
    ["state_store == rocksdb", "state_store == duckdb"],
    BASE_META,
    conflictWithPackaging
  );
  assert.equal(partialStore.mutuallyExclusive, true);
  assert.equal(partialStore.exhaustive, false);
  assert.equal(partialStore.cardinality, "at_most_one");
  assert.equal(partialStore.sharedDecisionId, "state_store");

  // Independent cross-decision branches remain independent
  const independent = analyzeWhenBranchGroup(
    ["protocol == grpc", "packaging == distroless_oci"],
    BASE_META,
    conflictSelections
  );
  assert.equal(independent.mutuallyExclusive, false);
  assert.equal(independent.exhaustive, false);
  assert.equal(independent.cardinality, "independent");
  assert.equal(independent.sharedDecisionId, null);

  // Branches that were only mutually exclusive via global constraintRules fall back to domainClauses
  const constraintMeta = validateMdoMetadata({
    title: "Constraint Fallback Test",
    version: "0.1.0",
    decisions: {
      a: { label: "A", status: "open", selected: "x", options: { x: { label: "X" }, y: { label: "Y" } } },
      b: { label: "B", status: "open", selected: "p", options: { p: { label: "P" }, q: { label: "Q" } } },
      c: { label: "C", status: "open", selected: null, options: { c1: { label: "C1" }, c2: { label: "C2" } } },
      d: { label: "D", status: "open", selected: null, options: { d1: { label: "D1" }, d2: { label: "D2" } } },
    },
    constraints: ["a == x => b == q", "c == c1 => d == d2"],
  });
  const constraintOnly = analyzeWhenBranchGroup(["c == c1", "d == d1"], constraintMeta);
  assert.equal(constraintOnly.mutuallyExclusive, false);
  assert.equal(constraintOnly.exhaustive, false);
  assert.equal(constraintOnly.cardinality, "independent");
  assert.equal(constraintOnly.sharedDecisionId, null);
});

test("When & Value evaluators on permutation decisions — modal truth when undecided, clean cofactor serialization, and exact constrained Value bounds", () => {
  const permMeta = validateMdoMetadata({
    title: "Permutation When & Value Spec",
    version: "0.1.0",
    decisions: {
      mode: {
        label: "Mode",
        status: "open",
        selected: null,
        options: {
          strict: { label: "Strict" },
          dev: { label: "Dev" },
        },
      },
      pipeline: {
        label: "Pipeline",
        type: "permutation",
        status: "open",
        selected: null,
        items: {
          tls: { label: "TLS", attributes: { risk: 1, ms: 2 } },
          cors: { label: "CORS", attributes: { risk: 2, ms: 1 } },
          auth: { label: "Auth", attributes: { risk: 5, ms: 3 } },
          handler: { label: "Handler", attributes: { risk: 3, ms: 4 } },
        },
      },
    },
    constraints: ["pipeline.tls before pipeline.auth"],
  });

  // 1. Modal entailment even while pipeline.selected === null!
  const entailed = evaluateWhenExpression("pipeline.tls before pipeline.auth", permMeta);
  assert.equal(entailed.status, "true");

  const impossible = evaluateWhenExpression("pipeline.auth before pipeline.tls", permMeta);
  assert.equal(impossible.status, "false");

  const contingent = evaluateWhenExpression("pipeline.cors before pipeline.auth", permMeta);
  assert.equal(contingent.status, "unknown");
  assert.equal(contingent.residualExpression, "pipeline.cors before pipeline.auth");
  assert.doesNotMatch(String(contingent.residualExpression), /__perm:/);

  // 2. Partial materialization cofactoring preserves readable before / .pos syntax with zero __perm: leakage
  const simp1 = simplifyWhenExpression(
    "mode == strict && pipeline.cors before pipeline.auth",
    permMeta,
    { mode: "strict", pipeline: null }
  );
  assert.equal(simp1.result, "expr");
  assert.equal(simp1.expression, "pipeline.cors before pipeline.auth");

  const simpPos = simplifyWhenExpression(
    "mode == strict && pipeline.tls.pos <= 2",
    permMeta,
    { mode: "strict", pipeline: null }
  );
  assert.equal(simpPos.result, "expr");
  assert.equal(simpPos.expression, "pipeline.tls.pos <= 2");

  const simp2 = simplifyWhenExpression(
    "pipeline.tls before pipeline.auth && mode == strict",
    permMeta,
    { mode: null, pipeline: ["tls", "cors", "auth", "handler"] }
  );
  assert.equal(simp2.result, "expr");
  assert.equal(simp2.expression, "mode == strict");

  // 3. <Value> exact constrained bounds: under `tls before auth` on 4 items, auth.pos - tls.pos is in [1, 3] (NOT [-2, 3]!)
  const gapVal = evaluateValueExpression("pipeline.auth.pos - pipeline.tls.pos", permMeta);
  assert.equal(gapVal.status, "range");
  assert.equal(gapVal.min, 1);
  assert.equal(gapVal.max, 3);
  assert.equal(gapVal.formatted, "1 – 3");

  // Resolved once permutation is selected
  const gapResolved = evaluateValueExpression("pipeline.auth.pos - pipeline.tls.pos", permMeta, {
    pipeline: ["tls", "cors", "auth", "handler"],
  });
  assert.equal(gapResolved.status, "resolved");
  assert.equal(gapResolved.value, 2);

  // sum(ms) across permutation items is constant regardless of order (2 + 1 + 3 + 4 = 10)
  const sumMs = evaluateValueExpression("sum(ms)", permMeta);
  assert.equal(sumMs.status, "resolved");
  assert.equal(sumMs.value, 10);
});

test("When & Value evaluators — cyclic vs linear next/adjacent, Held-Karp tour bounds, cofactoring, and Boolean-indicator products (issue #81)", () => {
  const makeRouteMeta = (cyclic, constraints = []) =>
    validateMdoMetadata({
      title: "Italian Route Cost",
      decisions: {
        travel_by_air: {
          label: "Travel by Air",
          type: "boolean",
          status: "open",
          selected: null,
        },
        travel_by_car: {
          label: "Travel by Car",
          type: "boolean",
          status: "open",
          selected: null,
        },
        city_order: {
          label: "City Route",
          type: "permutation",
          cyclic,
          status: "open",
          selected: null,
          items: {
            rome: { label: "Rome" },
            florence: { label: "Florence" },
            venice: { label: "Venice" },
            milan: { label: "Milan" },
          },
        },
      },
      constraints,
    });

  // 1. Modal <When> evaluation & clean cofactoring without __edge / __adj leakage
  const constrainedCyclic = makeRouteMeta(true, ["city_order.milan next city_order.rome"]);
  const entailedAdj = evaluateWhenExpression(
    "city_order.rome adjacent city_order.milan",
    constrainedCyclic
  );
  assert.equal(entailedAdj.status, "true");

  const impossibleReverse = evaluateWhenExpression(
    "city_order.rome next city_order.milan",
    constrainedCyclic
  );
  assert.equal(impossibleReverse.status, "false");

  const contingentGuard = evaluateWhenExpression(
    "travel_by_air && (city_order.rome adjacent city_order.florence)",
    constrainedCyclic
  );
  assert.equal(contingentGuard.status, "unknown");
  assert.doesNotMatch(String(contingentGuard.residualExpression), /__edge|__adj|__tedge/);

  // Partial materialization cofactoring:
  // (a) Fixing travel_by_air=true leaves clean `city_order.rome adjacent city_order.florence`
  const simpKeepEdge = simplifyWhenExpression(
    "travel_by_air && (city_order.rome adjacent city_order.florence)",
    makeRouteMeta(true),
    { travel_by_air: true, travel_by_car: null, city_order: null }
  );
  assert.equal(simpKeepEdge.result, "expr");
  assert.equal(simpKeepEdge.expression, "city_order.rome adjacent city_order.florence");

  // (b) Fixing cyclic wrap-around order [florence, venice, milan, rome] folds `rome adjacent florence` to true!
  const simpFoldWrapTrue = simplifyWhenExpression(
    "travel_by_air && (city_order.rome adjacent city_order.florence)",
    makeRouteMeta(true),
    {
      travel_by_air: null,
      travel_by_car: null,
      city_order: ["florence", "venice", "milan", "rome"],
    }
  );
  assert.equal(simpFoldWrapTrue.result, "expr");
  assert.equal(simpFoldWrapTrue.expression, "travel_by_air == true");

  // (c) Same order [florence, venice, milan, rome] on LINEAR route folds `rome adjacent florence` to false!
  const simpFoldLinearFalse = simplifyWhenExpression(
    "travel_by_air && (city_order.rome adjacent city_order.florence)",
    makeRouteMeta(false),
    {
      travel_by_air: null,
      travel_by_car: null,
      city_order: ["florence", "venice", "milan", "rome"],
    }
  );
  assert.equal(simpFoldLinearFalse.result, "false");

  // (d) Negated transition `!(city_order.rome next city_order.florence)` preserves parentheses on serialization
  const simpNegEdge = simplifyWhenExpression(
    "travel_by_air && !(city_order.rome next city_order.florence)",
    makeRouteMeta(false),
    { travel_by_air: true, travel_by_car: null, city_order: null }
  );
  assert.equal(simpNegEdge.result, "expr");
  assert.equal(simpNegEdge.expression, "!(city_order.rome next city_order.florence)");

  // 2. Held-Karp exact [min, max] TSP path & cycle bounds on 4 cities:
  //    Symmetric pairwise distances:
  //      rome-florence: 10, florence-venice: 10, venice-milan: 10
  //      rome-venice: 50, florence-milan: 50, rome-milan: 100
  const tourExpr = [
    "10 * (city_order.rome adjacent city_order.florence)",
    "10 * (city_order.florence adjacent city_order.venice)",
    "10 * (city_order.venice adjacent city_order.milan)",
    "50 * (city_order.rome adjacent city_order.venice)",
    "50 * (city_order.florence adjacent city_order.milan)",
    "100 * (city_order.rome adjacent city_order.milan)",
  ].join(" + ");

  // Linear Hamiltonian path (3 edges):
  //   min = 10 + 10 + 10 = 30 ([rome, florence, venice, milan])
  //   max = 50 + 100 + 50 = 200 ([florence, rome, milan, venice]: F-R=10? Wait: V-R=50, R-M=100, M-F=50 => 200!)
  const linearTourBounds = evaluateValueExpression(tourExpr, makeRouteMeta(false));
  assert.equal(linearTourBounds.status, "range");
  assert.equal(linearTourBounds.min, 30);
  assert.equal(linearTourBounds.max, 200);

  // Cyclic Hamiltonian cycle (4 edges, wrapping slot 4 -> slot 1):
  //   Cycle 1 (R-F-V-M-R): 10 + 10 + 10 + 100 = 130
  //   Cycle 2 (R-F-M-V-R): 10 + 50 + 10 + 50 = 120 (minimum cycle!)
  //   Cycle 3 (R-V-F-M-R): 50 + 10 + 50 + 100 = 210 (maximum cycle!)
  const cyclicTourBounds = evaluateValueExpression(tourExpr, makeRouteMeta(true));
  assert.equal(cyclicTourBounds.status, "range");
  assert.equal(cyclicTourBounds.min, 120);
  assert.equal(cyclicTourBounds.max, 210);

  // Constrained cyclic tour: forbidding `rome adjacent milan` forces Cycle 2 (120) as the unique cost!
  const constrainedCyclicBounds = evaluateValueExpression(
    tourExpr,
    makeRouteMeta(true, ["!(city_order.rome adjacent city_order.milan)"])
  );
  assert.equal(constrainedCyclicBounds.status, "resolved");
  assert.equal(constrainedCyclicBounds.value, 120);

  // 3. N = 2 cyclic <Value> with `adjacent` evaluates to exact 100 (never double-counted to 200)
  const pairCyclicMeta = validateMdoMetadata({
    title: "Pair Cyclic",
    decisions: {
      pair: {
        label: "Pair",
        type: "permutation",
        cyclic: true,
        status: "open",
        selected: null,
        items: ["rome", "florence"],
      },
    },
  });
  const pairVal = evaluateValueExpression("100 * (pair.rome adjacent pair.florence)", pairCyclicMeta);
  assert.equal(pairVal.status, "resolved");
  assert.equal(pairVal.value, 100);

  // 4. Boolean-indicator multiplication in <Value> with cross-decision mutex constraint
  const modalTourMeta = makeRouteMeta(true, ["travel_by_air <=> !travel_by_car"]);
  const legCostExpr =
    "275 * travel_by_air * (city_order.rome adjacent city_order.florence) + 120 * travel_by_car * (city_order.rome adjacent city_order.florence)";

  // While all decisions are open: min = 0 (non-adjacent), max = 275 (air + adjacent; never 275+120=395!)
  const openLegVal = evaluateValueExpression(legCostExpr, modalTourMeta);
  assert.equal(openLegVal.status, "range");
  assert.equal(openLegVal.min, 0);
  assert.equal(openLegVal.max, 275);

  // Once travel_by_car=true is selected (implying travel_by_air=false), range tightens to 0 – 120
  const carLegVal = evaluateValueExpression(legCostExpr, modalTourMeta, { travel_by_car: true });
  assert.equal(carLegVal.status, "range");
  assert.equal(carLegVal.min, 0);
  assert.equal(carLegVal.max, 120);

  // Once cyclic wrap-around order [florence, venice, milan, rome] is also chosen, resolves to exact 120
  const resolvedLegVal = evaluateValueExpression(legCostExpr, modalTourMeta, {
    travel_by_car: true,
    city_order: ["florence", "venice", "milan", "rome"],
  });
  assert.equal(resolvedLegVal.status, "resolved");
  assert.equal(resolvedLegVal.value, 120);
});

test("When & Value evaluators — frontmatter values: named expression macros, readable formatting, cofactoring, and non-linear <Value> bounds (issue #82)", () => {
  const macroMeta = validateMdoMetadata({
    title: "Named Values Evaluator Spec",
    decisions: {
      tier: {
        label: "Tier",
        status: "open",
        selected: null,
        options: {
          basic: { label: "Basic", attributes: { cost: 40 } },
          pro: { label: "Pro", attributes: { cost: 100 } },
        },
      },
      addons: {
        label: "Add-ons",
        type: "boolean",
        status: "open",
        selected: null,
      },
      seats: {
        label: "Seats",
        type: "integer",
        status: "open",
        selected: null,
        min: 2,
        max: 4,
      },
    },
    values: {
      addon_fee: "20 * addons",
      total_cost: "tier.cost + addon_fee",
      cost_per_seat: "total_cost / seats",
      is_enterprise: "tier == pro && addons",
    },
    constraints: [
      "total_cost <= 120",
    ],
  });

  // 1. <When> modal truth and readable formatting preserve macro names
  const contingentWhen = evaluateWhenExpression("total_cost >= 100", macroMeta);
  assert.equal(contingentWhen.status, "unknown");
  assert.equal(contingentWhen.readable, "total_cost ≥ 100");
  assert.equal(contingentWhen.residualExpression, "total_cost >= 100");

  const entailedWhen = evaluateWhenExpression("total_cost <= 120", macroMeta);
  assert.equal(entailedWhen.status, "true");

  const impossibleWhen = evaluateWhenExpression("total_cost > 120", macroMeta);
  assert.equal(impossibleWhen.status, "false");

  // Boolean macro & negation formatting
  const boolWhen = evaluateWhenExpression("!is_enterprise", macroMeta);
  assert.equal(boolWhen.status, "unknown");
  assert.equal(boolWhen.readable, "not (is_enterprise)");

  // 2. Branch group exhaustiveness with named macros
  const group = analyzeWhenBranchGroup(["total_cost <= 60", "total_cost > 60"], macroMeta);
  assert.equal(group.mutuallyExclusive, true);
  assert.equal(group.exhaustive, true);
  assert.equal(group.cardinality, "exactly_one");

  // 3. Partial materialization cofactoring:
  //    (a) When macro is untouched by fixedSelections, macro name stays intact!
  const keepMacro = simplifyWhenExpression("seats >= 3 && total_cost <= 60", macroMeta, {
    seats: 4,
    tier: null,
    addons: null,
  });
  assert.equal(keepMacro.result, "expr");
  assert.equal(keepMacro.expression, "total_cost <= 60");

  //    (b) When a decision inside the macro IS fixed, cofactoring eliminates it cleanly
  const cofactorMacro = simplifyWhenExpression("total_cost <= 100", macroMeta, {
    tier: "pro",
    addons: null,
    seats: null,
  });
  assert.equal(cofactorMacro.result, "expr");
  assert.doesNotMatch(String(cofactorMacro.expression), /tier/);

  // 4. <Value> evaluation with composed linear & non-linear macros:
  //    total_cost ranges from 40 (basic + !addons) to 120 (pro + addons)
  const totalOpen = evaluateValueExpression("total_cost", macroMeta);
  assert.equal(totalOpen.status, "range");
  assert.equal(totalOpen.min, 40);
  assert.equal(totalOpen.max, 120);

  //    cost_per_seat = total_cost / seats ranges from 40/4 = 10 to 120/2 = 60
  const perSeatOpen = evaluateValueExpression("cost_per_seat", macroMeta);
  assert.equal(perSeatOpen.status, "range");
  assert.equal(perSeatOpen.min, 10);
  assert.equal(perSeatOpen.max, 60);

  //    Resolved scalar once all referenced decisions are selected
  const perSeatResolved = evaluateValueExpression(
    "cost_per_seat",
    macroMeta,
    { tier: "pro", addons: true, seats: 4 },
    { format: "$0.00" }
  );
  assert.equal(perSeatResolved.status, "resolved");
  assert.equal(perSeatResolved.value, 30);
  assert.equal(perSeatResolved.formatted, "$30.00");

  // 5. Rejects non-linear macro inside <When>
  assert.throws(
    () => evaluateWhenExpression("cost_per_seat <= 25", macroMeta),
    /Named value 'cost_per_seat' contains non-linear arithmetic/
  );
});

test("HIGH-03: simplifyWhenExpression preserves operator precedence parentheses inside linear_add, linear_sub, linear_neg, and pb", () => {
  const meta = {
    decisions: {
      a: { label: "A", status: "open", selected: null, options: { a1: { label: "A1" }, a2: { label: "A2" } } },
      b: { label: "B", status: "open", selected: null, options: { b1: { label: "B1" }, b2: { label: "B2" } } },
      c: { label: "C", status: "open", selected: null, options: { c1: { label: "C1" }, c2: { label: "C2" } } },
      d: { label: "D", status: "locked", selected: "d1", options: { d1: { label: "D1" }, d2: { label: "D2" } } },
      x: { label: "X", type: "integer", status: "open", selected: null, min: 1, max: 5 },
      y: { label: "Y", type: "integer", status: "open", selected: null, min: 1, max: 5 },
    },
    constraints: [],
  };

  // 1. Disjunction inside linear_add must stay parenthesized so `||` does not split the sum
  const simpOr = simplifyWhenExpression(
    "((a == a1 || c == c1) + (b == b1) >= 2) && (d == d1)",
    meta,
    { d: "d1" }
  );
  assert.equal(simpOr.result, "expr");
  assert.equal(simpOr.expression, "(a == a1 || c == c1) + (b == b1) >= 2");
  // At a=a1, b=b2, c=c2: (1 + 0 >= 2) must evaluate to false (not true!)
  const evalAtFalse = evaluateWhenExpression(simpOr.expression, meta, {
    a: "a1",
    b: "b2",
    c: "c2",
    d: "d1",
  });
  assert.equal(evalAtFalse.status, "false");

  // 2. Comparisons inside linear_add must stay parenthesized so re-parsing never hits chained-comparison syntax errors
  const simpCmp = simplifyWhenExpression(
    "((x <= 2) + (y <= 2) >= 1) && (d == d1)",
    meta,
    { d: "d1" }
  );
  assert.equal(simpCmp.result, "expr");
  assert.equal(simpCmp.expression, "(x <= 2) + (y <= 2) >= 1");
  assert.equal(
    evaluateWhenExpression(simpCmp.expression, meta, { x: 2, y: 5, d: "d1" }).status,
    "true"
  );
  assert.equal(
    evaluateWhenExpression(simpCmp.expression, meta, { x: 4, y: 5, d: "d1" }).status,
    "false"
  );

  // 3. Subtraction and unary negation around comparison atoms preserve parens
  const simpSub = simplifyWhenExpression(
    "((a == a1) - (b == b1 || c == c1) <= 0) && (d == d1)",
    meta,
    { d: "d1" }
  );
  assert.equal(simpSub.result, "expr");
  assert.equal(simpSub.expression, "(a == a1) - (b == b1 || c == c1) <= 0");
  assert.equal(
    evaluateWhenExpression(simpSub.expression, meta, { a: "a1", b: "b2", c: "c2", d: "d1" }).status,
    "false"
  );
});





test("HIGH-09: linear <Value> bounds honor cross-decision constraints and disabled options", () => {
  const meta = validateMdoMetadata({
    version: "0.1",
    id: "linear-joint-bounds",
    title: "Linear Joint Bounds",
    decisions: {
      a: {
        label: "A",
        type: "select",
        status: "open",
        selected: null,
        options: {
          low: { label: "Low", attributes: { cost: 10 } },
          mid: { label: "Mid", attributes: { cost: 20 } },
          high: { label: "High", attributes: { cost: 40 } },
        },
      },
      b: {
        label: "B",
        type: "select",
        status: "open",
        selected: null,
        options: {
          low: { label: "Low", attributes: { cost: 10 } },
          mid: { label: "Mid", attributes: { cost: 20 } },
          high: { label: "High", attributes: { cost: 40 } },
        },
      },
    },
    constraints: ["sum(cost) <= 60", "!(a == low && b == low)"],
  });
  const res = evaluateValueExpression("sum(cost)", meta);
  assert.equal(res.status, "range");
  assert.equal(res.min, 30, "low+low is forbidden");
  assert.equal(res.max, 60, "high+high (80) and high+mid (60 ok) => max 60");

  const explicit = evaluateValueExpression("a.cost + b.cost", meta);
  assert.equal(explicit.min, 30);
  assert.equal(explicit.max, 60);

  // With a = high fixed, b can only be low or mid (sum <= 60): b.cost in [10, 20].
  const fixed = evaluateValueExpression("b.cost", meta, { a: "high" });
  assert.equal(fixed.min, 10);
  assert.equal(fixed.max, 20);
});

test("HIGH-10: non-linear <Value> bounds exclude combinations forbidden by global constraints", () => {
  const meta = validateMdoMetadata({
    version: "0.1",
    id: "nonlinear-feasibility",
    title: "Non-linear Feasibility",
    decisions: {
      x: { label: "X", type: "integer", status: "open", min: 1, max: 10, selected: null },
      y: { label: "Y", type: "integer", status: "open", min: 1, max: 10, selected: null },
    },
    constraints: ["!(x == 10 && y == 10)"],
  });
  const prod = evaluateValueExpression("x * y", meta);
  assert.equal(prod.status, "range");
  assert.equal(prod.min, 1);
  assert.equal(prod.max, 90, "x = y = 10 is infeasible, so max(x * y) = 10 * 9 = 90");

  const sq = evaluateValueExpression("x * x", meta, { y: 10 });
  assert.equal(sq.max, 81, "with y = 10, x cannot be 10");

  const divMeta = validateMdoMetadata({
    version: "0.1",
    id: "nonlinear-div-feasibility",
    title: "Non-linear Division Feasibility",
    decisions: {
      d: { label: "D", type: "integer", status: "open", min: -20, max: 20, selected: null },
      n: { label: "N", type: "integer", status: "open", min: 1, max: 2, selected: null },
    },
    constraints: ["d != 0", "d >= 2 || d <= -2", "!(n == 2 && d == 2)"],
  });
  const quot = evaluateValueExpression("(100 * n) / d", divMeta);
  assert.equal(quot.status, "range");
  // n == 2 && d == 2 (=100) is forbidden; best is n=2,d=3 (66.67) vs n=1,d=2 (50).
  assert.ok(Math.abs(quot.max - 200 / 3) < 1e-6, `expected max 66.67, got ${quot.max}`);
  assert.equal(quot.min, -100, "n = 2, d = -2 remains feasible");
});
