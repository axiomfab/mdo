# MDO Design System (`DESIGN.md`)

Persistent UI architecture and visual design reference for **MDO (Markdown with Optionality)** across all three rendering targets:
1. **Antigravity (`agy`) MDO Explorer Sidecar** (`plugin/sidecars/panel/`)
2. **VS Code / Antigravity IDE Custom Editor Webview** (`extension/`)
3. **Standalone HTML Export / Browser Viewer** (`src/html-renderer.mjs`)

---

## 1. Design Principles (Native-First, Anti-Slop)

1. **Host-Native Chameleon:** MDO never invents a competing chrome palette. Every background, surface, border, text hierarchy, font stack, and primary accent binds directly to the host's injected CSS custom properties (`agy` theme tokens or `--vscode-*`), so MDO looks indistinguishable from native panels across Light, Dark, High-Contrast, Onyx, Catppuccin, Dracula, Gruvbox, Tokyo Night, Solarized, and custom user presets.
2. **Prose First, Controls Recede:** MDO is a *document* before it is a form. Interactive pills, `<When>` markers, and `<Value>` chips must sit comfortably on the text baseline with soft borderless fills—never competing with headings or saturating the reading column with rainbow badges or decorative gradients.
3. **Semantic Restraint:** Color carries meaning, never decoration:
   - **Selected / Valid / Resolved (`--mdo-success`):** green
   - **Undecided / Contingent / Pending (`--mdo-warning`):** amber/yellow
   - **Conflict / Validation Error / Destructive (`--mdo-error`):** red
   - **Locked / False / Neutral (`--mdo-fg` tint / `--mdo-muted-fg`):** monochrome neutral
   - **Focus / Active Tab / Primary CTA (`--mdo-primary`):** host accent
4. **Zero Runtime CDN Dependency for Core Chrome:** Core layout, surfaces, popovers, buttons, badges, and forms are styled via deterministic, self-contained semantic CSS classes in `src/html-styles.mjs`—eliminating Tailwind CDN FOUC, offline breakage, and inconsistent ad-hoc utility classes.
5. **Complete State Coverage:** Empty, loading, waiting-for-workspace, error, disabled, conflict, high-contrast, narrow-pane (`<= 420px`), and `prefers-reduced-motion` states are first-class citizens using the exact same token contract.

---

## 2. Host Theme Inheritance & Live `theme-change` Architecture

### 2.1 How Each Host Provides Theme Tokens

| Target | Host Injection Mechanism | Fallback / Resolution Strategy |
| --- | --- | --- |
| **Antigravity `agy` Sidecar** | `<script src="/preload.js"></script>` injects host CSS variables (`--background`, `--foreground`, `--primary`, `--card`, `--secondary`, `--muted`, `--border`, `--card-border`, `--muted-foreground`, `--secondary-foreground`, `--error`, `--warning`, `--success`, `--code-foreground`, `--app-font-scale`, `--font-size`, etc.) and posts `theme-change` messages. | Following `antigravity-sidecar-kit` (`lib/theme.mjs` & `lib/theme-presets.mjs`), `plugin/sidecars/panel/main.mjs` reads `~/.gemini/config/config.json` (`userSettings.themeMode`, `customThemeSeeds*`, `preset`, `font.family`, `editor.font.family`) and `app-storage.json` (`jetski.contrast`, `theme-preset-dark`/`light`, `jetski.fontSize`) server-side to emit accurate initial CSS variables + `data-theme="light|dark"` + `data-contrast="normal|high"` on `<html>` for **all** routes (`/`, `/api/render`, loading, waiting, and empty states) so there is zero flash of wrong theme. |
| **VS Code / Antigravity IDE Webview** | Host automatically injects `--vscode-*` CSS variables and body classes (`vscode-light`, `vscode-dark`, `vscode-high-contrast`, `vscode-high-contrast-light`) onto `<body>`. | `body.mdo-viewer-body` maps all `--mdo-*` tokens to `--vscode-*` with safe fallbacks; `renderErrorHtml()` in `extension/extension.js` uses the same `--vscode-*` token block instead of hardcoded GitHub Dark hex values. |
| **Standalone HTML Viewer** | No host injection; respects OS `prefers-color-scheme: light | dark`. | `:root` defines neutral dark defaults; `@media (prefers-color-scheme: light)` defines clean light defaults; `html[data-theme="light"]` / `html.light` can override programmatically. |

### 2.2 Dynamic `theme-change` Message Listener (Zero-Reload)

Both the sidecar and webview client script register a unified theme listener inside `window.addEventListener("message", ...)`:

```js
function applyHostThemeUpdate(payload) {
  if (!payload || typeof payload !== "object") return;
  const rawTheme = payload.theme ?? payload.themeType ?? payload.mode;
  if (rawTheme === "light" || rawTheme === "dark") {
    document.documentElement.dataset.theme = rawTheme;
    document.documentElement.classList.toggle("light", rawTheme === "light");
    document.documentElement.classList.toggle("dark", rawTheme === "dark");
    document.documentElement.style.colorScheme = rawTheme;
  }
  if (payload.contrast === "high" || payload.contrast === "normal") {
    document.documentElement.dataset.contrast = payload.contrast;
  }
  const vars = payload.cssVariables || payload.variables || payload.vars;
  if (vars && typeof vars === "object") {
    const rootStyle = document.documentElement.style;
    for (const [key, val] of Object.entries(vars)) {
      if (key.startsWith("--") && typeof val === "string") {
        rootStyle.setProperty(key, val);
      }
    }
  }
}

window.addEventListener("message", (event) => {
  const msg = event.data;
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "theme-change" || msg.type === "themeChange") {
    applyHostThemeUpdate(msg.payload || msg);
    return;
  }
  // ... existing externalUpdate handling
});
```

Additionally, for VS Code webviews (which mutate `document.body.className` to `vscode-light` / `vscode-dark` / `vscode-high-contrast*` on live theme switch), a lightweight `MutationObserver` on `document.body` (`attributeFilter: ["class"]`) syncs `document.documentElement.dataset.theme` (`"light"` vs `"dark"`) and `dataset.contrast` (`"high"` vs `"normal"`) immediately on theme switch without reload.

---

## 3. Unified Semantic Token Contract

> **Visual Token & Primitive Reference:** Interactive HTML specimen in [`docs/design/mocks/ui-mockups.html`](docs/design/mocks/ui-mockups.html).

![MDO Design Tokens, Typography, Radii & Z-Index Matrix](docs/design/mocks/design-tokens-matrix.svg)

Every component CSS rule consumes **only** `--mdo-*` tokens (never raw hex colors or undefined tokens like `--destructive`).

### 3.1 Surface & Border Tokens

| MDO Token | Antigravity Sidecar Binding (`agy`) | VS Code Webview Binding (`--vscode-*`) | Dark Fallback | Light Fallback |
| --- | --- | --- | --- | --- |
| `--mdo-bg` | `var(--background)` | `var(--vscode-editor-background)` | `#181818` | `#ffffff` |
| `--mdo-surface` | `var(--shell, var(--card))` | `var(--vscode-editorGroupHeader-tabsBackground, var(--vscode-sideBar-background))` | `#202022` | `#f6f8fa` |
| `--mdo-card` | `var(--card)` | `var(--vscode-editorWidget-background)` | `#252526` | `#ffffff` |
| `--mdo-popover` | `var(--glass, var(--card))` | `var(--vscode-menu-background, var(--vscode-editorWidget-background))` | `#252526` | `#ffffff` |
| `--mdo-sunken` | `var(--muted, color-mix(in srgb, var(--foreground) 4%, var(--background)))` | `var(--vscode-textCodeBlock-background, var(--vscode-input-background))` | `#121214` | `#f3f4f6` |
| `--mdo-hover` | `var(--secondary, color-mix(in srgb, var(--foreground) 7%, transparent))` | `var(--vscode-toolbar-hoverBackground, var(--vscode-list-hoverBackground))` | `rgba(255,255,255,0.08)` | `rgba(0,0,0,0.06)` |
| `--mdo-border` | `var(--border)` | `var(--vscode-panel-border, var(--vscode-widget-border))` | `rgba(255,255,255,0.10)` | `rgba(10,10,12,0.10)` |
| `--mdo-border-strong` | `var(--card-border, var(--glass-border))` | `var(--vscode-menu-border, var(--vscode-editorGroup-border))` | `rgba(255,255,255,0.16)` | `rgba(10,10,12,0.16)` |
| `--mdo-scrim` | `var(--scrim)` | `rgba(0,0,0,0.32)` (dark) / `rgba(10,10,12,0.18)` (light) | `rgba(0,0,0,0.45)` | `rgba(10,10,12,0.18)` |

### 3.2 Text & Accent Tokens

| MDO Token | Antigravity Sidecar Binding (`agy`) | VS Code Webview Binding (`--vscode-*`) | Dark Fallback | Light Fallback |
| --- | --- | --- | --- | --- |
| `--mdo-fg` | `var(--foreground)` | `var(--vscode-editor-foreground)` | `#e4e4e7` | `#18181b` |
| `--mdo-fg-secondary` | `var(--secondary-foreground, color-mix(in srgb, var(--foreground) 78%, var(--background)))` | `var(--vscode-foreground)` | `#bcbfc6` | `#3f3f46` |
| `--mdo-muted-fg` | `var(--muted-foreground)` | `var(--vscode-descriptionForeground)` | `#8e9099` | `#656d76` |
| `--mdo-primary` | `var(--primary)` | `var(--vscode-focusBorder, var(--vscode-button-background))` | `#2f71e3` | `#0969da` |
| `--mdo-primary-fg` | `var(--primary-foreground)` | `var(--vscode-button-foreground)` | `#ffffff` | `#ffffff` |
| `--mdo-link` | `var(--link, var(--accent, var(--primary)))` | `var(--vscode-textLink-foreground)` | `#6a9fcb` | `#0969da` |
| `--mdo-code-fg` | `var(--code-foreground)` | `var(--vscode-textPreformat-foreground)` | `#d7ba7d` | `#953800` |
| `--mdo-code-bg` | `color-mix(in srgb, var(--foreground) 7%, transparent)` | `var(--vscode-textPreformat-background)` | `rgba(255,255,255,0.08)` | `rgba(10,10,12,0.06)` |

### 3.3 Semantic Status Tokens (Harmonized Light & Dark)

| MDO Token | Antigravity Sidecar Binding | VS Code Webview Binding | Dark Fallback | Light Fallback | Usage |
| --- | --- | --- | --- | --- | --- |
| `--mdo-success` | `var(--success)` | `var(--vscode-testing-iconPassed)` | `#3fb950` | `#1a7f37` | Selected/implied pills, feasible slider band, resolved comments |
| `--mdo-warning` | `var(--warning)` | `var(--vscode-editorWarning-foreground)` | `#e3b341` | `#9a6700` | Undecided pills, pending `<Choice>`/`<Value>` range, `<When>` amber dot & left bar |
| `--mdo-error` | `var(--error)` | `var(--vscode-errorForeground)` | `#f85149` | `#cf222e` | Conflict pills/rows, validation error banners, Delete action |

> **Color Restraint Rule:** Semantic status colors are reserved strictly for live SAT/decision states and errors—**never** for prose metadata. Inside `#option-hover-card`, **Details**, **Pros**, and **Cons** headings and list items stay neutral (`--mdo-fg-secondary` / `--mdo-fg`) with clean `+` / `−` text prefixes rather than green/amber headings, preventing visual color clutter.
>
> **Contrast Rule:** Pill backgrounds use calibrated `color-mix(in srgb, var(--mdo-<status>) <pct>, transparent)` with `--mdo-fg` text (never colored text on colored fill unless contrast >= 4.5:1):
> - Dark mode fill mix: `24%` (rest) / `32%` (hover)
> - Light mode fill mix: `14%` (rest) / `22%` (hover)
> - High contrast (`data-contrast="high"` / `.vscode-high-contrast*`): adds `1px solid` semantic border on pills and crisp `1px` borders on all cards/buttons.

---

## 4. Typography, Spacing, Radii, Elevation & Layering

### 4.1 Typography Scale (4 Levels, Host-Scaled)

- **Sans stack (`--mdo-font-sans`):** `var(--vscode-font-family, var(--font-sans, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif))`
- **Mono stack (`--mdo-font-mono`):** `var(--monaco-monospace-font, var(--vscode-editor-font-family, var(--editor-font-family, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace)))`
- **Prose stack (`--mdo-font-prose`):** `var(--markdown-font-family, var(--mdo-font-sans))`

| Level | Token | Size (at 14px host base) | Usage |
| --- | --- | --- | --- |
| **XS (Meta / Micro)** | `--mdo-text-xs` | `calc(11px * var(--app-font-scale, 1))` | Badges, `<When>` eyebrow labels, formula operators, feasible range labels, find match counter |
| **SM (Chrome / UI)** | `--mdo-text-sm` | `calc(12px * var(--app-font-scale, 1))` | Top panel tabs, buttons, file picker, popover rows, hover card body, comments drawer, alerts |
| **Base (Prose)** | `--mdo-text-base` | `var(--markdown-font-size, calc(14px * var(--app-font-scale, 1)))` | Interactive document body prose (`line-height: var(--markdown-line-height, 1.6)`); inline pills scale proportionally at `0.88em` |
| **LG (Section / Empty Titles)** | `--mdo-text-lg` | `calc(16px * var(--app-font-scale, 1))` | Empty/error page headings; Markdown `h1`–`h6` keep native relative `em` ratios (`2em`, `1.5em`, `1.25em`, `1em`, `0.875em`, `0.85em`) |

### 4.2 Spacing & Border Radii

- **Spacing scale (4px base):** `4px` (`--mdo-sp-1`), `8px` (`--mdo-sp-2`), `12px` (`--mdo-sp-3`), `16px` (`--mdo-sp-4`), `24px` (`--mdo-sp-6`).
- **Radius scale:**
  - `--mdo-radius-xs`: `4px` (inline code, `<Choice>`, `<Value>`, formula atoms, find highlights)
  - `--mdo-radius-sm`: `5px` (inline decision pills, small buttons, menu options)
  - `--mdo-radius-md`: `8px` (popovers, hover cards, find bar, file dropdown, comment cards, error banners)
  - `--mdo-radius-pill`: `9999px` (maturity badge, confidence pill, inline `<When>` pill, unread count badge)

### 4.3 Restrained Elevation & `z-index` Scale

No heavy `0 18px 40px rgba(0,0,0,0.65)` drop shadows. Use subtle, theme-aware shadows paired with a crisp `1px` `--mdo-border-strong` border:
- **Dark mode overlay shadow (`--mdo-shadow-overlay`):** `0 8px 24px rgba(0, 0, 0, 0.36), 0 2px 6px rgba(0, 0, 0, 0.22)`
- **Light mode overlay shadow (`--mdo-shadow-overlay`):** `0 8px 24px rgba(10, 10, 12, 0.12), 0 2px 6px rgba(10, 10, 12, 0.06)`

| Layer | Token | Value | Elements |
| --- | --- | --- | --- |
| Document flow / hovered pill | `--mdo-z-base` | `1`–`10` | `.mdo-decision-pill:hover`, `.mdo-when-inline-group-trigger:hover` |
| Sticky Top Panel | `--mdo-z-header` | `20` | `#mdo-top-panel` |
| Dropdowns & Find Bar | `--mdo-z-dropdown` | `30` | `#sidecar-file-menu`, `#mdo-find-bar` |
| Popover Backdrop | `--mdo-z-backdrop` | `40` | `#menu-backdrop` |
| Active Trigger Spotlight | `--mdo-z-spotlight` | `45` | `.mdo-pill-active-trigger`, `.mdo-when-preview-spotlight` |
| Popover & Hover Card | `--mdo-z-popover` | `50` | `#decision-menu`, `#option-hover-card`, `#viewer-drop-overlay` |

---

## 5. Iconography Catalog (Monochrome Stroke SVGs Only)

**No OS Unicode emoji** (`🔒`, `📄`, `💬`, etc.) may appear anywhere in MDO chrome, pills, popovers, or empty/error states. Every icon is an inline monochrome SVG inheriting `currentColor` (`fill="none"`, `stroke="currentColor"`, `stroke-linecap="round"`, `stroke-linejoin="round"`, `aria-hidden="true"`).

![MDO Iconography Catalog](docs/design/mocks/design-icons-sheet.svg)

| Icon | Grid / Size | Stroke | Color Binding | Used In |
| --- | --- | --- | --- | --- |
| **File** | `16×16` / `14px` (`20px` in state pages) | `1.5` | `currentColor` (`--mdo-muted-fg`) | File picker pill, standalone Open File, Sidecar Empty state |
| **Lock** | `16×16` / `11px` (pill & maturity) · `14px` (footer) | `1.6` | `currentColor` (`--mdo-success` at `N/N` maturity) | Locked pills, `#maturity-badge`, popover Lock button |
| **Unlock** | `16×16` / `14px` | `1.6` | `currentColor` | Popover footer Unlock button when decision is locked |
| **Implied Arrow (`↳`)** | `24×24` / `12px` | `2.25` | `--mdo-success` (`--mdo-muted-fg` when bool false) | SAT-implied decision pills & popover option rows |
| **Reactive Layers** | `16×16` / `14px` | `1.5` | `--mdo-muted-fg` (`--mdo-primary` when active) | `#toggle-reactive` toolbar switch |
| **Comment Bubble** | `16×16` / `14px` | `1.5` | `--mdo-muted-fg` (`--mdo-primary` when open) | `#btn-toggle-comments` toolbar toggle |
| **Undo / Redo** | `16×16` / `14px` | `1.6` | `--mdo-muted-fg` → `--mdo-fg` | `#btn-undo`, `#btn-redo` |
| **Raw Source (`</>`)** | `16×16` / `14px` | `1.5` | `--mdo-muted-fg` → `--mdo-fg` | `#btn-open-source` (VS Code webview) |
| **Reset** | `16×16` / `14px` | `1.5` | `--mdo-muted-fg` → `--mdo-fg` | `#btn-reset` (standalone mode) |
| **Chevron (Down / Right)** | `16×16` / `12px` | `1.6` | `currentColor` (`opacity: 0.7`) | File picker pill, boolean `▾` menu trigger, compound `<When>` rows |
| **Check / Close (`×`)** | `16×16` / `12px` | `1.8` | `currentColor` | Selected option row (swaps to `×` on hover), Find Bar close |
| **Conflict Alert (`!`)** | `16×16` / `12px` | `1.7` | `--mdo-error` | Conflict pills, conflicting option rows, error banners |
| **Contingent Dot** | `6×6px` circle | fill | `--mdo-warning` | `<When>` group bar eyebrow & inline `N variants` pill |
| **Stepper (`−` / `+`)** | `16×16` / `12px` | `1.8` | `currentColor` | Inline numeric pill & numeric popover steppers |
| **Find Prev / Next** | `16×16` / `12px` | `1.6` | `currentColor` | Floating Find Bar navigation buttons |

---

## 6. Shared UI Primitives & Accessibility Contract

All interactive surfaces share five standardized CSS/JS primitives so behavior is predictable everywhere:

1. **`.mdo-btn` (Base Button Primitive):**
   - Variants: `.mdo-btn-ghost` (toolbar icons), `.mdo-btn-secondary` (bordered surface buttons: Find, Copy, Comment, Resolve, Lock), `.mdo-btn-primary` (Add Comment, Materialize, Open Raw Source), `.mdo-btn-danger` (Delete comment).
   - Uniform focus ring: `:focus-visible { outline: 2px solid var(--mdo-primary); outline-offset: 1px; }`.
   - Uniform disabled state: `opacity: 0.42; cursor: not-allowed;`.
2. **`.mdo-popover` (Shared Popover / Menu Surface):**
   - Applies to `#decision-menu`, `#option-hover-card`, `#sidecar-file-menu`, `#mdo-find-bar`.
   - Unified `1px solid var(--mdo-border-strong)`, `var(--mdo-popover)` background, `var(--mdo-radius-md)`, `var(--mdo-shadow-overlay)`, `overflow-wrap: anywhere` for long labels.
   - **Shared Dismissal & Focus:** `Escape` closes the topmost open surface (`#sidecar-file-menu` → `#decision-menu` → `#mdo-find-bar`) and **restores focus** to the triggering control (`state.openTriggerEl`). Clicking `#menu-backdrop` or outside closes cleanly.
   - **Keyboard Navigation:** `ArrowDown` / `ArrowUp` / `Home` / `End` / `Enter` / `Space` navigate options inside `#decision-menu` and `#sidecar-file-menu`.
   - **Responsive Viewport Clamping (`<= 520px` sidecar pane):** When `#decision-menu` (`280px`) and `#option-hover-card` (`min(300px, calc(100vw - 16px))`) cannot fit side-by-side, `#option-hover-card` automatically flips **below** (or above) `#decision-menu` instead of clipping off-screen.
3. **`.mdo-input` / `.mdo-select` (Form Controls):**
   - Consistent `28px` height (`--mdo-text-sm`), `1px solid var(--mdo-border-strong)`, `var(--mdo-sunken)` / `--vscode-input-background`, `--mdo-primary` focus border, `--mdo-error` invalid border (`aria-invalid="true"`).
4. **`.mdo-banner` (Inline Status / Error Alert):**
   - Shared by `#viewer-file-error`, `#source-validation-error`, and conflict callouts inside popovers/hover cards. Uses `color-mix(in srgb, var(--mdo-error) 10%, var(--mdo-card))` with `1px solid color-mix(in srgb, var(--mdo-error) 45%, var(--mdo-border))` and accessible `--mdo-fg` + `--mdo-error` header contrast.
5. **`.mdo-state-page` (Centered Full-Surface Empty / Loading / Error View):**
   - Shared by sidecar loading, waiting-for-workspace, no-documents empty state, and VS Code `renderErrorHtml`. Centered `max-width: 480px` card-less layout on `--mdo-bg` with subtle icon, clear title, concise body copy, monospace path/error detail box (`--mdo-sunken`), and actionable recovery button where applicable.
