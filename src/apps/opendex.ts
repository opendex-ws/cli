#!/usr/bin/env node
import { runProgram } from "../adapters/cli/program.ts";
import { runWs } from "../adapters/cli/ws.ts";
import { CommandError, exitCodeFor } from "../core/errors.ts";

async function main(): Promise<void> {
  const argv = process.argv;
  try {
    if (argv[2] === "ws") {
      process.exitCode = await runWs(argv.slice(3));
      return;
    }
    await runProgram(argv);
  } catch (error) {
    if (error instanceof CommandError) {
      process.stderr.write(`${JSON.stringify(error.toJSON())}\n`);
      process.exitCode = exitCodeFor(error);
      return;
    }
    process.stderr.write(`${JSON.stringify({ error: { code: "INTERNAL", message: error instanceof Error ? error.message : String(error) } })}\n`);
    process.exitCode = 1;
  }
}

void main();
