import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

test("LOW-03: tsconfig includes every src module and core solver/schema modules are type-checked", () => {
  const tsconfig = JSON.parse(fs.readFileSync(path.resolve("tsconfig.json"), "utf8"));
  const included = new Set(tsconfig.include);
  const srcFiles = fs
    .readdirSync(path.resolve("src"))
    .filter((f) => f.endsWith(".mjs") || f.endsWith(".d.ts"))
    .map((f) => `src/${f}`);
  const missing = srcFiles.filter((f) => !included.has(f));
  assert.deepEqual(missing, [], `tsconfig.json include is missing: ${missing.join(", ")}`);

  for (const f of ["src/schema.mjs", "src/sat-solver.mjs", "src/remark-math-safe.mjs"]) {
    const firstLine = fs.readFileSync(path.resolve(f), "utf8").split("\n", 1)[0];
    assert.equal(firstLine.trim(), "// @ts-check", `${f} must opt into type checking`);
  }
});
