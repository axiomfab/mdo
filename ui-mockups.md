# MDO UI Redesign Options & Component Mockups (`ui-mockups.md`)

Review companion to [`ui-inventory.md`](ui-inventory.md) and [`DESIGN.md`](DESIGN.md).
- **Interactive HTML Mockup Gallery (live Light / Dark / High-Contrast switcher):** [`docs/design/mocks/ui-mockups.html`](docs/design/mocks/ui-mockups.html)
- **Design System Token & Scale SVG Matrix:** [`docs/design/mocks/design-tokens-matrix.svg`](docs/design/mocks/design-tokens-matrix.svg)

Select **Option A** or **Option B** (or request adjustments) before any UI implementation code is modified.

---

## Part 1 — Two Native-Aligned Design Options

Both options share the exact same host token contract (`DESIGN.md` §2–§3), live `theme-change` listener, zero-CDN CSS architecture, accessible contrast ratios, and shared overlay/keyboard primitives. They differ in **density, spatial rhythm, and chrome framing**.

![Option A vs Option B Comparison](docs/design/mocks/mock-01-options-compare.png)

### Option A: Compact IDE Tool Density *(Recommended for `agy` Sidecar & VS Code Split Panes)*

Optimized for the 360–540px Antigravity auxiliary side pane and VS Code side-by-side editor splits where vertical space and scannability matter most.

| Dimension | Option A Details | Host Token Mapping |
| --- | --- | --- |
| **Top Bar Height** | `36px` flush single-row bar, `1px` bottom rule, underline active tab | `bg: --mdo-surface` (`--shell` / `--vscode-editorGroupHeader-tabsBackground`), `border: --mdo-border` |
| **Document Padding** | `16px 20px 28px`, full-bleed width (no artificial max-width) | `bg: --mdo-bg`, `color: --mdo-fg`, `font: --mdo-font-prose` |
| **Popover Width & Density** | `272px` menu (`padding: 4px`, `28px` row height), `296px` hover card (`padding: 12px`) | `bg: --mdo-popover`, `border: 1px solid --mdo-border-strong`, `--mdo-shadow-overlay` |
| **Inline Chips** | Borderless soft fills (`padding: 1px 6px`, `radius: 5px`); crisp `1px` border added automatically in High Contrast | Dark fill `24%` / Light fill `14%` of `--mdo-success` / `--mdo-warning` / `--mdo-error` |
| **`<When>` Bar** | Compact `2px` left amber bar + `6px` amber dot + segmented tabs (`22px` height) | `border-left: --mdo-warning (75%)`, subtle `5%` left fade |
| **Comments Drawer** | Compact docked strip (`padding: 8px 20px`), inline single-row composer | `bg: --mdo-surface`, card items on `--mdo-bg` with `--mdo-border` |

### Option B: Airy Editorial Document Hierarchy

Optimized for long-form design specs and RFC reading in wide editor tabs, giving prose more breathing room and softer, card-like framing for chrome.

| Dimension | Option B Details | Host Token Mapping |
| --- | --- | --- |
| **Top Bar Height** | `44px` bar with segmented pill tab group (`Preview | .md | .mdo`) | `bg: --mdo-bg` (blends seamlessly with document canvas), `border: --mdo-border` |
| **Document Padding** | `24px 32px 48px`, centered reading measure `max-width: 780px` | `bg: --mdo-bg`, `color: --mdo-fg`, `line-height: 1.68` |
| **Popover Width & Density** | `296px` menu (`padding: 6px`, `32px` row height, `radius: 10px`), `320px` hover card (`padding: 14px`) | `bg: --mdo-popover`, `border: 1px solid --mdo-border-strong`, `--mdo-shadow-overlay` |
| **Inline Chips** | Slightly taller soft pills (`padding: 2px 8px`, `radius: 6px`) with subtle `1px` hairline tint border | Dark fill `20%` + `32%` border / Light fill `12%` + `28%` border |
| **`<When>` Bar** | `2px` left amber bar with `10px 14px` padding and slightly taller pill tabs (`26px`) | `bg: --mdo-sunken` subtle card tint, `border-left: --mdo-warning` |
| **Comments Drawer** | Spacious `padding: 12px 32px` centered to `780px` measure | `bg: --mdo-surface`, elevated comment cards on `--mdo-card` |

---

## Part 2 — Proposed Component Mockups (Every Inventoried Surface)

### 1. Shell, Toolbar, Inline Chips & `<When>` Blocks (1.1–1.13, 2.1, 4.1–4.11)
Shown in the Option A / Option B comparison mock above (`mock-01-options-compare.png`).
- **Top Panel & File Picker Menu (1.1–1.13):** Active tab uses `2px solid --mdo-primary` underline (Option A) or `--mdo-card` pill (Option B); file picker dropdown uses `.mdo-popover` with `ArrowUp`/`ArrowDown`/`Enter`/`Escape` focus return; maturity badge shifts lock icon to `--mdo-success` when `N/N` locked; icon actions use `26–28px` `.mdo-btn-ghost` with `2px solid --mdo-primary` `:focus-visible` ring.
- **Inline Chips & `<When>` Blocks (4.1–4.11):** Borderless soft fills (`24%` dark / `14%` light) keep text contrast >= 7:1; High Contrast adds `1px` semantic borders; `<Choice>` / `<Value>` use `--mdo-code-bg` with dashed `--mdo-warning` when pending/range; `<When>` blocks use `2px` `--mdo-warning` left bar + `6px` amber dot + segmented hover-to-peek tabs; downstream 5s halo pulses fall back to static `2px` outlines under `prefers-reduced-motion`.

---

### 2. Categorical / Boolean Decision Popover & Option Hover Card (3.1, 3.2, 3.4, 3.7)

![Decision Popover and Option Hover Card — Dark and Light Host Modes](docs/design/mocks/mock-02-popover-hovercard.png)

- **Shared `.mdo-popover` Surface:** `1px solid --mdo-border-strong` + restrained `--mdo-shadow-overlay` (replaces heavy `rgba(0,0,0,0.65)` shadow).
- **Neutral Hover-Card Metadata & Monochrome Icons:** **Details**, **Pros**, and **Cons** headings stay neutral (`--mdo-muted-fg` uppercase labels with `+` / `−` list items, no green/amber coloring) so color stays reserved for live SAT status; all icons use monochrome `currentColor` stroke SVGs (`DESIGN.md` §5).
- **Dismissal, Focus & Narrow-Pane Clamping:** `role="dialog"`, `ArrowUp`/`ArrowDown`/`Home`/`End`/`Enter` keyboard nav, `Escape` or backdrop (`--mdo-scrim`) click closes and restores focus to the triggering pill. Below `520px` pane width, `#option-hover-card` flips **below** `#decision-menu` (`max-height: 45vh; overflow-y: auto`) so nothing clips horizontally.
- **Tooltips (3.7):** Native `title` attributes with shortcut hints (e.g., `"Undo (Ctrl+Z)"`) paired with `aria-label` on all icon buttons.

---

### 3. Numeric Popover (Slider & Small-Domain Chips) & Docked Comments Drawer (2.4, 3.3, 5.7)

![Numeric Popover and Docked Comments Drawer](docs/design/mocks/mock-03-numeric-comments.png)

- **Numeric Popover (3.3):** Domains `<= 8` render wrap-friendly `.mdo-numeric-chip` buttons with infeasible values dimmed (`opacity: 0.42` + `!`); larger domains render a feasible-band range slider (`--mdo-success` 55% band) + tabular monospace readout + `−`/`+` `.mdo-btn-secondary` steppers.
- **Comments Drawer (2.4 & 5.7):** Compact docked strip on `--mdo-surface` with `--mdo-bg` comment cards, target badge, `Resolve`/`Reopen` (`.mdo-btn-secondary`), `Delete` (`.mdo-btn-danger`), and `Add Comment` (`.mdo-btn-primary`). Empty state displays concise muted guidance (`--mdo-muted-fg`).

---

### 4. Source / `.md` Tabs, Floating Find Bar & Validation Error Banner (2.2, 2.3, 3.5, 5.5, 5.6, 5.8)

![Source Tab, Floating Find Bar and Validation Error Banner — Dark and Light](docs/design/mocks/mock-04-source-find-error.png)

- **Fixes undefined `--destructive` token:** `#source-validation-error` and `textarea#source-editor[aria-invalid="true"]` bind to `--mdo-error` via the shared `.mdo-banner-err` primitive (also used by `#viewer-file-error`).
- **Floating Find Bar (3.5 & 5.8):** Uses `.mdo-popover` anchored cleanly below the top bar; active match highlights in `--vscode-editor-findMatchBackground` / `color-mix(--mdo-warning 55%, transparent)` with `1px solid --mdo-warning`; `"No results"` renders in `--mdo-error`.

---

### 5. Empty, Loading, Waiting, Drop Overlay & VS Code Error States (3.6, 5.1–5.4)

![Empty and VS Code Error States — Host-Theme Native](docs/design/mocks/mock-05-empty-error-states.png)

- **Shared `.mdo-state-page` Primitive:** Replaces all hardcoded `#0d1117` / `#161b22` / `#30363d` / `#2563eb` fallback HTML in `plugin/sidecars/panel/main.mjs` (loading, waiting-for-workspace, empty workspace) and `extension/extension.js` (`renderErrorHtml`).
- **Live Theme Reactivity:** Sidecar routes resolve `~/.gemini/config/config.json` + `app-storage.json` server-side for first-paint accuracy AND listen for `theme-change` events; VS Code `renderErrorHtml` binds 100% to `--vscode-*` variables and keeps `Ctrl+Z`/`Ctrl+Y` undo forwarding.
- **Standalone Drop Overlay (3.6):** Full-viewport `--mdo-scrim` + centered `.mdo-popover` dashed drop target (`2px dashed --mdo-primary`).

---

## Decision Requested (Approval Gate)

Before any UI implementation code is modified, please confirm:
1. **Design Option:** **Option A (Compact IDE Tool Density)** *(recommended)* or **Option B (Airy Editorial Document Hierarchy)**?
2. **Any adjustments** to the token mapping, component layouts, or copy?
