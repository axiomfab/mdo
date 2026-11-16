#!/usr/bin/env node
/**
 * Plugin skill CLI wrapper for source checkouts; replaced during plugin installation
 * by a self-contained esbuild bundle with zero `node_modules` dependencies.
 */

import { fileURLToPath } from "node:url";
import { isDirectExecution, runCli } from "../../../../scripts/xspec-cli.mjs";

export { isDirectExecution, runCli };

const currentFilePath = fileURLToPath(import.meta.url);
if (isDirectExecution(currentFilePath)) {
  runCli(process.argv.slice(2));
}
