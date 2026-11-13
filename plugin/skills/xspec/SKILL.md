---
name: xspec
description: Author, validate, review comments, and materialize interactive .xspec.mdx specifications with inline decision dropdowns and SAT constraints.
---

# xspec Interactive Specifications (`.xspec.mdx`)

Use this skill when creating, editing, validating, or materializing `.xspec.mdx` specification files.

## Format Overview

1. **YAML Frontmatter:**
   - `title`, `version`
   - `decisions.<id>`: `{ label, category, status: "open" | "locked", selected: "<optionId>" | null, rationale, options }`
   - `decisions.<id>.options.<optId>`: `{ label, summary, pros: [...], cons: [...], tokens?: { ... } }`
   - `constraints`: optional list of boolean expressions using `==`, `!=`, `!`, `&&`, `||`, `=>`, `<=>`, parentheses (e.g., `"lang == cpp => state_store == rocksdb"`).
   - `comments`: optional list of inline review threads (`{ id, target, text, resolved, created_at }`).

2. **MDX Body Tags:**
   - `<Decision id="..." />` — inline dropdown inside prose sentences.
   - `<Choice id="..." field="..." />` — inline reactive token substitution.
   - `<When decision="..." is="...">...</When>` — conditional prose/code blocks.

## Working with the User

- Never modify `status: "locked"` decisions without user approval.
- Check `comments:` in frontmatter; address unresolved comments (`resolved: false`) and mark them resolved when handled.
- Open the **xspec Explorer** sidecar panel (`ui-plugin-navigation`) so the user can toggle options, lock choices, and leave comments live.
