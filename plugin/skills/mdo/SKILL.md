---
name: mdo
description: Author, validate, review comments, and materialize interactive .mdo and .opt.md documents with inline decision dropdowns and SAT constraints.
---

# MDO Interactive Documents (`.mdo` / `.opt.md`)

Use this skill when creating, editing, validating, reviewing comments in, or materializing interactive `.mdo` / `.opt.md` documents in **any** workspace:

- **`.mdo`** (*Markdown with Optionality*) — primary default extension for MDO documents.
- **`.opt.md`** — compound alias for zero-config compatibility with platforms that only render `.md` files (GitHub, GitLab, Obsidian).
- **`.md`** — compiled/materialized output only; plain `.md` files are rejected as MDO inputs.

## Strict Schema & Syntax Rules

Authoring errors fail fast during validation. Follow every rule below literally:

### 1. YAML Frontmatter Rules
- **Fence placement:** Start on **line 1** with `---` and close with `---`. Frontmatter cannot be empty and must parse to a key-value mapping.
- **Indentation:** Use **2-space indentation** (multiples of 2 spaces). **Tabs (`\t`) are forbidden.**
- **Quoting:** Always double-quote any scalar string containing `": "` (e.g., `auth_header: "Authorization: Bearer <token>"`), `#`, or leading/trailing whitespace.
- **Bare mapping keys:** Always write YAML mapping keys as bare unquoted identifiers (write `true:` / `false:`, never quoted `"true":` / `"false":` — quoted YAML mapping keys fail validation).
- **No dangling empty keys:** Never leave `key:` without a scalar value or nested block; use `""`, `[]`, or `{}` explicitly.
- **Inline collections:** Inline arrays (`["a", "b"]` or `[8, 16, 32]`) accept non-empty strings or finite numbers with no trailing commas; inline maps (`{ a: 70, b: 30 }`) accept scalar values only.

### 2. Identifiers (`^[a-z][a-z0-9_]*$`)
- Every `<decisionId>` under `decisions` and every `<optionId>` under `decisions.<id>.options` **must match `^[a-z][a-z0-9_]*$`** (lowercase ASCII letter followed only by lowercase letters, digits, or underscores).
- **Never use hyphens (`-`), uppercase letters, spaces, or leading digits** in decision or option IDs (write `state_store` and `jwt_oidc`, never `state-store` or `jwt-oidc`).

### 3. Top-Level Metadata Fields
- `title` *(required)*: non-empty string.
- `version` *(optional, default `"0.1.0"`)*: non-empty string when provided.
- `decisions` *(required)*: mapping of `<decisionId>` -> decision definition.
- `values` *(optional)*: mapping of `<valueId>` (`^[a-z][a-z0-9_]*$`, disjoint from `decisions` IDs and reserved keywords `sum`, `pos`, `before`, `after`, `next`, `adjacent`, `true`, `false`) -> non-empty expression string (or finite number). Macros can compose other `values` entries as an acyclic DAG (cycles fail validation) and are usable across `constraints:`, `<Constraint>`, `<When>`, and `<Value>` (non-linear macros like `sum(kcal) / people` work in `<Value>` and fail fast if used in SAT constraints or `<When>`).
- `constraints` *(optional)*: `string[]` of non-empty boolean or Pseudo-Boolean (weighted linear) constraint formulas.
- `comments` *(optional)*: array of `{ id, target, text, resolved?, quote?, author?, created_at? }` where `id`, `target` (`"general"` or `<decisionId>`), and `text` are non-empty strings and `resolved` is a boolean (default `false`).

### 4. Decision Object (`decisions.<decisionId>`)
- `label` *(required)*: non-empty string shown on the decision pill or reorderable card.
- `type` *(optional)*: `"select"` (default; `"choice"` accepted as a deprecated alias), `"boolean"`, `"integer"`, `"number"` (inferred when `min`/`max` or `values` is provided without `options`), or `"permutation"` (inferred when `items` is provided without `options`/`min`/`max`/`values`).
- `status` *(required)*: `"open"` or `"locked"`.
- `selected` *(required non-null when `status: "locked"`)*: defined `<optionId>` string (`"select"`), `true`/`false` (`"boolean"`), in-domain number (`"integer"` / `"number"`), exact permutation `string[]` of all item IDs (`"permutation"`, e.g., `[tls, cors, auth]`), or `null`. **`status: "locked"` with `selected: null` (or omitted) fails validation.**
- `rationale` *(optional)*: string explaining the decision recommendation or lock reason.
- `confidence` *(optional)*:
  - On `"select"` / `"boolean"`: mapping of defined `<optionId>` -> non-negative finite number (`>= 0`) with a **positive total (`> 0`)**, normalized to `0%–100%` (e.g., `{ redis_cluster: 70, local_lru: 30 }`).
  - On `"integer"` / `"number"`: non-empty list of `{ value: <number>, weight: <number> }` entries with distinct in-domain numbers (respecting `integer` type, `min`/`max`/`step` grid alignment, or `values` membership), finite non-negative weights (`>= 0`), and a **positive total (`> 0`)**, normalized to `0%–100%` advisory badges/markers in `Preview` and Decision Records without affecting SAT/PB constraints or committing `selected` when `selected: null` (e.g., `- { value: 4, weight: 70 }`).
  - On `"permutation"`: non-empty list of `{ order: [...], weight: <number> }` entries with valid permutations and a **positive total (`> 0`)**, normalized to `0%–100%` preset chips (when `selected: null`, the top SAT-viable preset is surfaced in `Preview`).
- `options` *(required for `"select"`)*: mapping containing **at least 2 options** (`>= 2` entries; single-option maps fail validation). Optional bare `true:`/`false:` metadata overrides (`summary`, `details`, `pros`, `cons`, `attributes`) on `"boolean"` (write `true:` / `false:`, never quoted `"true":` / `"false":` — quoted YAML mapping keys fail validation); forbidden on `"integer"` / `"number"` / `"permutation"`.
- **Bounded integer / numeric fields (`type: "integer" | "number"`):** define either `min` & `max` (`max > min`, optional positive `step` defaulting to `1` where `max - min` is an exact multiple of `step`) **or** `values: [n1, n2, ...]` (`>= 2` distinct numbers, mutually exclusive with `min`/`max`/`step`), plus optional per-unit `attributes`. Numeric `<Decision />` and `<Choice />` tags render an interactive stepper + range slider with live feasible `[min, max]` bounds and materialize to plain scalar numbers in `.md`.
- **Permutation / ordering fields (`type: "permutation"`):** define `items` (`2 <= N <= 10` entries, keys matching `^[a-z][a-z0-9_]*$`) and optional boolean `cyclic` (default `false` for a linear path `1 -> N`; `true` for a Hamiltonian cycle `1 -> ... -> N -> 1` wrapping slot `N` back to `1`; forbidden on non-permutation decisions). Choose the mode that fits the document:
  - **Mode A (compact ordered list card):** define `items` as a map (each with required `label` and optional `summary`, `details`, `pros`, `cons`, `attributes`, and `pinned: <1..N>`; `pos` is reserved and forbidden in `attributes`) and render `<Decision id="d" />` (`1. <Label>\n2. <Label>` in `.md`).
  - **Mode B (swappable paragraphs/sections, interleaved stationary prose, or sortable inline `<Decision />` / boolean chips):** define `items` as an array of item IDs (`[context, threat_model, architecture, rollout]`, or a map if you want custom labels without leading headings or explicit `pinned: <1..N>` anchors) and pair it with `<Permutation id="d"><Item id="...">...</Item></Permutation>` in the body. **Never emulate section swapping with repeated `<When expr="d.item.pos == N">` slots.** On materialization, `<Permutation>`/`<Item>` unwrap in resolved order (with leading headings auto-populating labels). `<Choice id="d" />` renders `<Label 1> → <Label 2> → ...`. **Do not place a redundant `<Choice id="d" />` (e.g., `Current sequence: <Choice id="d" />`) immediately above `<Permutation id="d">`** — the `<Permutation>` block already displays the active order directly. Reserve `<Choice id="d" />` on permutations for distant summary references (such as an Executive Summary sentence or overview table far from `<Permutation>`), and keep permutation item labels concise (short titles rather than parenthetical telemetry strings).
  - **Explicit item pinning (`pinned: <1..N>`):** On map-style `items.<itemId>`, declare `pinned: <1..N>` (unique 1-based integer slot, leaving at least 2 items unpinned) for intentional fixed anchors that constraints or Mode-A numbering must reference (e.g., a midpoint checkpoint at slot 3 of 5). For immovable intro/outro/interleaved prose that constraints do not reference, place it outside `<Item>` (Mode B stationary prose) instead. Pinned items are locked from drag-and-drop in the UI; undeclared unconditional pins (e.g., bare `p.a.pos == 1` in `constraints:` without `pinned: 1`) fail `validate --strict` (use conditional guards like `strict_mode == true => p.a.pos == 1` when pinning is conditional).

### 5. Option Object (`decisions.<decisionId>.options.<optionId>`)
- `label` *(required for `"select"`; optional/omitted for `"boolean"`)*: non-empty string. Boolean decisions use the parent decision's `label` in pills, condition chips, and hover cards, so omit redundant `label:` fields on `options.true` / `options.false`.
- `summary` *(optional)*: string.
- `details`, `pros`, `cons` *(optional)*: `string[]` where **every entry must be a non-empty string** (`[]` or omitted is valid; empty `""` entries fail validation).
  - Use `summary` + `details` (`string[]`) for neutral facts/parameters, and include `pros` and/or `cons` (`string[]`) only when genuine trade-offs exist—never invent filler downsides on simple choices.
- `attributes` *(optional)*: mapping of `<attributeId>` (`^[a-z][a-z0-9_]*$`) -> finite `number`, non-empty `string`, or `boolean` (e.g., `{ cost: 120, weight: 0.4, fips_ready: true }`). Rendered as compact pills in option hover cards and Decision Records; `null`, arrays, nested objects, or `NaN`/`Infinity` fail validation.

### 6. Inline Body Tags & Boolean Formulas
- Use exact tag names and **double-quoted** JSX attributes (`key="value"`, never single quotes):
  - `<Decision id="<decisionId>" />` — **must be self-closing (`/>`)**; accepts only `id`.
  - `<Choice id="<decisionId>" />` — **must be self-closing (`/>`)**; accepts only `id` and renders the selected option's `label` (or `<Label 1> → <Label 2> → ...` for permutations, appending `→ <Label 1>` when `cyclic: true`; for Mode B, use only in distant summaries, never redundantly right above `<Permutation>`). Use `<When expr="...">...</When>` for conditional fields or derived values.
  - `<Constraint expr="<booleanExpr>" />` — **must be self-closing (`/>`)**; accepts only `expr`.
  - `<Value><expr></Value>` (or `<Value expr="<expr>" />`, with optional `format="0.00"` / `"$0.00"` / `".2f"` / `"fixed:2"`) — renders a live-computed arithmetic/attribute expression supporting `+`, `-`, `*`, and `/` (e.g., `sum(cost_usd)`, `auth_mode.cost + 10`, `sum(kcal) / people`), showing a `min – max` range while participating decisions are open and the exact scalar once resolved (and materialized to the formatted scalar once all referenced decisions are finalized).
  - `<When expr="<booleanExpr>">...</When>` — **must NOT be self-closing**; requires matching `</When>` (with no attributes) and accepts only `expr`. **Always place a blank line before `</When>` when the preceding line is inside a Markdown bullet or numbered list** (otherwise CommonMark absorbs `</When>` into the list item). Adjacent contingent blocks verified as mutually exclusive by SAT automatically collapse into a 1-line `1 of k` / `0–1 of k` switcher in **`Preview`** and simplify during partial materialization.
  - `<Permutation id="<decisionId>">...</Permutation>` & `<Item id="<itemId>">...</Item>` — paired block tags (**must NOT be self-closing**; accept only `id`) for Mode B swappable Markdown paragraphs/sections, stationary interleaved prose (e.g., fixed host segments between swappable songs), or sortable inline `<Decision />` / boolean chips. **Always place a blank line before `</Item>` when the preceding line is inside a Markdown bullet or numbered list** (otherwise CommonMark absorbs `</Item>` into the list item). Every `<Permutation id="d">` must contain exact 1-to-1 `<Item>` children matching `decisions.d.items` (stationary Markdown prose between `<Item>` slots and nested MDO tags inside `<Item>` are preserved). Always prefer `<Permutation>`/`<Item>` over duplicated `<When expr="d.item.pos == N">` slots.
- **Skip zones:** Tags inside fenced code blocks (```` ``` ````, `~~~`) and inline backtick spans (`` `...` ``) are ignored as literal code. Never wrap live `<Decision />` or `<Choice />` tags in backticks.
- **Boolean & Pseudo-Boolean formula grammar** (`constraints:`, `<Constraint expr="..." />`, `<When expr="...">`):
  - Atoms: `<decisionId> == <optionId>` and `<decisionId> != <optionId>` using **bare unquoted identifiers** (write `auth_mode == jwt_oidc`, never `auth_mode == 'jwt_oidc'`).
  - Boolean operators: `!`, `&&`, `||`, `=>`, `<=>`, parentheses `(...)`.
  - Pseudo-Boolean (weighted linear) & permutation operators: numeric weights, named frontmatter `values:` macros (`tour_km <= 1200`, `is_long_trip => nights >= 6`), Boolean-indicator products `c * b1 * b2 * ...` (`275 * travel_by_air * (city_order.rome adjacent city_order.florence) <= 900`, folded over `{0, 1}` as `c * (b1 && b2 && ...)` while multi-valued numeric products like `nights * rate` are rejected in constraints), bare bounded integer/numeric decision variables (`replicas * 2.5 <= 15`, `replicas == 4`), 1-based item positions `<permId>.<item>.pos` and `pos(<permId>.<item>)` (`strict_mode == true => pipeline.tls.pos == 1`, `pipeline.auth.pos == pipeline.cors.pos + 1`), item precedence `<permId>.<a> before <permId>.<b>` and `<permId>.<a> after <permId>.<b>`, consecutive item transitions `<permId>.<a> next <permId>.<b>` (directed, wrapping `(N, 1)` when `cyclic: true`) and `<permId>.<a> adjacent <permId>.<b>` (undirected `a next b || b next a`), item attributes `<permId>.<item>.<attr>`, `+`, `-`, `*`, per-decision numeric attributes `<decisionId>.<attr>`, global numeric attribute aggregates `sum(<attr>)`, and comparisons `<=`, `<`, `>=`, `>`, `==`, `!=` (e.g., `auth_mode.cost + cache_tier.cost <= 15` or `sum(cost) <= 25`). When referencing `<decisionId>.<attr>` or `sum(<attr>)`, every option on a participating choice decision (or `attributes.<attr>` on a numeric decision / every item on a participating permutation decision) must define `attributes.<attr>` as a finite number.

## Minimal Copy-Pasteable `.mdo` Example

Copy and adapt this minimal valid `.mdo` template when starting a new document:

```mdo
---
title: "Service Cache & Auth Decisions"
version: "0.1.0"
decisions:
  auth_mode:
    label: "Authentication Mode"
    type: select
    status: locked
    selected: jwt_oidc
    rationale: "Browser and mobile clients require stateless bearer tokens."
    options:
      jwt_oidc:
        label: "OIDC Bearer JWT"
        summary: "Stateless signed JWTs verified against cached JWKS keys."
        pros:
          - "Works across browser, mobile, and service-to-service clients"
        cons:
          - "Requires short token TTLs or revocation checks"
      mtls_spiffe:
        label: "Mutual TLS (SPIFFE)"
        summary: "Transport-layer workload identity verified at TLS termination."
        pros:
          - "Eliminates per-request token signing and JWKS overhead"
        cons:
          - "Limited to workloads enrolled in the SPIFFE PKI"
  cache_tier:
    label: "Session Cache Tier"
    status: open
    selected: null
    confidence:
      redis_cluster: 70
      local_lru: 30
    rationale: "Shared Redis preserves revocation consistency across replicas."
    options:
      redis_cluster:
        label: "Redis Cluster"
        summary: "Shared low-latency store for distributed session and revocation state."
        details:
          - "Sub-2ms p99 reads across multi-replica deployments"
      local_lru:
        label: "In-Process LRU"
        summary: "Zero-hop per-instance memory cache for single-node or stateless setups."
        details:
          - "Zero external network dependency or cache cluster operations"
constraints:
  - "auth_mode == jwt_oidc => cache_tier == redis_cluster"
---

# Service Cache & Auth Decisions

Incoming requests authenticate with <Decision id="auth_mode" /> using the <When expr="auth_mode == jwt_oidc">`Authorization: Bearer <token>`</When><When expr="auth_mode == mtls_spiffe">`X-Forwarded-Client-Cert`</When> header, backed by <Decision id="cache_tier" />.

<Constraint expr="auth_mode == mtls_spiffe => cache_tier != redis_cluster" />

<When expr="cache_tier == redis_cluster">
- **Distributed Cache:** Share token revocation entries across replicas with a 60s TTL.

</When>

<When expr="cache_tier == local_lru">
- **Local Cache:** Cap in-memory LRU entries at 10,000 keys per instance.

</When>
```

### Mode B: Swappable Sections, Interleaved Prose, or Sortable Chips

Use `<Permutation>` + `<Item>` whenever paragraphs, sections, or inline `<Decision />` chips should be dragged/reordered directly in the document body (stationary prose between `<Item>` blocks stays fixed in place):

```mdo
---
title: "Swappable Brief Sections"
version: "0.1.0"
decisions:
  section_order:
    label: "Section Order"
    type: permutation
    status: open
    selected: [summary, architecture, rollout]
    items: [summary, architecture, rollout]
constraints:
  - "section_order.architecture before section_order.rollout"
---

<Permutation id="section_order">
  <Item id="summary">
  ## Executive Summary
  Key outcomes and budget impact.
  </Item>

Fixed editorial note that stays between slot 1 and slot 2.

  <Item id="architecture">
  ## Architecture
  Core services and data flow.
  </Item>
  <Item id="rollout">
  ## Rollout Plan
  Canary stages and rollback criteria.
  </Item>
</Permutation>
```

## Standalone Bundled Validator & CLI Workflow

**Never assume `scripts/mdo-cli.mjs` exists in the user's current workspace.** This skill ships a self-contained zero-dependency CLI bundle at [scripts/mdo-cli.mjs](./scripts/mdo-cli.mjs) inside the skill directory. Resolve `<SKILL_DIR>` from the directory containing this `SKILL.md` file (for example: Antigravity `~/.gemini/config/plugins/mdo/skills/mdo`, Claude Code `~/.claude/skills/mdo`, Codex `~/.agents/skills/mdo`, VS Code / Copilot `~/.copilot/skills/mdo`, Cursor `~/.cursor/skills/mdo`, or Windsurf `~/.codeium/windsurf/skills/mdo`).

Always run `validate` immediately after creating or editing any `.mdo` or `.opt.md` file:

- **Validate documents (POSIX/bash):**
  ```bash
  node "<SKILL_DIR>/scripts/mdo-cli.mjs" validate <doc.mdo|doc.opt.md|dir> [--strict]
  ```
- **Validate documents (Windows PowerShell):**
  ```powershell
  node "<SKILL_DIR>/scripts/mdo-cli.mjs" validate <doc.mdo|doc.opt.md|dir> [--strict]
  ```
  - Use `--strict` to enforce both active satisfiability ($\Phi \land \sigma$, zero conflicts) and unconditional ($\Phi$-only, ignoring `selected`/`locked`) viability: every `select`/`boolean` option is satisfiable, every numeric decision has $\ge 2$ feasible values, no `permutation` is pre-pinned to 1 ordering, no permutation item is unconditionally pinned without an explicit `pinned: <pos>` declaration, and no `<When>` guard is always false or always true.
- **Inspect design-space cardinality & feasible count:**
  `node "<SKILL_DIR>/scripts/mdo-cli.mjs" stats <doc.mdo|doc.opt.md> [--json] [--max-count=100000] [--respect-locked]`
- **Solve or sample $K$ distinct valid configurations:**
  `node "<SKILL_DIR>/scripts/mdo-cli.mjs" solve <doc.mdo|doc.opt.md> [--keep-selected] [--ignore-locked] [--sample=<K>] [--seed=<N>] [--json]`
- **Materialize locked or specified decisions via exact source offsets:**
  `node "<SKILL_DIR>/scripts/mdo-cli.mjs" materialize <doc.mdo|doc.opt.md> [output] [--ids=id1,id2]`
- **Compile resolved document (or batch-compile $K$ sampled variants) to plain `.md`:**
  `node "<SKILL_DIR>/scripts/mdo-cli.mjs" compile <doc.mdo|doc.opt.md> [output.md|outputDir] [--allow-open] [--sample=<K>] [--seed=<N>] [--ignore-locked]`
- **Render standalone interactive HTML explorer:**
  `node "<SKILL_DIR>/scripts/mdo-cli.mjs" render-html <doc.mdo|doc.opt.md> <output.html>`

## Hybrid Interactive UI & Review Workflow

- **MCP App Server (`open_mdo` / `view_mdo_file`):** Across Antigravity, Claude Code, Codex, VS Code, Cursor, and Windsurf, the `mdo` MCP server exposes `open_mdo({ path })` to inspect or open `.mdo` and `.opt.md` documents. In Antigravity 2.0, clicking any `.mdo` or `.opt.md` file in the workspace or via a clickable `[filename.mdo](file:///abs/path/to/filename.mdo)` link in chat invokes `view_mdo_file` and opens the interactive **MDO Explorer** MCP App with inline decision dropdowns, hover cards, SAT lock guards, comments, Undo/Redo, and automatic disk sync.
- **IDE Custom Editor (`mdo.editor`):** Inside VS Code, Cursor, Windsurf, and Antigravity IDE (`Open IDE`), `.mdo` and `.opt.md` files open directly in the **MDO Editor** custom editor tab with native `Ctrl+Z` / `Ctrl+Y` undo/redo and bidirectional live disk sync.
- **Working with the User:**
  - Never modify `status: "locked"` decisions without user approval.
  - Inspect `comments:` in frontmatter; address unresolved comments (`resolved: false`), update the document cleanly while preserving unrelated YAML comments, and mark addressed threads `resolved: true`.
  - When updating a `.mdo` or `.opt.md` file on disk while the user has it open in the custom editor, edits sync live into the editor tab automatically.
