---
name: xspec
description: Author, validate, review comments, and materialize interactive .mdo and .opt.md specifications with inline decision dropdowns and SAT constraints.
---

# xspec Interactive Specifications (`.mdo` / `.opt.md`)

Use this skill when creating, editing, validating, reviewing comments in, or materializing interactive specification files:

- **`.mdo`** (*Markdown with Optionality*) — primary default extension for xspec specifications.
- **`.opt.md`** — compound alias for zero-config compatibility with platforms that only render `.md` files (GitHub, GitLab, Obsidian).
- **`.md`** — compiled/materialized output only; plain `.md` files are never treated as interactive xspec specifications.

## Format Overview

1. **YAML Frontmatter:**
   - `title`, `version`
   - `decisions.<id>`: `{ label, category?, status: "open" | "locked", selected: "<optionId>" | null, confidence?: { <optId>: <number> }, rationale?, options }`
   - `decisions.<id>.options.<optId>`: `{ label, summary?, details?: [...], pros?: [...], cons?: [...], tokens?: { ... } }`
   - **Authoring Guidance:**
     - Only `label` is required on an option. Use `summary` + `details` (`string[]`) for neutral facts/specs, and include `pros` and/or `cons` (`string[]`) only when genuine trade-offs exist—never invent filler downsides on simple choices.
     - Express recommendations via `decisions.<id>.confidence` using coarse relative weights normalized to `%` (e.g., `{ cpp: 80, python: 15, java: 5 }` or `{ a: 50, b: 50 }` for a toss-up) alongside `rationale`; omit `confidence` on purely stylistic choices.
   - `constraints`: optional list of boolean expressions using `==`, `!=`, `!`, `&&`, `||`, `=>`, `<=>`, parentheses (e.g., `"lang == cpp => state_store == rocksdb"`).
   - `comments`: optional list of inline review threads (`{ id, target, text, resolved, created_at }`).

2. **Inline Document Tags:**
   - `<Decision id="..." />` — inline dropdown inside prose sentences.
   - `<Choice id="..." field="..." />` — inline reactive token substitution.
   - `<When expr="...">...</When>` — conditional prose/code blocks using boolean formulas (`==`, `!=`, `!`, `&&`, `||`, `=>`, `<=>`, `(...)`) evaluated via 3-valued SAT modal truth (`true` / `false` / `unknown`); adjacent contingent blocks verified as mutually exclusive by SAT automatically collapse into a 1-line `1 of k` / `0–1 of k` branch switcher in **`Preview`** and simplify during partial materialization.
   - `<Constraint expr="..." />` — inline boolean constraint compiled into the same DPLL SAT graph as frontmatter `constraints:`.

## Hybrid Interactive UI & CLI Workflow

- **Antigravity 2.0 Auxiliary Side Pane (`xspec Explorer`):** Inside Antigravity 2.0, surface the UI pill `[xspec Explorer](sidecar://xspec/panel/)` (using `ui-plugin-navigation` conventions when the `xspec` plugin is enabled) so the user can view and edit `.mdo` and `.opt.md` dropdowns, Pros/Cons hover cards, SAT lock guards, and inline comments live in the right-hand auxiliary pane with Undo/Redo and automatic disk sync.
- **VS Code / Antigravity IDE Custom Editor (`xspec.mdoEditor`):** Inside Antigravity IDE (`Open IDE`) or VS Code, `.mdo` and `.opt.md` files open directly in the **xspec Interactive Spec** custom editor tab with native `Ctrl+Z` / `Ctrl+Y` undo/redo and bidirectional live disk sync.
- **CLI Verification & Materialization:**
  - Validate specs: `node scripts/xspec-cli.mjs validate <spec.mdo|spec.opt.md|dir>`
  - Materialize locked or selected decisions via exact source offsets: `node scripts/xspec-cli.mjs materialize <spec.mdo|spec.opt.md> [output] [--ids=id1,id2]`
  - Compile resolved spec + ADRs to plain `.md`: `node scripts/xspec-cli.mjs compile <spec.mdo|spec.opt.md> [output.md] [--allow-open]`
- **Working with the User:**
  - Never modify `status: "locked"` decisions without user approval.
  - Inspect `comments:` in frontmatter; address unresolved comments (`resolved: false`), update the spec cleanly while preserving unrelated YAML comments, and mark addressed threads `resolved: true`.
  - When updating a `.mdo` or `.opt.md` file on disk while the user has it open in the custom editor, edits sync live into the editor tab automatically.
