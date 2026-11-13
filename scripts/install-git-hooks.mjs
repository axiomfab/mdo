import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const HOOK_PATH = path.join(ROOT_DIR, ".git", "hooks", "post-commit");

const HOOK_CONTENT = `#!/bin/sh
BRANCH=$(git rev-parse --abbrev-ref HEAD)
if [ "$BRANCH" = "main" ]; then
  echo "[xspec] Updating Antigravity plugin after commit to main..."
  node scripts/install-plugin.mjs
fi
`;

fs.mkdirSync(path.dirname(HOOK_PATH), { recursive: true });
fs.writeFileSync(HOOK_PATH, HOOK_CONTENT, { encoding: "utf8", mode: 0o755 });
console.log(`Installed post-commit hook at ${path.relative(ROOT_DIR, HOOK_PATH)}`);
