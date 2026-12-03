import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  resolveGitHooksDir,
  buildPostCommitHookScript,
  installGitHooks,
} from "../scripts/install-git-hooks.mjs";
import { installAll } from "../scripts/install-all.mjs";

test("resolveGitHooksDir and installGitHooks — happy path handles standard repos and linked worktrees", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mdo-hooks-test-"));
  try {
    // Standard .git directory
    const standardRepo = path.join(tmpDir, "standard-repo");
    fs.mkdirSync(path.join(standardRepo, ".git", "hooks"), { recursive: true });
    assert.equal(
      resolveGitHooksDir(standardRepo),
      path.join(standardRepo, ".git", "hooks")
    );

    // Linked Git worktree (.git file pointing to gitdir with commondir)
    const commonGit = path.join(tmpDir, "main-repo", ".git");
    const wtMetaDir = path.join(commonGit, "worktrees", "feat-branch");
    const worktreeRepo = path.join(tmpDir, "wt-checkout");
    fs.mkdirSync(path.join(commonGit, "hooks"), { recursive: true });
    fs.mkdirSync(wtMetaDir, { recursive: true });
    fs.mkdirSync(worktreeRepo, { recursive: true });
    fs.writeFileSync(path.join(wtMetaDir, "commondir"), "../..\n", "utf8");
    fs.writeFileSync(path.join(worktreeRepo, ".git"), `gitdir: ${wtMetaDir}\n`, "utf8");

    const resolvedWtHooks = resolveGitHooksDir(worktreeRepo);
    assert.equal(resolvedWtHooks, path.join(commonGit, "hooks"));

    // Verify real worktree also resolves cleanly to shared canonical .git/hooks
    const activeWorktreeHooks = resolveGitHooksDir(path.resolve("."));
    assert.match(activeWorktreeHooks.replace(/\\/g, "/"), /\.git\/hooks$/);

    // Write post-commit hook and verify LF-only content
    const { hookPath } = installGitHooks({ repoDir: worktreeRepo });
    assert.equal(hookPath, path.join(commonGit, "hooks", "post-commit"));
    const scriptText = fs.readFileSync(hookPath, "utf8");
    assert.equal(scriptText, buildPostCommitHookScript());
    assert.equal(scriptText.includes("\r\n"), false);
    assert.match(scriptText, /\[mdo\] Updating/);
    assert.match(scriptText, /node scripts\/install-all\.mjs --from-hook/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("resolveGitHooksDir and installGitHooks — failure paths reject invalid paths and unknown options", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mdo-hooks-fail-"));
  try {
    // Failure path 1: invalid repoDir or missing .git
    assert.throws(() => resolveGitHooksDir(""), {
      name: "TypeError",
      message: /repoDir must be a non-empty string/,
    });
    assert.throws(() => resolveGitHooksDir(path.join(tmpDir, "missing-repo")), {
      message: /Repository directory does not exist/,
    });
    assert.throws(() => resolveGitHooksDir(tmpDir), {
      message: /No \.git directory or worktree gitfile found/,
    });

    // Failure path 2: unknown options or invalid hooksDir
    // @ts-expect-error testing runtime validation
    assert.throws(() => resolveGitHooksDir(tmpDir, { badFlag: true }), {
      name: "TypeError",
      message: /Unknown option 'badFlag'/,
    });
    // @ts-expect-error testing runtime validation
    assert.throws(() => installGitHooks(null), {
      name: "TypeError",
      message: /options must be a plain object/,
    });
    assert.throws(() => installGitHooks({ hooksDir: "   " }), {
      name: "TypeError",
      message: /options\.hooksDir must be a non-empty string/,
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("installAll — happy path installs plugin, vsix, IDEs, git hook, and cleans legacy artifacts; respects skip flags", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mdo-install-all-"));
  try {
    const pluginTargetDir = path.join(tmpDir, "plugin-dest");
    const legacyPluginDir = path.join(tmpDir, "legacy-xspec-plugin");
    fs.mkdirSync(legacyPluginDir, { recursive: true });
    fs.writeFileSync(path.join(legacyPluginDir, "plugin.json"), '{"name":"xspec"}', "utf8");

    const hooksDir = path.join(tmpDir, "hooks");
    const fakeVsix = path.join(tmpDir, "mdo-editor.vsix");
    fs.writeFileSync(fakeVsix, "vsix-bytes", "utf8");

    /** @type {Array<{ cmd: string, args: string[] }>} */
    const calls = [];
    const result = installAll({
      pluginTargetDir,
      legacyPluginDir,
      hooksDir,
      vsixBuilder: () => ({ vsixPath: fakeVsix, version: "0.1.0" }),
      ideCandidates: [{ name: "Mock IDE", bin: "mock-ide" }],
      execCommand: (cmd, args) => {
        calls.push({ cmd, args });
      },
    });

    assert.equal(result.pluginPath, path.resolve(pluginTargetDir));
    assert.equal(fs.existsSync(legacyPluginDir), false);
    assert.equal(fs.existsSync(path.join(pluginTargetDir, "plugin.json")), true);
    assert.equal(fs.existsSync(path.join(pluginTargetDir, "mcp_config.json")), true);
    assert.equal(fs.existsSync(path.join(pluginTargetDir, "mcp", "server.mjs")), true);
    assert.equal(fs.existsSync(path.join(pluginTargetDir, "sidecars")), false);
    assert.equal(result.vsixPath, fakeVsix);
    assert.equal(result.version, "0.1.0");
    assert.deepEqual(result.installedIdes, ["Mock IDE"]);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].cmd, "mock-ide");
    assert.deepEqual(calls[0].args, ["--install-extension", path.resolve(fakeVsix), "--force"]);
    assert.equal(calls[1].cmd, "mock-ide");
    assert.deepEqual(calls[1].args, ["--uninstall-extension", "axiomfab.xspec-editor"]);
    assert.equal(result.hookPath, path.join(hooksDir, "post-commit"));
    assert.equal(fs.existsSync(result.hookPath), true);

    // --from-hook / --skip-ide semantics + custom legacyExtensionIds
    const hookModeRes = installAll({
      pluginTargetDir,
      legacyPluginDir: null,
      hooksDir,
      skipHooks: true,
      skipIdeInstall: true,
      legacyExtensionIds: [],
      vsixBuilder: () => ({ vsixPath: fakeVsix, version: "0.1.0" }),
    });
    assert.deepEqual(hookModeRes.installedIdes, []);
    assert.equal(hookModeRes.hookPath, null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("installAll — failure paths reject bad options, invalid vsixBuilder return, and unsafe targets", () => {
  // Failure path 1: non-object options, unknown option key, invalid flag type
  // @ts-expect-error testing runtime check
  assert.throws(() => installAll("bad"), {
    name: "TypeError",
    message: /installAll options must be a plain object/,
  });
  // @ts-expect-error testing runtime check
  assert.throws(() => installAll({ bogus: 1 }), {
    name: "TypeError",
    message: /Unknown option 'bogus'/,
  });
  // @ts-expect-error testing runtime check
  assert.throws(() => installAll({ skipHooks: "yes" }), {
    name: "TypeError",
    message: /options\.skipHooks must be a boolean/,
  });

  // Failure path 2: bad vsixBuilder return, invalid legacyExtensionIds, or empty pluginTargetDir
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mdo-install-all-fail-"));
  try {
    const fakeVsix = path.join(tmpDir, "mdo-editor.vsix");
    fs.writeFileSync(fakeVsix, "vsix-bytes", "utf8");

    assert.throws(
      () =>
        installAll({
          pluginTargetDir: path.join(tmpDir, "plugin"),
          skipHooks: true,
          skipIdeInstall: true,
          // @ts-expect-error testing runtime check
          vsixBuilder: () => ({ vsixPath: "" }),
        }),
      { message: /vsixBuilder must return an object with a non-empty 'vsixPath'/ }
    );
    assert.throws(
      () => installAll({ pluginTargetDir: "", skipHooks: true, skipIdeInstall: true }),
      {
        name: "TypeError",
        message: /options\.targetDir must be a non-empty string/,
      }
    );
    assert.throws(
      () =>
        installAll({
          pluginTargetDir: path.join(tmpDir, "plugin"),
          skipHooks: true,
          // @ts-expect-error testing runtime check
          legacyExtensionIds: "not-array",
          vsixBuilder: () => ({ vsixPath: fakeVsix, version: "0.1.0" }),
        }),
      {
        name: "TypeError",
        message: /legacyExtensionIds must be an array of non-empty extension ID strings/,
      }
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
