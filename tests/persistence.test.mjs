import test from "node:test";
import assert from "node:assert/strict";
import { parseXspecAst } from "../src/compiler.mjs";
import {
  applyOffsetEdits,
  spliceDecisionSelection,
  spliceDecisionStatus,
  spliceCommentsUpdate,
  spliceMaterializeDecisions,
} from "../src/persistence.mjs";

const BASE_SPEC = `---
title: "Persistence Test Spec"
version: "0.1.0"
# Leading YAML comment that must stay untouched
decisions:
  # Decisions section comment
  lang:
    label: "Programming Language"
    status: "open"
    selected: "ts" # Inline selection comment
    options:
      ts:
        label: "TypeScript"
        pros: ["Type checking"]
        cons: ["Compile step"]
        tokens:
          ext: "ts"
      go:
        label: "Go"
        pros: ["Fast binary"]
        cons: ["Less expressive generics"]
        tokens:
          ext: "go"
  db:
    label: "Database"
    status: "open"
    selected: null
    options:
      sqlite:
        label: "SQLite"
        pros: ["Zero ops"]
        cons: ["Single writer"]
      pg:
        label: "PostgreSQL"
        pros: ["ACID MVCC"]
        cons: ["Separate process"]
  deploy:
    label: "Deployment"
    status: "locked"
    selected: "oci"
    rationale: "Standardized fleet container packaging."
    options:
      oci:
        label: "OCI Container"
        pros: ["Immutable image"]
        cons: ["Daemon overhead"]
      bare:
        label: "Bare Metal"
        pros: ["No virtualization"]
        cons: ["Host drift"]
constraints:
  - "lang == ts => db == sqlite"
---

# Architecture <Decision id="lang" />

Target file extension: \`<Choice id="lang" field="ext" />\` -> <Choice id="lang" field="ext" />.

Unrelated prose stays byte-for-byte identical.

<Constraint expr="deploy == oci => db == sqlite" />

<When expr="lang == ts">
TypeScript runtime selected.
</When>

<When expr="lang == go">
Go runtime should disappear on ts materialization.
</When>

<When expr="lang == ts && deploy == oci">
TypeScript + OCI combined notes.
</When>

Database <Decision id="db" /> and packaging <Decision id="deploy" />.
`;

test("applyOffsetEdits — happy path applies non-overlapping edits cleanly and failure paths reject invalid inputs", () => {
  assert.equal(applyOffsetEdits("hello world", []), "hello world");
  const patched = applyOffsetEdits("alpha beta gamma", [
    { startOffset: 11, endOffset: 16, newText: "GAMMA" },
    { startOffset: 0, endOffset: 5, newText: "ALPHA" },
  ]);
  assert.equal(patched, "ALPHA beta GAMMA");

  assert.throws(
    // @ts-expect-error testing runtime check
    () => applyOffsetEdits(123, []),
    { name: "TypeError", message: /rawSource to be a string/ }
  );
  assert.throws(
    // @ts-expect-error testing runtime check
    () => applyOffsetEdits("abc", "not-array"),
    { name: "TypeError", message: /edits to be an array/ }
  );
  assert.throws(
    () => applyOffsetEdits("abc", [{ startOffset: 0, endOffset: 10, newText: "x" }]),
    { name: "RangeError", message: /exceeds source length/ }
  );
  assert.throws(
    () =>
      applyOffsetEdits("abcdef", [
        { startOffset: 1, endOffset: 4, newText: "X" },
        { startOffset: 3, endOffset: 5, newText: "Y" },
      ]),
    { message: /Overlapping OffsetEdit ranges/ }
  );
  assert.throws(
    () =>
      applyOffsetEdits("abcdef", [
        { startOffset: 2, endOffset: 2, newText: "X" },
        { startOffset: 2, endOffset: 2, newText: "Y" },
      ]),
    { message: /Duplicate zero-width OffsetEdit/ }
  );
});

test("spliceDecisionSelection — happy path updates/inserts selection preserving YAML comments & CRLF, and failure paths", () => {
  const crlfSpec = BASE_SPEC.replace(/\n/g, "\r\n");
  const ast = parseXspecAst(crlfSpec);

  const updated = spliceDecisionSelection(crlfSpec, "lang", "go", ast);
  assert.match(updated.output, /selected: go # Inline selection comment\r\n/);
  assert.match(updated.output, /# Leading YAML comment that must stay untouched\r\n/);
  assert.match(updated.output, /# Decisions section comment\r\n/);
  assert.match(updated.output, /Unrelated prose stays byte-for-byte identical\.\r\n/);
  assert.equal(applyOffsetEdits(crlfSpec, updated.edits), updated.output);

  // Also test inserting selected: after status: when selected line is absent
  const noSelectedSpec = BASE_SPEC.replace("    selected: null\n", "");
  const astNoSelected = parseXspecAst(noSelectedSpec);
  const inserted = spliceDecisionSelection(noSelectedSpec, "db", "pg", astNoSelected);
  assert.match(inserted.output, /db:\n[\s\S]*status: "open"\n {4}selected: pg\n/);

  assert.throws(
    // @ts-expect-error testing runtime check
    () => spliceDecisionSelection("", "lang", "go", ast),
    { name: "TypeError", message: /non-empty rawSource string/ }
  );
  assert.throws(
    () => spliceDecisionSelection(crlfSpec, "deploy", "bare", ast),
    { message: /Decision 'deploy' is locked/ }
  );
  assert.throws(
    () => spliceDecisionSelection(crlfSpec, "lang", "rust", ast),
    { message: /Option 'rust' does not exist/ }
  );
});

test("spliceDecisionStatus — happy path locks/unlocks with rationale preserving comments, and failure paths", () => {
  const ast = parseXspecAst(BASE_SPEC);

  const locked = spliceDecisionStatus(BASE_SPEC, "lang", "locked", {
    parsedAst: ast,
    selected: "go",
    rationale: "Single binary rollout.",
  });
  assert.match(locked.output, /status: locked\n\s+rationale: "Single binary rollout\."\n\s+selected: go # Inline selection comment/);
  assert.match(locked.output, /# Leading YAML comment that must stay untouched/);

  const unlocked = spliceDecisionStatus(locked.output, "lang", "open", {
    parsedAst: parseXspecAst(locked.output),
  });
  assert.match(unlocked.output, /status: open\n/);

  assert.throws(
    () =>
      spliceDecisionStatus(BASE_SPEC, "db", "locked", {
        parsedAst: ast,
        // @ts-expect-error testing unknown option validation
        extraFlag: true,
      }),
    { name: "TypeError", message: /Unknown option 'extraFlag'/ }
  );
  assert.throws(
    () => spliceDecisionStatus(BASE_SPEC, "db", "locked", { parsedAst: ast }),
    { message: /Cannot lock decision 'db' when no option is selected/ }
  );
  assert.throws(
    // @ts-expect-error testing invalid status check
    () => spliceDecisionStatus(BASE_SPEC, "lang", "archived", { parsedAst: ast }),
    { name: "TypeError", message: /nextStatus must be 'open' or 'locked'/ }
  );
});

test("spliceCommentsUpdate — happy path inserts, replaces, and clears comments preserving unrelated lines, and failure paths", () => {
  const ast = parseXspecAst(BASE_SPEC);
  const withComment = spliceCommentsUpdate(
    BASE_SPEC,
    [{ id: "c1", target: "lang", text: "Agree on TypeScript", resolved: false }],
    ast
  );
  assert.match(withComment.output, /comments:\n {2}- id: "c1"/);
  assert.match(withComment.output, /# Leading YAML comment that must stay untouched/);

  const replaced = spliceCommentsUpdate(
    withComment.output,
    [{ id: "c1", target: "lang", text: "Resolved after benchmark", resolved: true }],
    parseXspecAst(withComment.output)
  );
  assert.match(replaced.output, /text: "Resolved after benchmark"/);
  assert.match(replaced.output, /resolved: true/);

  const cleared = spliceCommentsUpdate(
    replaced.output,
    [],
    parseXspecAst(replaced.output)
  );
  assert.doesNotMatch(cleared.output, /comments:/);
  assert.match(cleared.output, /Unrelated prose stays byte-for-byte identical\./);

  assert.throws(
    // @ts-expect-error testing invalid comments array
    () => spliceCommentsUpdate(BASE_SPEC, "bad-comments", ast),
    { name: "TypeError", message: /comments must be an array/ }
  );
  assert.throws(
    // @ts-expect-error testing invalid parsedAst
    () => spliceCommentsUpdate(BASE_SPEC, [], {}),
    { name: "TypeError", message: /valid ParsedXspecAstResult/ }
  );
  assert.throws(
    () =>
      spliceCommentsUpdate(
        BASE_SPEC,
        [{ id: "c1", target: "lang", text: "   ", resolved: false }],
        ast
      ),
    { name: "TypeError", message: /text must be a non-empty string/ }
  );
});

test("spliceMaterializeDecisions — selective & full materialization preserve implied state and ADRs, and failure paths", () => {
  const ast = parseXspecAst(BASE_SPEC);

  // Selective materialization of `lang` while keeping `db` (implied sqlite) and `deploy`
  const selective = spliceMaterializeDecisions(BASE_SPEC, {
    parsedAst: ast,
    decisionIds: ["lang"],
  });
  assert.equal(selective.isFullyMaterialized, false);
  assert.deepEqual(selective.materializedIds, ["lang"]);
  assert.deepEqual(selective.remainingIds, ["db", "deploy"]);
  assert.match(selective.output, /# Architecture \*\*TypeScript\*\*/);
  assert.match(selective.output, /Target file extension: `<Choice id="lang" field="ext" \/>` -> ts\./);
  assert.match(selective.output, /TypeScript runtime selected\./);
  assert.doesNotMatch(selective.output, /Go runtime should disappear/);
  assert.match(selective.output, /<When expr="deploy == oci">/);
  assert.match(selective.output, /TypeScript \+ OCI combined notes\./);
  assert.match(selective.output, /# Leading YAML comment that must stay untouched/);
  assert.match(selective.output, /<Decision id="db" \/>/);
  // Implied db: sqlite must have been persisted into remaining db frontmatter before constraint pruning
  const reparsedSelective = parseXspecAst(selective.output);
  assert.equal(reparsedSelective.metadata.decisions.db.selected, "sqlite");

  // Full materialization (including remaining decisions) strips frontmatter and emits ADR appendix
  const full = spliceMaterializeDecisions(BASE_SPEC, {
    parsedAst: ast,
    onlyLocked: false,
  });
  assert.equal(full.isFullyMaterialized, true);
  assert.equal(full.remainingIds.length, 0);
  assert.doesNotMatch(full.output, /^---/);
  assert.doesNotMatch(full.output, /<Decision /);
  assert.match(full.output, /Target file extension: `<Choice id="lang" field="ext" \/>` -> ts\./);
  assert.doesNotMatch(full.output, /-> <Choice /);
  assert.doesNotMatch(full.output, /<When /);
  assert.doesNotMatch(full.output, /<Constraint /);
  assert.match(full.output, /## Architecture Decision Records/);
  assert.match(full.output, /### ADR — Programming Language: TypeScript/);

  // Failure paths
  assert.throws(
    // @ts-expect-error testing invalid options
    () => spliceMaterializeDecisions(BASE_SPEC, { parsedAst: ast, unknownOpt: 1 }),
    { name: "TypeError", message: /Unknown option 'unknownOpt'/ }
  );
  assert.throws(
    () => spliceMaterializeDecisions(BASE_SPEC, { parsedAst: ast, decisionIds: ["missing"] }),
    { message: /Cannot materialize unknown decision 'missing'/ }
  );

  // Undecided open decision without constraint implication must fail unless allowUndecided: true
  const unconstrainedSpec = BASE_SPEC.replace(
    'constraints:\n  - "lang == ts => db == sqlite"\n',
    ""
  ).replace('<Constraint expr="deploy == oci => db == sqlite" />\n\n', "");
  const unconstrainedAst = parseXspecAst(unconstrainedSpec);
  assert.throws(
    () =>
      spliceMaterializeDecisions(unconstrainedSpec, {
        parsedAst: unconstrainedAst,
        decisionIds: ["db"],
      }),
    { message: /no option is selected or implied/ }
  );
});

test("spliceMaterializeDecisions — formats clean ADRs for optional pros/cons, details, summary, and confidence splits", () => {
  const minimalSpec = `---
title: "Flexible ADR Spec"
decisions:
  mode:
    label: "Sync Mode"
    status: "locked"
    selected: "realtime"
    confidence: { realtime: 50, batch: 50 }
    rationale: "Even split; locked to realtime for interactive dashboards."
    options:
      realtime:
        label: "Realtime Stream"
        summary: "Sub-second WebSocket fanout."
        details:
          - "Max 10k concurrent sockets per node"
      batch:
        label: "Hourly Batch"
        summary: "Scheduled Parquet export."
  theme:
    label: "UI Palette"
    status: "locked"
    selected: "dark"
    options:
      dark:
        label: "Dark"
      light:
        label: "Light"
---

Running <Decision id="mode" /> in <Decision id="theme" /> theme.
`;

  const minimalAst = parseXspecAst(minimalSpec);
  const materialized = spliceMaterializeDecisions(minimalSpec, { parsedAst: minimalAst });
  assert.equal(materialized.isFullyMaterialized, true);
  assert.match(materialized.output, /Running \*\*Realtime Stream\*\* in \*\*Dark\*\* theme\./);
  assert.match(materialized.output, /### ADR — Sync Mode: Realtime Stream/);
  assert.match(materialized.output, /- \*\*Confidence:\*\* 50%/);
  assert.match(materialized.output, /- \*\*Summary:\*\* Sub-second WebSocket fanout\./);
  assert.match(materialized.output, /- \*\*Details:\*\* Max 10k concurrent sockets per node/);
  assert.doesNotMatch(materialized.output, /Accepted Pros:/);
  assert.doesNotMatch(materialized.output, /Accepted Trade-offs:/);
  assert.match(materialized.output, /  - \*\*Hourly Batch\*\*: Confidence: 50%/);
  assert.match(materialized.output, /### ADR — UI Palette: Dark/);
  assert.match(materialized.output, /  - \*\*Light\*\*$/m);
});
