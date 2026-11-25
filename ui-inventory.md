# MDO UI Inventory

Complete audit of every UI surface, shell, dialog/popover, hover card, menu, inline chip, `<When>`/`<Value>` block, badge, toolbar control, and empty/loading/error state across the **Antigravity `agy` MDO Explorer sidecar**, **VS Code / Antigravity IDE Custom Editor webview**, and **Standalone HTML Viewer**.

> **Audit Scope:** `src/html-renderer.mjs`, `src/html-styles.mjs`, `src/rehype-mdo.mjs`, `plugin/sidecars/panel/main.mjs`, `plugin/sidecars/panel/sidecar.json`, and `extension/extension.js`.

---

## Visual Reference Index (Captured & Existing)

| ID | Surface(s) Shown | Visual Asset | Notes |
| --- | --- | --- | --- |
| **V1** | Sidecar Dark Mode: Top Panel, Preview Tab, Decision Pills, `<When>` Groups, `<Value>` Chips | `docs/design/audit/01-main-preview-dark.png` | Captured via headless Chromium from `examples/telemetry-engine.mdo` |
| **V2** | Standalone Light Mode: Top Panel (Open File + Reset), Numeric Steppers, `<Choice>` / `<Value>` | `docs/design/audit/02-main-preview-light.png` | Captured via headless Chromium from `examples/omelette-recipe.mdo` |
| **V3** | Categorical Decision Popover (`#decision-menu`), Backdrop, Option Hover Card (`#option-hover-card`) | `docs/design/audit/03-decision-popover-hovercard.png` | Captured with active trigger + hovered option row |
| **V4** | Numeric Decision Popover (Slider + Feasible Track + Stepper + Footer Actions) | `docs/design/audit/04-numeric-popover.png` | Captured from `examples/omelette-recipe.mdo` |
| **V5** | Docked Comments Drawer (`#comments-panel`) & Sidecar File Picker Dropdown (`#sidecar-file-menu`) | `docs/design/audit/05-comments-drawer-filemenu.png` | Captured with drawer expanded and file menu open |
| **V6** | Raw `.mdo` Source Tab (`#pane-source`), Floating Find Bar (`#mdo-find-bar`), Validation Error Banner | `docs/design/audit/06-source-tab-find-error.png` | Captured with active search match highlights + schema error |
| **V7** | Sidecar Empty State ("No .mdo or .opt.md documents found") | `docs/design/audit/07-sidecar-empty-state.png` | Captured from `plugin/sidecars/panel/main.mjs` fallback HTML |
| **V8** | VS Code Custom Editor Error Page (`renderErrorHtml`) | `docs/design/audit/08-vscode-error-page.png` | Captured from `extension/extension.js` |
| **V9** | Inline Borderless Soft Chips Spec (all decision states) | `docs/design/borderless-soft-chips-spec.png` | Existing design reference in repo |
| **V10** | `<When>` Amber-Dot & Left-Accent Spec | `docs/design/when-amber-dot-spec.png` | Existing design reference in repo |

### Visual Audit Captures (Current Implementation)

#### V1 — Sidecar Dark Mode (Top Panel, Preview, Decision Pills, `<When>`, `<Value>`)
![V1 Sidecar Dark Mode](docs/design/audit/01-main-preview-dark.png)

#### V2 — Standalone Light Mode (Open File, Reset, Numeric Steppers, `<Choice>`, `<Value>`)
![V2 Standalone Light Mode](docs/design/audit/02-main-preview-light.png)

#### V3 — Categorical Decision Popover (`#decision-menu`) & Option Hover Card (`#option-hover-card`)
![V3 Decision Popover and Hover Card](docs/design/audit/03-decision-popover-hovercard.png)

#### V4 — Numeric Decision Popover (Feasible-Range Slider & Stepper)
![V4 Numeric Popover](docs/design/audit/04-numeric-popover.png)

#### V5 — Docked Review Comments Drawer & Sidecar File Picker Menu
![V5 Comments Drawer and File Picker](docs/design/audit/05-comments-drawer-filemenu.png)

#### V6 — Raw `.mdo` Source Tab, Floating Find Bar & Validation Error Banner
![V6 Source Tab Find Bar and Error Banner](docs/design/audit/06-source-tab-find-error.png)

#### V7 — Sidecar Empty State (Currently Hardcoded Dark `#0d1117`)
![V7 Sidecar Empty State](docs/design/audit/07-sidecar-empty-state.png)

#### V8 — VS Code Custom Editor Error Page (`renderErrorHtml`, Currently Hardcoded Dark)
![V8 VS Code Error Page](docs/design/audit/08-vscode-error-page.png)

#### V9 & V10 — Existing Inline Chip & `<When>` Contracts
![V9 Borderless Soft Chips Spec](docs/design/borderless-soft-chips-spec.png)
![V10 When Amber Dot Spec](docs/design/when-amber-dot-spec.png)

---

## 1. Shell, Navigation & Toolbar Controls

| # | Component | Selector / Element | File Path(s) | Trigger | Content | Visual |
| --- | --- | --- | --- | --- | --- | --- |
| 1.1 | **Docked Top Panel** | `header#mdo-top-panel` | `src/html-renderer.mjs:2460-2494`, `src/html-styles.mjs:196-215` | Always visible (sticky `top: 0`, `40px` height) | Dynamic (varies by host mode) | V1, V2 |
| 1.2 | **Mode Tabs (`Preview`, `.md`, `.mdo`/`.opt.md`)** | `nav.mdo-panel-tabs > button.tab-btn` | `src/html-renderer.mjs:2461-2465, 1068-1071`, `src/html-styles.mjs:216-247` | Click tab button | Semi-dynamic (3rd tab label adapts to `.mdo` vs `.opt.md`) | V1, V2 |
| 1.3 | **Sidecar File Picker Pill** | `#sidecar-file-picker > button#sidecar-file-pill` | `src/html-renderer.mjs:2468-2473, 2209-2241`, `src/html-styles.mjs:336-371` | Shown in `sidecarMode`; click toggles `#sidecar-file-menu` | Dynamic (active filename + full path `title` tooltip) | V1, V5 |
| 1.4 | **Sidecar File Picker Dropdown Menu** | `#sidecar-file-menu[role="listbox"]` | `src/html-renderer.mjs:2474, 2243-2256`, `src/html-styles.mjs:372-416` | Click `#sidecar-file-pill`; dismissed by click-outside, item pick, or `Escape` | Dynamic (workspace `.mdo`/`.opt.md` list updated via `/api/poll`) | V5 |
| 1.5 | **Standalone Open File Button** | `button#btn-open-file` + `input#viewer-file-input` | `src/html-renderer.mjs:2477, 1990`, `src/html-styles.mjs:341-365` | Shown in standalone mode only; click opens OS file picker | Dynamic (displays loaded filename or `"Open File"`) | V2 |
| 1.6 | **Maturity / Lock Progress Badge** | `span#maturity-badge` (`#maturity-count`) | `src/html-renderer.mjs:2479, 1042-1045`, `src/html-styles.mjs:417-437` | Always visible in toolbar center | Dynamic (`lockedCount/totalCount` + native `title` tooltip) | V1, V2 |
| 1.7 | **Reactive Bounds Toggle Switch** | `button#toggle-reactive[role="switch"]` | `src/html-renderer.mjs:2482-2484, 1973-1978`, `src/html-styles.mjs:274-297` | Click toggles `state.highlightReactive` | Dynamic (`aria-checked`, `.mdo-toolbar-btn-active`) | V1, V2 |
| 1.8 | **Comments Drawer Toggle + Unresolved Count Badge** | `button#btn-toggle-comments` + `span#comments-count.mdo-icon-badge` | `src/html-renderer.mjs:2485-2488, 943-953`, `src/html-styles.mjs:274-318` | Click toggles `#comments-panel`; badge hidden when `0` | Dynamic (unresolved comment count + `title` tooltip) | V1, V5 |
| 1.9 | **Toolbar Vertical Separator** | `span.mdo-toolbar-sep` | `src/html-renderer.mjs:2489`, `src/html-styles.mjs:262-268` | Always visible | Static | V1, V2 |
| 1.10 | **Undo / Redo Icon Buttons** | `button#btn-undo`, `button#btn-redo` | `src/html-renderer.mjs:2491, 1048-1058, 1994-2003`, `src/html-styles.mjs:274-302` | Shown in `vscodeWebview` & `sidecarMode`; click or `Ctrl+Z` / `Ctrl+Y` / `Ctrl+Shift+Z` | Dynamic (disabled state tracked in sidecar; always enabled in VS Code) | V1 |
| 1.11 | **Open Raw Source Button (VS Code Only)** | `button#btn-open-source` | `src/html-renderer.mjs:2491, 1993`, `extension/extension.js:332-335` | Shown in `vscodeWebview` only; opens default VS Code text editor | Static | *Not captured separately (same `.mdo-icon-btn` chrome as V1; VS Code host only)* |
| 1.12 | **Reset Button (Standalone Only)** | `button#btn-reset` | `src/html-renderer.mjs:2492, 2004-2018`, `src/html-styles.mjs:274-292` | Shown in standalone mode only; resets document to `INITIAL.rawSource` | Static | V2 |
| 1.13 | **VS Code Editor Title Menu Action** | `mdo.openSource` (`MDO: Open Raw Source`) | `extension/package.json:59-73`, `extension/extension.js:487-493` | Visible in VS Code editor tab bar when `activeCustomEditorId == mdo.editor` | Static (host-rendered) | *Not capturable headlessly (VS Code host chrome)* |

---

## 2. Main Document Views & Subpanes

| # | Component | Selector / Element | File Path(s) | Trigger | Content | Visual |
| --- | --- | --- | --- | --- | --- | --- |
| 2.1 | **Document Shell & Interactive Preview Pane** | `#mdo-document-shell > main#pane-interactive` | `src/html-renderer.mjs:2519-2520`, `src/html-styles.mjs:464-598`, `src/rehype-mdo.mjs:1410-1476` | Default active tab (`activeTab === "interactive"`) | Dynamic (Markdown prose, headings, lists, tables, blockquotes, code blocks, + MDO nodes) | V1, V2 |
| 2.2 | **Compiled Markdown Pane (`.md`)** | `section#pane-markdown` (`.mdo-subpane-bar`, `pre#md-output`, `#btn-find-md`, `#btn-copy-md`) | `src/html-renderer.mjs:2521-2530, 1101-1102, 2024`, `src/html-styles.mjs:601-626` | Click `.md` tab | Dynamic (compiled Markdown + Decision Records; transient `"Copied!"` label for 1.2s) | *Structurally identical to V6 subpane bar + `<pre>`* |
| 2.3 | **Live Source Pane (`.mdo`/`.opt.md`)** | `section#pane-source` (`.mdo-subpane-bar`, `textarea#source-editor`, `pre#source-output`, `#btn-find-source`, `#btn-copy-source`) | `src/html-renderer.mjs:2531-2542, 1110-1140, 1274-1302`, `src/html-styles.mjs:601-644` | Click `.mdo`/`.opt.md` tab; swaps `textarea` for `<pre>` when Find Bar is open | Dynamic (editable raw source with live AST validation & host sync) | V6 |
| 2.4 | **Docked Review Comments Drawer** | `section#comments-panel` (`#comments-list`, `#comment-form`, `select#comment-target`, `input#comment-input`, Resolve/Reopen/Delete buttons) | `src/html-renderer.mjs:2495-2506, 943-970, 2161-2179`, `src/html-styles.mjs:440-448` | Auto-opened when unresolved comments exist; toggled via `#btn-toggle-comments` or popover `"Comment"` action | Dynamic (list of comment cards with target badge, resolved status, empty state `"No comments yet."`) | V5 |

---

## 3. Dialogs, Popovers, Hover Cards, Overlays & Menus

| # | Component | Selector / Element | File Path(s) | Trigger | Content | Visual |
| --- | --- | --- | --- | --- | --- | --- |
| 3.1 | **Popover Backdrop** | `div#menu-backdrop.mdo-backdrop` | `src/html-renderer.mjs:2545, 851, 923, 561`, `src/html-styles.mjs:1424` | Shown whenever `#decision-menu` opens; click closes menu | Static (translucent blurred overlay, `z-40`) | V3, V4 |
| 3.2 | **Categorical / Boolean Decision Popover** | `div#decision-menu.mdo-popover-surface` (header + Clear button, optional rationale bar, `#decision-options-list` with `.option-row`, confidence pill, implied/conflict/lock icons, footer Lock/Comment/Materialize) | `src/html-renderer.mjs:2546, 708-941`, `src/html-styles.mjs:1347-1403` | Click categorical `<Decision>` pill, `<Choice>` chip, locked boolean pill, or boolean `▾` menu button | Dynamic (sorted by recommendation %, live SAT conflict/implication markers, hover-to-preview) | V3 |
| 3.3 | **Numeric Decision Popover (Slider & Small-Domain Chips)** | `div#decision-menu.mdo-popover-surface` (readout + `−`/`+` buttons + feasible-range `<input type="range">` OR `<= 8` `.mdo-numeric-chip` buttons + conflict box + footer) | `src/html-renderer.mjs:724-855, 1621-1712`, `src/html-styles.mjs:930-1037` | Click `.mdo-numeric-trigger` on any `integer`/`number` decision | Dynamic (switches between chip grid for `count <= 8` and feasible-band slider for larger domains) | V4 |
| 3.4 | **Option Hover Card** | `div#option-hover-card.mdo-popover-surface` (title, confidence pill, attribute pills `.mdo-attr-pill`, summary, conflict banner, Details, Pros, Cons, Constraint formulas) | `src/html-renderer.mjs:2547, 588-706`, `src/html-styles.mjs:1347-1423` | `mouseenter` on `.option-row` inside `#decision-menu` (hidden if option has no metadata/conflicts/constraints) | Dynamic (`pointer-events-none`, positioned beside `#decision-menu`) | V3 |
| 3.5 | **Floating Find Bar** | `div#mdo-find-bar[role="search"]` (`#mdo-find-input`, `#mdo-find-count`, `#mdo-find-case`, `#mdo-find-prev`, `#mdo-find-next`, `#mdo-find-close`, `mark.mdo-find-match`) | `src/html-renderer.mjs:2511-2518, 1160-1257`, `src/html-styles.mjs:663-729` | Click `Find` button or press `Ctrl+F` while in `.md` or `.mdo`/`.opt.md` tab | Dynamic (live match count `i/N` or `"No results"`, highlighted `<mark>` spans) | V6 |
| 3.6 | **Standalone Drag-and-Drop Overlay** | `div#viewer-drop-overlay` | `src/html-renderer.mjs:2544, 2374-2385` | `dragenter` with OS file payload in standalone mode | Static (`"Drop a .mdo or .opt.md document to open"`) | *Not captured (requires OS file drag event in standalone mode)* |
| 3.7 | **Native Browser Tooltips (`title` attributes)** | `[title]` across toolbar icons, maturity badge, pills, steppers, confidence pills, `<When>` triggers, `<Choice>` & `<Value>` chips | `src/html-renderer.mjs`, `src/rehype-mdo.mjs` | Pointer hover | Dynamic (relying on OS/browser native `title` tooltips; no custom styled tooltip component exists yet) | *OS-native tooltip (not rendered in headless screenshots)* |

---

## 4. Inline Document Chips, `<When>` Blocks, Formulas & Badges

| # | Component | Selector / Element | File Path(s) | Trigger | Content | Visual |
| --- | --- | --- | --- | --- | --- | --- |
| 4.1 | **Categorical Decision Pill** | `mdo-decision > button.mdo-decision-pill` (`.mdo-pill-open`, `.mdo-pill-undecided`, `.mdo-pill-implied`, `.mdo-pill-locked`, `.mdo-pill-conflict`) | `src/rehype-mdo.mjs:1020-1095`, `src/html-styles.mjs:732-811` | Inline in Markdown prose; click opens `#decision-menu`; hover highlights linked `<When>` | Dynamic (selected label or `Label?`, lock/implied/conflict prefix icon) | V1, V9 |
| 4.2 | **Boolean Decision Pill + Menu Chevron** | `mdo-decision.mdo-decision-boolean > button.mdo-boolean-pill` + `button.mdo-boolean-menu-btn` | `src/rehype-mdo.mjs:920-1018`, `src/html-styles.mjs:812-878` | Click pill cycles `undecided → true → false`; click `▾` opens `#decision-menu` | Dynamic (strikethrough when `false`, amber when undecided, green when `true`) | V1, V9 |
| 4.3 | **Numeric Decision Pill + Inline Steppers** | `mdo-decision.mdo-decision-numeric > span.mdo-numeric-pill` (`.mdo-stepper-dec`, `.mdo-numeric-trigger`, `.mdo-stepper-inc`) | `src/rehype-mdo.mjs:769-916`, `src/html-styles.mjs:879-929` | Click `−`/`+` steps to adjacent feasible value; click center opens numeric popover | Dynamic (tabular monospace value or `Label?`, disabled steppers at bounds, hidden when locked) | V2, V4, V9 |
| 4.4 | **Materialized Decision Value** | `mdo-decision.mdo-decision-materialized > button.mdo-materialized-value` | `src/rehype-mdo.mjs:730-765`, `src/html-styles.mjs:1038-1043` | Shown after clicking `Materialize` on a locked decision (standalone/single-decision preview); click unmaterializes | Dynamic (plain text with dotted green underline) | *Transient preview state (not in default example)* |
| 4.5 | **`<Choice>` Reference Chip** | `mdo-choice > button.mdo-choice-chip` (`.mdo-choice-resolved`, `.mdo-choice-pending`, `.mdo-reactive-highlight`) | `src/rehype-mdo.mjs:1103-1164`, `src/html-styles.mjs:1044-1055, 1069` | Inline reference to a decision; click opens that decision's popover | Dynamic (monospace resolved label or amber `[decision_id]`) | V2 |
| 4.6 | **`<Value>` Computed Chip** | `mdo-value > span.mdo-value-chip` (`.mdo-value-resolved`, `.mdo-value-range`, `.mdo-reactive-highlight`) | `src/rehype-mdo.mjs:1324-1393`, `src/html-styles.mjs:1056-1069` | Inline arithmetic/attribute expression | Dynamic (resolved scalar or dashed amber `[min, max]` range) | V2, V9 |
| 4.7 | **Active `<When>` Block (Reactive Highlight Mode)** | `mdo-when.mdo-when-reactive[data-layout="block"]` | `src/rehype-mdo.mjs:1264-1292`, `src/html-styles.mjs:1070-1084` | Visible when `<When>` is `true` and `#toggle-reactive` is enabled | Dynamic (accent left border + monospace `::before` `When <readable>` label) | *Requires toggling `#toggle-reactive` on an active branch* |
| 4.8 | **Contingent Block `<When>` Group (Single / Multi / Compound)** | `mdo-when-group` (`.mdo-when-group-bar`, `.mdo-when-amber-dot`, `.mdo-when-group-title`, `.mdo-when-group-tabs`, `.mdo-when-branch-btn`, `.mdo-when-branch-panel`) | `src/rehype-mdo.mjs:1655-1896`, `src/html-styles.mjs:1085-1265` | Rendered when `<When>` block evaluates to `unknown`; hover branch tab peeks hidden panel + highlights linked decision pill | Dynamic (amber left accent + dot, segmented option tabs or stacked formula rows with `▸` chevron) | V1, V10 |
| 4.9 | **Contingent Inline `<When>` Badge & Grouped Variant Pill** | `button.mdo-when-inline-badge` (`? if <formula>`) & `mdo-when-inline-group > button.mdo-when-inline-group-trigger` (`● N variants`) | `src/rehype-mdo.mjs:1187-1242, 1928-2011`, `src/html-styles.mjs:1266-1338` | Rendered when inline `<When>` is `unknown`; click badge toggles `.mdo-when-inline-preview`; hovering decision option spotlights matching variant | Dynamic (amber dot + variant count or residual formula) | V1, V10 |
| 4.10 | **Formula Token Chips** | `span.mdo-formula` (`.mdo-formula-atom`, `.mdo-formula-atom-neg`, `.mdo-formula-attr`, `.mdo-formula-op`, `.mdo-formula-paren`, `.mdo-formula-num`) | `src/rehype-mdo.mjs:175-488`, `src/html-styles.mjs:1209-1253, 1416-1423` | Used inside compound `<When>` bars, inline `<When>` badges, hover card constraints, and conflict banners | Dynamic (hovering atom highlights linked decision pill) | V1, V3 |
| 4.11 | **Downstream Implication Halo Pulse** | `.mdo-halo-green`, `.mdo-halo-amber`, `.mdo-halo-error`, `.mdo-halo-gray`, `.mdo-halo-text`, `.mdo-halo-continuous` | `src/html-renderer.mjs:1317-1574`, `src/html-styles.mjs:1426-1490` | 5-second pulse after a decision change affects downstream pills/`<Value>`/`<When>`, or continuous pulse while hovering a `<When>` trigger | Dynamic (CSS keyframe box-shadow pulse; static outline under `prefers-reduced-motion`) | *Transient animation (not captured in static PNG)* |

---

## 5. Empty, Loading & Error States

| # | Component | Selector / Element | File Path(s) | Trigger | Content | Visual |
| --- | --- | --- | --- | --- | --- | --- |
| 5.1 | **Sidecar Loading State** | `#status` (`"Loading workspace .mdo / .opt.md documents…"`) | `plugin/sidecars/panel/main.mjs:221-274` | Initial load of `/` before `window.sidecar.getWorkspaceUris()` resolves | Static text (currently hardcoded `#0d1117` / `#8b949e` inline styles) | *Transient (~50–250ms); same inline styling as V7* |
| 5.2 | **Sidecar Waiting-for-Workspace State** | `#status` (`"Waiting for workspace…"`) | `plugin/sidecars/panel/main.mjs:266-268` | `getWorkspaceUris()` times out (2.5s) or returns empty | Static text (currently hardcoded `#0d1117` / `#e6edf3` / `#8b949e`) | *Same inline styling as V7* |
| 5.3 | **Sidecar Empty State** | `body > h3` (`"No .mdo or .opt.md documents found"`) | `plugin/sidecars/panel/main.mjs:199-208` | Workspace contains zero `.mdo` / `.opt.md` files | Dynamic (displays escaped workspace path; hardcoded `#0d1117` dark theme) | V7 |
| 5.4 | **VS Code Custom Editor Fatal Error Page** | `renderErrorHtml(message)` (`h2`, `pre`, `button#open-raw`) | `extension/extension.js:52-84, 303-306, 322-325` | `parseMdoAst()` throws during open or external edit in VS Code | Dynamic (error message + `Open Raw Source` button + `Ctrl+Z`/`Ctrl+Y` forwarding; hardcoded `#161b22`/`#30363d`/`#2563eb`) | V8 |
| 5.5 | **Viewer File Error Alert Banner** | `div#viewer-file-error[role="alert"]` (`#viewer-file-error-text`, `#btn-dismiss-file-error`) | `src/html-renderer.mjs:2507-2510, 255-267`, `src/html-styles.mjs:449-461` | Unsupported file drop/open or failed sidecar `/api/doc` switch | Dynamic (error text + `Dismiss` button) | *Same surface pattern as V6 validation banner* |
| 5.6 | **Source Editor Live Validation Error Banner** | `div#source-validation-error[role="alert"]` + `textarea#source-editor[aria-invalid="true"]` | `src/html-renderer.mjs:2539, 1110-1126, 1297-1300`, `src/html-styles.mjs:642-660` | Invalid YAML/MDO syntax typed in `#source-editor` | Dynamic (parser error message; currently references undefined `var(--destructive)`!) | V6 |
| 5.7 | **Comments Drawer Empty State** | `#comments-list > div` (`"No comments yet."`) | `src/html-renderer.mjs:960-961` | `metadata.comments` is empty | Static | V5 |
| 5.8 | **Find Bar No-Results State** | `#mdo-find-count` (`"No results"`) | `src/html-renderer.mjs:1196-1200` | Find query matches 0 occurrences in `.md` or `.mdo` pane | Dynamic | *Text state inside V6 Find Bar* |

---

## Key Defects Observed in Audit (Anti-UI-Slop Check)

1. **Broken Light & Custom Host Theming on Status/Error Pages:** `plugin/sidecars/panel/main.mjs` (loading, waiting, empty states) and `extension/extension.js` (`renderErrorHtml`) hardcode dark GitHub hex colors (`#0d1117`, `#161b22`, `#30363d`, `#2563eb`), clashing severely with light themes and Antigravity custom presets.
2. **Missing Live Theme Reactivity & Undefined Token:** `src/html-renderer.mjs` has no `theme-change` `postMessage` listener and does not set `document.documentElement.dataset.theme`. `src/html-styles.mjs` references undefined `var(--destructive)` on `#source-validation-error` and `textarea[aria-invalid="true"]`.
3. **External Tailwind CDN + Fragmented Primitives:** Loading `tailwindcss.min.js` at runtime introduces FOUC/CSP risk and led to ad-hoc utility strings (`rounded` vs `rounded-md` vs `rounded-lg`, mismatched paddings, heavy `0 18px 40px rgba(0,0,0,0.65)` popover shadows that muddy light themes, missing `:focus-visible` rings, and inconsistent button treatments across popovers, comments drawer, and subpane bars).
4. **Narrow Sidecar Pane Overflow & Keyboard Gaps:** In a 340–420px Antigravity aux pane, `#decision-menu` (`288px`) + `#option-hover-card` (`320px`) overflow horizontally; popovers lack ARIA `role="dialog"` / keyboard arrow navigation / focus return on `Escape`.
