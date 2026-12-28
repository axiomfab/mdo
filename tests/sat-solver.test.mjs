import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { parseMdoDocument } from "../src/frontmatter.mjs";
import {
  tokenizeConstraintExpr,
  parseConstraintExpr,
  parseLinearExpr,
  parseValueExpr,
  collectConstraintDecisionIds,
  astToCnfClauses,
  compileAstConstraints,
  compileMdoClauses,
  solveSatAssignment,
  resolveMdoSatState,
  evaluateOptionCandidate,
  explicitSelectionsFromResolved,
  canLockDecision,
  formatConstraintExpr,
  getNumericDomainInfo,
  checkStrictPhiViability,
  computeDesignSpaceCrossProduct,
  countSatSolutions,
  sampleSatAssignments,
} from "../src/sat-solver.mjs";

function makeBaseMetadata() {
  return {
    version: "0.1",
    id: "test-doc",
    title: "Test Document",
    decisions: {
      lang: {
        label: "Language",
        status: "open",
        selected: "cpp",
        options: {
          cpp: {
            label: "C++20",
            pros: ["Fast"],
            cons: ["Slow build"],
          },
          python: {
            label: "Python 3.12",
            pros: ["Fast iteration"],
            cons: ["GIL"],
          },
        }
      },
      state_store: {
        label: "Local Store",
        status: "open",
        selected: "rocksdb",
        options: {
          rocksdb: {
            label: "RocksDB LSM",
            pros: ["High write throughput"],
            cons: ["Tuning"],
          },
          sqlite: {
            label: "SQLite 3",
            pros: ["Simple"],
            cons: ["Single writer"],
          },
          duckdb: {
            label: "DuckDB",
            pros: ["OLAP"],
            cons: ["RAM"],
          },
        }
      },
      packaging: {
        label: "Packaging",
        status: "open",
        selected: null,
        options: {
          oci: {
            label: "OCI Container",
            pros: ["Portable"],
            cons: ["Daemon"],
          },
          deb: {
            label: "Debian Package",
            pros: ["Native"],
            cons: ["Ubuntu only"],
          },
        }
      }
    },
    constraints: [
      "lang == cpp => state_store == rocksdb"
    ]
  };
}

test("tokenizeConstraintExpr tokenizes boolean operators and identifiers", () => {
  const tokens = tokenizeConstraintExpr("(lang == cpp && !(state_store != rocksdb)) => packaging == oci");
  assert.equal(tokens[0].type, "LPAREN");
  assert.equal(tokens[1].value, "lang");
  assert.equal(tokens[2].type, "EQ");
  assert.equal(tokens[4].type, "AND");
  assert.equal(tokens[5].type, "NOT");
  assert.equal(tokens[8].type, "NEQ");
  assert.equal(tokens[12].type, "IMPLIES");
});

test("tokenizeConstraintExpr fails fast on invalid inputs and characters", () => {
  assert.throws(() => tokenizeConstraintExpr(""), /TypeError|non-empty string/);
  assert.throws(() => tokenizeConstraintExpr("lang == cpp @ oci"), /Unexpected character '@'/);
});

test("parseConstraintExpr parses complex boolean ASTs", () => {
  const meta = makeBaseMetadata();
  const ast = parseConstraintExpr(
    "(lang == cpp => state_store == rocksdb) <=> !(lang == python && packaging != deb)",
    meta.decisions
  );
  assert.equal(ast.type, "iff");
});

test("parseConstraintExpr fails fast on unknown references and syntax errors", () => {
  const meta = makeBaseMetadata();
  assert.throws(() => parseConstraintExpr("missing == cpp", meta.decisions), /unknown decision 'missing'/);
  assert.throws(() => parseConstraintExpr("(lang == cpp", meta.decisions), /Missing closing '\)'/);
  assert.throws(() => parseConstraintExpr("lang == cpp packaging", meta.decisions), /Unexpected trailing token/);
});

test("compileMdoClauses builds CNF clauses and fails fast on bad input", () => {
  const meta = makeBaseMetadata();
  meta.constraints = ["lang == cpp => packaging == oci"];
  const compiled = compileMdoClauses(meta);
  assert.deepEqual(compiled.domainClauses, []);
  assert.ok(compiled.constraintRules.length > 0);

  assert.throws(() => compileMdoClauses(null), /CRITICAL/);
  const badMeta = makeBaseMetadata();
  badMeta.constraints = ["lang == unknown_opt"];
  assert.throws(() => compileMdoClauses(badMeta), /unknown option 'unknown_opt'/);
});

test("solveSatAssignment finds valid completions and returns { satisfiable: false } for UNSAT", () => {
  const meta = makeBaseMetadata();
  meta.constraints = ["lang == cpp => packaging == oci"];
  const compiled = compileMdoClauses(meta);
  const allClauses = [
    ...compiled.domainClauses,
    ...compiled.constraintRules.map((r) => r.literals)
  ];

  const sat = solveSatAssignment(meta.decisions, allClauses, { lang: "cpp" });
  assert.equal(sat.satisfiable, true);
  assert.ok(sat.assignment);
  assert.equal(sat.assignment.state_store, "rocksdb");
  assert.equal(sat.assignment.packaging, "oci");

  const unsatMeta = makeBaseMetadata();
  unsatMeta.constraints = ["lang == cpp", "lang == python"];
  const unsatCompiled = compileMdoClauses(unsatMeta);
  const unsatClauses = [
    ...unsatCompiled.domainClauses,
    ...unsatCompiled.constraintRules.map((r) => r.literals)
  ];
  const unsat = solveSatAssignment(unsatMeta.decisions, unsatClauses, {});
  assert.equal(unsat.satisfiable, false);
  assert.equal(unsat.assignment, null);

  // @ts-expect-error testing runtime check
  assert.throws(() => solveSatAssignment(null, allClauses, {}), TypeError);
});

test("resolveMdoSatState highlights both open conflicting sides symmetrically and respects locked anchors", () => {
  const meta = makeBaseMetadata();
  meta.decisions.state_store.selected = "sqlite";

  // Both lang and state_store are open -> symmetric conflict highlighting
  const bothOpen = resolveMdoSatState(meta);
  assert.equal(bothOpen.isSatisfiable, false);
  assert.ok(bothOpen.conflicts.length > 0);
  assert.ok(bothOpen.decisionConflicts.lang.length > 0);
  assert.ok(bothOpen.decisionConflicts.state_store.length > 0);

  // Lock lang -> lang is anchored, only state_store is flagged
  meta.decisions.lang.status = "locked";
  const langLocked = resolveMdoSatState(meta);
  assert.equal(langLocked.decisionConflicts.lang.length, 0);
  assert.ok(langLocked.decisionConflicts.state_store.length > 0);
});

test("resolveMdoSatState detects 3-way boolean deadlocks and fails fast on bad overrides", () => {
  const meta = makeBaseMetadata();
  meta.decisions.lang.selected = "cpp";
  meta.decisions.state_store.selected = "sqlite";
  meta.decisions.packaging.selected = "deb";
  meta.constraints = [
    "(lang == cpp && state_store == sqlite) => packaging == oci",
    "packaging == oci => lang == python"
  ];

  const resolved = resolveMdoSatState(meta);
  assert.equal(resolved.isSatisfiable, false);
  assert.ok(resolved.conflicts.length > 0);

  assert.throws(() => resolveMdoSatState(null), /CRITICAL/);
  const badMeta = makeBaseMetadata();
  badMeta.constraints = ["nope == x"];
  assert.throws(() => resolveMdoSatState(badMeta), /unknown decision 'nope'/);
});

test("evaluateOptionCandidate warns on conflicting options and validates inputs", () => {
  const meta = makeBaseMetadata();
  const current = { lang: "cpp", state_store: "rocksdb", packaging: "oci" };

  const ok = evaluateOptionCandidate(meta, current, "state_store", "rocksdb");
  assert.equal(ok.wouldConflict, false);
  assert.equal(ok.reasons.length, 0);

  const conflict = evaluateOptionCandidate(meta, current, "state_store", "sqlite");
  assert.equal(conflict.wouldConflict, true);
  assert.ok(conflict.reasons.length > 0);

  // Unrelated decision outside a pre-existing UNSAT core should not be flagged
  const preBroken = { lang: "cpp", state_store: "sqlite", packaging: "oci" };
  const unrelatedOk = evaluateOptionCandidate(meta, preBroken, "packaging", "oci");
  assert.equal(unrelatedOk.wouldConflict, false);
  assert.equal(unrelatedOk.reasons.length, 0);

  assert.throws(() => evaluateOptionCandidate(null, current, "lang", "cpp"), /CRITICAL/);
  const badMeta = makeBaseMetadata();
  badMeta.constraints = ["lang == unknown_opt"];
  assert.throws(() => evaluateOptionCandidate(badMeta, current, "lang", "cpp"), /unknown option 'unknown_opt'/);
});

test("canLockDecision blocks locking when locked choices + candidate have no valid SAT solution", () => {
  const meta = makeBaseMetadata();
  meta.decisions.lang.status = "locked";
  meta.decisions.lang.selected = "cpp";
  meta.decisions.state_store.selected = "sqlite";

  // Cannot lock sqlite while lang is locked to cpp (UNSAT)
  const blocked = canLockDecision(meta, "state_store", "sqlite");
  assert.equal(blocked.canLock, false);
  assert.match(blocked.reason, /Cannot lock/);

  // Can lock rocksdb while lang is locked to cpp (SAT)
  const allowed = canLockDecision(meta, "state_store", "rocksdb");
  assert.equal(allowed.canLock, true);
  assert.equal(allowed.reason, null);

  // If lang is open (not locked), locking sqlite IS allowed because lang can change to python
  meta.decisions.lang.status = "open";
  const openOther = canLockDecision(meta, "state_store", "sqlite");
  assert.equal(openOther.canLock, true);

  // Failure paths: unknown decision or unknown option
  assert.throws(() => canLockDecision(meta, "unknown_dec", "sqlite"), /Unknown decision/);
  assert.throws(() => canLockDecision(meta, "state_store", "unknown_opt"), /Unknown option/);
});

test("formatConstraintExpr renders human-readable labels and fails fast on invalid inputs", () => {
  const meta = makeBaseMetadata();
  assert.equal(
    formatConstraintExpr("lang == cpp => state_store == rocksdb", meta.decisions),
    "Language = C++20 implies Local Store = RocksDB LSM"
  );
  assert.equal(
    formatConstraintExpr("(lang == python || lang == cpp) => packaging != deb", meta.decisions),
    "(Language = Python 3.12 or Language = C++20) implies Packaging ≠ Debian Package"
  );
  assert.equal(
    formatConstraintExpr("lang == cpp <=> state_store == rocksdb", meta.decisions),
    "Language = C++20 if and only if Local Store = RocksDB LSM"
  );

  // Failure paths
  assert.throws(() => formatConstraintExpr("", meta.decisions), /non-empty string/);
  // @ts-expect-error testing runtime check
  assert.throws(() => formatConstraintExpr("lang == cpp", null), /decisions must be a plain object/);
});

test("tokenizeConstraintExpr & parseConstraintExpr support Pseudo-Boolean weighted linear syntax and reject invalid PB forms", () => {
  const meta = makeBaseMetadata();
  const pbTokens = tokenizeConstraintExpr("2 * (lang == cpp) + 3 * (state_store == rocksdb) - 1.5 * (packaging == deb) <= 4.5");
  assert.ok(pbTokens.some((t) => t.type === "NUMBER" && t.value === "2"));
  assert.ok(pbTokens.some((t) => t.type === "STAR"));
  assert.ok(pbTokens.some((t) => t.type === "PLUS"));
  assert.ok(pbTokens.some((t) => t.type === "MINUS"));
  assert.ok(pbTokens.some((t) => t.type === "LTE"));

  // Weighted linear AST, implicit weight, bare atom sum, and boolean-PB composition
  const ast1 = parseConstraintExpr("2 * (lang == cpp) + 3 * (state_store == rocksdb) <= 4", meta.decisions);
  assert.equal(ast1.type, "pb");
  assert.equal(ast1.operator, "<=");
  assert.deepEqual(collectConstraintDecisionIds(ast1).sort(), ["lang", "state_store"]);

  const ast2 = parseConstraintExpr("lang == cpp => (state_store == rocksdb + packaging == oci >= 1)", meta.decisions);
  assert.equal(ast2.type, "implies");

  const ast3 = parseConstraintExpr("2 * lang == cpp + 3 * state_store == rocksdb == 5", meta.decisions);
  assert.equal(ast3.type, "pb");
  assert.equal(ast3.operator, "==");

  const lin = parseLinearExpr("10 * (lang == cpp) + 25 * (lang == python) - 2 * (packaging == deb) + 5", meta.decisions);
  assert.equal(lin.linear.constant, 5);
  assert.equal(lin.linear.terms.length, 3);

  // Formatting PB constraints
  assert.equal(
    formatConstraintExpr("2 * (lang == cpp) + (state_store == rocksdb) <= 3", meta.decisions),
    "2 × (Language = C++20) + Local Store = RocksDB LSM ≤ 3"
  );

  // Failure paths
  assert.throws(() => tokenizeConstraintExpr("12. * (lang == cpp)"), /Invalid number literal/);
  assert.throws(() => tokenizeConstraintExpr("12abc <= 1"), /Invalid number literal/);
  assert.throws(() => parseConstraintExpr("2 * (lang == cpp) + 1", meta.decisions), /must be compared/);
  assert.throws(() => parseConstraintExpr("1 <= (lang == cpp) <= 2", meta.decisions), /Chained comparisons/);
  // Boolean-indicator multiplication folds b1 * b2 over {0, 1} into 1 * (b1 && b2) (issue #81)
  const boolProdAst = parseConstraintExpr("(lang == cpp) * (state_store == rocksdb) <= 1", meta.decisions);
  assert.equal(boolProdAst.type, "pb");
  // Bare Boolean-indicator product without comparison is rejected as an uncompared linear expression
  assert.throws(() => parseConstraintExpr("(lang == cpp) * (state_store == rocksdb)", meta.decisions), /must be compared/);
  assert.throws(() => parseConstraintExpr("(lang == cpp) == (state_store == rocksdb)", meta.decisions), /use '<=>' for equivalence/);
  assert.throws(() => parseLinearExpr("2 * (lang == cpp) <= 3", meta.decisions), /must be a weighted linear sum/);

  // Division by constant in linear expressions & constraints; non-linear division in parseValueExpr vs parseConstraintExpr
  const divConst = parseLinearExpr("(10 * (lang == cpp) + 4) / 2", meta.decisions);
  assert.equal(divConst.linear.constant, 2);
  assert.equal(divConst.linear.terms[0].coeff, 5);

  const astDivConstConstraint = parseConstraintExpr("10 * (lang == cpp) / 2 <= 5", meta.decisions);
  assert.equal(astDivConstConstraint.type, "pb");

  const numericMeta = {
    ...meta,
    decisions: {
      ...meta.decisions,
      people: { label: "People", type: "integer", min: 1, max: 6, selected: null },
    },
  };
  const valDiv = parseValueExpr("(10 * (lang == cpp) + 6) / people", numericMeta.decisions);
  assert.equal(valDiv.linear, null);
  assert.equal(valDiv.ast.type, "linear_div");
  assert.deepEqual(collectConstraintDecisionIds(valDiv.ast), ["lang", "people"]);

  const valMul = parseValueExpr("(10 * (lang == cpp) + 6) * people / 4", numericMeta.decisions);
  assert.equal(valMul.linear, null);
  assert.equal(valMul.ast.type, "linear_div");
  assert.deepEqual(collectConstraintDecisionIds(valMul.ast), ["lang", "people"]);

  assert.throws(() => parseConstraintExpr("people * (lang == cpp) <= 5", numericMeta.decisions), /Non-linear multiplication/);
  assert.throws(() => parseLinearExpr("people * (lang == cpp)", numericMeta.decisions), /Non-linear multiplication/);
  assert.throws(() => parseConstraintExpr("10 / people <= 5", numericMeta.decisions), /Non-linear division/);
  assert.throws(() => parseValueExpr("10 / 0", numericMeta.decisions), /Division by zero/);
  assert.throws(() => parseValueExpr("10 / (2 - 2)", numericMeta.decisions), /Division by zero/);
});

test("PB solver handles domain-aware PB propagation, reified PB disjunctions, compound terms, and decimal weights", () => {
  const meta = makeBaseMetadata();
  meta.decisions.lang.selected = null;
  meta.decisions.state_store.selected = null;
  meta.decisions.packaging.selected = null;

  // Decimal exactness: 0.1 + 0.2 <= 0.3 is SAT when both selected; < 0.3 forces at least one false
  const astDecLe = parseConstraintExpr("0.1 * (lang == cpp) + 0.2 * (packaging == oci) <= 0.3", meta.decisions);
  const satDec = solveSatAssignment(
    meta.decisions,
    [...compileMdoClauses(meta).domainClauses, compileAstConstraints(astDecLe)],
    { lang: "cpp", packaging: "oci" }
  );
  assert.equal(satDec.satisfiable, true);

  const astDecLt = parseConstraintExpr("0.1 * (lang == cpp) + 0.2 * (packaging == oci) < 0.3", meta.decisions);
  const unsatDec = solveSatAssignment(
    meta.decisions,
    [...compileMdoClauses(meta).domainClauses, compileAstConstraints(astDecLt)],
    { lang: "cpp", packaging: "oci" }
  );
  assert.equal(unsatDec.satisfiable, false);

  // Reified PB inside implication + compound conjunction term inside PB
  const hybridMeta = makeBaseMetadata();
  hybridMeta.decisions.lang.selected = null;
  hybridMeta.decisions.state_store.selected = null;
  hybridMeta.decisions.packaging.selected = null;
  hybridMeta.constraints = [
    "lang == cpp => (2 * (state_store == rocksdb) + 2 * (packaging == oci) >= 4)",
    "3 * (lang == cpp && packaging == oci) + 2 * (state_store == sqlite) <= 3",
  ];
  const compiled = compileMdoClauses(hybridMeta);
  const allConstraints = [
    ...compiled.domainClauses,
    ...compiled.constraintRules.map((r) => r.literals),
    ...compiled.pbRules,
  ];
  // With lang == cpp, first constraint forces rocksdb + oci, second gives 3*1 + 2*0 <= 3 (SAT)
  const satCpp = solveSatAssignment(hybridMeta.decisions, allConstraints, { lang: "cpp" });
  assert.equal(satCpp.satisfiable, true);
  assert.equal(satCpp.assignment?.state_store, "rocksdb");
  assert.equal(satCpp.assignment?.packaging, "oci");

  // With lang == cpp && state_store == sqlite: violates first constraint -> UNSAT
  const unsatCppSqlite = solveSatAssignment(hybridMeta.decisions, allConstraints, { lang: "cpp", state_store: "sqlite" });
  assert.equal(unsatCppSqlite.satisfiable, false);
});

test("resolveMdoSatState, evaluateOptionCandidate, and canLockDecision enforce PB constraints", () => {
  const meta = makeBaseMetadata();
  meta.decisions.lang.selected = "cpp";
  meta.decisions.state_store.selected = null;
  meta.decisions.packaging.selected = null;
  meta.constraints = [
    "2 * (lang == cpp) + 3 * (packaging == deb) <= 3",
    "5 * (lang == cpp) + 4 * (state_store == rocksdb) + 2 * (state_store == sqlite) + 2 * (state_store == duckdb) <= 9",
  ];

  // 2*(lang==cpp) + 3*(packaging==deb) <= 3 with lang=cpp eliminates packaging=deb -> propagates packaging=oci!
  const resolved = resolveMdoSatState(meta);
  assert.equal(resolved.effectiveSelections.packaging, "oci");
  assert.equal(resolved.isSatisfiable, true);
  assert.equal(resolved.conflicts.length, 0);

  // Candidate check warns when picking packaging=deb under lang=cpp
  const candWarn = evaluateOptionCandidate(meta, resolved.effectiveSelections, "packaging", "deb");
  assert.equal(candWarn.wouldConflict, true);
  assert.ok(candWarn.reasons.length > 0);

  // Lock guard blocks locking packaging=deb when lang=cpp is locked
  meta.decisions.lang.status = "locked";
  const blockedLock = canLockDecision(meta, "packaging", "deb");
  assert.equal(blockedLock.canLock, false);
  assert.match(blockedLock.reason, /Cannot lock/);

  const allowedLock = canLockDecision(meta, "packaging", "oci");
  assert.equal(allowedLock.canLock, true);

  // Symmetric PB conflict highlighting when both open and lock anchor when one locked
  meta.decisions.lang.status = "open";
  meta.decisions.packaging.selected = "deb";
  const conflictOpen = resolveMdoSatState(meta);
  assert.equal(conflictOpen.isSatisfiable, false);
  assert.ok(conflictOpen.decisionConflicts.lang.length > 0);
  assert.ok(conflictOpen.decisionConflicts.packaging.length > 0);

  meta.decisions.lang.status = "locked";
  const conflictLocked = resolveMdoSatState(meta);
  assert.equal(conflictLocked.decisionConflicts.lang.length, 0);
  assert.ok(conflictLocked.decisionConflicts.packaging.length > 0);
});

test("decision.attr and sum(attr) — PB constraints, human-readable formatting, and strict error validation", () => {
  const meta = makeBaseMetadata();
  meta.decisions.lang.selected = null;
  meta.decisions.state_store.selected = null;
  meta.decisions.packaging.selected = null;

  meta.decisions.lang.options.cpp.attributes = { cost: 120, weight: 0.5, tier: "native" };
  meta.decisions.lang.options.python.attributes = { cost: 40, weight: 1.5, tier: "script" };
  meta.decisions.lang.options.java = {
    label: "Java 21",
    pros: ["Loom"],
    cons: ["Heap"],
    attributes: { cost: 80, weight: 1.0, tier: "jvm" },
  };

  meta.decisions.state_store.options.rocksdb.attributes = { cost: 50 };
  meta.decisions.state_store.options.sqlite.attributes = { cost: 10 };
  meta.decisions.state_store.options.duckdb.attributes = { cost: 25 };

  // `packaging` omits `cost` completely — `sum(cost)` skips decisions without `cost`
  meta.constraints = [
    "lang == cpp => state_store == rocksdb",
    "sum(cost) <= 100",
    "2 * lang.weight <= 3",
  ];

  assert.equal(
    formatConstraintExpr("lang.cost + state_store.cost <= 100", meta.decisions),
    "Language.cost + Local Store.cost ≤ 100"
  );
  assert.equal(
    formatConstraintExpr("2 * sum(cost) - lang.cost <= 150", meta.decisions),
    "2 × sum(cost) - Language.cost ≤ 150"
  );

  // Under sum(cost) <= 100, lang=cpp (120 + min(10) = 130 > 100) is unsatisfiable
  const satState = resolveMdoSatState(meta);
  assert.equal(satState.isSatisfiable, true);
  assert.ok(satState.validCompletion);
  assert.equal(evaluateOptionCandidate(meta, {}, "lang", "cpp").wouldConflict, true);
  assert.equal(evaluateOptionCandidate(meta, {}, "lang", "python").wouldConflict, false);

  // Strict failure paths
  assert.throws(
    () => parseConstraintExpr("packaging.cost <= 10", meta.decisions),
    /missing on option 'packaging\.oci'/
  );
  assert.throws(
    () => parseConstraintExpr("lang.tier <= 10", meta.decisions),
    /requires numeric attribute 'lang\.tier'/
  );
  assert.throws(
    () => parseConstraintExpr("sum(tier) <= 10", meta.decisions),
    /requires numeric attribute 'lang\.tier'/
  );
  assert.throws(
    () => parseConstraintExpr("sum(nonexistent) <= 10", meta.decisions),
    /no decision defines attribute 'nonexistent'/
  );
  assert.throws(
    () => parseConstraintExpr("lang.cost", meta.decisions),
    /must be compared/
  );
  assert.throws(
    () => parseConstraintExpr("lang. <= 10", meta.decisions),
    /Expected attribute identifier/
  );
  assert.throws(
    () => parseConstraintExpr("lang.cost.sub <= 10", meta.decisions),
    /Unexpected chained '\.'/
  );
  assert.throws(
    () => parseConstraintExpr("sum() <= 10", meta.decisions),
    /Expected attribute identifier inside 'sum\(\.\.\.\)'/
  );
  assert.throws(
    () => parseConstraintExpr("sum(cost <= 10", meta.decisions),
    /Expected closing '\)'/
  );

  // Partial attribute definition on one option of a decision fails both `decision.attr` and `sum(attr)`
  delete meta.decisions.state_store.options.duckdb.attributes;
  assert.throws(
    () => parseConstraintExpr("sum(cost) <= 100", meta.decisions),
    /missing on option 'state_store\.duckdb'/
  );
});

test("parseConstraintExpr & resolveMdoSatState support bare boolean decisions, negation, == true/false, and PB weights", () => {
  const meta = {
    title: "Boolean SAT/PB Spec",
    version: "1.0.0",
    decisions: {
      has_wifi: {
        label: "Wi-Fi",
        type: "boolean",
        status: "open",
        selected: "true",
        options: {
          true: { label: "True", summary: "", details: [], pros: [], cons: [], attributes: { cost: 4 } },
          false: { label: "False", summary: "", details: [], pros: [], cons: [], attributes: { cost: 0 } },
        },
      },
      low_power: {
        label: "Low Power",
        type: "boolean",
        status: "open",
        selected: null,
        options: {
          true: { label: "True", summary: "", details: [], pros: [], cons: [], attributes: { cost: 1 } },
          false: { label: "False", summary: "", details: [], pros: [], cons: [], attributes: { cost: 0 } },
        },
      },
      ota: {
        label: "OTA",
        type: "boolean",
        status: "open",
        selected: null,
        options: {
          true: { label: "True", summary: "", details: [], pros: [], cons: [], attributes: { cost: 2 } },
          false: { label: "False", summary: "", details: [], pros: [], cons: [], attributes: { cost: 0 } },
        },
      },
    },
    constraints: [
      "has_wifi => !low_power",
      "ota == true => has_wifi",
      "4 * has_wifi + 2 * ota <= 5",
    ],
  };

  const bareAst = parseConstraintExpr("has_wifi && !low_power", meta.decisions);
  assert.equal(bareAst.type, "and");

  const resolved = resolveMdoSatState(meta);
  assert.equal(resolved.isSatisfiable, true);
  assert.equal(resolved.impliedSelections.low_power, "false");
  assert.equal(resolved.impliedSelections.ota, "false");
});

test("numeric PB/SAT encoding — one-hot for |D| <= 32 and binary + [min, max] interval bounds for |D| > 32", () => {
  // 1. Small discrete set (|D| = 10 <= 32) uses one-hot encoding and exact per-value pruning
  const smallMeta = {
    title: "Small One-Hot Numeric Spec",
    version: "1.0.0",
    decisions: {
      replicas: {
        label: "Replicas",
        type: "integer",
        min: 1,
        max: 10,
        step: 1,
        status: "open",
        selected: null,
        attributes: { cost: 2.5 },
      },
      tier: {
        label: "Tier",
        status: "open",
        selected: "ha",
        options: {
          single: { label: "Single", attributes: { cost: 2 } },
          ha: { label: "HA", attributes: { cost: 5 } },
        },
      },
    },
    constraints: [
      "tier == ha => replicas >= 3",
      "tier == single => replicas == 1",
      "replicas != 4",
      "sum(cost) <= 20",
    ],
  };

  const smallDom = getNumericDomainInfo(smallMeta.decisions.replicas);
  assert.equal(smallDom.encoding, "one_hot");
  assert.equal(smallDom.count, 10);

  // Under tier=ha (cost=5): sum(cost) <= 20 => 2.5 * replicas <= 15 => replicas <= 6, >= 3, != 4 -> {3, 5, 6}
  const smallResolved = resolveMdoSatState(smallMeta);
  assert.equal(smallResolved.isSatisfiable, true);
  assert.deepEqual(smallResolved.numericBounds.replicas, {
    min: 3,
    max: 6,
    viableValues: [3, 5, 6],
  });
  assert.equal(evaluateOptionCandidate(smallMeta, smallResolved.effectiveSelections, "replicas", 4).wouldConflict, true);
  assert.equal(evaluateOptionCandidate(smallMeta, smallResolved.effectiveSelections, "replicas", 5).wouldConflict, false);
  assert.equal(canLockDecision(smallMeta, "replicas", 6).canLock, true);
  assert.equal(canLockDecision(smallMeta, "replicas", 8).canLock, false);

  // Under tier=single: replicas is implied 1
  const impliedSingle = resolveMdoSatState(smallMeta, { tier: "single" });
  assert.equal(impliedSingle.effectiveSelections.replicas, 1);
  assert.equal(impliedSingle.impliedSelections.replicas, 1);
  assert.equal(impliedSingle.numericBounds.replicas.min, 1);
  assert.equal(impliedSingle.numericBounds.replicas.max, 1);

  // 2. Large contiguous range (|D| = 201 > 32) uses ceil(log2 201) = 8 binary bit variables + interval bounds
  const largeMeta = {
    title: "Large Binary Numeric Spec",
    version: "1.0.0",
    decisions: {
      workers: {
        label: "Worker Pool",
        type: "integer",
        min: 0,
        max: 200,
        step: 1,
        status: "open",
        selected: null,
      },
      queue_shards: {
        label: "Queue Shards",
        type: "integer",
        min: 1,
        max: 100,
        step: 1,
        status: "open",
        selected: null,
      },
      mode: {
        label: "Run Mode",
        status: "open",
        selected: "burst",
        options: {
          idle: { label: "Idle" },
          burst: { label: "Burst" },
        },
      },
    },
    constraints: [
      "mode == idle => workers == 0",
      "mode == burst => workers >= 12",
      "workers * 2.5 <= 115",
      "queue_shards <= workers",
      "2 * queue_shards + workers <= 80",
    ],
  };

  const workersDom = getNumericDomainInfo(largeMeta.decisions.workers);
  assert.equal(workersDom.encoding, "binary");
  assert.equal(workersDom.count, 201);
  assert.equal(workersDom.bitCount, 8); // ceil(log2 201) = 8

  const compiledIneq = compileAstConstraints(
    parseConstraintExpr("workers * 2.5 <= 115", largeMeta.decisions),
    "__test",
    largeMeta.decisions
  );
  assert.equal(compiledIneq.auxVars.length, 8);

  // Under mode=burst: workers >= 12, workers * 2.5 <= 115 => workers <= 46, and 2 * 1 + workers <= 80 => workers <= 46
  // queue_shards >= 1, and max queue_shards occurs when 2 * q + w <= 80 & q <= w => 3 * q <= 80 => q <= 26!
  const largeResolved = resolveMdoSatState(largeMeta);
  assert.equal(largeResolved.isSatisfiable, true);
  assert.deepEqual(largeResolved.numericBounds.workers, { min: 12, max: 46 });
  assert.deepEqual(largeResolved.numericBounds.queue_shards, { min: 1, max: 26 });
  assert.equal(typeof largeResolved.validCompletion?.workers, "number");
  assert.equal(typeof largeResolved.validCompletion?.queue_shards, "number");

  // Under mode=idle: workers == 0 => queue_shards <= 0, but queue_shards >= 1 => UNSAT conflict!
  const idleConflict = resolveMdoSatState(largeMeta, { mode: "idle" });
  assert.equal(idleConflict.isSatisfiable, false);
  assert.ok(idleConflict.conflicts.length >= 1);

  // Instant interval-bounds conflict detection on x <= 20 && x >= 21 over [0, 10000]
  const bigUnsat = {
    decisions: {
      port: { label: "Port", type: "integer", min: 0, max: 10000, step: 1, status: "open", selected: null },
    },
    constraints: ["port <= 20", "port >= 21"],
  };
  const bigClauses = compileMdoClauses(bigUnsat);
  const satRes = solveSatAssignment(
    bigUnsat.decisions,
    [...bigClauses.domainClauses, ...bigClauses.pbRules],
    {}
  );
  assert.equal(satRes.satisfiable, false);
});

test("evaluateOptionCandidate frees previously implied decisions when testing alternatives (issue #48)", () => {
  const source = fs.readFileSync(new URL("../examples/pcb-sensor-node.mdo", import.meta.url), "utf8");
  const meta = parseMdoDocument(source).metadata;
  meta.decisions.ram.selected = "fram_2mb";
  meta.decisions.sensors.selected = "env_imu";
  meta.decisions.mcu.selected = "esp32s3";
  meta.decisions.battery.selected = null;

  // mcu == esp32s3 => battery != cr2032 (+ budget) implies battery = lipo_1000
  const resolved = resolveMdoSatState(meta);
  assert.equal(resolved.isSatisfiable, true);
  assert.equal(resolved.impliedSelections.battery, "lipo_1000");

  const explicit = explicitSelectionsFromResolved(resolved);
  assert.deepEqual(explicit, { mcu: "esp32s3", ram: "fram_2mb", sensors: "env_imu", battery: null });

  // Holding the implied battery fixed would wrongly exceed sum(cost_usd) <= 20 for stm32u5 / nrf52840
  assert.equal(evaluateOptionCandidate(meta, resolved.effectiveSelections, "mcu", "stm32u5").wouldConflict, true);

  // Only explicit selections are held fixed: battery re-implies to cr2032 and both alternatives are feasible
  for (const opt of ["stm32u5", "nrf52840", "esp32s3"]) {
    const check = evaluateOptionCandidate(meta, explicit, "mcu", opt);
    assert.equal(check.wouldConflict, false, `mcu=${opt} should be feasible: ${check.reasons.join("; ")}`);
  }
  const switched = resolveMdoSatState(meta, { mcu: "stm32u5" });
  assert.equal(switched.isSatisfiable, true);
  assert.equal(switched.effectiveSelections.battery, "cr2032");

  assert.throws(() => explicitSelectionsFromResolved(null), /CRITICAL/);
});

test("permutation SAT & PB constraints — .pos, pos(), before, after, item attributes, sum(attr), bounds, candidate check, and lock guard", () => {
  const meta = {
    decisions: {
      mode: {
        label: "Security Profile",
        status: "open",
        selected: "strict",
        options: {
          strict: { label: "Strict", attributes: { cost: 10 } },
          relaxed: { label: "Relaxed", attributes: { cost: 2 } },
        },
      },
      pipeline: {
        label: "Request Pipeline",
        type: "permutation",
        status: "open",
        selected: null,
        confidence: [
          // Top preset puts cors at #1, which violates strict-mode tls.pos == 1 -> solver should pick 2nd preset!
          { order: ["cors", "tls", "auth", "handler"], weight: 60 },
          { order: ["tls", "cors", "auth", "handler"], weight: 40 },
        ],
        items: {
          tls: { label: "TLS", attributes: { risk: 1, cost: 3 } },
          cors: { label: "CORS", attributes: { risk: 2, cost: 1 } },
          auth: { label: "Auth", attributes: { risk: 5, cost: 4 } },
          handler: { label: "Handler", attributes: { risk: 2, cost: 2 } },
        },
      },
    },
    constraints: [
      "mode == strict => pipeline.tls.pos == 1",
      "pipeline.cors before pipeline.auth",
      "pipeline.handler after pipeline.auth",
      "pos(pipeline.auth) == pipeline.cors.pos + 1",
      "pipeline.auth.risk * pipeline.auth.pos <= 15",
      "sum(cost) <= 25",
    ],
  };

  //Readable formatting
  assert.equal(
    formatConstraintExpr("pipeline.cors before pipeline.auth", meta.decisions),
    "Request Pipeline: CORS before Auth"
  );
  assert.equal(
    formatConstraintExpr("pipeline.tls.pos == 1", meta.decisions),
    "Request Pipeline.TLS.pos = 1"
  );

  // Under mode=strict: tls=#1, cors before auth, handler after auth => unique order [tls, cors, auth, handler]!
  // Note auth.pos == 3 => 5 * 3 = 15 <= 15, sum(cost) = 10 + (3+1+4+2) = 20 <= 25
  const resolvedStrict = resolveMdoSatState(meta);
  assert.equal(resolvedStrict.isSatisfiable, true);
  assert.deepEqual(resolvedStrict.effectiveSelections.pipeline, ["tls", "cors", "auth", "handler"]);
  assert.deepEqual(resolvedStrict.impliedSelections.pipeline, ["tls", "cors", "auth", "handler"]);
  assert.deepEqual(resolvedStrict.permutationBounds.pipeline.pinnedPositions, {
    tls: 1,
    cors: 2,
    auth: 3,
    handler: 4,
  });

  // Under mode=relaxed: tls is NOT pinned to #1; cors before auth (adjacent) & handler after auth
  // Auth can be at pos 2 (cors=1, auth=2: 5*2=10<=15) or pos 3 (cors=2, auth=3: 5*3=15<=15), NOT pos 4 (handler after auth)
  // Both confidence presets satisfy relaxed mode, so top-weight preset [cors, tls] wait: in [cors, tls, auth, handler], cors=1, auth=3 -> violates pos(auth) == cors.pos + 1!
  // Second preset [tls, cors, auth, handler] has cors=2, auth=3 -> satisfies all constraints, so suggestedOrder picks it!
  const resolvedRelaxed = resolveMdoSatState(meta, { mode: "relaxed" });
  assert.equal(resolvedRelaxed.isSatisfiable, true);
  assert.equal(resolvedRelaxed.effectiveSelections.pipeline, null);
  assert.deepEqual(resolvedRelaxed.permutationBounds.pipeline.suggestedOrder, [
    "tls",
    "cors",
    "auth",
    "handler",
  ]);
  assert.deepEqual(resolvedRelaxed.permutationBounds.pipeline.viablePositions.cors, [1, 2]);
  assert.deepEqual(resolvedRelaxed.permutationBounds.pipeline.viablePositions.auth, [2, 3]);
  assert.deepEqual(resolvedRelaxed.permutationBounds.pipeline.viablePositions.handler, [3, 4]);

  // Candidate & lock checks on permutation arrays
  const goodCand = evaluateOptionCandidate(
    meta,
    { mode: "strict", pipeline: null },
    "pipeline",
    ["tls", "cors", "auth", "handler"]
  );
  assert.equal(goodCand.wouldConflict, false);

  const badCand = evaluateOptionCandidate(
    meta,
    { mode: "strict", pipeline: null },
    "pipeline",
    ["cors", "tls", "auth", "handler"]
  );
  assert.equal(badCand.wouldConflict, true);
  assert.ok(badCand.reasons.length >= 1);

  assert.equal(
    canLockDecision(meta, "pipeline", ["tls", "cors", "auth", "handler"]).canLock,
    true
  );

  // Grammar error checks: reflexive before, cross-decision before, unknown item
  assert.throws(
    () => parseConstraintExpr("pipeline.tls before pipeline.tls", meta.decisions),
    /cannot be ordered 'before' itself/
  );
  assert.throws(
    () => parseConstraintExpr("pipeline.bogus.pos == 1", meta.decisions),
    /unknown item 'bogus'/i
  );
  assert.throws(
    () => parseConstraintExpr("pos(pipeline.bogus) == 1", meta.decisions),
    /unknown item 'bogus'/i
  );
  assert.throws(
    () => parseConstraintExpr("mode.strict before mode.relaxed", meta.decisions),
    /missing on option|requires/i
  );
});

test("permutation SAT/PB performance — N=10 idle, constrained DAG+PB, cycle UNSAT, and pigeonhole UNSAT stay well below 20ms (<100ms ceiling)", () => {
  const itemIds = Array.from({ length: 10 }, (_, idx) => `stage_${idx}`);
  const items = Object.fromEntries(
    itemIds.map((id, idx) => [
      id,
      { label: `Stage ${idx + 1}`, attributes: { weight: idx + 1 } },
    ])
  );

  // 1. Idle unreferenced N=10 permutation
  const idleMeta = {
    decisions: {
      stages: { label: "Stages", type: "permutation", status: "open", selected: null, items },
      env: {
        label: "Env",
        status: "open",
        selected: "prod",
        options: { dev: { label: "Dev" }, prod: { label: "Prod" } },
      },
    },
    constraints: ["env == prod"],
  };

  // 2. Constrained N=10 DAG + .pos + weighted PB
  const constrainedMeta = {
    decisions: {
      stages: { label: "Stages", type: "permutation", status: "open", selected: null, items },
    },
    constraints: [
      "stages.stage_0.pos == 1",
      "stages.stage_1 before stages.stage_3",
      "stages.stage_3 before stages.stage_6",
      "stages.stage_2 after stages.stage_0",
      "stages.stage_9.pos >= 8",
      "stages.stage_4.weight * stages.stage_4.pos + stages.stage_5.weight * stages.stage_5.pos <= 65",
    ],
  };

  // 3. Precedence 3-cycle UNSAT at N=10
  const cycleUnsatMeta = {
    decisions: {
      stages: { label: "Stages", type: "permutation", status: "open", selected: null, items },
    },
    constraints: [
      "stages.stage_1 before stages.stage_2",
      "stages.stage_2 before stages.stage_3",
      "stages.stage_3 before stages.stage_1",
    ],
  };

  // 4. Pigeonhole Hall-subset UNSAT (4 items forced into slots 1..3 at N=10)
  const phpUnsatMeta = {
    decisions: {
      stages: { label: "Stages", type: "permutation", status: "open", selected: null, items },
    },
    constraints: [
      "stages.stage_0.pos <= 3",
      "stages.stage_1.pos <= 3",
      "stages.stage_2.pos <= 3",
      "stages.stage_3.pos <= 3",
    ],
  };

  // Warmup JIT
  resolveMdoSatState(idleMeta);
  resolveMdoSatState(constrainedMeta);
  resolveMdoSatState(cycleUnsatMeta);
  resolveMdoSatState(phpUnsatMeta);

  const measureMedianMs = (fn, runs = 5) => {
    const samples = [];
    for (let i = 0; i < runs; i += 1) {
      const t0 = performance.now();
      fn();
      samples.push(performance.now() - t0);
    }
    samples.sort((a, b) => a - b);
    return samples[Math.floor(samples.length / 2)];
  };

  const idleMs = measureMedianMs(() => {
    const r = resolveMdoSatState(idleMeta);
    assert.equal(r.isSatisfiable, true);
  });
  const constrainedMs = measureMedianMs(() => {
    const r = resolveMdoSatState(constrainedMeta);
    assert.equal(r.isSatisfiable, true);
    assert.equal(r.permutationBounds.stages.pinnedPositions.stage_0, 1);
  });
  const cycleMs = measureMedianMs(() => {
    const r = resolveMdoSatState(cycleUnsatMeta);
    assert.equal(r.isSatisfiable, false);
  });
  const phpMs = measureMedianMs(() => {
    const r = resolveMdoSatState(phpUnsatMeta);
    assert.equal(r.isSatisfiable, false);
  });

  // Target: <20ms median (and <100ms even on heavily loaded CI runners)
  assert.ok(idleMs < 20, `Expected idle N=10 solve < 20ms, got ${idleMs.toFixed(2)}ms`);
  assert.ok(constrainedMs < 20, `Expected constrained N=10 solve < 20ms, got ${constrainedMs.toFixed(2)}ms`);
  assert.ok(cycleMs < 20, `Expected cycle UNSAT N=10 solve < 20ms, got ${cycleMs.toFixed(2)}ms`);
  assert.ok(phpMs < 20, `Expected pigeonhole UNSAT N=10 solve < 20ms, got ${phpMs.toFixed(2)}ms`);
});

test("checkStrictPhiViability — detects dead options/booleans, singleton numerics, pinned permutations, and dead/tautological <When> guards under Phi alone (issue #66)", () => {
  // 1. Dead select option under PB budget
  const deadSelectMeta = {
    decisions: {
      tier: {
        label: "Tier",
        status: "open",
        selected: null,
        options: {
          basic: { label: "Basic", attributes: { cost: 10 } },
          enterprise: { label: "Enterprise", attributes: { cost: 100 } },
        },
      },
      region: {
        label: "Region",
        status: "open",
        selected: null,
        options: {
          us: { label: "US", attributes: { cost: 10 } },
          eu: { label: "EU", attributes: { cost: 15 } },
        },
      },
    },
    constraints: ["sum(cost) <= 50"],
  };
  const deadSelectRes = checkStrictPhiViability(deadSelectMeta);
  assert.equal(deadSelectRes.ok, false);
  assert.ok(deadSelectRes.violations.some((v) => v.kind === "dead_option" && v.decisionId === "tier" && v.optionId === "enterprise"));
  assert.match(deadSelectRes.violations[0].message, /tier\.enterprise/);

  // 2. Dead boolean polarity
  const deadBoolMeta = {
    decisions: {
      tls: {
        label: "TLS",
        type: "boolean",
        status: "open",
        selected: null,
        options: { true: { label: "Enabled" }, false: { label: "Disabled" } },
      },
    },
    constraints: ["tls == true"],
  };
  const deadBoolRes = checkStrictPhiViability(deadBoolMeta);
  assert.equal(deadBoolRes.ok, false);
  assert.ok(deadBoolRes.violations.some((v) => v.kind === "dead_option" && v.decisionId === "tls" && v.optionId === "false"));

  // 3. Singleton one-hot & binary numeric domains
  const singletonNumMeta = {
    decisions: {
      replicas: { label: "Replicas", type: "integer", status: "open", selected: null, min: 1, max: 8, step: 1 },
      port: { label: "Port", type: "integer", status: "open", selected: null, min: 8000, max: 8100, step: 1 },
    },
    constraints: ["replicas >= 4", "replicas <= 4", "port == 8080"],
  };
  const singletonNumRes = checkStrictPhiViability(singletonNumMeta);
  assert.equal(singletonNumRes.ok, false);
  assert.ok(singletonNumRes.violations.some((v) => v.kind === "singleton_numeric" && v.decisionId === "replicas"));
  assert.ok(singletonNumRes.violations.some((v) => v.kind === "singleton_numeric" && v.decisionId === "port"));

  // 4. Pre-pinned permutation vs partially constrained permutation
  const pinnedPermMeta = {
    decisions: {
      pipeline: {
        label: "Pipeline",
        type: "permutation",
        status: "open",
        selected: null,
        items: { a: { label: "A" }, b: { label: "B" }, c: { label: "C" } },
      },
    },
    constraints: ["pipeline.a before pipeline.b", "pipeline.b before pipeline.c"],
  };
  const pinnedPermRes = checkStrictPhiViability(pinnedPermMeta);
  assert.equal(pinnedPermRes.ok, false);
  assert.ok(pinnedPermRes.violations.some((v) => v.kind === "pinned_permutation" && v.decisionId === "pipeline"));

  const partialPermMeta = {
    ...pinnedPermMeta,
    constraints: ["pipeline.a before pipeline.b"],
  };
  assert.equal(checkStrictPhiViability(partialPermMeta).ok, true);

  // 5. Dead & tautological <When> guards under Phi alone
  const whenMeta = {
    decisions: {
      mode: {
        label: "Mode",
        status: "locked",
        selected: "fast",
        options: { fast: { label: "Fast" }, safe: { label: "Safe" } },
      },
      cache: {
        label: "Cache",
        status: "open",
        selected: null,
        options: { redis: { label: "Redis" }, lru: { label: "LRU" } },
      },
    },
    constraints: ["mode == fast <=> cache == redis"],
  };
  // Valid contingent guards pass even though `mode` is locked to `fast`!
  assert.equal(
    checkStrictPhiViability(whenMeta, [
      { expression: "mode == fast", line: 10 },
      { expression: "mode == safe", line: 12 },
      { expression: "cache == lru", line: 14 },
    ]).ok,
    true
  );
  // Dead guard: mode == fast && cache == lru is UNSAT under Phi
  const deadWhenRes = checkStrictPhiViability(whenMeta, [{ expression: "mode == fast && cache == lru", line: 20 }]);
  assert.equal(deadWhenRes.ok, false);
  assert.equal(deadWhenRes.violations[0].kind, "dead_when");
  assert.match(deadWhenRes.violations[0].message, /line 20/);

  // Tautological guard: mode == fast || cache == lru is always true under Phi
  const tautWhenRes = checkStrictPhiViability(whenMeta, [{ expression: "mode == fast || cache == lru", line: 25 }]);
  assert.equal(tautWhenRes.ok, false);
  assert.equal(tautWhenRes.violations[0].kind, "tautological_when");
  assert.match(tautWhenRes.violations[0].message, /line 25/);

  // Failure paths
  assert.throws(() => checkStrictPhiViability(/** @type {any} */ (null)), TypeError);
  assert.throws(() => checkStrictPhiViability(whenMeta, /** @type {any} */ ("bad")), TypeError);
});

test("computeDesignSpaceCrossProduct, countSatSolutions, and sampleSatAssignments — exact counting, capping, and deterministic diverse sampling (issue #66)", () => {
  const mixedMeta = {
    decisions: {
      auth: {
        label: "Auth",
        status: "locked",
        selected: "jwt",
        options: { jwt: { label: "JWT" }, mtls: { label: "mTLS" } },
      },
      tls: {
        label: "TLS",
        type: "boolean",
        status: "open",
        selected: null,
        options: { true: { label: "On" }, false: { label: "Off" } },
      },
      replicas: {
        label: "Replicas",
        type: "integer",
        status: "open",
        selected: null,
        min: 1,
        max: 4,
        step: 1,
      },
      stages: {
        label: "Stages",
        type: "permutation",
        status: "open",
        selected: null,
        items: { a: { label: "A" }, b: { label: "B" }, c: { label: "C" } },
      },
    },
    constraints: [
      // Reified/disjunctive constraint to also verify aux variables don't double-count
      "(auth == mtls) => (tls == true && replicas >= 2)",
      "stages.a before stages.c",
    ],
  };

  // Cross-product: 2 * 2 * 4 * 3! = 96
  const cp = computeDesignSpaceCrossProduct(mixedMeta.decisions);
  assert.equal(cp.crossProductSize, 96);
  assert.equal(cp.crossProductSizeExact, "96");
  assert.equal(cp.isSafeInteger, true);
  assert.deepEqual(cp.decisionDomainSizes, { auth: 2, tls: 2, replicas: 4, stages: 6 });

  // Exact feasible count under Phi alone:
  // stages with a before c: 3 valid orderings out of 6
  // auth=jwt: 2 (tls) * 4 (replicas) = 8
  // auth=mtls: 1 (tls=true) * 3 (replicas in {2,3,4}) = 3
  // Total = (8 + 3) * 3 = 33
  const fullCount = countSatSolutions(mixedMeta);
  assert.deepEqual(fullCount, { count: 33, exact: true });

  // Respecting locked auth=jwt: 8 * 3 = 24
  const lockedCount = countSatSolutions(mixedMeta, { fixedSelections: { auth: "jwt" } });
  assert.deepEqual(lockedCount, { count: 24, exact: true });

  // Capped maxCount
  const capped = countSatSolutions(mixedMeta, { maxCount: 10 });
  assert.deepEqual(capped, { count: 10, exact: false });

  // Deterministic sampling
  const sampleA = sampleSatAssignments(mixedMeta, { count: 10, seed: 123 });
  const sampleB = sampleSatAssignments(mixedMeta, { count: 10, seed: 123 });
  assert.equal(sampleA.length, 10);
  assert.deepEqual(sampleA, sampleB);

  // Exhaustive sampling when K > |S| collects all 33 distinct valid assignments
  const allSamples = sampleSatAssignments(mixedMeta, { count: 50, seed: 7 });
  assert.equal(allSamples.length, 33);
  const uniqueKeys = new Set(allSamples.map((a) => JSON.stringify(a)));
  assert.equal(uniqueKeys.size, 33);

  // Verify every sampled assignment actually satisfies all compiled constraints
  const { domainClauses, constraintRules, pbRules } = compileMdoClauses(mixedMeta);
  const allClauses = [...domainClauses, ...constraintRules.map((r) => r.literals), ...pbRules];
  for (const a of allSamples) {
    assert.equal(solveSatAssignment(mixedMeta.decisions, allClauses, a).satisfiable, true);
  }

  // Unconstrained permutation + binary numeric counting and sampling
  const freeMeta = {
    decisions: {
      port: { label: "Port", type: "integer", status: "open", selected: null, min: 1, max: 50, step: 1 },
      order: {
        label: "Order",
        type: "permutation",
        status: "open",
        selected: null,
        items: { x: { label: "X" }, y: { label: "Y" }, z: { label: "Z" } },
      },
    },
    constraints: ["port <= 2"],
  };
  // 2 valid ports * 3! = 12
  assert.deepEqual(countSatSolutions(freeMeta), { count: 12, exact: true });
  const freeSamples = sampleSatAssignments(freeMeta, { count: 20, seed: 99 });
  assert.equal(freeSamples.length, 12);
  assert.equal(new Set(freeSamples.map((a) => JSON.stringify(a))).size, 12);

  // UNSAT count and sampling
  const unsatMeta = {
    decisions: {
      a: { label: "A", status: "open", selected: null, options: { x: { label: "X" }, y: { label: "Y" } } },
    },
    constraints: ["a == x", "a == y"],
  };
  assert.deepEqual(countSatSolutions(unsatMeta), { count: 0, exact: true });
  assert.deepEqual(sampleSatAssignments(unsatMeta, { count: 5 }), []);
});

test("checkStrictPhiViability & resolveMdoSatState — explicit pinned items pass, undeclared pins fail with pinned_permutation_item, conditional pins pass (issue #70)", () => {
  // 1. Explicit pinned: 3 on a 5-item permutation passes --strict, solver respects slot 3, cross-product is 4! = 24
  const explicitPinMeta = {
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
  };

  assert.deepEqual(checkStrictPhiViability(explicitPinMeta), { ok: true, violations: [] });
  const cp = computeDesignSpaceCrossProduct(explicitPinMeta.decisions);
  assert.equal(cp.crossProductSize, 24);
  // 2 choices for prep (1 or 2) * 2 choices for audit (4 or 5) * 2! for {build, verify} = 8 valid orders
  assert.deepEqual(countSatSolutions(explicitPinMeta), { count: 8, exact: true });

  const resolvedExplicit = resolveMdoSatState(explicitPinMeta);
  assert.equal(resolvedExplicit.isSatisfiable, true);
  assert.deepEqual(resolvedExplicit.permutationBounds.pipeline.pinnedPositions, { checkpoint: 3 });
  assert.equal(resolvedExplicit.permutationBounds.pipeline.suggestedOrder[2], "checkpoint");

  // 2. Undeclared unconditional pin (p.a.pos == 1 without pinned: 1) fails --strict with pinned_permutation_item
  const undeclaredPinMeta = {
    decisions: {
      p: {
        label: "Visit Order",
        type: "permutation",
        status: "open",
        selected: null,
        items: {
          a: { label: "Arrival" },
          b: { label: "Museum" },
          c: { label: "Dinner" },
          d: { label: "Checkout" },
        },
      },
    },
    constraints: ["p.a.pos == 1"],
  };
  const undeclaredCheck = checkStrictPhiViability(undeclaredPinMeta);
  assert.equal(undeclaredCheck.ok, false);
  assert.equal(undeclaredCheck.violations.length, 1);
  assert.equal(undeclaredCheck.violations[0].kind, "pinned_permutation_item");
  assert.equal(undeclaredCheck.violations[0].decisionId, "p");
  assert.equal(undeclaredCheck.violations[0].itemId, "a");
  assert.match(undeclaredCheck.violations[0].message, /pinned: 1/);

  // 3. Conditional pin (flag == true => p.a.pos == 1) passes --strict under Phi alone,
  //    and dynamically pins `a` to slot 1 once flag=true is selected
  const conditionalPinMeta = {
    decisions: {
      flag: {
        label: "Strict Ordering",
        type: "boolean",
        status: "open",
        selected: null,
        options: { true: { label: "Yes" }, false: { label: "No" } },
      },
      p: {
        label: "Order",
        type: "permutation",
        status: "open",
        selected: null,
        items: {
          a: { label: "Alpha" },
          b: { label: "Beta" },
          c: { label: "Gamma" },
        },
      },
    },
    constraints: ["flag == true => p.a.pos == 1"],
  };

  assert.deepEqual(checkStrictPhiViability(conditionalPinMeta), { ok: true, violations: [] });
  const beforeFlag = resolveMdoSatState(conditionalPinMeta);
  assert.deepEqual(beforeFlag.permutationBounds.p.pinnedPositions, {});
  const afterFlag = resolveMdoSatState(conditionalPinMeta, { flag: "true" });
  assert.deepEqual(afterFlag.permutationBounds.p.pinnedPositions, { a: 1 });
});

test("cyclic permutations, next/adjacent predicates, N=2 cyclic edge case, and Boolean-indicator multiplication (issue #81)", () => {
  const makeTourMeta = (cyclic, constraints = []) => ({
    decisions: {
      travel_by_air: {
        label: "Travel by Air",
        type: "boolean",
        status: "open",
        selected: null,
        options: { true: { label: "True" }, false: { label: "False" } },
      },
      travel_by_car: {
        label: "Travel by Car",
        type: "boolean",
        status: "open",
        selected: null,
        options: { true: { label: "True" }, false: { label: "False" } },
      },
      nights: {
        label: "Nights",
        type: "integer",
        status: "open",
        selected: null,
        min: 2,
        max: 7,
      },
      hotel: {
        label: "Hotel Tier",
        type: "select",
        status: "open",
        selected: null,
        options: {
          budget: { label: "Budget", attributes: { rate: 100 } },
          luxury: { label: "Luxury", attributes: { rate: 300 } },
        },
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

  // 1. Exact solution counts on 4-city permutation (4! = 24):
  //    Linear: `rome next florence` holds at slots (1,2), (2,3), (3,4) => 3 * 2! = 6 orderings (x 2*2*6*2 = 48 other choices => 288)
  //    Cyclic: `rome next florence` ALSO holds at wrap-around (4,1) => 4 * 2! = 8 orderings (x 48 => 384)
  const linearNextCount = countSatSolutions(makeTourMeta(false, ["city_order.rome next city_order.florence"]));
  assert.deepEqual(linearNextCount, { count: 6 * 48, exact: true });

  const cyclicNextCount = countSatSolutions(makeTourMeta(true, ["city_order.rome next city_order.florence"]));
  assert.deepEqual(cyclicNextCount, { count: 8 * 48, exact: true });

  //    Linear `rome adjacent florence` = 12 orderings; Cyclic `rome adjacent florence` = 16 orderings
  const linearAdjCount = countSatSolutions(makeTourMeta(false, ["city_order.rome adjacent city_order.florence"]));
  assert.deepEqual(linearAdjCount, { count: 12 * 48, exact: true });

  const cyclicAdjCount = countSatSolutions(makeTourMeta(true, ["city_order.rome adjacent city_order.florence"]));
  assert.deepEqual(cyclicAdjCount, { count: 16 * 48, exact: true });

  // Wrap-around order [florence, venice, milan, rome] has rome at #4 and florence at #1:
  // Violates linear `rome next florence` but satisfies cyclic `rome next florence`!
  const wrapOrder = ["florence", "venice", "milan", "rome"];
  const linWrapState = resolveMdoSatState(makeTourMeta(false, ["city_order.rome next city_order.florence"]), {
    city_order: wrapOrder,
  });
  assert.equal(linWrapState.isSatisfiable, false);
  assert.deepEqual(linWrapState.conflicts, ["City Route: Rome next Florence"]);
  assert.deepEqual(linWrapState.decisionConflicts.city_order, ["City Route: Rome next Florence"]);

  const cycWrapState = resolveMdoSatState(makeTourMeta(true, ["city_order.rome next city_order.florence"]), {
    city_order: wrapOrder,
  });
  assert.equal(cycWrapState.isSatisfiable, true);
  assert.deepEqual(cycWrapState.conflicts, []);

  // 2. N = 2 cyclic vs linear edge case (Boolean `true` without double-counting!)
  const makePairMeta = (cyclic, constraints) => ({
    decisions: {
      pair: {
        label: "Two Cities",
        type: "permutation",
        cyclic,
        status: "open",
        selected: null,
        items: {
          rome: { label: "Rome" },
          florence: { label: "Florence" },
        },
      },
    },
    constraints,
  });

  assert.deepEqual(countSatSolutions(makePairMeta(false, ["pair.rome next pair.florence"])), {
    count: 1,
    exact: true,
  });
  // In N = 2 cyclic: [rome, florence] wraps 1->2->1 (rome->florence at p=1 AND florence->rome at p=2),
  // and [florence, rome] wraps 1->2->1 (florence->rome at p=1 AND rome->florence at p=2)!
  assert.deepEqual(countSatSolutions(makePairMeta(true, ["pair.rome next pair.florence"])), {
    count: 2,
    exact: true,
  });
  assert.deepEqual(countSatSolutions(makePairMeta(true, ["pair.rome adjacent pair.florence"])), {
    count: 2,
    exact: true,
  });
  // Weighted PB indicator on N = 2 cyclic `adjacent` evaluates to 200 * 1 = 200 (never double-counted as 400!)
  const pairNoDoubleCount = resolveMdoSatState(
    makePairMeta(true, ["200 * (pair.rome adjacent pair.florence) <= 200"]),
    { pair: ["rome", "florence"] }
  );
  assert.equal(pairNoDoubleCount.isSatisfiable, true);
  const pairTooTight = resolveMdoSatState(
    makePairMeta(true, ["200 * (pair.rome adjacent pair.florence) <= 199"]),
    { pair: ["rome", "florence"] }
  );
  assert.equal(pairTooTight.isSatisfiable, false);

  // Strict validation catches `<When expr="pair.rome adjacent pair.florence">` on N = 2 cyclic as tautological_when
  const strictPairCheck = checkStrictPhiViability(makePairMeta(true, []), [
    { expression: "pair.rome adjacent pair.florence", line: 10 },
  ]);
  assert.equal(strictPairCheck.ok, false);
  assert.equal(strictPairCheck.violations[0].kind, "tautological_when");

  // 3. Lazy Tseitin allocation: referencing 1 adjacent pair allocates only its 1 __adj + 2 __edge vars in compiled AST
  const singleAdjAst = parseConstraintExpr(
    "275 * (city_order.rome adjacent city_order.florence) + 50 * (city_order.florence adjacent city_order.rome) <= 400",
    makeTourMeta(true).decisions
  );
  const singleAdjCompiled = compileAstConstraints(singleAdjAst, "__test_lazy", makeTourMeta(true).decisions);
  assert.equal(singleAdjCompiled.auxVars.length, 1);
  assert.match(singleAdjCompiled.auxVars[0], /^__adj:city_order:c:florence:rome$/);

  // 4. Boolean-indicator multiplication in PB constraints & symmetric K_3 conflict attribution
  const multiIndicatorMeta = makeTourMeta(true, [
    "275 * travel_by_air * (city_order.rome adjacent city_order.florence) + 120 * travel_by_car * (city_order.rome adjacent city_order.florence) <= 300",
  ]);

  // Both air (275) + car (120) = 395 > 300 when Rome and Florence are adjacent (including cyclic wrap-around!)
  const conflictBoth = resolveMdoSatState(multiIndicatorMeta, {
    travel_by_air: "true",
    travel_by_car: "true",
    city_order: ["florence", "venice", "milan", "rome"],
  });
  assert.equal(conflictBoth.isSatisfiable, false);
  assert.equal(conflictBoth.decisionConflicts.travel_by_air.length, 1);
  assert.equal(conflictBoth.decisionConflicts.travel_by_car.length, 1);
  assert.equal(conflictBoth.decisionConflicts.city_order.length, 1);

  // Non-adjacent order [rome, venice, florence, milan] yields 0 <= 300 -> SAT!
  const okSeparated = resolveMdoSatState(multiIndicatorMeta, {
    travel_by_air: "true",
    travel_by_car: "true",
    city_order: ["rome", "venice", "florence", "milan"],
  });
  assert.equal(okSeparated.isSatisfiable, true);

  // Additional Boolean-indicator product forms: b1 * b2 * b3, (b1 * b2) * c, -c * b1 * b2
  const extraProdAst = parseConstraintExpr(
    "travel_by_air * travel_by_car * (city_order.rome next city_order.florence) + (travel_by_air * (hotel == luxury)) * 50 - 10 * travel_by_car * (hotel == budget) <= 50",
    multiIndicatorMeta.decisions
  );
  assert.equal(extraProdAst.type, "pb");

  // Multi-valued numeric variables & attributes remain rejected in constraints!
  const baseDecs = multiIndicatorMeta.decisions;
  assert.throws(
    () => parseConstraintExpr("nights * hotel.rate <= 1000", baseDecs),
    /Non-linear multiplication/
  );
  assert.throws(
    () => parseConstraintExpr("nights * travel_by_air <= 5", baseDecs),
    /Non-linear multiplication/
  );
  assert.throws(
    () => parseConstraintExpr("hotel.rate * travel_by_air <= 200", baseDecs),
    /Non-linear multiplication/
  );
  assert.throws(
    () => parseConstraintExpr("city_order.rome.pos * travel_by_air <= 2", baseDecs),
    /Non-linear multiplication/
  );

  // Grammar error checks for next / adjacent: reflexive, cross-decision, non-permutation
  assert.throws(
    () => parseConstraintExpr("city_order.rome next city_order.rome", baseDecs),
    /cannot be 'next' to itself/
  );
  assert.throws(
    () => parseConstraintExpr("city_order.rome adjacent city_order.rome", baseDecs),
    /cannot be 'adjacent' to itself/
  );
  const twoPermsDecs = {
    ...baseDecs,
    other_route: {
      label: "Other",
      type: "permutation",
      status: "open",
      selected: null,
      items: { rome: { label: "Rome" }, milan: { label: "Milan" } },
    },
  };
  assert.throws(
    () => parseConstraintExpr("city_order.rome adjacent other_route.milan", twoPermsDecs),
    /same permutation decision/
  );
  assert.throws(
    () => parseConstraintExpr("travel_by_air next travel_by_car", baseDecs),
    /requires '<decisionId>\.<itemId>' item references on both sides/
  );

  // Strict viability with next/adjacent: detects dead option forced impossible by impossible cycle
  const deadOptFromTransition = makeTourMeta(false, [
    "city_order.rome.pos == 1",
    "city_order.milan.pos == 4",
    "hotel == luxury => (city_order.rome adjacent city_order.milan)",
  ]);
  // Declare pins on rome=1, milan=4 so only dead_option triggers
  deadOptFromTransition.decisions.city_order.items.rome.pinned = 1;
  deadOptFromTransition.decisions.city_order.items.milan.pinned = 4;
  const strictDead = checkStrictPhiViability(deadOptFromTransition);
  assert.equal(strictDead.ok, false);
  assert.equal(strictDead.violations[0].kind, "dead_option");
  assert.equal(strictDead.violations[0].decisionId, "hotel");
  assert.equal(strictDead.violations[0].optionId, "luxury");

  // Same constraint on cyclic: true IS viable because slot 4 wraps around to slot 1!
  const viableCyclicTransition = makeTourMeta(true, [
    "city_order.rome.pos == 1",
    "city_order.milan.pos == 4",
    "hotel == luxury => (city_order.rome adjacent city_order.milan)",
  ]);
  viableCyclicTransition.decisions.city_order.items.rome.pinned = 1;
  viableCyclicTransition.decisions.city_order.items.milan.pinned = 4;
  assert.deepEqual(checkStrictPhiViability(viableCyclicTransition), { ok: true, violations: [] });
});

test("one-hot domain clauses are eliminated (O(0) vs O(m^2)) while preserving native exact-one, binary upper bounds, and permutation pins (issue #83)", () => {
  const oneHotMeta = {
    title: "One-Hot Domain Elimination Spec",
    version: "1.0.0",
    decisions: {
      region: {
        label: "Region",
        type: "select",
        status: "open",
        selected: null,
        options: Object.fromEntries(
          Array.from({ length: 12 }, (_, i) => [
            `r${i + 1}`,
            { label: `R${i + 1}`, summary: "", details: [], pros: [], cons: [] },
          ])
        ),
      },
      replicas: {
        label: "Replicas",
        type: "integer",
        min: 1,
        max: 32,
        step: 1,
        status: "open",
        selected: null,
      },
      use_cache: {
        label: "Use Cache",
        type: "boolean",
        status: "open",
        selected: null,
        options: {
          true: { label: "True", summary: "", details: [], pros: [], cons: [] },
          false: { label: "False", summary: "", details: [], pros: [], cons: [] },
        },
      },
    },
    constraints: [
      "region == r1 => replicas >= 20",
      "replicas >= 30 => use_cache",
    ],
  };

  // Previously this emitted 1+66 (region) + 1+496 (replicas) + 1+1 (use_cache) = 566 domain clauses!
  const compiledOneHot = compileMdoClauses(oneHotMeta);
  assert.equal(compiledOneHot.domainClauses.length, 0);

  // Native exact-one enforcement still rejects conflicting assignments and propagates implications
  const resolved = resolveMdoSatState(oneHotMeta, { region: "r1", replicas: 32 });
  assert.equal(resolved.isSatisfiable, true);
  assert.equal(resolved.impliedSelections.use_cache, "true");

  const conflictMeta = {
    ...oneHotMeta,
    constraints: ["region == r1", "region == r2"],
  };
  const conflictCompiled = compileMdoClauses(conflictMeta);
  assert.equal(conflictCompiled.domainClauses.length, 0);
  const conflictSat = solveSatAssignment(
    conflictMeta.decisions,
    [...conflictCompiled.domainClauses, ...conflictCompiled.constraintRules.map((r) => r.literals)],
    {}
  );
  assert.equal(conflictSat.satisfiable, false);

  // At-least-one is natively enforced when all options are ruled out
  const exhaustedBoolMeta = {
    title: "Exhausted Bool",
    version: "1.0.0",
    decisions: { use_cache: oneHotMeta.decisions.use_cache },
    constraints: ["use_cache", "!use_cache"],
  };
  const exhaustedCompiled = compileMdoClauses(exhaustedBoolMeta);
  assert.equal(exhaustedCompiled.domainClauses.length, 0);
  const exhaustedSat = solveSatAssignment(
    exhaustedBoolMeta.decisions,
    exhaustedCompiled.constraintRules.map((r) => r.literals),
    {}
  );
  assert.equal(exhaustedSat.satisfiable, false);

  // Binary numeric decisions (|D| > 32) and pinned permutation items STILL emit their required domain clauses
  const mixedDomainMeta = {
    title: "Binary + Pinned Permutation Domain Clauses",
    version: "1.0.0",
    decisions: {
      port: {
        label: "Port",
        type: "integer",
        min: 1,
        max: 100, // count = 100 (non-power-of-2 -> needs binary upper-bound clauses)
        step: 1,
        status: "open",
        selected: null,
      },
      order: {
        label: "Order",
        type: "permutation",
        status: "open",
        selected: null,
        items: {
          a: { label: "A", pinned: 1 },
          b: { label: "B" },
          c: { label: "C" },
        },
      },
    },
    constraints: [],
  };
  const mixedCompiled = compileMdoClauses(mixedDomainMeta);
  assert.ok(mixedCompiled.domainClauses.length >= 2);
  assert.ok(
    mixedCompiled.domainClauses.some((cl) => cl.some((lit) => typeof lit.auxVar === "string" && lit.auxVar.startsWith("__bit:port:"))),
    "Binary numeric decision must still emit upper-bound bit clauses"
  );
  assert.ok(
    mixedCompiled.domainClauses.some((cl) => cl.length === 1 && cl[0].decisionId === "__perm:order:a" && cl[0].optionId === "1"),
    "Pinned permutation item must still emit unit domain clause"
  );
});

test("single-literal Boolean canonicalization eliminates optionId 'false' across AST, CNF, PB, and attribute expansion (issue #83)", () => {
  const boolMeta = {
    title: "Canonical Boolean Spec",
    version: "1.0.0",
    decisions: {
      tls: {
        label: "Enable TLS",
        type: "boolean",
        status: "open",
        selected: null,
        options: {
          true: { label: "True", summary: "", details: [], pros: [], cons: [], attributes: { cost: 10, fixed: 5 } },
          false: { label: "False", summary: "", details: [], pros: [], cons: [], attributes: { cost: 3, fixed: 5 } },
        },
      },
      audit: {
        label: "Audit Logging",
        type: "boolean",
        status: "open",
        selected: null,
        options: {
          true: { label: "True", summary: "", details: [], pros: [], cons: [], attributes: { cost: 4, fixed: 2 } },
          false: { label: "False", summary: "", details: [], pros: [], cons: [], attributes: { cost: 0, fixed: 2 } },
        },
      },
    },
    constraints: [
      "tls == false => audit == true",
      "tls || tls == false",
      "!audit || audit == false",
    ],
  };

  // 1. parseConstraintExpr canonicalizes all boolean forms to atom(id, "true") / not(atom(id, "true"))
  assert.deepEqual(parseConstraintExpr("tls", boolMeta.decisions), {
    type: "atom",
    decisionId: "tls",
    optionId: "true",
  });
  assert.deepEqual(parseConstraintExpr("tls == true", boolMeta.decisions), {
    type: "atom",
    decisionId: "tls",
    optionId: "true",
  });
  assert.deepEqual(parseConstraintExpr("tls != false", boolMeta.decisions), {
    type: "atom",
    decisionId: "tls",
    optionId: "true",
  });
  assert.deepEqual(parseConstraintExpr("tls == false", boolMeta.decisions), {
    type: "not",
    child: { type: "atom", decisionId: "tls", optionId: "true" },
  });
  assert.deepEqual(parseConstraintExpr("!tls", boolMeta.decisions), {
    type: "not",
    child: { type: "atom", decisionId: "tls", optionId: "true" },
  });
  assert.deepEqual(parseConstraintExpr("tls != true", boolMeta.decisions), {
    type: "not",
    child: { type: "atom", decisionId: "tls", optionId: "true" },
  });

  // 2. CNF compilation drops tautologies (tls || tls == false), deduplicates (!audit || audit == false),
  //    and emits zero optionId === "false" literals
  const compiled = compileMdoClauses(boolMeta);
  assert.equal(compiled.domainClauses.length, 0);
  // Constraint 0: (!tls => audit) => [tls, audit]
  // Constraint 1: (tls || !tls) => dropped tautology (0 clauses)
  // Constraint 2: (!audit || !audit) => deduplicated unit [!audit]
  assert.equal(compiled.constraintRules.length, 2);
  assert.deepEqual(compiled.constraintRules[0].literals, [
    { decisionId: "tls", optionId: "true", negated: false },
    { decisionId: "audit", optionId: "true", negated: false },
  ]);
  assert.deepEqual(compiled.constraintRules[1].literals, [
    { decisionId: "audit", optionId: "true", negated: true },
  ]);

  // Verify solver propagates !audit => tls == true!
  const resolved = resolveMdoSatState(boolMeta);
  assert.equal(resolved.isSatisfiable, true);
  assert.equal(resolved.impliedSelections.audit, "false");
  assert.equal(resolved.impliedSelections.tls, "true");

  // 3. Raw AST containing optionId: "false" passed directly to astToCnfClauses / compileAstConstraints
  //    is also canonicalized when `decisions` is supplied
  const rawFalseAtom = { type: "atom", decisionId: "tls", optionId: "false" };
  assert.deepEqual(astToCnfClauses(rawFalseAtom, boolMeta.decisions), [
    [{ decisionId: "tls", optionId: "true", negated: true }],
  ]);

  // 4. Attribute expansion & PB compilation on boolean decisions use only optionId: "true"
  const pbAttrAst = parseConstraintExpr("tls.cost + audit.cost <= 8", boolMeta.decisions);
  const pbCompiled = compileAstConstraints(pbAttrAst, "__pb_bool", boolMeta.decisions);
  assert.equal(pbCompiled.pbConstraints.length, 1);
  for (const term of pbCompiled.pbConstraints[0].terms) {
    assert.notEqual(term.optionId, "false", "Compiled PB terms for boolean decisions must never use optionId 'false'");
  }
  // tls=true (10) + audit=false (0) = 10 > 8 -> tls must be false (3), audit can be true (3+4=7<=8) or false (3+0=3<=8)
  const pbResolved = resolveMdoSatState({
    ...boolMeta,
    constraints: ["tls.cost + audit.cost <= 8"],
  });
  assert.equal(pbResolved.isSatisfiable, true);
  assert.equal(pbResolved.impliedSelections.tls, "false");
  assert.equal(pbResolved.impliedSelections.audit, null);

  // Mixed positive + negative boolean PB weights: 2 * tls + 5 * (tls == false) <= 4 forces tls == true (2 <= 4 vs 5 > 4)
  const mixedPbAst = parseConstraintExpr("2 * tls + 5 * (tls == false) <= 4", boolMeta.decisions);
  const mixedPbCompiled = compileAstConstraints(mixedPbAst, "__pb_mix", boolMeta.decisions);
  for (const term of mixedPbCompiled.pbConstraints[0].terms) {
    assert.equal(term.optionId, "true");
  }
  const mixedPbResolved = resolveMdoSatState({
    ...boolMeta,
    constraints: ["2 * tls + 5 * (tls == false) <= 4"],
  });
  assert.equal(mixedPbResolved.isSatisfiable, true);
  assert.equal(mixedPbResolved.impliedSelections.tls, "true");
});

test("CRIT-04: countSatSolutions preserves permutation and constant-attribute boolean contributions in sum(attr)", () => {
  // 1. Permutation (items cost 4 + 6 = 10) + select (cheap=5, expensive=12) under sum(cost) <= 15:
  //    Only tier=cheap (10 + 5 <= 15) is valid across 2! = 2 orderings -> exact count = 2 (not 4).
  const mixedMeta = {
    decisions: {
      order: {
        label: "Order",
        type: "permutation",
        status: "open",
        selected: null,
        items: {
          i1: { label: "I1", attributes: { cost: 4 } },
          i2: { label: "I2", attributes: { cost: 6 } },
        },
      },
      tier: {
        label: "Tier",
        status: "open",
        selected: null,
        options: {
          cheap: { label: "Cheap", attributes: { cost: 5 } },
          expensive: { label: "Expensive", attributes: { cost: 12 } },
        },
      },
    },
    constraints: ["sum(cost) <= 15"],
  };
  assert.deepEqual(countSatSolutions(mixedMeta), { count: 2, exact: true });

  // 2. Only permutation defines `cost` in `flag == true => sum(cost) <= 15`: must not crash (2! * 2 = 4; or <= 5 -> flag must be false -> 2! * 1 = 2)
  const permOnlySatMeta = {
    decisions: {
      order: mixedMeta.decisions.order,
      flag: {
        label: "Flag",
        type: "boolean",
        status: "open",
        selected: null,
        options: { true: { label: "T" }, false: { label: "F" } },
      },
    },
    constraints: ["flag == true => sum(cost) <= 15"],
  };
  assert.deepEqual(countSatSolutions(permOnlySatMeta), { count: 4, exact: true });

  const permOnlyTightMeta = {
    ...permOnlySatMeta,
    constraints: ["flag == true => sum(cost) <= 5"],
  };
  assert.deepEqual(countSatSolutions(permOnlyTightMeta), { count: 2, exact: true });

  // 3. Unconditionally UNSAT constant sum (`sum(cost) <= 5` on permutation summing to 10) -> count = 0
  const permUnsatMeta = {
    decisions: { order: mixedMeta.decisions.order },
    constraints: ["sum(cost) <= 5"],
  };
  assert.deepEqual(countSatSolutions(permUnsatMeta), { count: 0, exact: true });

  // 4. Constant-attribute boolean decision (`true.cost == false.cost == 10`) in `sum(cost) <= 15`
  const constBoolMeta = {
    decisions: {
      const_flag: {
        label: "Const Flag",
        type: "boolean",
        status: "open",
        selected: null,
        options: {
          true: { label: "T", attributes: { cost: 10 } },
          false: { label: "F", attributes: { cost: 10 } },
        },
      },
      tier: mixedMeta.decisions.tier,
    },
    constraints: ["sum(cost) <= 15"],
  };
  assert.deepEqual(countSatSolutions(constBoolMeta), { count: 2, exact: true });
});




test("HIGH-09: resolveMdoSatState populates disabledOptions for infeasible options", () => {
  const meta = {
    decisions: {
      db: {
        label: "DB",
        status: "locked",
        selected: "sqlite",
        options: { sqlite: { label: "SQLite" }, pg: { label: "Postgres" } },
      },
      host: {
        label: "Host",
        status: "open",
        selected: null,
        options: {
          edge: { label: "Edge" },
          vm: { label: "VM" },
          k8s: { label: "K8s" },
        },
      },
    },
    constraints: ["db == sqlite => host != k8s"],
  };
  const resolved = resolveMdoSatState(meta);
  assert.equal(resolved.isSatisfiable, true);
  assert.deepEqual(Object.keys(resolved.disabledOptions.host), ["k8s"]);
  assert.deepEqual(resolved.disabledOptions.host.k8s, [
    { sourceDecisionId: "db", sourceOptionId: "sqlite" },
  ]);
  assert.deepEqual(resolved.disabledOptions.db, {});
});

test("MED-03: large DNF and chained <=> constraints compile to linear-size CNF via Tseitin variables", async () => {
  const { compileMdoClauses: compile, countSatSolutions: count, solveSatAssignment: solve } = await import(
    "../src/sat-solver.mjs"
  );
  /** @type {Record<string, { label: string }>} */
  const opts = {};
  for (let i = 0; i < 4; i += 1) opts[`o${i}`] = { label: `O${i}` };
  /** @type {Record<string, any>} */
  const decisions = {};
  for (let i = 0; i < 12; i += 1) decisions[`d${i}`] = { label: `D${i}`, status: "open", selected: null, options: opts };

  const dnf = Array.from(
    { length: 16 },
    (_, i) => `(d${i % 12} == o${i % 4} && d${(i + 1) % 12} == o${(i + 2) % 4} && d${(i + 3) % 12} == o${(i + 1) % 4})`
  ).join(" || ");
  const chain = Array.from({ length: 14 }, (_, i) => `d${i % 12} == o${i % 3}`).join(" <=> ");
  for (const expr of [dnf, chain]) {
    const t0 = Date.now();
    const compiled = compile({ decisions, constraints: [expr] });
    assert.ok(compiled.constraintRules.length < 1000, `expected linear-size CNF, got ${compiled.constraintRules.length}`);
    assert.ok(Date.now() - t0 < 2000);
    const all = [...compiled.domainClauses, ...compiled.constraintRules.map((r) => r.literals), ...compiled.pbRules];
    assert.equal(solve(decisions, all, {}).satisfiable, true);
  }

  // Exactness: model count over decisions must match brute force even with Tseitin auxiliaries.
  const vals = ["a", "b", "c"];
  /** @type {Record<string, any>} */
  const small = {};
  for (let i = 0; i < 4; i += 1) {
    small[`s${i}`] = { label: `S${i}`, status: "open", selected: null, options: { a: { label: "a" }, b: { label: "b" }, c: { label: "c" } } };
  }
  /** @type {Array<[number, number, string, number]>} */
  const termSpecs = [];
  for (let i = 0; i < 4; i += 1) for (let j = 0; j < 3; j += 1) termSpecs.push([i, (i + 1) % 4, vals[j], (i + 2) % 4]);
  const smallExpr = termSpecs.map(([p, q, v, r]) => `(s${p} == a && s${q} != ${v} && s${r} == b)`).join(" || ");
  let brute = 0;
  for (let n = 0; n < 81; n += 1) {
    const asg = [0, 1, 2, 3].map((k) => vals[Math.floor(n / 3 ** k) % 3]);
    if (termSpecs.some(([p, q, v, r]) => asg[p] === "a" && asg[q] !== v && asg[r] === "b")) brute += 1;
  }
  const compiledSmall = compile({ decisions: small, constraints: [smallExpr] });
  assert.ok(
    compiledSmall.constraintRules.some((r) => r.literals.some((l) => typeof l.auxVar === "string" && l.auxVar.startsWith("__cnf_t:"))),
    "expected Tseitin auxiliaries for a 12-term DNF"
  );
  const counted = count({ decisions: small, constraints: [smallExpr] });
  assert.equal(counted.exact, true);
  assert.equal(counted.count, brute);
});
