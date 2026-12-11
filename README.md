# MDO

Parameterized interactive Markdown documents (`.mdo` and `.opt.md`) with inline decision dropdowns, SAT constraint checking, inline review comments, and progressive convergence to plain Markdown (`.md`).

[![Try the Live Interactive Demo](https://img.shields.io/badge/Live_Demo-Try_MDO_in_Your_Browser_%E2%86%92-2563eb?style=for-the-badge)](https://axiomfab.github.io/mdo/)

> **[Try the Live Interactive Demo →](https://axiomfab.github.io/mdo/)** — explore all built-in examples (decision dropdowns, SAT/PB propagation, `<Value>` ranges, `<When>` previews, `<Permutation>` drag-and-drop, `.md` / `.mdo` tabs) or drop your own `.mdo` / `.opt.md` file directly in the browser with zero installation.

[![Interactive MDO demo showing inline decision dropdowns, rich hover cards, SAT constraint checking, and live reactive document updates](docs/assets/mdo-demo.gif)](https://axiomfab.github.io/mdo/)

## Standard File Extensions

`MDO` (*Markdown with Optionality*) standardizes on two file extensions:

- **`.mdo`** — the **primary** file extension for MDO documents (`examples/telemetry-engine.mdo`).
- **`.opt.md`** — a **compound alias** for zero-config compatibility on platforms that only preview files ending in `.md`, such as GitHub, GitLab, and Obsidian (`examples/starter-template.opt.md`).

Plain `.md` files (such as `README.md`) are never treated as interactive MDO documents; instead, compiled or fully materialized `.mdo` / `.opt.md` documents converge into standard `.md`.

## Quick Start

Requires Node.js `>= 20.0.0`. Install dependencies with `npm install`.

```bash
# Run TypeScript check and unit tests
npm run typecheck
npm test

# Validate the flagship .mdo example (or an entire directory)
npm run validate:example
node scripts/mdo-cli.mjs validate examples/starter-template.opt.md
node scripts/mdo-cli.mjs validate examples

# Compile a resolved .mdo / .opt.md document to plain Markdown
npm run compile:example

# Generate a standalone interactive HTML viewer, build the multi-example static demo site, build the IDE VSIX, or install plugin/skill/MCP across clients
node scripts/mdo-cli.mjs render-html examples/telemetry-engine.mdo tmp/telemetry-engine.html
npm run demo:build
npm run ext:build
npm run install:all
node scripts/install-clients.mjs --clients=all
```

## CLI Commands

Entrypoint: `scripts/mdo-cli.mjs`

- `validate <input.mdo|input.opt.md|dir>` — Parses documents with the `unified` / `remark` AST pipeline and validates YAML frontmatter, decision schemas, boolean SAT constraints, and body tags (`<Decision />`, `<Choice />`, `<When>`, `<Constraint />`). Passing a directory validates all `.mdo` and `.opt.md` files recursively.
- `compile <input.mdo|input.opt.md> [output.md] [--allow-open]` — Resolves all decisions and conditional blocks into plain Markdown with a Decision Records appendix.
- `materialize <input.mdo|input.opt.md> [output.mdo|output.opt.md|output.md] [--ids=id1,id2]` — Progressively replaces locked (or specified) decisions in place via exact character offsets (`src/persistence.mjs`), preserving unrelated YAML comments and formatting while keeping remaining open decisions as `.mdo` / `.opt.md` (or emitting plain `.md` once all decisions are materialized).
- `render-html <input.mdo|input.opt.md> <output.html>` — Renders through `remark-rehype` (`src/rehype-mdo.mjs`) and `rehype-stringify` into a self-contained interactive HTML explorer.

## Cross-Client Plugin, Skill, MCP Server & IDE Integrations

MDO supports **Antigravity**, **Claude Code**, **Codex**, **VS Code**, **Cursor**, and **Windsurf** from a single multi-host `plugin/` bundle and unified installer (`scripts/install-clients.mjs`, `scripts/install-all.mjs`):

| Client | Skill Path (`SKILL.md` + bundled CLI) | MCP Server Config | Custom Editor / Plugin |
| --- | --- | --- | --- |
| **Antigravity** | `~/.gemini/config/plugins/mdo/skills/mdo/` | `~/.gemini/config/plugins/mdo/mcp_config.json` | Native MCP App plugin (`view_mdo_file` / `open_mdo`) + `antigravity-ide` VSIX |
| **Claude Code** | `~/.claude/skills/mdo/` | `~/.claude.json` (`mcpServers.mdo`) | Native plugin manifest (`plugin/.claude-plugin/plugin.json`, `plugin/.mcp.json`) |
| **Codex** | `~/.agents/skills/mdo/` | `~/.codex/config.toml` (`[mcp_servers.mdo]`) | Native plugin manifest (`plugin/.codex-plugin/plugin.json`, `plugin/mcp.json`) |
| **VS Code** | `~/.copilot/skills/mdo/` | VS Code User `mcp.json` (`servers.mdo`) & `~/.copilot/mcp-config.json` | `code` VSIX (`mdo.editor`) |
| **Cursor** | `~/.cursor/skills/mdo/` | `~/.cursor/mcp.json` (`mcpServers.mdo`) | `cursor` VSIX (`mdo.editor`) |
| **Windsurf** | `~/.codeium/windsurf/skills/mdo/` | `~/.codeium/windsurf/mcp_config.json` (`mcpServers.mdo`) | `windsurf` VSIX (`mdo.editor`) |

- **Multi-Client Installer (`npm run clients:install` / `npm run install:all`):**
  - `npm run install:all` installs MDO for Antigravity and all detected clients (Claude Code, Codex, VS Code, Cursor, Windsurf), builds and installs `dist/mdo-editor.vsix` into any available IDE CLI (`antigravity-ide`, `code`, `cursor`, `windsurf`), and installs Git hooks (`post-commit`, `post-merge`, `pre-push`) to keep installations synced on `main`.
  - Target specific clients or all six explicitly with `node scripts/install-clients.mjs --clients=all` or `node scripts/install-clients.mjs --clients=codex,claude-code,cursor` (supports `--dry-run`). Non-Antigravity clients share a self-contained zero-`node_modules` MCP server bundle at `~/.mdo/mcp/server.mjs` and non-destructively upsert only the `mdo` entry in existing JSON/TOML configs.
- **MCP App Server (`src/mcp-server.mjs`, `plugin/mcp/`):** Exposes `open_mdo({ path })` across all MCP hosts and `view_mdo_file` (`file` entrypoint for `.mdo` and `.opt.md`) in Antigravity 2.0.
- **IDE Custom Editor (`extension/`):** Registers language `mdo` (extensions `.mdo` and `.opt.md`, inheriting `markdown` TextMate grammar) and the `mdo.editor` custom editor for `*.mdo` and `*.opt.md` across VS Code, Cursor, Windsurf, and Antigravity IDE. Build the VSIX package with `npm run ext:build` or build and install with `npm run ext:install`.
- **Standalone HTML Viewer (`src/html-renderer.mjs`):** Includes **`Preview`**, **`Compiled .md`**, and **`.mdo`** / **`.opt.md`** tabs with inline option dropdowns, decision `confidence` percentage splits, rich hover cards (`summary`, `details`, optional `pros`/`cons`, and constraints), SAT lock guards, SAT-verified branch switchers (`1 of k` / `0–1 of k`) for undecided `<When expr="...">` blocks, inline review comments, and loading local `.mdo` / `.opt.md` files via the **Open File** picker (`accept=".mdo,.opt.md"`) or drag-and-drop.

## Further Reading

- [Document Schema (`docs/schema.md`)](docs/schema.md)
- [Flagship Example (`examples/telemetry-engine.mdo`)](examples/telemetry-engine.mdo)
- [Starter Template (`examples/starter-template.opt.md`)](examples/starter-template.opt.md)
