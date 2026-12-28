import test from "node:test";
import assert from "node:assert/strict";
import { parseMdoAst } from "../src/compiler.mjs";
import {
  applyOffsetEdits,
  spliceDecisionSelection,
  spliceDecisionStatus,
  spliceCommentsUpdate,
  spliceMaterializeDecisions,
} from "../src/persistence.mjs";

const BASE_DOC = `---
title: "Persistence Test Document"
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
      go:
        label: "Go"
        pros: ["Fast binary"]
        cons: ["Less expressive generics"]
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

Target choice label: \`<Choice id="lang" />\` -> <Choice id="lang" />.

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
  const crlfDoc = BASE_DOC.replace(/\n/g, "\r\n");
  const ast = parseMdoAst(crlfDoc);

  const updated = spliceDecisionSelection(crlfDoc, "lang", "go", ast);
  assert.match(updated.output, /selected: go # Inline selection comment\r\n/);
  assert.match(updated.output, /# Leading YAML comment that must stay untouched\r\n/);
  assert.match(updated.output, /# Decisions section comment\r\n/);
  assert.match(updated.output, /Unrelated prose stays byte-for-byte identical\.\r\n/);
  assert.equal(applyOffsetEdits(crlfDoc, updated.edits), updated.output);

  // Also test inserting selected: after status: when selected line is absent
  const noSelectedDoc = BASE_DOC.replace("    selected: null\n", "");
  const astNoSelected = parseMdoAst(noSelectedDoc);
  const inserted = spliceDecisionSelection(noSelectedDoc, "db", "pg", astNoSelected);
  assert.match(inserted.output, /db:\n[\s\S]*status: "open"\n {4}selected: pg\n/);

  assert.throws(
    // @ts-expect-error testing runtime check
    () => spliceDecisionSelection("", "lang", "go", ast),
    { name: "TypeError", message: /non-empty rawSource string/ }
  );
  assert.throws(
    () => spliceDecisionSelection(crlfDoc, "deploy", "bare", ast),
    { message: /Decision 'deploy' is locked/ }
  );
  assert.throws(
    () => spliceDecisionSelection(crlfDoc, "lang", "rust", ast),
    { message: /Option 'rust' does not exist/ }
  );
});

test("spliceDecisionStatus — happy path locks/unlocks with rationale preserving comments, and failure paths", () => {
  const ast = parseMdoAst(BASE_DOC);

  const locked = spliceDecisionStatus(BASE_DOC, "lang", "locked", {
    parsedAst: ast,
    selected: "go",
    rationale: "Single binary rollout.",
  });
  assert.match(locked.output, /status: locked\n\s+rationale: "Single binary rollout\."\n\s+selected: go # Inline selection comment/);
  assert.match(locked.output, /# Leading YAML comment that must stay untouched/);

  const unlocked = spliceDecisionStatus(locked.output, "lang", "open", {
    parsedAst: parseMdoAst(locked.output),
  });
  assert.match(unlocked.output, /status: open\n/);

  assert.throws(
    () =>
      spliceDecisionStatus(BASE_DOC, "db", "locked", {
        parsedAst: ast,
        // @ts-expect-error testing unknown option validation
        extraFlag: true,
      }),
    { name: "TypeError", message: /Unknown option 'extraFlag'/ }
  );
  assert.throws(
    () => spliceDecisionStatus(BASE_DOC, "db", "locked", { parsedAst: ast }),
    { message: /Cannot lock decision 'db' when no option is selected/ }
  );
  assert.throws(
    // @ts-expect-error testing invalid status check
    () => spliceDecisionStatus(BASE_DOC, "lang", "archived", { parsedAst: ast }),
    { name: "TypeError", message: /nextStatus must be 'open' or 'locked'/ }
  );
});

test("spliceCommentsUpdate — happy path inserts, replaces, and clears comments preserving unrelated lines, and failure paths", () => {
  const ast = parseMdoAst(BASE_DOC);
  const withComment = spliceCommentsUpdate(
    BASE_DOC,
    [{ id: "c1", target: "lang", text: "Agree on TypeScript", resolved: false }],
    ast
  );
  assert.match(withComment.output, /comments:\n {2}- id: "c1"/);
  assert.match(withComment.output, /# Leading YAML comment that must stay untouched/);

  const replaced = spliceCommentsUpdate(
    withComment.output,
    [{ id: "c1", target: "lang", text: "Resolved after benchmark", resolved: true }],
    parseMdoAst(withComment.output)
  );
  assert.match(replaced.output, /text: "Resolved after benchmark"/);
  assert.match(replaced.output, /resolved: true/);

  const cleared = spliceCommentsUpdate(
    replaced.output,
    [],
    parseMdoAst(replaced.output)
  );
  assert.doesNotMatch(cleared.output, /comments:/);
  assert.match(cleared.output, /Unrelated prose stays byte-for-byte identical\./);

  assert.throws(
    // @ts-expect-error testing invalid comments array
    () => spliceCommentsUpdate(BASE_DOC, "bad-comments", ast),
    { name: "TypeError", message: /comments must be an array/ }
  );
  assert.throws(
    // @ts-expect-error testing invalid parsedAst
    () => spliceCommentsUpdate(BASE_DOC, [], {}),
    { name: "TypeError", message: /valid ParsedMdoAstResult/ }
  );
  assert.throws(
    () =>
      spliceCommentsUpdate(
        BASE_DOC,
        [{ id: "c1", target: "lang", text: "   ", resolved: false }],
        ast
      ),
    { name: "TypeError", message: /text must be a non-empty string/ }
  );
});

test("spliceMaterializeDecisions — selective & full materialization preserve implied state and Decision Records, and failure paths", () => {
  const ast = parseMdoAst(BASE_DOC);

  // Selective materialization of `lang` while keeping `db` (implied sqlite) and `deploy`
  const selective = spliceMaterializeDecisions(BASE_DOC, {
    parsedAst: ast,
    decisionIds: ["lang"],
  });
  assert.equal(selective.isFullyMaterialized, false);
  assert.deepEqual(selective.materializedIds, ["lang"]);
  assert.deepEqual(selective.remainingIds, ["db", "deploy"]);
  assert.match(selective.output, /# Architecture \*\*TypeScript\*\*/);
  assert.match(selective.output, /Target choice label: `<Choice id="lang" \/>` -> TypeScript\./);
  assert.match(selective.output, /TypeScript runtime selected\./);
  assert.doesNotMatch(selective.output, /Go runtime should disappear/);
  assert.match(selective.output, /<When expr="deploy == oci">/);
  assert.match(selective.output, /TypeScript \+ OCI combined notes\./);
  assert.match(selective.output, /# Leading YAML comment that must stay untouched/);
  assert.match(selective.output, /<Decision id="db" \/>/);
  // Implied db: sqlite must have been persisted into remaining db frontmatter before constraint pruning
  const reparsedSelective = parseMdoAst(selective.output);
  assert.equal(reparsedSelective.metadata.decisions.db.selected, "sqlite");

  // Full materialization (including remaining decisions) strips frontmatter and emits Decision Records appendix
  const full = spliceMaterializeDecisions(BASE_DOC, {
    parsedAst: ast,
    onlyLocked: false,
  });
  assert.equal(full.isFullyMaterialized, true);
  assert.equal(full.remainingIds.length, 0);
  assert.doesNotMatch(full.output, /^---/);
  assert.doesNotMatch(full.output, /<Decision /);
  assert.match(full.output, /Target choice label: `<Choice id="lang" \/>` -> TypeScript\./);
  assert.doesNotMatch(full.output, /-> <Choice /);
  assert.doesNotMatch(full.output, /<When /);
  assert.doesNotMatch(full.output, /<Constraint /);
  assert.match(full.output, /## Decision Records/);
  assert.match(full.output, /### Decision — Programming Language: TypeScript/);

  // Explicit appendDecisionRecords: false omits the Decision Records appendix
  const withoutRecords = spliceMaterializeDecisions(BASE_DOC, {
    parsedAst: ast,
    onlyLocked: false,
    appendDecisionRecords: false,
  });
  assert.equal(withoutRecords.isFullyMaterialized, true);
  assert.doesNotMatch(withoutRecords.output, /## Decision Records/);

  // Failure paths
  assert.throws(
    // @ts-expect-error testing invalid options
    () => spliceMaterializeDecisions(BASE_DOC, { parsedAst: ast, unknownOpt: 1 }),
    { name: "TypeError", message: /Unknown option 'unknownOpt'/ }
  );
  assert.throws(
    () =>
      spliceMaterializeDecisions(BASE_DOC, {
        parsedAst: ast,
        // @ts-expect-error testing invalid boolean option
        appendDecisionRecords: "yes",
      }),
    { name: "TypeError", message: /options\.appendDecisionRecords must be a boolean/ }
  );
  assert.throws(
    () => spliceMaterializeDecisions(BASE_DOC, { parsedAst: ast, decisionIds: ["missing"] }),
    { message: /Cannot materialize unknown decision 'missing'/ }
  );

  // Undecided open decision without constraint implication must fail unless allowUndecided: true
  const unconstrainedDoc = BASE_DOC.replace(
    'constraints:\n  - "lang == ts => db == sqlite"\n',
    ""
  ).replace('<Constraint expr="deploy == oci => db == sqlite" />\n\n', "");
  const unconstrainedAst = parseMdoAst(unconstrainedDoc);
  assert.throws(
    () =>
      spliceMaterializeDecisions(unconstrainedDoc, {
        parsedAst: unconstrainedAst,
        decisionIds: ["db"],
      }),
    { message: /no option is selected or implied/ }
  );
});

test("spliceMaterializeDecisions — formats clean Decision Records for optional pros/cons, details, summary, and confidence splits", () => {
  const minimalDoc = `---
title: "Flexible Decision Records Document"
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

  const minimalAst = parseMdoAst(minimalDoc);
  const materialized = spliceMaterializeDecisions(minimalDoc, { parsedAst: minimalAst });
  assert.equal(materialized.isFullyMaterialized, true);
  assert.match(materialized.output, /Running \*\*Realtime Stream\*\* in \*\*Dark\*\* theme\./);
  assert.match(materialized.output, /### Decision — Sync Mode: Realtime Stream/);
  assert.match(materialized.output, /- \*\*Confidence:\*\* 50%/);
  assert.match(materialized.output, /- \*\*Summary:\*\* Sub-second WebSocket fanout\./);
  assert.match(materialized.output, /- \*\*Details:\*\* Max 10k concurrent sockets per node/);
  assert.doesNotMatch(materialized.output, /Accepted Pros:/);
  assert.doesNotMatch(materialized.output, /Accepted Trade-offs:/);
  assert.match(materialized.output, /  - \*\*Hourly Batch\*\*: Confidence: 50%/);
  assert.match(materialized.output, /### Decision — UI Palette: Dark/);
  assert.match(materialized.output, /  - \*\*Light\*\*$/m);
});

test("spliceMaterializeDecisions — emits option attributes in Decision Records and cofactors sum(attr) constraints cleanly", () => {
  const attrDoc = `---
title: "Option Attributes Persistence"
decisions:
  lang:
    label: "Language"
    status: "locked"
    selected: "cpp"
    options:
      cpp:
        label: "C++20"
        attributes:
          cost: 120
          weight: 0.4
          fips_ready: true
      python:
        label: "Python 3.12"
        attributes:
          cost: 40
          weight: 1.2
          fips_ready: false
  store:
    label: "State Store"
    status: "open"
    selected: null
    options:
      rocksdb:
        label: "RocksDB"
        attributes:
          cost: 50
      sqlite:
        label: "SQLite"
        attributes:
          cost: 15
constraints:
  - "sum(cost) <= 180"
---

Engine uses <Decision id="lang" /> with <Decision id="store" />.

<When expr="sum(cost) <= 160">
Low-budget tier enabled.
</When>
`;

  // Partial materialization of locked `lang` cofactors `sum(cost) <= 180` -> `120 + store.cost - 180 <= 0`
  // and cofactors `<When expr="sum(cost) <= 160">` -> `<When expr="120 + store.cost <= 160">`
  const partialAst = parseMdoAst(attrDoc);
  const partialMat = spliceMaterializeDecisions(attrDoc, {
    parsedAst: partialAst,
    onlyLocked: true,
  });
  assert.equal(partialMat.isFullyMaterialized, false);
  assert.match(partialMat.output, /<When expr="120 \+ store\.cost <= 160">/);

  // Re-parsing the partially materialized .mdo validates cleanly
  const reparsed = parseMdoAst(partialMat.output);
  assert.equal(reparsed.constraintGraph.resolved.isSatisfiable, true);

  // Full materialization emits `- **Attributes:** ...` and `Attributes: ...` in Decision Records
  const fullAst = parseMdoAst(attrDoc, { overrides: { store: "sqlite" } });
  const fullMat = spliceMaterializeDecisions(attrDoc, {
    parsedAst: fullAst,
    onlyLocked: false,
  });
  assert.equal(fullMat.isFullyMaterialized, true);
  assert.match(fullMat.output, /- \*\*Attributes:\*\* cost: 120, weight: 0\.4, fips_ready: true/);
  assert.match(
    fullMat.output,
    /  - \*\*Python 3\.12\*\*: Attributes: cost: 40, weight: 1\.2, fips_ready: false/
  );
  assert.match(fullMat.output, /- \*\*Attributes:\*\* cost: 15/);
  assert.match(fullMat.output, /  - \*\*RocksDB\*\*: Attributes: cost: 50/);
  assert.match(fullMat.output, /Low-budget tier enabled\./);
});

test("spliceMaterializeDecisions — keeps <Value> until all referenced decisions are finalized, then replaces with scalar", () => {
  const valueDoc = `---
title: "BOM Materialization"
version: "1.0"
decisions:
  mcu:
    label: "MCU"
    status: locked
    selected: stm32
    rationale: "Pinout"
    options:
      stm32:
        label: "STM32"
        summary: "ARM"
        attributes:
          cost_usd: 4.5
      esp32:
        label: "ESP32"
        summary: "WiFi"
        attributes:
          cost_usd: 2.0
  storage:
    label: "Storage"
    status: open
    selected: null
    rationale: ""
    options:
      flash:
        label: "Flash"
        summary: "NOR"
        attributes:
          cost_usd: 1.5
      sd:
        label: "SD"
        summary: "Card"
        attributes:
          cost_usd: 3.0
---
MCU: <Decision id="mcu" /> (Cost: $<Value>mcu.cost_usd</Value>)
Storage: <Decision id="storage" />
Total BOM cost: $<Value>sum(cost_usd)</Value>
`;

  // Partial materialization (onlyLocked: mcu): mcu.cost_usd is finalized -> 4.5; sum(cost_usd) cofactors mcu's 4.5 into 4.5 + storage.cost_usd
  const partialAst = parseMdoAst(valueDoc);
  const partialMat = spliceMaterializeDecisions(valueDoc, {
    parsedAst: partialAst,
    onlyLocked: true,
  });
  assert.equal(partialMat.isFullyMaterialized, false);
  assert.match(partialMat.output, /MCU: \*\*STM32\*\* \(Cost: \$4\.5\)/);
  assert.match(partialMat.output, /Total BOM cost: \$<Value>4\.5 \+ storage\.cost_usd<\/Value>/);
  const step2Mat = spliceMaterializeDecisions(partialMat.output, {
    parsedAst: parseMdoAst(partialMat.output, { overrides: { storage: "flash" } }),
    onlyLocked: false,
  });
  assert.match(step2Mat.output, /Total BOM cost: \$6/);

  // Full materialization with storage=flash: sum(cost_usd) -> 6
  const fullAst = parseMdoAst(valueDoc, { overrides: { storage: "flash" } });
  const fullMat = spliceMaterializeDecisions(valueDoc, {
    parsedAst: fullAst,
    onlyLocked: false,
  });
  assert.equal(fullMat.isFullyMaterialized, true);
  assert.match(fullMat.output, /Total BOM cost: \$6/);
  assert.doesNotMatch(fullMat.output, /<Value>/);

  // Failure path: cannot materialize in strict mode when referenced decision is undecided
  assert.throws(
    () =>
      spliceMaterializeDecisions(valueDoc, {
        parsedAst: partialAst,
        decisionIds: ["mcu", "storage"],
      }),
    { message: /Cannot materialize decision 'storage' because no option is selected or implied/ }
  );

  // Formatted <Value format="..."> materializes with exact formatted decimal output
  const formattedDoc = valueDoc
    .replace("$<Value>mcu.cost_usd</Value>", "<Value expr=\"mcu.cost_usd\" format=\"$0.00\" />")
    .replace("$<Value>sum(cost_usd)</Value>", "$<Value format=\"0.00\">sum(cost_usd)</Value>");
  const formattedAst = parseMdoAst(formattedDoc, { overrides: { storage: "flash" } });
  const formattedMat = spliceMaterializeDecisions(formattedDoc, {
    parsedAst: formattedAst,
    onlyLocked: false,
  });
  assert.equal(formattedMat.isFullyMaterialized, true);
  assert.match(formattedMat.output, /MCU: \*\*STM32\*\* \(Cost: \$4\.50\)/);
  assert.match(formattedMat.output, /Total BOM cost: \$6\.00/);
  assert.doesNotMatch(formattedMat.output, /<Value/);
});

test("persistence round-trips type: boolean decisions with native YAML true/false/null and materializes", () => {
  const boolDoc = [
    "---",
    'title: "Boolean Persistence"',
    'version: "1.0.0"',
    "decisions:",
    "  has_wifi:",
    '    label: "Wi-Fi Module"',
    "    type: boolean",
    "    status: open",
    "    selected: null",
    "  ota:",
    '    label: "OTA"',
    "    type: boolean",
    "    status: open",
    "    selected: false",
    "constraints:",
    '  - "ota => has_wifi"',
    "---",
    "",
    'Wi-Fi: <Decision id="has_wifi" />. <When expr="has_wifi">Enabled</When><When expr="!has_wifi">Disabled</When>',
    "",
  ].join("\n");

  const ast1 = parseMdoAst(boolDoc);
  const sTrue = spliceDecisionSelection(boolDoc, "has_wifi", true, ast1);
  assert.match(sTrue.output, /has_wifi:[\s\S]*?selected: true\n/);

  const ast2 = parseMdoAst(sTrue.output);
  const sFalse = spliceDecisionSelection(sTrue.output, "has_wifi", "false", ast2);
  assert.match(sFalse.output, /has_wifi:[\s\S]*?selected: false\n/);

  const ast3 = parseMdoAst(sFalse.output);
  const sNull = spliceDecisionSelection(sFalse.output, "has_wifi", null, ast3);
  assert.match(sNull.output, /has_wifi:[\s\S]*?selected: null\n/);

  // Materialize with true selected
  const mat = spliceMaterializeDecisions(sTrue.output, { parsedAst: ast2, onlyLocked: false });
  assert.equal(mat.isFullyMaterialized, true);
  assert.match(mat.output, /Wi-Fi: \*\*True\*\*\./);
  assert.match(mat.output, /Enabled/);
  assert.doesNotMatch(mat.output, /Disabled/);
});

test("persistence round-trips bounded integer/numeric selections (including 0) and materializes scalar numbers in plain .md", () => {
  const numDoc = [
    "---",
    'title: "Numeric Persistence"',
    'version: "1.0.0"',
    "decisions:",
    "  replicas:",
    '    label: "Replicas"',
    "    type: integer",
    "    min: 0",
    "    max: 10",
    "    step: 1",
    "    status: open",
    "    selected: null # inline YAML comment preserved",
    "    rationale: Controls horizontal pod scaling.",
    "  workers:",
    '    label: "Workers"',
    "    values: [2, 4, 8]",
    "    status: open",
    "    selected: 4",
    "constraints:",
    '  - "replicas == 0 => workers == 2"',
    "---",
    "",
    'Scale to <Decision id="replicas" /> replicas (<Choice id="replicas" />) with <Decision id="workers" /> workers (active threads: <Value>replicas * 4</Value>).',
    "",
    '<When expr="replicas == 0">',
    "Scale-to-zero standby active.",
    "</When>",
    '<When expr="replicas >= 1">',
    "Active serving pool.",
    "</When>",
    "",
  ].join("\n");

  // 1. Splice 0 onto replicas and preserve inline YAML comment
  const ast1 = parseMdoAst(numDoc);
  const sZero = spliceDecisionSelection(numDoc, "replicas", 0, ast1);
  assert.match(sZero.output, /selected: 0 # inline YAML comment preserved/);

  // 2. Lock replicas at 0 and workers at 2, then materialize to scalar .md
  const sWorkers2 = spliceDecisionSelection(sZero.output, "workers", 2, parseMdoAst(sZero.output));
  const astLockedReady = parseMdoAst(sWorkers2.output);
  const sLock = spliceDecisionStatus(sWorkers2.output, "replicas", "locked", { parsedAst: astLockedReady });
  assert.match(sLock.output, /status: locked/);

  const fullAst = parseMdoAst(sLock.output);
  const mat = spliceMaterializeDecisions(sLock.output, { parsedAst: fullAst, onlyLocked: false });
  assert.equal(mat.isFullyMaterialized, true);
  assert.match(mat.output, /Scale to 0 replicas \(0\) with 2 workers \(active threads: 0\)\./);
  assert.match(mat.output, /Scale-to-zero standby active\./);
  assert.doesNotMatch(mat.output, /Active serving pool\./);
  assert.match(mat.output, /### Decision — Replicas: 0/);
  assert.match(mat.output, /- \*\*Domain:\*\* \[0, 10\]/);

  // 3. Rejects out-of-domain or non-numeric selection
  assert.throws(() => spliceDecisionSelection(numDoc, "replicas", 99, ast1), /outside allowed domain/);
  assert.throws(() => spliceDecisionSelection(numDoc, "replicas", "4", ast1), { name: "TypeError" });
});

test("persistence round-trips permutation selections (inline & multiline), locks, and materializes ordered Markdown lists + Decision Records", () => {
  const permDoc = [
    "---",
    'title: "Permutation Persistence"',
    'version: "1.0.0"',
    "decisions:",
    "  pipeline:",
    '    label: "Middleware Pipeline"',
    "    type: permutation",
    "    status: open",
    "    selected: null # inline comment preserved",
    '    rationale: "Terminate TLS and short-circuit CORS before JWT verification."',
    "    confidence:",
    "      - order: [tls, cors, auth]",
    "        weight: 80",
    "      - order: [tls, auth, cors]",
    "        weight: 20",
    "    items:",
    "      tls:",
    '        label: "TLS Termination"',
    '        summary: "Decrypt incoming HTTPS traffic."',
    "      cors:",
    '        label: "CORS Preflight"',
    "      auth:",
    '        label: "JWT Auth"',
    "constraints:",
    '  - "pipeline.tls.pos == 1"',
    "---",
    "",
    'Summary sequence: <Choice id="pipeline" />.',
    "",
    '<Decision id="pipeline" />',
    "",
    '<When expr="pipeline.cors before pipeline.auth">',
    "CORS runs ahead of JWT verification.",
    "</When>",
    "",
  ].join("\n");

  // 1. Splice permutation array onto null and preserve inline YAML comment
  const ast1 = parseMdoAst(permDoc);
  const sOrder = spliceDecisionSelection(permDoc, "pipeline", ["tls", "cors", "auth"], ast1);
  assert.match(sOrder.output, /selected: \[tls, cors, auth\] # inline comment preserved/);

  // 2. Also splice cleanly when `selected:` was authored as a multiline block list
  const multilineDoc = permDoc.replace(
    "    selected: null # inline comment preserved",
    "    selected:\n      - tls\n      - auth\n      - cors"
  );
  const sFromMulti = spliceDecisionSelection(
    multilineDoc,
    "pipeline",
    ["tls", "cors", "auth"],
    parseMdoAst(multilineDoc)
  );
  assert.match(sFromMulti.output, /    selected: \[tls, cors, auth\]\n/);
  assert.doesNotMatch(sFromMulti.output, /- auth/);

  // 3. Lock & materialize to standard Markdown ordered list + arrow Choice + Decision Records
  const sLocked = spliceDecisionStatus(sOrder.output, "pipeline", "locked", {
    parsedAst: parseMdoAst(sOrder.output),
  });
  assert.match(sLocked.output, /status: locked/);

  const mat = spliceMaterializeDecisions(sLocked.output, {
    parsedAst: parseMdoAst(sLocked.output),
    onlyLocked: true,
  });
  assert.equal(mat.isFullyMaterialized, true);
  assert.match(mat.output, /Summary sequence: TLS Termination → CORS Preflight → JWT Auth\./);
  assert.match(mat.output, /1\. TLS Termination\n2\. CORS Preflight\n3\. JWT Auth/);
  assert.match(mat.output, /CORS runs ahead of JWT verification\./);
  assert.match(mat.output, /### Decision — Middleware Pipeline: TLS Termination → CORS Preflight → JWT Auth/);
  assert.match(mat.output, /80%/);

  // 4. Rejects invalid permutation selection
  assert.throws(
    () => spliceDecisionSelection(permDoc, "pipeline", ["tls", "cors"], ast1),
    /valid permutation/
  );
});

test("persistence & materialization for Mode B <Permutation>/<Item> preserves stationary prose, nested tags, and exact inner formatting", () => {
  const modeBDoc = [
    "---",
    'title: "Mode B Architecture Spec"',
    'version: "1.0.0"',
    "decisions:",
    "  slo:",
    '    label: "Latency SLO"',
    "    status: open",
    "    selected: p99_50ms",
    "    options:",
    "      p99_50ms:",
    '        label: "p99 < 50ms"',
    "      best_effort:",
    '        label: "Best-effort"',
    "  section_order:",
    '    label: "Document Section Order"',
    "    type: permutation",
    "    status: open",
    "    selected: null",
    "    confidence:",
    "      - order: [context, threat_model, architecture, rollout]",
    "        weight: 70",
    "      - order: [context, rollout, threat_model, architecture]",
    "        weight: 30",
    "    items: [context, threat_model, architecture, rollout]",
    "constraints:",
    '  - "section_order.context.pos == 1"',
    '  - "section_order.threat_model before section_order.architecture"',
    "---",
    "",
    "<Permutation id=\"section_order\">",
    "  <Item id=\"context\">",
    "  ## Context & Goals",
    "  Define latency SLOs targeting <Decision id=\"slo\" /> across regions.",
    "  </Item>",
    "",
    "Transition note anchored between slot 1 and slot 2.",
    "",
    "  <Item id=\"threat_model\">",
    "  ## Threat Model",
    "  Identify token replay boundaries.",
    "  </Item>",
    "  <Item id=\"architecture\">",
    "  ## Architecture",
    "  <When expr=\"slo == p99_50ms\">",
    "  Use edge cache replication.",
    "  </When>",
    "  </Item>",
    "  <Item id=\"rollout\">",
    "  ## Rollout Plan",
    "  Canary 5% traffic.",
    "  </Item>",
    "</Permutation>",
    "",
  ].join("\n");

  // 1. Reordering in frontmatter leaves raw body <Item> order untouched
  const ast1 = parseMdoAst(modeBDoc);
  const reordered = spliceDecisionSelection(
    modeBDoc,
    "section_order",
    ["context", "rollout", "threat_model", "architecture"],
    ast1
  );
  assert.match(
    reordered.output,
    /selected: \[context, rollout, threat_model, architecture\]/
  );
  const bodySlice = reordered.output.slice(reordered.output.indexOf("<Permutation"));
  assert.ok(
    bodySlice.indexOf('<Item id="threat_model">') < bodySlice.indexOf('<Item id="rollout">')
  );

  // 2. Partial materialization: materialize only `slo` while keeping <Permutation>/<Item> interactive
  const partialSlo = spliceMaterializeDecisions(reordered.output, {
    parsedAst: parseMdoAst(reordered.output),
    decisionIds: ["slo"],
  });
  assert.equal(partialSlo.isFullyMaterialized, false);
  assert.match(partialSlo.output, /<Permutation id="section_order">/);
  assert.match(partialSlo.output, /targeting \*\*p99 < 50ms\*\* across regions/);
  assert.match(partialSlo.output, /Use edge cache replication\./);
  assert.doesNotMatch(partialSlo.output, /<When expr=/);

  // 3. Partial materialization: materialize only `section_order` while keeping nested <Decision id="slo" /> open
  const partialPerm = spliceMaterializeDecisions(reordered.output, {
    parsedAst: parseMdoAst(reordered.output),
    decisionIds: ["section_order"],
  });
  assert.equal(partialPerm.isFullyMaterialized, false);
  assert.doesNotMatch(partialPerm.output, /<Permutation/);
  assert.doesNotMatch(partialPerm.output, /<\/?Item/);
  assert.match(partialPerm.output, /<Decision id="slo" \/>/);
  const outPerm = partialPerm.output;
  assert.ok(outPerm.indexOf("## Context & Goals") < outPerm.indexOf("Transition note anchored between slot 1 and slot 2."));
  assert.ok(outPerm.indexOf("Transition note anchored between slot 1 and slot 2.") < outPerm.indexOf("## Rollout Plan"));
  assert.ok(outPerm.indexOf("## Rollout Plan") < outPerm.indexOf("## Threat Model"));
  assert.ok(outPerm.indexOf("## Threat Model") < outPerm.indexOf("## Architecture"));

  // 4. Full materialization unwraps everything cleanly and generates Decision Records with heading-derived labels
  const fullMat = spliceMaterializeDecisions(reordered.output, {
    parsedAst: parseMdoAst(reordered.output),
    onlyLocked: false,
  });
  assert.equal(fullMat.isFullyMaterialized, true);
  assert.doesNotMatch(fullMat.output, /<Permutation|<Item|<Decision|<When/);
  assert.match(fullMat.output, /targeting \*\*p99 < 50ms\*\* across regions/);
  assert.match(fullMat.output, /Use edge cache replication\./);
  assert.match(
    fullMat.output,
    /### Decision — Document Section Order: Context & Goals → Rollout Plan → Threat Model → Architecture/
  );
  assert.match(fullMat.output, /- \*\*Confidence:\*\* 30%/);
});

test("spliceMaterializeDecisions — emits normalized Confidence in numeric Decision Records when selected matches a confidence entry (issue #80)", () => {
  const src = [
    "---",
    'title: "Numeric Confidence Materialization"',
    "decisions:",
    "  ingest_workers:",
    '    label: "Ingest Workers"',
    "    type: integer",
    "    status: locked",
    "    selected: 4",
    "    min: 2",
    "    max: 16",
    "    step: 2",
    "    confidence:",
    "      - { value: 4, weight: 70 }",
    "      - { value: 8, weight: 30 }",
    "  batch_size:",
    '    label: "Batch Size"',
    "    type: integer",
    "    status: locked",
    "    selected: 64",
    "    values: [8, 16, 32, 64]",
    "    confidence:",
    "      - { value: 16, weight: 80 }",
    "      - { value: 32, weight: 20 }",
    "---",
    "",
    'Run <Decision id="ingest_workers" /> workers with batch <Decision id="batch_size" />.',
    "",
  ].join("\n");

  const mat = spliceMaterializeDecisions(src, {
    parsedAst: parseMdoAst(src),
    onlyLocked: true,
  });
  assert.equal(mat.isFullyMaterialized, true);
  assert.match(mat.output, /### Decision — Ingest Workers: 4\n- \*\*Status:\*\* Locked\n- \*\*Confidence:\*\* 70%/);
  // Selected value 64 is not in batch_size.confidence, so no Confidence line is emitted for it
  assert.match(mat.output, /### Decision — Batch Size: 64\n- \*\*Status:\*\* Locked\n- \*\*Domain:\*\* \[8, 16, 32, 64\]/);
});

test("spliceMaterializeDecisions — cyclic permutation Choice loop closure, partial When cofactoring, Value indicator product, and Decision Records (issue #81)", () => {
  const src = [
    "---",
    'title: "Cyclic Tour Materialization"',
    "decisions:",
    "  travel_by_air:",
    '    label: "Travel by Air"',
    "    type: boolean",
    "    status: locked",
    "    selected: true",
    "  city_order:",
    '    label: "City Tour"',
    "    type: permutation",
    "    cyclic: true",
    "    status: open",
    "    selected: [florence, venice, milan, rome]",
    "    items:",
    '      rome: { label: "Rome" }',
    '      florence: { label: "Florence" }',
    '      venice: { label: "Venice" }',
    '      milan: { label: "Milan" }',
    "constraints:",
    '  - "275 * travel_by_air * (city_order.rome adjacent city_order.florence) <= 900"',
    "---",
    "",
    'Active loop: <Choice id="city_order" />.',
    "",
    'Leg cost: $<Value format="0.00">275 * travel_by_air * (city_order.rome adjacent city_order.florence)</Value>.',
    "",
    '<When expr="travel_by_air && (city_order.rome next city_order.florence)">',
    "Rome wraps directly back to Florence on the return leg.",
    "</When>",
    "",
  ].join("\n");

  // 1. Partial materialization of locked travel_by_air=true cofactors <When> to `city_order.rome next city_order.florence`
  const partial = spliceMaterializeDecisions(src, {
    parsedAst: parseMdoAst(src),
    onlyLocked: true,
  });
  assert.equal(partial.isFullyMaterialized, false);
  assert.match(partial.output, /<When expr="city_order\.rome next city_order\.florence">/);

  // 2. Full materialization unwraps the wrap-around <When>, materializes <Choice /> with loop closure,
  //    resolves <Value> to 275.00, and formats the Decision Record header with loop closure
  const full = spliceMaterializeDecisions(src, {
    parsedAst: parseMdoAst(src),
    onlyLocked: false,
  });
  assert.equal(full.isFullyMaterialized, true);
  assert.match(full.output, /Active loop: Florence → Venice → Milan → Rome → Florence\./);
  assert.match(full.output, /Leg cost: \$275\.00\./);
  assert.match(full.output, /Rome wraps directly back to Florence on the return leg\./);
  assert.match(
    full.output,
    /### Decision — City Tour: Florence → Venice → Milan → Rome → Florence/
  );
});

test("CRIT-02: spliceMaterializeDecisions cofactors cross-decision constraints instead of deleting them", () => {
  const src = [
    "---",
    'title: "Cross-Decision Constraint Cofactoring"',
    "decisions:",
    "  lang:",
    '    label: "Language"',
    "    status: locked",
    "    selected: cpp",
    "    options:",
    "      cpp:",
    '        label: "C++20"',
    "        attributes:",
    "          cost: 120",
    "      python:",
    '        label: "Python"',
    "        attributes:",
    "          cost: 40",
    "  store:",
    '    label: "Store"',
    "    status: open",
    "    selected: null",
    "    options:",
    "      rocksdb:",
    '        label: "RocksDB"',
    "        attributes:",
    "          cost: 50",
    "      postgres:",
    '        label: "Postgres"',
    "        attributes:",
    "          cost: 30",
    "      duckdb:",
    '        label: "DuckDB"',
    "        attributes:",
    "          cost: 25",
    "      sqlite:",
    '        label: "SQLite"',
    "        attributes:",
    "          cost: 15",
    "  replicas:",
    '    label: "Replicas"',
    "    type: integer",
    "    status: locked",
    "    selected: 6",
    "    min: 1",
    "    max: 8",
    "  workers:",
    '    label: "Workers"',
    "    type: integer",
    "    status: open",
    "    selected: null",
    "    min: 1",
    "    max: 8",
    "constraints:",
    "  # Keep YAML comment above constraints",
    '  - "lang == cpp => store != sqlite"',
    '  - "sum(cost) <= 160"',
    '  - "lang == python => store == sqlite"',
    "---",
    "",
    'Using <Decision id="lang" />, <Decision id="store" />, <Decision id="replicas" />, <Decision id="workers" />.',
    "",
    '<Constraint expr="replicas + workers <= 8" />',
    "",
  ].join("\n");

test("HIGH-06: spliceMaterializeDecisions preserves frontmatter YAML comments and avoids duplicating body <Constraint /> into frontmatter", () => {
  const src = [
    "---",
    'title: "Mixed Frontmatter and Body Constraints"',
    "decisions:",
    "  a:",
    '    label: "A"',
    "    type: boolean",
    "    status: locked",
    "    selected: true",
    "  b:",
    '    label: "B"',
    "    type: boolean",
    "    status: open",
    "    selected: null",
    "  c:",
    '    label: "C"',
    "    type: boolean",
    "    status: open",
    "    selected: null",
    "constraints:",
    "  # Comment above surviving frontmatter constraint",
    '  - "a == true"',
    '  - "b == true || c == true"',
    "---",
    "",
    'Decisions: <Decision id="a" />, <Decision id="b" />, <Decision id="c" />.',
    "",
    '<Constraint expr="!(b == true && c == true)" />',
    "",
  ].join("\n");

  const partial = spliceMaterializeDecisions(src, {
    parsedAst: parseMdoAst(src),
    onlyLocked: true,
  });
  assert.equal(partial.isFullyMaterialized, false);
  assert.match(partial.output, /# Comment above surviving frontmatter constraint/);
  // Body <Constraint /> must stay in body only and NEVER be copied into frontmatter constraints:
  const [fmPart, bodyPart] = partial.output.split(/\n---\n/);
  assert.doesNotMatch(fmPart, /!\(b == true && c == true\)/);
  assert.match(fmPart, /- "b == true \|\| c == true"/);
  assert.match(bodyPart, /<Constraint expr="!\(b == true && c == true\)" \/>/);
  assert.equal(parseMdoAst(partial.output).constraintGraph.resolved.isSatisfiable, true);
});



  const partial = spliceMaterializeDecisions(src, {
    parsedAst: parseMdoAst(src),
    onlyLocked: true,
  });
  assert.equal(partial.isFullyMaterialized, false);
  // Tautological constraint `lang == python => store == sqlite` (false => ...) is dropped,
  // while residual constraints on `store` and `workers` are cofactored and preserved!
  assert.match(partial.output, /# Keep YAML comment above constraints/);
  assert.match(partial.output, /- "store != sqlite"/);
  assert.match(partial.output, /- "120 \+ store\.cost <= 160"/);
  assert.doesNotMatch(partial.output, /lang == python/);
  assert.match(partial.output, /<Constraint expr="6 \+ workers <= 8" \/>/);

  const reparsed = parseMdoAst(partial.output);
  assert.equal(reparsed.constraintGraph.resolved.isSatisfiable, true);
  assert.equal(reparsed.metadata.decisions.store.selected, null);
  assert.equal(
    parseMdoAst(partial.output, { overrides: { store: "sqlite" } }).constraintGraph.resolved.isSatisfiable,
    false
  );
  assert.equal(
    parseMdoAst(partial.output, { overrides: { store: "rocksdb" } }).constraintGraph.resolved.isSatisfiable,
    false
  );
  assert.equal(
    parseMdoAst(partial.output, { overrides: { store: "postgres" } }).constraintGraph.resolved.isSatisfiable,
    true
  );
  assert.equal(
    parseMdoAst(partial.output, { overrides: { store: "duckdb" } }).constraintGraph.resolved.isSatisfiable,
    true
  );
  assert.deepEqual(reparsed.constraintGraph.resolved.numericBounds?.workers, {
    min: 1,
    max: 2,
    viableValues: [1, 2],
  });
});

test("CRIT-03: spliceMaterializeDecisions cofactors explicit <Value> refs and eliminated const_bool values: macros cleanly", () => {
  const src = [
    "---",
    'title: "Partial Value Cofactoring"',
    "decisions:",
    "  lang:",
    '    label: "Language"',
    "    status: locked",
    "    selected: cpp",
    "    options:",
    "      cpp:",
    '        label: "C++20"',
    "        attributes:",
    "          cost: 4.5",
    "      python:",
    '        label: "Python"',
    "        attributes:",
    "          cost: 2.0",
    "  storage:",
    '    label: "Storage"',
    "    status: open",
    "    selected: null",
    "    options:",
    "      flash:",
    '        label: "Flash"',
    "        attributes:",
    "          cost: 1.5",
    "      sd:",
    '        label: "SD"',
    "        attributes:",
    "          cost: 3.0",
    "  replicas:",
    '    label: "Replicas"',
    "    type: integer",
    "    status: open",
    "    selected: null",
    "    min: 1",
    "    max: 4",
    "values:",
    '  is_cpp: "lang == cpp"',
    "---",
    "",
    'Explicit sum: <Value format="$0.00">lang.cost + storage.cost</Value>',
    'Self-closing: <Value expr="lang.cost + storage.cost" format="$0.00" />',
    'Macro bonus: <Value>10 * is_cpp + replicas</Value>',
    "",
  ].join("\n");

  const partial = spliceMaterializeDecisions(src, {
    parsedAst: parseMdoAst(src),
    onlyLocked: true,
  });
  assert.equal(partial.isFullyMaterialized, false);
  assert.doesNotMatch(partial.output, /\bvalues:/);
  assert.match(partial.output, /Explicit sum: <Value format="\$0\.00">4\.5 \+ storage\.cost<\/Value>/);
  assert.match(partial.output, /Self-closing: <Value expr="4\.5 \+ storage\.cost" format="\$0\.00" \/>/);
  assert.match(partial.output, /Macro bonus: <Value>10 \+ replicas<\/Value>/);

  // Re-parsing and finalizing step 2 succeeds without dangling references and yields exact totals
  const reparsed = parseMdoAst(partial.output, {
    overrides: { storage: "flash", replicas: 3 },
  });
  const finalMat = spliceMaterializeDecisions(partial.output, {
    parsedAst: reparsed,
    onlyLocked: false,
  });
  assert.equal(finalMat.isFullyMaterialized, true);
  assert.match(finalMat.output, /Explicit sum: \$6\.00/);
  assert.match(finalMat.output, /Self-closing: \$6\.00/);
  assert.match(finalMat.output, /Macro bonus: 13/);
});

test("HIGH-07: persistence edits inline flow-map decisions in place without corrupting YAML", () => {
  const inlineDoc = [
    "---",
    'title: "Inline Flow Map"',
    'version: "1.0.0"',
    "decisions:",
    '  flag: { label: "Flag", type: boolean, status: open, selected: null }',
    '  bare: { label: "Bare", type: boolean, status: open }',
    "---",
    "",
    'Flag: <Decision id="flag" />. Bare: <Decision id="bare" />.',
    "",
  ].join("\n");

  const ast = parseMdoAst(inlineDoc);
  assert.equal(typeof ast.frontmatterOffsets.decisions.flag.inlineMapCloseOffset, "number");

  // Update an existing inline field.
  const sel = spliceDecisionSelection(inlineDoc, "flag", true, ast);
  assert.match(sel.output, /flag: \{ label: "Flag", type: boolean, status: open, selected: true \}\n/);
  const selAst = parseMdoAst(sel.output);
  assert.equal(String(selAst.metadata.decisions.flag.selected), "true");

  // Insert omitted fields into an inline map.
  const selBare = spliceDecisionSelection(inlineDoc, "bare", false, ast);
  assert.match(selBare.output, /bare: \{ label: "Bare", type: boolean, status: open, selected: false \}\n/);
  assert.equal(String(parseMdoAst(selBare.output).metadata.decisions.bare.selected), "false");

  const locked = spliceDecisionStatus(inlineDoc, "bare", "locked", {
    parsedAst: ast,
    selected: true,
    rationale: "Because, reasons",
  });
  assert.match(
    locked.output,
    /bare: \{ label: "Bare", type: boolean, status: locked, selected: true, rationale: "Because, reasons" \}\n/
  );
  const lockedAst = parseMdoAst(locked.output);
  assert.equal(lockedAst.metadata.decisions.bare.status, "locked");
  assert.equal(String(lockedAst.metadata.decisions.bare.selected), "true");
  assert.equal(lockedAst.metadata.decisions.bare.rationale, "Because, reasons");
  assert.equal(lockedAst.metadata.decisions.flag.selected, null);

  // Updating existing status/selected on an inline map keeps the rest intact.
  const lockedFlag = spliceDecisionStatus(sel.output, "flag", "locked", { parsedAst: selAst });
  assert.match(lockedFlag.output, /flag: \{ label: "Flag", type: boolean, status: locked, selected: true \}\n/);

  // Partial materialization removes just the inline decision line.
  const lockedFlagAst = parseMdoAst(lockedFlag.output);
  const mat = spliceMaterializeDecisions(lockedFlag.output, {
    parsedAst: lockedFlagAst,
    decisionIds: ["flag"],
  });
  assert.equal(mat.isFullyMaterialized, false);
  assert.doesNotMatch(mat.output, /flag: \{/);
  assert.match(mat.output, /bare: \{ label: "Bare", type: boolean, status: open \}\n/);
  assert.match(mat.output, /Flag: \*\*True\*\*\./);
  const matAst = parseMdoAst(mat.output);
  assert.deepEqual(Object.keys(matAst.metadata.decisions), ["bare"]);
});

test("HIGH-08: preserveFrontmatter keeps a valid .mdo header when materializing the final decision", () => {
  const doc = [
    "---",
    'title: "Final Decision"',
    'version: "1.0.0"',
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
    "constraints:",
    '  - "lang != go"',
    "comments:",
    "  - id: c1",
    "    target: lang",
    '    text: "Looks good"',
    "    resolved: false",
    "---",
    "",
    'Use <Decision id="lang" />. <When expr="lang == go">Go only.</When><When expr="lang == ts">TS only.</When>',
    "",
  ].join("\n");
  const ast = parseMdoAst(doc);
  const res = spliceMaterializeDecisions(doc, {
    parsedAst: ast,
    decisionIds: ["lang"],
    preserveFrontmatter: true,
  });
  assert.equal(res.isFullyMaterialized, false);
  assert.deepEqual(res.remainingIds, []);
  assert.match(res.output, /^---\ntitle: "Final Decision"\nversion: "1\.0\.0"\ndecisions: \{\}\ncomments:\n/);
  assert.doesNotMatch(res.output, /constraints:/);
  assert.doesNotMatch(res.output, /Decision Records/);
  assert.match(res.output, /Use \*\*TypeScript\*\*\./);
  assert.match(res.output, /TS only\./);
  assert.doesNotMatch(res.output, /Go only\./);

  // Result must still parse as a valid .mdo document.
  const reparsed = parseMdoAst(res.output);
  assert.deepEqual(reparsed.metadata.decisions, {});
  assert.equal(reparsed.metadata.comments?.length, 1);

  // Without preserveFrontmatter the legacy full-strip behaviour is unchanged.
  const full = spliceMaterializeDecisions(doc, { parsedAst: ast, decisionIds: ["lang"] });
  assert.equal(full.isFullyMaterialized, true);
  assert.doesNotMatch(full.output, /^---/);

  assert.throws(
    () => spliceMaterializeDecisions(doc, { parsedAst: ast, preserveFrontmatter: "yes" }),
    /preserveFrontmatter must be a boolean/
  );
});
