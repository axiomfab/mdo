import test from "node:test";
import assert from "node:assert/strict";
import {
  tokenizeConstraintExpr,
  parseConstraintExpr,
  compileXspecClauses,
  solveSatAssignment,
  resolveXspecSatState,
  evaluateOptionCandidate
} from "../src/sat-solver.mjs";

function makeBaseMetadata() {
  return {
    spec_version: "0.1",
    id: "test-spec",
    title: "Test Spec",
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
            implies: { state_store: "rocksdb" },
            disables: { state_store: ["sqlite", "duckdb"] }
          },
          python: {
            label: "Python 3.12",
            pros: ["Fast iteration"],
            cons: ["GIL"],
            implies: {},
            disables: {}
          }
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
            implies: {},
            disables: {}
          },
          sqlite: {
            label: "SQLite 3",
            pros: ["Simple"],
            cons: ["Single writer"],
            implies: {},
            disables: {}
          },
          duckdb: {
            label: "DuckDB",
            pros: ["OLAP"],
            cons: ["RAM"],
            implies: {},
            disables: {}
          }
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
            implies: {},
            disables: {}
          },
          deb: {
            label: "Debian Package",
            pros: ["Native"],
            cons: ["Ubuntu only"],
            implies: {},
            disables: {}
          }
        }
      }
    }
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

test("compileXspecClauses builds CNF clauses and fails fast on bad input", () => {
  const meta = makeBaseMetadata();
  meta.constraints = ["lang == cpp => packaging == oci"];
  const compiled = compileXspecClauses(meta);
  assert.ok(compiled.domainClauses.length > 0);
  assert.ok(compiled.constraintRules.length > 0);

  assert.throws(() => compileXspecClauses(null), /CRITICAL/);
  const badMeta = makeBaseMetadata();
  badMeta.constraints = ["lang == unknown_opt"];
  assert.throws(() => compileXspecClauses(badMeta), /unknown option 'unknown_opt'/);
});

test("solveSatAssignment finds valid completions and returns { satisfiable: false } for UNSAT", () => {
  const meta = makeBaseMetadata();
  meta.constraints = ["lang == cpp => packaging == oci"];
  const compiled = compileXspecClauses(meta);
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
  const unsatCompiled = compileXspecClauses(unsatMeta);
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

test("resolveXspecSatState highlights both open conflicting sides symmetrically and respects locked anchors", () => {
  const meta = makeBaseMetadata();
  meta.decisions.state_store.selected = "sqlite";

  // Both lang and state_store are open -> symmetric conflict highlighting
  const bothOpen = resolveXspecSatState(meta);
  assert.equal(bothOpen.isSatisfiable, false);
  assert.ok(bothOpen.conflicts.length > 0);
  assert.ok(bothOpen.decisionConflicts.lang.length > 0);
  assert.ok(bothOpen.decisionConflicts.state_store.length > 0);

  // Lock lang -> lang is anchored, only state_store is flagged
  meta.decisions.lang.status = "locked";
  const langLocked = resolveXspecSatState(meta);
  assert.equal(langLocked.decisionConflicts.lang.length, 0);
  assert.ok(langLocked.decisionConflicts.state_store.length > 0);
});

test("resolveXspecSatState detects 3-way boolean deadlocks and fails fast on bad overrides", () => {
  const meta = makeBaseMetadata();
  meta.decisions.lang.options.cpp.implies = {};
  meta.decisions.lang.options.cpp.disables = {};
  meta.decisions.lang.selected = "cpp";
  meta.decisions.state_store.selected = "sqlite";
  meta.decisions.packaging.selected = "deb";
  meta.constraints = [
    "(lang == cpp && state_store == sqlite) => packaging == oci",
    "packaging == oci => lang == python"
  ];

  const resolved = resolveXspecSatState(meta);
  assert.equal(resolved.isSatisfiable, false);
  assert.ok(resolved.conflicts.length > 0);

  assert.throws(() => resolveXspecSatState(null), /CRITICAL/);
  const badMeta = makeBaseMetadata();
  badMeta.constraints = ["nope == x"];
  assert.throws(() => resolveXspecSatState(badMeta), /unknown decision 'nope'/);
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

  assert.throws(() => evaluateOptionCandidate(null, current, "lang", "cpp"), /CRITICAL/);
  const badMeta = makeBaseMetadata();
  badMeta.constraints = ["lang == unknown_opt"];
  assert.throws(() => evaluateOptionCandidate(badMeta, current, "lang", "cpp"), /unknown option 'unknown_opt'/);
});
