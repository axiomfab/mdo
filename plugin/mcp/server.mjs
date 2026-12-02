#!/usr/bin/env node
/**
 * Plugin MCP App server wrapper for source checkouts; replaced during plugin installation
 * by a self-contained esbuild bundle with zero `node_modules` dependencies.
 */

import { fileURLToPath } from "node:url";
import {
  createMdoMcpServer,
  isDirectExecution,
  startMdoMcpServer,
} from "../../src/mcp-server.mjs";

export { createMdoMcpServer, isDirectExecution, startMdoMcpServer };

const currentFilePath = fileURLToPath(import.meta.url);
if (isDirectExecution(currentFilePath)) {
  startMdoMcpServer().catch((err) => {
    console.error("[mdo-mcp] Fatal server error:", err);
    process.exit(1);
  });
}
