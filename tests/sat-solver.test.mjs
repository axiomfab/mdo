import test from "node:test";
import assert from "node:assert/strict";
import {
  tokenizeConstraintExpr,
  parseConstraintExpr,
  parseLinearExpr,
  collectConstraintDecisionIds,
  compileAstConstraints,
  compileMdoClauses,
  solveSatAssignment,
  optimizePbAssignment,
  resolveMdoSatState,
  evaluateOptionCandidate,
  canLockDecision,
  formatConstraintExpr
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
  assert.ok(compiled.domainClauses.length > 0);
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
  assert.throws(() => parseConstraintExpr("(lang == cpp) * (state_store == rocksdb) <= 1", meta.decisions), /Non-linear multiplication/);
  assert.throws(() => parseConstraintExpr("(lang == cpp) == (state_store == rocksdb)", meta.decisions), /use '<=>' for equivalence/);
  assert.throws(() => parseLinearExpr("2 * (lang == cpp) <= 3", meta.decisions), /must be a weighted linear sum/);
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

test("optimizePbAssignment finds exact min and max solutions under mixed SAT + PB constraints", () => {
  const meta = makeBaseMetadata();
  meta.decisions.lang.selected = null;
  meta.decisions.state_store.selected = null;
  meta.decisions.packaging.selected = null;
  meta.constraints = [
    "lang == cpp => state_store == rocksdb",
    "10 * (lang == cpp) + 30 * (lang == python) + 20 * (state_store == rocksdb) + 5 * (state_store == sqlite) + 15 * (state_store == duckdb) + 10 * (packaging == oci) + 2 * (packaging == deb) <= 37",
  ];

  const costExpr = "10 * (lang == cpp) + 30 * (lang == python) + 20 * (state_store == rocksdb) + 5 * (state_store == sqlite) + 15 * (state_store == duckdb) + 10 * (packaging == oci) + 2 * (packaging == deb)";

  // Minimum cost: cpp (10) + rocksdb (20) + deb (2) = 32 (note python+sqlite+deb = 37)
  const minRes = optimizePbAssignment(meta, { sense: "min", expr: costExpr });
  assert.equal(minRes.satisfiable, true);
  assert.equal(minRes.optimal, true);
  assert.equal(minRes.sense, "min");
  assert.equal(minRes.objectiveValue, 32);
  assert.deepEqual(minRes.assignment, { lang: "cpp", state_store: "rocksdb", packaging: "deb" });

  // Maximum cost within budget <= 37: python (30) + sqlite (5) + deb (2) = 37
  const maxRes = optimizePbAssignment(meta, `max: ${costExpr}`);
  assert.equal(maxRes.satisfiable, true);
  assert.equal(maxRes.optimal, true);
  assert.equal(maxRes.sense, "max");
  assert.equal(maxRes.objectiveValue, 37);
  assert.deepEqual(maxRes.assignment, { lang: "python", state_store: "sqlite", packaging: "deb" });

  // Fixed selection overrides optimal choice cleanly
  const fixedMin = optimizePbAssignment(meta, { minimize: costExpr }, { packaging: "oci" });
  assert.equal(fixedMin.satisfiable, false); // cpp+rocksdb+oci=40 > 37, python+sqlite+oci=45 > 37

  // Negative & constant objective terms
  const negObj = optimizePbAssignment(meta, { maximize: "100 - 10 * (lang == cpp) - 30 * (lang == python)" });
  assert.equal(negObj.satisfiable, true);
  assert.equal(negObj.objectiveValue, 90);

  // Failure paths
  assert.throws(() => optimizePbAssignment(null, "min: lang == cpp"), /CRITICAL/);
  assert.throws(() => optimizePbAssignment(meta, "invalid objective"), /must start with 'min:' or 'max:'/);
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

test("decision.attr and sum(attr) — PB constraints, optimization, human-readable formatting, and strict error validation", () => {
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

  // Under sum(cost) <= 100, lang=cpp (120 + 50 = 170) is pruned; min sum(cost) is python (40) + sqlite (10) = 50
  const minRes = optimizePbAssignment(meta, "min: sum(cost)");
  assert.equal(minRes.satisfiable, true);
  assert.equal(minRes.objectiveValue, 50);
  assert.equal(minRes.assignment?.lang, "python");
  assert.equal(minRes.assignment?.state_store, "sqlite");

  // Max sum(cost) <= 100 is java (80) + sqlite (10) = 90 (java + duckdb = 105 > 100)
  const maxRes = optimizePbAssignment(meta, "max: sum(cost)");
  assert.equal(maxRes.satisfiable, true);
  assert.equal(maxRes.objectiveValue, 90);
  assert.equal(maxRes.assignment?.lang, "java");
  assert.equal(maxRes.assignment?.state_store, "sqlite");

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
