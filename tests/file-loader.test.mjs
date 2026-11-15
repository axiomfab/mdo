import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  PRIMARY_EXTENSION,
  ALIAS_EXTENSION,
  SUPPORTED_EXTENSIONS,
  getSpecExtension,
  isSupportedSpecPath,
  assertSupportedSpecPath,
  loadSpecFile,
  discoverSpecFiles,
  resolveWorkspaceSpec,
} from "../src/file-loader.mjs";

test("extension constants expose .mdo primary and .opt.md alias", () => {
  assert.equal(PRIMARY_EXTENSION, ".mdo");
  assert.equal(ALIAS_EXTENSION, ".opt.md");
  assert.deepEqual(SUPPORTED_EXTENSIONS, [".mdo", ".opt.md"]);
});

test("getSpecExtension and isSupportedSpecPath — happy path & failure paths", () => {
  // Happy path: .mdo and .opt.md (case-insensitive, with directory prefixes)
  assert.equal(getSpecExtension("arch.mdo"), ".mdo");
  assert.equal(getSpecExtension("dir/ARCH.MDO"), ".mdo");
  assert.equal(getSpecExtension("guide.opt.md"), ".opt.md");
  assert.equal(getSpecExtension("dir\\GUIDE.OPT.MD"), ".opt.md");
  assert.equal(isSupportedSpecPath("arch.mdo"), true);
  assert.equal(isSupportedSpecPath("guide.opt.md"), true);

  // Failure path 1: rejects plain .md, legacy .xspec.mdx, and stemless extension filenames
  assert.equal(getSpecExtension("README.md"), null);
  assert.equal(getSpecExtension("legacy.xspec.mdx"), null);
  assert.equal(getSpecExtension(".mdo"), null);
  assert.equal(getSpecExtension(".opt.md"), null);
  assert.equal(isSupportedSpecPath("README.md"), false);
  assert.equal(isSupportedSpecPath("legacy.xspec.mdx"), false);

  // Failure path 2: throws TypeError on empty or non-string paths
  assert.throws(() => getSpecExtension(""), {
    name: "TypeError",
    message: /filePath must be a non-empty string/,
  });
  // @ts-expect-error testing runtime check
  assert.throws(() => isSupportedSpecPath(null), {
    name: "TypeError",
    message: /filePath must be a non-empty string/,
  });
});

test("assertSupportedSpecPath — happy path & failure paths", () => {
  assert.equal(assertSupportedSpecPath("spec.mdo"), ".mdo");
  assert.equal(assertSupportedSpecPath("spec.opt.md"), ".opt.md");

  assert.throws(() => assertSupportedSpecPath("README.md"), {
    message: /Unsupported specification file extension.*expected \.mdo or \.opt\.md/,
  });
  assert.throws(() => assertSupportedSpecPath("legacy.xspec.mdx"), {
    message: /Unsupported specification file extension/,
  });
  assert.throws(() => assertSupportedSpecPath("   "), {
    name: "TypeError",
    message: /filePath must be a non-empty string/,
  });
});

test("loadSpecFile — happy path loads .mdo and .opt.md examples, failure paths reject unsupported/missing/dir", () => {
  const mdoLoaded = loadSpecFile("examples/telemetry-engine.mdo");
  assert.equal(mdoLoaded.extension, ".mdo");
  assert.match(mdoLoaded.rawSource, /Edge Telemetry & Anomaly Engine/);

  const optLoaded = loadSpecFile("examples/starter-template.opt.md");
  assert.equal(optLoaded.extension, ".opt.md");
  assert.match(optLoaded.rawSource, /API Gateway Rollout Template/);

  // Failure path 1: unsupported extension (plain .md or legacy .xspec.mdx)
  assert.throws(() => loadSpecFile("README.md"), {
    message: /Unsupported specification file extension/,
  });
  assert.throws(() => loadSpecFile("examples/telemetry-engine.xspec.mdx"), {
    message: /Unsupported specification file extension/,
  });

  // Failure path 2: nonexistent .mdo file or directory named *.mdo
  assert.throws(() => loadSpecFile("examples/missing-spec.mdo"), {
    message: /Input specification file does not exist/,
  });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xspec-loader-dir-"));
  try {
    const dirNamedMdo = path.join(tmpDir, "folder.mdo");
    fs.mkdirSync(dirNamedMdo);
    assert.throws(() => loadSpecFile(dirNamedMdo), {
      message: /Expected a specification file but found non-file path/,
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("discoverSpecFiles and resolveWorkspaceSpec — happy path & failure paths", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xspec-discover-"));
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "xspec-outside-"));
  try {
    const nestedDir = path.join(tmpDir, "specs");
    fs.mkdirSync(nestedDir, { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "primary.mdo"), "---\ntitle: A\n---\n", "utf8");
    fs.writeFileSync(path.join(nestedDir, "alias.opt.md"), "---\ntitle: B\n---\n", "utf8");
    fs.writeFileSync(path.join(tmpDir, "README.md"), "# Ignore plain md\n", "utf8");
    fs.writeFileSync(path.join(tmpDir, "legacy.xspec.mdx"), "---\ntitle: Old\n---\n", "utf8");
    fs.writeFileSync(path.join(outsideDir, "secret.mdo"), "---\ntitle: Outside\n---\n", "utf8");

    const discovered = discoverSpecFiles(tmpDir);
    assert.equal(discovered.length, 2);
    assert.deepEqual(
      discovered.map((d) => d.relPath).sort(),
      ["primary.mdo", "specs/alias.opt.md"]
    );
    assert.equal(discovered.find((d) => d.relPath === "primary.mdo")?.extension, ".mdo");
    assert.equal(discovered.find((d) => d.relPath === "specs/alias.opt.md")?.extension, ".opt.md");

    // Resolves requested .opt.md and falls back safely for unsupported or traversal paths
    const resolvedAlias = resolveWorkspaceSpec(tmpDir, "specs/alias.opt.md");
    assert.ok(resolvedAlias);
    assert.equal(resolvedAlias.relPath, "specs/alias.opt.md");
    assert.equal(resolvedAlias.extension, ".opt.md");

    const rejectedPlainMd = resolveWorkspaceSpec(tmpDir, "README.md");
    assert.ok(rejectedPlainMd);
    assert.notEqual(rejectedPlainMd.relPath, "README.md");

    const traversal = resolveWorkspaceSpec(
      tmpDir,
      path.relative(tmpDir, path.join(outsideDir, "secret.mdo"))
    );
    assert.ok(traversal);
    assert.notEqual(path.dirname(traversal.path), outsideDir);

    // Failure path 1: invalid workspaceRoot or options
    assert.throws(() => discoverSpecFiles(""), {
      name: "TypeError",
      message: /workspaceRoot must be a non-empty string/,
    });
    // @ts-expect-error testing runtime check
    assert.throws(() => discoverSpecFiles(tmpDir, { maxDepth: -1 }), {
      name: "TypeError",
      message: /options\.maxDepth must be a non-negative integer/,
    });

    // Failure path 2: missing directory or non-string requestedRelPath
    assert.throws(() => discoverSpecFiles(path.join(tmpDir, "does-not-exist")), {
      message: /Workspace directory does not exist/,
    });
    // @ts-expect-error testing runtime check
    assert.throws(() => resolveWorkspaceSpec(tmpDir, 42), {
      name: "TypeError",
      message: /requestedRelPath must be a string/,
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});
