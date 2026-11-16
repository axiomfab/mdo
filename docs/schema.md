# xspec Specification Schema (`.mdo` & `.opt.md`)

An `xspec` document combines strict YAML frontmatter with standard Markdown prose containing interactive decision tags.

## File Extensions

| Extension | Role | Usage |
| --- | --- | --- |
| `.mdo` | Primary extension | Default format for authoring, CLI commands, viewer, and custom editor (`examples/telemetry-engine.mdo`). |
| `.opt.md` | Compound alias | Identical format and parser; renders natively on `.md`-only platforms such as GitHub, GitLab, and Obsidian (`examples/starter-template.opt.md`). |
| `.md` | Compiled output | Plain Markdown emitted by `compile` or full `materialize`, with no remaining frontmatter decisions or interactive tags. |

## 1. YAML Frontmatter

Documents must begin on line 1 with `---`, use 2-space indentation (tabs are forbidden), and close the header with `---`. Strings containing `: ` must be double-quoted.

### Top-Level Fields

- `title` *(string, required)* — Human-readable specification title.
- `version` *(string, optional, default `"0.1.0"`)* — Specification version string.
- `decisions` *(object, required)* — Map of `<decisionId>` keys (matching `/^[a-z][a-z0-9_]*$/`) to decision definitions.
- `constraints` *(string[], optional)* — Boolean constraint expressions checked by the built-in DPLL SAT solver.
- `comments` *(object[], optional)* — Inline review threads persisted directly in frontmatter.

### Decision Object (`decisions.<id>`)

- `label` *(string, required)* — Display label for the decision pill.
- `category` *(string, optional, default `"Architecture"`)* — Grouping label.
- `status` *(`"open" | "locked"`, required)* — Locked decisions require a non-null `selected` value and pass a SAT satisfiability guard before locking in the UI.
- `selected` *(`string | null`, required if locked)* — Active option ID or `null`.
- `rationale` *(string, optional)* — Decision rationale shown in the dropdown header and emitted in compiled Architecture Decision Records (ADRs).
- `confidence` *(Record<string, number>, optional)* — Relative non-negative preference weights across option IDs (with positive sum), normalized to `0%–100%` badges in dropdown menus, hover cards, and ADRs (e.g., `80 / 15 / 5`, `50 / 50`, or `1 / 1 / 1` -> `33% / 33% / 33%`). Omitted options default to `0`.
- `options` *(object, required, >= 2 entries)* — Map of `<optionId>` keys (matching `/^[a-z][a-z0-9_]*$/`) to option specs:
  - `label` *(string, required)*
  - `summary` *(string, optional)* — Short 1–2 sentence overview.
  - `details` *(string[], optional)* — Neutral factual bullets (specs, quotas, pricing, fit conditions).
  - `pros` *(string[], optional)* — Positive trade-off bullets (`[]` or omitted when not applicable).
  - `cons` *(string[], optional)* — Negative trade-off bullets (`[]` or omitted when not applicable).
  - `tokens` *(Record<string, string>, optional)* — Named token substitutions referenced by `<Choice id="..." field="..." />`.

### Boolean Constraints (`constraints`)

Supported operators over `<decisionId> == <optionId>` and `<decisionId> != <optionId>` atoms:

- `!` (negation)
- `&&` (conjunction)
- `||` (disjunction)
- `=>` (implication)
- `<=>` (equivalence)
- `(...)` (grouping)

Example:

```yaml
constraints:
  - "lang == cpp => state_store == rocksdb"
  - "(lang == python || lang == java) => packaging != single_static_binary"
```

### Review Comments (`comments`)

Each entry has required `id`, `target` (`"general"` or a decision ID), `text`, and boolean `resolved` (default `false`), plus optional `quote`, `author`, and `created_at`.

## 2. Inline Body Tags

Tags inside fenced code blocks (```` ``` ````, `~~~`) and inline backtick spans are ignored so code snippets containing angle brackets (such as C++ templates or Java generics) never interfere with parsing.

- `<Decision id="<decisionId>" />` — Self-closing tag rendered as an interactive dropdown pill in the viewer/editor, or `**<Option Label>**` when compiled.
- `<Choice id="<decisionId>" field="<field>" />` — Self-closing reactive token substitution. `field` defaults to `"label"`, and supports `"summary"` or any key defined under `options.<optId>.tokens`.
- `<When expr="<booleanExpr>">...</When>` — Conditional block sharing the same boolean formula grammar (`==`, `!=`, `!`, `&&`, `||`, `=>`, `<=>`, `(...)`) and DPLL SAT graph as frontmatter `constraints:` and `<Constraint expr="..." />`:
  - **Entailed `true` (`canBeTrue && !canBeFalse`):** Rendered directly in the preview; unwrapped cleanly during partial or full materialization.
  - **Impossible `false` (`!canBeTrue`):** Hidden in the preview; stripped cleanly during partial or full materialization.
  - **Contingent `unknown` (`canBeTrue && canBeFalse`):** Collapsed in the interactive preview so open optionality never clutters the document or disappears silently—adjacent contingent blocks are checked via DPLL SAT for pairwise mutual exclusion and exhaustiveness and grouped into a 1-line switcher (`1 of k` or `0–1 of k` branches with 1-click peek), while standalone contingent blocks collapse to a 1-line stub and inline contingent spans show a `? if ...` peek badge. During partial materialization, partially decided compound expressions are cofactored/simplified in place (e.g., `lang == java && state_store == duckdb` becomes `state_store == duckdb`).
- `<Constraint expr="<booleanExpr>" />` — Self-closing inline constraint tag compiled into the same DPLL SAT graph as frontmatter `constraints:` and stripped cleanly upon compilation/materialization.

## 3. AST & Persistence Architecture

`xspec` processes documents through a typed `unified` pipeline:

- **Parser Plugin (`src/remark-decisions.mjs`):** Transforms inline/block tags and frontmatter constraints into custom `mdast` nodes (`decision`, `choice`, `when`, `constraint` declared in `src/ast-types.d.ts`) while preserving exact `node.position` source coordinates (`line`, `column`, `offset`).
- **Constraint Graph Pass (`src/remark-constraint-graph.mjs`):** Validates decision/option/token references, compiles SAT clauses via `src/sat-solver.mjs`, and attaches the resolved graph (`xspecConstraintGraph`), metadata (`xspecMetadata`), and frontmatter offsets (`xspecFrontmatterOffsets`) onto `file.data`.
- **Renderer Bridge (`src/rehype-xspec.mjs`):** Maps custom `mdast` nodes to `hast` elements (`<xspec-decision>`, `<xspec-choice>`, `<xspec-when>`, `<xspec-constraint>`) and applies `xspec-*` styling via pure HAST transforms + `remark-rehype` / `rehype-stringify` with zero `allowDangerousHtml`.
- **Offset-Based Persistence (`src/persistence.mjs`):** Applies surgical character-offset edits (`selected`, `status`, `rationale`, `comments`, and selective or full AST materialization) so unrelated Markdown prose and YAML comments remain untouched.
