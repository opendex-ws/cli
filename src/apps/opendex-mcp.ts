#!/usr/bin/env node
import { runMcpServer } from "../adapters/mcp/server.ts";

runMcpServer().catch((error) => {
  process.stderr.write(`${JSON.stringify({ level: "error", msg: error instanceof Error ? error.message : String(error) })}\n`);
  process.exitCode = 1;
});
