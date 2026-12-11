import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  PRIMARY_EXTENSION,
  ALIAS_EXTENSION,
  SUPPORTED_EXTENSIONS,
  getMdoExtension,
  isSupportedMdoPath,
  assertSupportedMdoPath,
  loadMdoFile,
  discoverMdoFiles,
  resolveWorkspaceMdo,
} from "../src/file-loader.mjs";
import { parseMdoAst } from "../src/compiler.mjs";

test("extension constants expose .mdo primary and .opt.md alias", () => {
  assert.equal(PRIMARY_EXTENSION, ".mdo");
  assert.equal(ALIAS_EXTENSION, ".opt.md");
  assert.deepEqual(SUPPORTED_EXTENSIONS, [".mdo", ".opt.md"]);
});

test("getMdoExtension and isSupportedMdoPath — happy path & failure paths", () => {
  // Happy path: .mdo and .opt.md (case-insensitive, with directory prefixes)
  assert.equal(getMdoExtension("arch.mdo"), ".mdo");
  assert.equal(getMdoExtension("dir/ARCH.MDO"), ".mdo");
  assert.equal(getMdoExtension("guide.opt.md"), ".opt.md");
  assert.equal(getMdoExtension("dir\\GUIDE.OPT.MD"), ".opt.md");
  assert.equal(isSupportedMdoPath("arch.mdo"), true);
  assert.equal(isSupportedMdoPath("guide.opt.md"), true);

  // Failure path 1: rejects plain .md, legacy .doc.mdx, and stemless extension filenames
  assert.equal(getMdoExtension("README.md"), null);
  assert.equal(getMdoExtension("legacy.doc.mdx"), null);
  assert.equal(getMdoExtension(".mdo"), null);
  assert.equal(getMdoExtension(".opt.md"), null);
  assert.equal(isSupportedMdoPath("README.md"), false);
  assert.equal(isSupportedMdoPath("legacy.doc.mdx"), false);

  // Failure path 2: throws TypeError on empty or non-string paths
  assert.throws(() => getMdoExtension(""), {
    name: "TypeError",
    message: /filePath must be a non-empty string/,
  });
  // @ts-expect-error testing runtime check
  assert.throws(() => isSupportedMdoPath(null), {
    name: "TypeError",
    message: /filePath must be a non-empty string/,
  });
});

test("assertSupportedMdoPath — happy path & failure paths", () => {
  assert.equal(assertSupportedMdoPath("doc.mdo"), ".mdo");
  assert.equal(assertSupportedMdoPath("doc.opt.md"), ".opt.md");

  assert.throws(() => assertSupportedMdoPath("README.md"), {
    message: /Unsupported document file extension.*expected \.mdo or \.opt\.md/,
  });
  assert.throws(() => assertSupportedMdoPath("legacy.doc.mdx"), {
    message: /Unsupported document file extension/,
  });
  assert.throws(() => assertSupportedMdoPath("   "), {
    name: "TypeError",
    message: /filePath must be a non-empty string/,
  });
});

test("loadMdoFile — happy path loads .mdo and .opt.md examples, failure paths reject unsupported/missing/dir", () => {
  const mdoLoaded = loadMdoFile("examples/telemetry-engine.mdo");
  assert.equal(mdoLoaded.extension, ".mdo");
  assert.match(mdoLoaded.rawSource, /Edge Telemetry & Anomaly Engine/);

  const optLoaded = loadMdoFile("examples/starter-template.opt.md");
  assert.equal(optLoaded.extension, ".opt.md");
  assert.match(optLoaded.rawSource, /API Gateway Rollout Template/);

  // Failure path 1: unsupported extension (plain .md or unsupported .doc.mdx)
  assert.throws(() => loadMdoFile("README.md"), {
    message: /Unsupported document file extension/,
  });
  assert.throws(() => loadMdoFile("examples/telemetry-engine.doc.mdx"), {
    message: /Unsupported document file extension/,
  });

  // Failure path 2: nonexistent .mdo file or directory named *.mdo
  assert.throws(() => loadMdoFile("examples/missing-doc.mdo"), {
    message: /Input document file does not exist/,
  });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mdo-loader-dir-"));
  try {
    const dirNamedMdo = path.join(tmpDir, "folder.mdo");
    fs.mkdirSync(dirNamedMdo);
    assert.throws(() => loadMdoFile(dirNamedMdo), {
      message: /Expected a document file but found non-file path/,
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("discoverMdoFiles and resolveWorkspaceMdo — happy path & failure paths", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mdo-discover-"));
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "mdo-outside-"));
  try {
    const nestedDir = path.join(tmpDir, "docs");
    const deepDir = path.join(tmpDir, "experiments", "authoring", "artifacts", "model-a", "task-1");
    const ignoredDeepDir = path.join(tmpDir, "node_modules", "pkg");
    fs.mkdirSync(nestedDir, { recursive: true });
    fs.mkdirSync(deepDir, { recursive: true });
    fs.mkdirSync(ignoredDeepDir, { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "primary.mdo"), "---\ntitle: A\n---\n", "utf8");
    fs.writeFileSync(path.join(nestedDir, "alias.opt.md"), "---\ntitle: B\n---\n", "utf8");
    fs.writeFileSync(path.join(deepDir, "deep-decision.mdo"), "---\ntitle: Deep\n---\n", "utf8");
    fs.writeFileSync(path.join(ignoredDeepDir, "ignored.mdo"), "---\ntitle: Ignored\n---\n", "utf8");
    fs.writeFileSync(path.join(tmpDir, "README.md"), "# Ignore plain md\n", "utf8");
    fs.writeFileSync(path.join(tmpDir, "legacy.doc.mdx"), "---\ntitle: Old\n---\n", "utf8");
    fs.writeFileSync(path.join(outsideDir, "secret.mdo"), "---\ntitle: Outside\n---\n", "utf8");

    const discovered = discoverMdoFiles(tmpDir);
    assert.equal(discovered.length, 3);
    assert.deepEqual(
      discovered.map((d) => d.relPath).sort(),
      [
        "docs/alias.opt.md",
        "experiments/authoring/artifacts/model-a/task-1/deep-decision.mdo",
        "primary.mdo",
      ]
    );
    assert.equal(discovered.find((d) => d.relPath === "primary.mdo")?.extension, ".mdo");
    assert.equal(discovered.find((d) => d.relPath === "docs/alias.opt.md")?.extension, ".opt.md");
    assert.equal(
      discovered.find(
        (d) => d.relPath === "experiments/authoring/artifacts/model-a/task-1/deep-decision.mdo"
      )?.extension,
      ".mdo"
    );

    // Resolves requested .opt.md and falls back safely for unsupported or traversal paths
    const resolvedAlias = resolveWorkspaceMdo(tmpDir, "docs/alias.opt.md");
    assert.ok(resolvedAlias);
    assert.equal(resolvedAlias.relPath, "docs/alias.opt.md");
    assert.equal(resolvedAlias.extension, ".opt.md");

    const rejectedPlainMd = resolveWorkspaceMdo(tmpDir, "README.md");
    assert.ok(rejectedPlainMd);
    assert.notEqual(rejectedPlainMd.relPath, "README.md");

    const traversal = resolveWorkspaceMdo(
      tmpDir,
      path.relative(tmpDir, path.join(outsideDir, "secret.mdo"))
    );
    assert.ok(traversal);
    assert.notEqual(path.dirname(traversal.path), outsideDir);

    // Failure path 1: invalid workspaceRoot or options
    assert.throws(() => discoverMdoFiles(""), {
      name: "TypeError",
      message: /workspaceRoot must be a non-empty string/,
    });
    // @ts-expect-error testing runtime check
    assert.throws(() => discoverMdoFiles(tmpDir, { maxDepth: -1 }), {
      name: "TypeError",
      message: /options\.maxDepth must be a non-negative integer/,
    });

    // Failure path 2: missing directory or non-string requestedRelPath
    assert.throws(() => discoverMdoFiles(path.join(tmpDir, "does-not-exist")), {
      message: /Workspace directory does not exist/,
    });
    // @ts-expect-error testing runtime check
    assert.throws(() => resolveWorkspaceMdo(tmpDir, 42), {
      name: "TypeError",
      message: /requestedRelPath must be a string/,
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

test("curated examples do not pre-select open decisions (issue #87)", () => {
  const exampleFiles = discoverMdoFiles(path.resolve("examples"));
  assert.ok(exampleFiles.length > 0, "Expected at least one example file");

  for (const entry of exampleFiles) {
    const rawSource = fs.readFileSync(entry.path, "utf8");
    const { metadata } = parseMdoAst(rawSource);
    for (const [decisionId, decision] of Object.entries(metadata.decisions)) {
      if (decision.status === "open") {
        assert.equal(
          decision.selected,
          null,
          `${entry.relPath}: open decision '${decisionId}' must default to selected: null`
        );
      } else {
        assert.notEqual(
          decision.selected,
          null,
          `${entry.relPath}: locked decision '${decisionId}' must have a non-null selection`
        );
      }
    }
  }
});
