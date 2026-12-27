import test from "node:test";
import assert from "node:assert/strict";
import { resolveAntigravityHostTheme, formatCssVariablesBlock } from "../src/host-theme.mjs";
import { validateMarkdownPreviewConfig } from "../src/html-styles.mjs";

test("MED-01: host theme sanitization rejects CSS comment breakouts, bad property names, and non-string seeds", () => {
  const theme = resolveAntigravityHostTheme({
    settings: {
      themeMode: "dark",
      customThemeSeedsDark: {
        background: "#000 /* ",
        primary: ["red"],
        foreground: "red\\7d body{display:none}",
      },
      fontFamily: "Inter */ } body { display: none } /*",
    },
  });
  assert.equal(theme.cssVariables["--background"], "#070708");
  assert.equal(theme.cssVariables["--primary"], "#2F71E3");
  assert.equal(theme.cssVariables["--foreground"], "#FFFFFF");
  assert.doesNotMatch(theme.cssVariables["--font-sans"], /\*\//);

  const block = formatCssVariablesBlock({
    "--ok": "red",
    "--x: red; } body { color: red; } :root { --y": "blue",
    "--comment": "blue /* swallow",
  });
  assert.equal(block, "--ok: red;");

  assert.throws(
    () => validateMarkdownPreviewConfig({ fontFamily: "Inter /* x" }),
    /disallowed CSS characters/
  );
});
