# xspec

Parameterized interactive Markdown specifications with inline decision dropdowns, SAT constraint checking, inline review comments, and progressive convergence to plain Markdown (`.md`).

## Standard File Extensions

`xspec` standardizes on two file extensions:

- **`.mdo`** (*Markdown with Optionality*) — the **primary** file extension for `xspec` specifications (`examples/telemetry-engine.mdo`).
- **`.opt.md`** — a **compound alias** for zero-config compatibility on platforms that only preview files ending in `.md`, such as GitHub, GitLab, and Obsidian (`examples/starter-template.opt.md`).

Plain `.md` files (such as `README.md`) are never treated as interactive specifications; instead, compiled or fully materialized `.mdo` / `.opt.md` documents converge into standard `.md`.

## Quick Start

Requires Node.js `>= 20.0.0`. Install dependencies with `npm install`.

```bash
# Run TypeScript check and unit tests
npm run typecheck
npm test

# Validate the flagship .mdo example (or an entire directory)
npm run validate:example
node scripts/xspec-cli.mjs validate examples/starter-template.opt.md
node scripts/xspec-cli.mjs validate examples

# Compile a resolved .mdo / .opt.md specification to plain Markdown
npm run compile:example

# Generate a standalone interactive HTML viewer, build the VS Code VSIX, or install both plugin & editor
node scripts/xspec-cli.mjs render-html examples/telemetry-engine.mdo tmp/telemetry-engine.html
npm run ext:build
npm run install:all
```

## CLI Commands

Entrypoint: `scripts/xspec-cli.mjs`

- `validate <input.mdo|input.opt.md|dir>` — Parses documents with the `unified` / `remark` AST pipeline and validates YAML frontmatter, decision schemas, boolean SAT constraints, and body tags (`<Decision />`, `<Choice />`, `<When>`, `<Constraint />`). Passing a directory validates all `.mdo` and `.opt.md` files recursively.
- `compile <input.mdo|input.opt.md> [output.md] [--allow-open]` — Resolves all decisions and conditional blocks into plain Markdown with an Architecture Decision Records (ADR) appendix.
- `materialize <input.mdo|input.opt.md> [output.mdo|output.opt.md|output.md] [--ids=id1,id2]` — Progressively replaces locked (or specified) decisions in place via exact character offsets (`src/persistence.mjs`), preserving unrelated YAML comments and formatting while keeping remaining open decisions as `.mdo` / `.opt.md` (or emitting plain `.md` once all decisions are materialized).
- `render-html <input.mdo|input.opt.md> <output.html>` — Renders through `remark-rehype` (`src/rehype-xspec.mjs`) and `rehype-stringify` into a self-contained interactive HTML explorer.

## Interactive HTML Viewer & Editor Integrations

- **Standalone HTML Viewer (`src/html-renderer.mjs`):** Supports inline option dropdowns, Pros/Cons hover cards, SAT lock guards, inline review comments, `.md` preview, live `.mdo`/`.opt.md` source inspection, and loading local `.mdo` / `.opt.md` files via the **Open File** picker (`accept=".mdo,.opt.md"`) or drag-and-drop.
- **VS Code / Antigravity Custom Editor (`extension/`):** Registers language `mdo` (extensions `.mdo` and `.opt.md`, inheriting VS Code's `markdown` TextMate grammar `text.html.markdown`) and the `xspec.mdoEditor` custom editor for `*.mdo` and `*.opt.md`. Opening any specification in the Explorer opens directly in the interactive editor tab (no file-picker dropdown) with native `Ctrl+Z` / `Ctrl+Y` (`Cmd+Z` / `Cmd+Shift+Z`) undo/redo, surgical offset-based `WorkspaceEdit`s, and bidirectional live disk sync. Build the VSIX package with `npm run ext:build` or build and install with `npm run ext:install`.
- **Antigravity Plugin (`plugin/`):** Purely agent-facing bundle (`plugin/plugin.json`, `plugin/skills/xspec/SKILL.md`, `plugin/assets/logo.svg`) teaching agents to author, validate, resolve review comments, and materialize `.mdo` / `.opt.md` files; the legacy sidecar UI (`plugin/sidecars/`) has been removed in favor of the native Custom Editor.
- **Unified Install & `post-commit` Sync (`npm run install:all`):** Installs `~/.gemini/config/plugins/xspec`, builds and installs `dist/xspec-editor.vsix` into Antigravity IDE / VS Code when present, and installs `.git/hooks/post-commit` so commits/merges on `main` automatically keep both the Antigravity plugin and VS Code Custom Editor up to date.
- **Marketplace & Plugin Lifecycle Hook Notes:** Antigravity's `plugin.json` and `hooks.json` expose conversation-loop hooks (`SessionStart`, `PreInvocation`, `PreToolUse`, `PostToolUse`, `PostInvocation`, `Stop`) that block the agent loop synchronously, and do not currently provide an install-time `PostInstall` hook or companion `.vsix` bundling field; `plugin/` therefore stays lightweight and agent-only while `npm run install:all` and the `post-commit` hook manage one-command dual updates.

## Further Reading

- [Specification Schema (`docs/schema.md`)](docs/schema.md)
- [Flagship Example (`examples/telemetry-engine.mdo`)](examples/telemetry-engine.mdo)
- [Starter Template (`examples/starter-template.opt.md`)](examples/starter-template.opt.md)
