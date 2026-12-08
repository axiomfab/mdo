import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveDefaultIdeCandidates } from "../scripts/build-extension.mjs";
import {
  SUPPORTED_CLIENTS,
  detectInstalledClients,
  formatTomlString,
  installClients,
  normalizeClientId,
  parseClientSelector,
  parseInstallClientsCliArgs,
  resolveClientPaths,
  upsertCodexTomlMcpConfig,
  upsertJsonMcpConfig,
} from "../scripts/install-clients.mjs";
import { installAll } from "../scripts/install-all.mjs";
import { validatePluginBundle } from "../scripts/install-plugin.mjs";

test("normalizeClientId & parseClientSelector — supports all six clients, aliases, and rejects invalid inputs", () => {
  assert.deepEqual(SUPPORTED_CLIENTS, [
    "antigravity",
    "claude-code",
    "codex",
    "vscode",
    "cursor",
    "windsurf",
  ]);
  assert.equal(normalizeClientId("agy"), "antigravity");
  assert.equal(normalizeClientId("claude"), "claude-code");
  assert.equal(normalizeClientId("openai"), "codex");
  assert.equal(normalizeClientId("vs-code"), "vscode");
  assert.equal(normalizeClientId("Cursor"), "cursor");
  assert.equal(normalizeClientId("codeium"), "windsurf");

  assert.equal(parseClientSelector("all"), "all");
  assert.equal(parseClientSelector("detected"), "detected");
  assert.deepEqual(parseClientSelector("codex, claude, codex, vs-code"), [
    "codex",
    "claude-code",
    "vscode",
  ]);
  assert.deepEqual(parseClientSelector(["cursor", "windsurf"]), ["cursor", "windsurf"]);

  assert.throws(() => normalizeClientId(""), { name: "TypeError" });
  assert.throws(() => normalizeClientId("emacs"), {
    name: "TypeError",
    message: /Unsupported client 'emacs'/,
  });
  assert.throws(() => parseClientSelector([]), {
    name: "TypeError",
    message: /Client list cannot be empty/,
  });
  assert.throws(() => parseClientSelector(" , "), {
    name: "TypeError",
    message: /must list at least one client/,
  });
});

test("resolveClientPaths & detectInstalledClients — resolves platform paths and detects installed clients", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mdo-clients-paths-"));
  try {
    const homeDir = path.join(tmpDir, "home");
    const appData = path.join(tmpDir, "AppData", "Roaming");
    const localAppData = path.join(tmpDir, "AppData", "Local");
    fs.mkdirSync(homeDir, { recursive: true });

    // Empty home detects nothing
    assert.deepEqual(
      detectInstalledClients({ homeDir, platform: "win32", appData, localAppData }),
      []
    );

    // Verify OS-specific VS Code mcp.json paths
    const vsWin = resolveClientPaths("vscode", { homeDir, platform: "win32", appData });
    assert.equal(vsWin.mcpConfigPath, path.join(appData, "Code", "User", "mcp.json"));
    assert.equal(vsWin.mcpConfigFormat, "json-servers");
    assert.equal(vsWin.skillDir, path.join(homeDir, ".copilot", "skills", "mdo"));

    const vsMac = resolveClientPaths("vscode", { homeDir, platform: "darwin" });
    assert.equal(
      vsMac.mcpConfigPath,
      path.join(homeDir, "Library", "Application Support", "Code", "User", "mcp.json")
    );

    const vsLinux = resolveClientPaths("vscode", { homeDir, platform: "linux" });
    assert.equal(vsLinux.mcpConfigPath, path.join(homeDir, ".config", "Code", "User", "mcp.json"));

    // Create markers for all 6 clients
    fs.mkdirSync(path.join(homeDir, ".gemini"), { recursive: true });
    fs.writeFileSync(path.join(homeDir, ".claude.json"), "{}\n", "utf8");
    fs.mkdirSync(path.join(homeDir, ".codex"), { recursive: true });
    fs.mkdirSync(path.join(appData, "Code"), { recursive: true });
    fs.mkdirSync(path.join(homeDir, ".cursor"), { recursive: true });
    fs.mkdirSync(path.join(homeDir, ".codeium", "windsurf"), { recursive: true });

    assert.deepEqual(
      detectInstalledClients({ homeDir, platform: "win32", appData, localAppData }),
      ["antigravity", "claude-code", "codex", "vscode", "cursor", "windsurf"]
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("upsertJsonMcpConfig — preserves unrelated keys and sibling servers, rejects corrupt JSON", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mdo-json-mcp-"));
  try {
    const claudeJson = path.join(tmpDir, ".claude.json");
    fs.writeFileSync(
      claudeJson,
      JSON.stringify(
        {
          theme: "dark",
          mcpServers: {
            other: { command: "npx", args: ["-y", "other-mcp"] },
          },
        },
        null,
        2
      ),
      "utf8"
    );

    upsertJsonMcpConfig(claudeJson, "mdo", { command: "node", args: ["/abs/server.mjs"] }, "mcpServers");
    const updated = JSON.parse(fs.readFileSync(claudeJson, "utf8"));
    assert.equal(updated.theme, "dark");
    assert.deepEqual(updated.mcpServers.other, { command: "npx", args: ["-y", "other-mcp"] });
    assert.deepEqual(updated.mcpServers.mdo, { command: "node", args: ["/abs/server.mjs"] });

    // VS Code `servers` root key on a non-existent nested path
    const vscodeMcp = path.join(tmpDir, "Code", "User", "mcp.json");
    upsertJsonMcpConfig(
      vscodeMcp,
      "mdo",
      { type: "stdio", command: "node", args: ["/abs/server.mjs"] },
      "servers"
    );
    const vscodeDoc = JSON.parse(fs.readFileSync(vscodeMcp, "utf8"));
    assert.deepEqual(vscodeDoc.servers.mdo, {
      type: "stdio",
      command: "node",
      args: ["/abs/server.mjs"],
    });

    // Failure paths
    const brokenJson = path.join(tmpDir, "broken.json");
    fs.writeFileSync(brokenJson, "{not-valid-json", "utf8");
    assert.throws(() => upsertJsonMcpConfig(brokenJson, "mdo", { command: "node" }), {
      message: /Invalid JSON in MCP config/,
    });

    const badRoot = path.join(tmpDir, "array.json");
    fs.writeFileSync(badRoot, "[]", "utf8");
    assert.throws(() => upsertJsonMcpConfig(badRoot, "mdo", { command: "node" }), {
      message: /MCP config root must be a JSON object/,
    });

    // @ts-expect-error testing runtime check
    assert.throws(() => upsertJsonMcpConfig(claudeJson, "mdo", { command: "node" }, "invalid"), {
      name: "TypeError",
      message: /Unsupported JSON MCP rootKey/,
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("upsertCodexTomlMcpConfig & formatTomlString — idempotent upsert preserving sibling tables and comments", () => {
  assert.equal(formatTomlString('C:\\Users\\test\\"mdo"'), '"C:\\\\Users\\\\test\\\\\\"mdo\\""');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mdo-toml-mcp-"));
  try {
    const configPath = path.join(tmpDir, ".codex", "config.toml");
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(
      configPath,
      [
        "# User Codex config",
        'model = "gpt-5-codex"',
        "",
        "[mcp_servers.existing]",
        'command = "uvx"',
        'args = ["existing-tool"]',
        "",
      ].join("\n"),
      "utf8"
    );

    const serverPath = "C:\\Users\\alice\\.mdo\\mcp\\server.mjs";
    const dataDir = "C:\\Users\\alice\\.mdo\\data";
    upsertCodexTomlMcpConfig(configPath, "mdo", {
      command: "node",
      args: [serverPath, "--data-dir", dataDir],
    });
    const first = fs.readFileSync(configPath, "utf8");
    assert.match(first, /# User Codex config/);
    assert.match(first, /\[mcp_servers\.existing\]/);
    assert.match(first, /\[mcp_servers\.mdo\]/);
    assert.match(first, /command = "node"/);
    assert.match(first, /C:\\\\Users\\\\alice\\\\\.mdo\\\\mcp\\\\server\.mjs/);

    // Second upsert replaces in place without duplicating `[mcp_servers.mdo]`
    upsertCodexTomlMcpConfig(configPath, "mdo", {
      command: "node",
      args: ["/opt/mdo/server.mjs", "--data-dir", "/opt/mdo/data"],
    });
    const second = fs.readFileSync(configPath, "utf8");
    assert.equal((second.match(/\[mcp_servers\.mdo\]/g) || []).length, 1);
    assert.match(second, /\/opt\/mdo\/server\.mjs/);
    assert.doesNotMatch(second, /C:\\\\Users\\\\alice/);
    assert.match(second, /\[mcp_servers\.existing\]/);

    // Failure paths
    assert.throws(
      () => upsertCodexTomlMcpConfig(configPath, "bad name!", { command: "node", args: [] }),
      { name: "TypeError" }
    );
    assert.throws(
      // @ts-expect-error testing runtime validation
      () => upsertCodexTomlMcpConfig(configPath, "mdo", { command: "", args: "nope" }),
      { name: "TypeError" }
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("resolveDefaultIdeCandidates — detects Antigravity IDE, VS Code, Cursor, and Windsurf", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mdo-ide-candidates-"));
  try {
    const winBins = [
      path.join(tmpDir, "Programs", "Antigravity IDE", "bin", "antigravity-ide.cmd"),
      path.join(tmpDir, "Programs", "Microsoft VS Code", "bin", "code.cmd"),
      path.join(tmpDir, "Programs", "cursor", "resources", "app", "bin", "cursor.cmd"),
      path.join(tmpDir, "Programs", "Windsurf", "bin", "windsurf.cmd"),
    ];
    for (const binPath of winBins) {
      fs.mkdirSync(path.dirname(binPath), { recursive: true });
      fs.writeFileSync(binPath, "@echo off\n", "utf8");
    }

    const winResolved = resolveDefaultIdeCandidates("win32", tmpDir);
    assert.deepEqual(
      winResolved.map((c) => c.name),
      ["Antigravity IDE", "VS Code", "Cursor", "Windsurf"]
    );
    assert.equal(winResolved.every((c) => c.shell === true), true);

    const posixResolved = resolveDefaultIdeCandidates("darwin", "");
    assert.deepEqual(
      posixResolved.map((c) => c.bin),
      ["antigravity-ide", "code", "cursor", "windsurf"]
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("installClients & installAll — installs plugin, skill CLI, and MCP config across all six platforms", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mdo-install-clients-"));
  try {
    const homeDir = path.join(tmpDir, "home");
    const appData = path.join(tmpDir, "AppData", "Roaming");
    const hooksDir = path.join(tmpDir, "hooks");
    const fakeVsix = path.join(tmpDir, "mdo-editor.vsix");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.writeFileSync(fakeVsix, "vsix-bytes", "utf8");

    // Dry-run does not create files
    const drySummary = installClients({
      clients: "all",
      homeDir,
      platform: "win32",
      appData,
      dryRun: true,
    });
    assert.equal(drySummary.dryRun, true);
    assert.deepEqual(drySummary.clients, [...SUPPORTED_CLIENTS]);
    assert.equal(fs.existsSync(path.join(homeDir, ".mdo")), false);

    // Real install across all 6 clients via installAll
    const allRes = installAll({
      clients: "all",
      homeDir,
      platform: "win32",
      appData,
      hooksDir,
      skipIdeInstall: true,
      vsixBuilder: () => ({ vsixPath: fakeVsix, version: "0.1.0" }),
    });

    assert.deepEqual(allRes.installedClients, [...SUPPORTED_CLIENTS]);

    // 1. Antigravity plugin bundle
    const agyDir = allRes.clientResults.antigravity.pluginDir;
    assert.ok(agyDir);
    validatePluginBundle(agyDir);
    assert.equal(fs.existsSync(path.join(agyDir, ".claude-plugin", "plugin.json")), true);
    assert.equal(fs.existsSync(path.join(agyDir, ".mcp.json")), true);
    assert.equal(fs.existsSync(path.join(agyDir, ".codex-plugin", "plugin.json")), true);
    assert.equal(fs.existsSync(path.join(agyDir, "mcp.json")), true);

    // 2. Shared MCP server bundle
    const sharedServer = path.join(homeDir, ".mdo", "mcp", "server.mjs");
    assert.equal(fs.existsSync(sharedServer), true);
    assert.equal(fs.existsSync(path.join(homeDir, ".mdo", "mcp", "browser-runtime.bundle.js")), true);
    assert.equal(fs.existsSync(path.join(homeDir, ".mdo", "mcp", "mcp-app-runtime.bundle.js")), true);

    // 3. Claude Code skill + ~/.claude.json
    const claudeCfg = JSON.parse(fs.readFileSync(path.join(homeDir, ".claude.json"), "utf8"));
    assert.equal(claudeCfg.mcpServers.mdo.command, "node");
    assert.equal(claudeCfg.mcpServers.mdo.args[0], sharedServer);
    assert.equal(fs.existsSync(path.join(homeDir, ".claude", "skills", "mdo", "SKILL.md")), true);

    // 4. Codex skill + ~/.codex/config.toml
    const codexToml = fs.readFileSync(path.join(homeDir, ".codex", "config.toml"), "utf8");
    assert.match(codexToml, /\[mcp_servers\.mdo\]/);
    assert.match(codexToml, /command = "node"/);
    const codexCli = path.join(homeDir, ".agents", "skills", "mdo", "scripts", "mdo-cli.mjs");
    assert.equal(fs.existsSync(codexCli), true);

    // Verify bundled skill CLI runs standalone in an arbitrary workspace with zero node_modules
    const cliOut = execFileSync(
      process.execPath,
      [codexCli, "validate", path.resolve("examples/telemetry-engine.mdo")],
      { cwd: tmpDir, encoding: "utf8" }
    );
    assert.match(cliOut, /VALID: 'Edge Telemetry & Anomaly Engine'/);

    // 5. VS Code User/mcp.json (`servers`) + ~/.copilot/mcp-config.json (`mcpServers`) + skill
    const vscodeCfg = JSON.parse(
      fs.readFileSync(path.join(appData, "Code", "User", "mcp.json"), "utf8")
    );
    assert.equal(vscodeCfg.servers.mdo.type, "stdio");
    assert.equal(vscodeCfg.servers.mdo.args[0], sharedServer);
    const copilotCfg = JSON.parse(
      fs.readFileSync(path.join(homeDir, ".copilot", "mcp-config.json"), "utf8")
    );
    assert.equal(copilotCfg.mcpServers.mdo.args[0], sharedServer);
    assert.equal(fs.existsSync(path.join(homeDir, ".copilot", "skills", "mdo", "SKILL.md")), true);

    // 6. Cursor ~/.cursor/mcp.json + skill
    const cursorCfg = JSON.parse(
      fs.readFileSync(path.join(homeDir, ".cursor", "mcp.json"), "utf8")
    );
    assert.equal(cursorCfg.mcpServers.mdo.args[0], sharedServer);
    assert.equal(fs.existsSync(path.join(homeDir, ".cursor", "skills", "mdo", "SKILL.md")), true);

    // 7. Windsurf ~/.codeium/windsurf/mcp_config.json + skill
    const windsurfCfg = JSON.parse(
      fs.readFileSync(path.join(homeDir, ".codeium", "windsurf", "mcp_config.json"), "utf8")
    );
    assert.equal(windsurfCfg.mcpServers.mdo.args[0], sharedServer);
    assert.equal(
      fs.existsSync(path.join(homeDir, ".codeium", "windsurf", "skills", "mdo", "SKILL.md")),
      true
    );

    // CLI arg parser happy & failure paths
    assert.deepEqual(parseInstallClientsCliArgs(["--clients=codex,cursor", "--dry-run"]), {
      clients: ["codex", "cursor"],
      dryRun: true,
    });
    assert.throws(() => parseInstallClientsCliArgs(["--unknown-flag"]), {
      message: /Unknown flag '--unknown-flag'/,
    });
    // @ts-expect-error testing runtime check
    assert.throws(() => installClients({ bogus: true }), {
      name: "TypeError",
      message: /Unknown option 'bogus' in installClients/,
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
