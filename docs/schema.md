# MDO Document Schema (`.mdo` & `.opt.md`)

An `MDO` (*Markdown with Optionality*) document combines strict YAML frontmatter with standard Markdown prose containing interactive decision tags.

## File Extensions

| Extension | Role | Usage |
| --- | --- | --- |
| `.mdo` | Primary extension | Default format for authoring, CLI commands, viewer, and custom editor (`examples/telemetry-engine.mdo`). |
| `.opt.md` | Compound alias | Identical format and parser; renders natively on `.md`-only platforms such as GitHub, GitLab, and Obsidian (`examples/starter-template.opt.md`). |
| `.md` | Compiled output | Plain Markdown emitted by `compile` or full `materialize`, with no remaining frontmatter decisions or interactive tags. |

## 1. YAML Frontmatter

Documents must begin on line 1 with `---`, use 2-space indentation (tabs are forbidden), and close the header with `---`. Strings containing `: ` must be double-quoted.

### Top-Level Fields

- `title` *(string, required)* — Human-readable document title.
- `version` *(string, optional, default `"0.1.0"`)* — Document version string.
- `decisions` *(object, required)* — Map of `<decisionId>` keys (matching `/^[a-z][a-z0-9_]*$/`) to decision definitions.
- `values` *(object, optional)* — Map of named expression macro IDs (matching `/^[a-z][a-z0-9_]*$/`, disjoint from `decisions` keys and reserved keywords `sum`, `pos`, `before`, `after`, `next`, `adjacent`, `true`, `false`) to non-empty expression strings (or finite numbers). Macros may compose other `values` entries as an acyclic DAG (circular chains fail validation) and can be referenced by name across `constraints:`, `<Constraint>`, `<When>`, and `<Value>` (non-linear macros such as `sum(kcal) / people` are valid in `<Value>` and rejected in SAT/PB constraints and `<When>`).
- `constraints` *(string[], optional)* — Boolean and Pseudo-Boolean (weighted linear) constraint expressions checked by the built-in DPLL+PB solver.
- `comments` *(object[], optional)* — Inline review threads persisted directly in frontmatter.

### Decision Object (`decisions.<id>`)

- `label` *(string, required)* — Display label for the decision pill or reorderable card.
- `type` *(`"select" | "boolean" | "integer" | "number" | "permutation"`, optional)* — Defaults to `"select"` (or inferred as `"integer"` / `"number"` when `min`/`max` or `values` is defined without `options`, and as `"permutation"` when `items` is defined without `options`/`min`/`max`/`values`). `"choice"` is accepted as a deprecated alias for `"select"`.
- `category` *(string, optional, default `"General"`)* — Grouping label.
- `status` *(`"open" | "locked"`, required)* — Locked decisions require a non-null `selected` value and pass a SAT satisfiability guard before locking in the UI.
- `selected` *(`string | boolean | number | string[] | null`, required if locked)* — Active option ID (`"select"`), `true`/`false` (`"boolean"`), domain number (`"integer"` / `"number"`), exact permutation of all item IDs (`"permutation"`, e.g., `[tls, cors, auth, handler]`), or `null`.
- `rationale` *(string, optional)* — Decision rationale shown in the dropdown/popover header and emitted in compiled Decision Records.
- `confidence` *(optional)* — Relative non-negative preference weights with positive sum, normalized to `0%–100%` badges in UI and Decision Records:
  - `Record<string, number>` on `"select"` / `"boolean"` across option IDs (omitted options default to `0`).
  - `Array<{ value: number, weight: number }>` on `"integer"` / `"number"` across distinct in-domain numbers (respecting `integer` type, `min`/`max`/`step` grid alignment, or `values` membership); strictly advisory outside $\Phi$ (never constrains SAT/PB bounds or commits `selected` when `selected: null`).
  - `Array<{ order: string[], weight: number }>` on `"permutation"` across valid item permutations; when `selected: null`, the highest-weight SAT-viable candidate order is surfaced as the initial preview order.
- **Bounded Integer / Numeric Fields (`type: "integer" | "number"`):**
  - `min` & `max` *(number, mutually exclusive with `values`)* — Inclusive numeric bounds (`max > min`; safe integers when `type: "integer"`), with optional positive `step` (default `1`; `max - min` must be an exact multiple of `step`).
  - `values` *(number[], >= 2 distinct numbers, mutually exclusive with `min`/`max`/`step`)* — Explicit discrete numeric domain (e.g., `[8, 16, 32, 64]`), normalized in ascending order.
  - `attributes` *(Record<string, number | string | boolean>, optional)* — Per-unit metadata keys for numeric decisions; numeric keys scale linearly (`decisionId * attr`) inside `<decisionId>.<attr>` and `sum(<attr>)`.
- **Permutation / Ordering Fields (`type: "permutation"`):**
  - `items` *(object or `string[]`, required for `"permutation"`, `2 <= N <= 10` entries; forbidden on other types)* — Either a Mode A ordered map of `<itemId>` keys (matching `/^[a-z][a-z0-9_]*$/`) to item configurations (`label` required; optional `summary`, `details`, `pros`, `cons`, `pinned`, and `attributes` where `pos` is reserved and forbidden as an attribute key), or a Mode B array of unique `<itemId>` strings (`[context, threat_model, architecture, rollout]`) paired with `<Permutation id="...">` / `<Item id="...">` body blocks (whose leading Markdown headings auto-populate display labels).
  - `cyclic` *(boolean, optional, default `false`; forbidden on non-permutation types)* — When `false`, models a linear Hamiltonian path `1 -> N` (valid consecutive transitions `(p, p+1)` for `p in 1..N-1`). When `true`, models a Hamiltonian cycle `1 -> ... -> N -> 1` (adding wrap-around transition `(N, 1)`), renders a `↻ Cyclic` badge in the permutation UI header/popover, and appends loop closure (`<Label 1> → ... → <Label N> → <Label 1>`) in `<Choice />` and Decision Records.
- `options` *(object, required for `"select"` with >= 2 entries; optional `"true"`/`"false"` metadata overrides for `"boolean"`; forbidden on `"integer"`/`"number"`/`"permutation"`)* — Map of `<optionId>` keys (matching `/^[a-z][a-z0-9_]*$/`) to option configurations:
  - `label` *(string, required for `"select"`; optional/omitted for `"boolean"`, which uses the parent decision's `label` in UI & condition chips)*
  - `summary` *(string, optional)* — Short 1–2 sentence overview.
  - `details` *(string[], optional)* — Neutral factual bullets (parameters, quotas, pricing, fit conditions).
  - `pros` *(string[], optional)* — Positive trade-off bullets (`[]` or omitted when not applicable).
  - `cons` *(string[], optional)* — Negative trade-off bullets (`[]` or omitted when not applicable).
  - `attributes` *(Record<string, number | string | boolean>, optional)* — Arbitrary per-option metadata keys (matching `/^[a-z][a-z0-9_]*$/`) with finite numeric, non-empty string, or boolean values (e.g., `cost: 120`, `weight: 0.4`, `tier: "native"`, `fips_ready: true`). Rendered as compact pills in option hover cards, emitted in compiled Decision Records, and referenceable in PB constraints when numeric.

### Boolean & Pseudo-Boolean Constraints (`constraints`)

Supported boolean operators over `<decisionId> == <optionId>` and `<decisionId> != <optionId>` atoms:

- `!` (negation)
- `&&` (conjunction)
- `||` (disjunction)
- `=>` (implication)
- `<=>` (equivalence)
- `(...)` (grouping)

Supported Pseudo-Boolean (weighted linear) operators over numeric weights, `0`/`1` boolean terms, bounded integer/numeric decisions, and numeric attributes:

- `+`, `-` (linear sum / difference / unary negation)
- `*` (scalar weight multiplication and `{0, 1}` Boolean-indicator products, e.g., `10 * (lang == cpp)`, `275 * travel_by_air * (city_order.rome adjacent city_order.florence)`, `replicas * 2.5`, or `2 * lang.cost`; multi-valued numeric products such as `nights * rate` are rejected in constraints)
- `<numericDecisionId>` (bare bounded integer/numeric decision variable; small domains $|D| \le 32$ use exact one-hot encoding and larger uniform domains $|D| > 32$ use $\lceil \log_2 |D| \rceil$ binary bit encoding paired with `[min, max]` interval bounds propagation)
- `<decisionId>.<item>.pos` and `pos(<decisionId>.<item>)` (1-based integer position $1..N$ of an item in a `"permutation"` decision, usable in any linear comparison or arithmetic expression such as `pipeline.tls.pos == 1` or `pipeline.auth.pos == pipeline.cors.pos + 1`)
- `<decisionId>.<a> before <decisionId>.<b>` and `<decisionId>.<a> after <decisionId>.<b>` (irreflexive precedence operators over two distinct items on the same `"permutation"` decision, composable inside `&&`, `||`, `=>`, `<=>`, `!`)
- `<decisionId>.<a> next <decisionId>.<b>` and `<decisionId>.<a> adjacent <decisionId>.<b>` (lazy Tseitin-reified transition predicates over two distinct items on the same `"permutation"` decision: `next` holds iff `b` immediately follows `a` including `(N, 1)` when `cyclic: true`, and `adjacent` holds iff `a next b || b next a`)
- `<decisionId>.<item>.<attr>` (numeric scalar attribute of a `"permutation"` item, enabling position-weighted linear expressions like `pipeline.auth.risk * pipeline.auth.pos <= 6`)
- `<decisionId>.<attr>` (expands to the weighted sum over `<decisionId>`'s options or `decisionId * attributes.<attr>` for numeric decisions)
- `sum(<attr>)` (sums `<decisionId>.<attr>` across all decisions that define `attributes.<attr>`, including the sum across all $N$ items on participating `"permutation"` decisions)
- `<valueId>` (expands a frontmatter `values.<valueId>` named expression macro in place while preserving its macro name in formatted constraint messages and UI formula chips)
- `<=`, `<`, `>=`, `>`, `==`, `!=` (linear comparisons, composable inside `&&`, `||`, `=>`, `<=>`, `!`)

Example:

```yaml
constraints:
  - "lang == cpp => state_store == rocksdb"
  - "(lang == python || lang == java) => packaging != single_static_binary"
  - "replicas * 2.5 <= 15"
  - "pipeline.tls.pos == 1"
  - "pipeline.cors before pipeline.auth"
  - "lang.cost + state_store.cost <= 35"
  - "sum(cost) <= 50"
```

### Review Comments (`comments`)

Each entry has required `id`, `target` (`"general"` or a decision ID), `text`, and boolean `resolved` (default `false`), plus optional `quote`, `author`, and `created_at`.

## 2. Inline Body Tags

Tags inside fenced code blocks (```` ``` ````, `~~~`) and inline backtick spans are ignored so code snippets containing angle brackets (such as C++ templates or Java generics) never interfere with parsing.

- `<Decision id="<decisionId>" />` — Self-closing tag rendered as an interactive dropdown pill (`"select"`), tri-state checkbox (`"boolean"`), stepper/slider pill showing feasible `[min, max]` bounds (`"integer"` / `"number"`), or interactive reorderable list card (`"permutation"` Mode A), and materialized to `**<Option Label>**`, a plain scalar number (`4`), or a Markdown ordered list (`1. <Item Label>\n2. <Item Label>`) when compiled to `.md`.
- `<Permutation id="<decisionId>">...</Permutation>` & `<Item id="<itemId>">...</Item>` — Paired block tags (**Mode B**) for reordering full Markdown sections/paragraphs directly inside the document body. `<Permutation>` must contain exact 1-to-1 `<Item>` children matching `decisions.<decisionId>.items` (allowing stationary intervening Markdown prose between `<Item>` slots and interactive nested `<Decision />`, `<Choice />`, `<When>`, `<Value>`, and `<Constraint />` tags inside `<Item>`). Updates `decisions.<decisionId>.selected` in frontmatter during interactive reordering and unwraps `<Permutation>`/`<Item>` in resolved order on materialization/compilation while preserving exact inner formatting and stationary prose.
- `<Choice id="<decisionId>" />` — Self-closing reactive substitution that renders the selected option's `label`, the resolved numeric scalar, or `<Label 1> → <Label 2> → ...` for `"permutation"` decisions (appending `→ <Label 1>` when `cyclic: true`). Use `<When expr="...">...</When>` for conditional fields or derived values.
- `<When expr="<booleanExpr>">...</When>` — Conditional block sharing the same boolean formula grammar (`==`, `!=`, `!`, `&&`, `||`, `=>`, `<=>`, `(...)`) and DPLL SAT graph as frontmatter `constraints:` and `<Constraint expr="..." />`:
  - **Entailed `true` (`canBeTrue && !canBeFalse`):** Rendered directly in the preview; unwrapped cleanly during partial or full materialization.
  - **Impossible `false` (`!canBeTrue`):** Hidden in the preview; stripped cleanly during partial or full materialization.
  - **Contingent `unknown` (`canBeTrue && canBeFalse`):** Collapsed in the interactive preview so open optionality never clutters the document or disappears silently—adjacent contingent blocks are checked via DPLL SAT for pairwise mutual exclusion and exhaustiveness and grouped into a 1-line switcher (`1 of k` or `0–1 of k` branches with 1-click peek), while standalone contingent blocks collapse to a 1-line stub and inline contingent spans show a `? if ...` peek badge. During partial materialization, partially decided compound expressions are cofactored/simplified in place (e.g., `lang == java && state_store == duckdb` becomes `state_store == duckdb`).
- `<Constraint expr="<booleanExpr>" />` — Self-closing inline constraint tag compiled into the same DPLL SAT graph as frontmatter `constraints:` and stripped cleanly upon compilation/materialization.
- `<Value><expr></Value>` (or `<Value expr="<expr>" />`, with optional `format="0.00"` / `"$0.00"` / `".2f"` / `"fixed:2"`) — Inline live-computed arithmetic/attribute expression supporting `+`, `-`, `*`, and `/` (e.g., `sum(cost_usd)`, `mcu.cost_usd + 10`, `2 * (lang == cpp)`, `sum(kcal) / people`). Renders a `[min – max]` range chip while participating decisions remain open and the exact scalar once resolved; replaced with the formatted scalar value upon materialization once all referenced decisions are finalized.

## 3. AST & Persistence Architecture

`MDO` processes documents through a typed `unified` pipeline:

- **Parser Plugin (`src/remark-decisions.mjs`):** Transforms inline/block tags and frontmatter constraints into custom `mdast` nodes (`decision`, `choice`, `when`, `constraint`, `value`, `permutation`, `permutationItem` declared in `src/ast-types.d.ts`) while preserving exact `node.position` source coordinates (`line`, `column`, `offset`).
- **Constraint Graph Pass (`src/remark-constraint-graph.mjs`):** Validates decision and option references (including 1-to-1 `<Permutation>`/`<Item>` coverage and heading-derived Mode B item labels), compiles SAT clauses via `src/sat-solver.mjs`, and attaches the resolved graph (`mdoConstraintGraph`), metadata (`mdoMetadata`), and frontmatter offsets (`mdoFrontmatterOffsets`) onto `file.data`.
- **Renderer Bridge (`src/rehype-mdo.mjs`):** Maps custom `mdast` nodes to `hast` elements (`<mdo-decision>`, `<mdo-choice>`, `<mdo-when>`, `<mdo-constraint>`, `<mdo-value>`, `<mdo-permutation>`, `<mdo-perm-item>`) and applies `mdo-*` styling via pure HAST transforms + `remark-rehype` / `rehype-stringify` with zero `allowDangerousHtml`.
- **Offset-Based Persistence (`src/persistence.mjs`):** Applies surgical character-offset edits (`selected`, `status`, `rationale`, `comments`, and selective or full AST materialization) so unrelated Markdown prose and YAML comments remain untouched.
