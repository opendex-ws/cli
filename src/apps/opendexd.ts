#!/usr/bin/env node
import { runDaemon } from "../adapters/daemon/run.ts";

function flag(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

runDaemon({
  socketPath: flag("socket"),
  stateDir: flag("state-dir"),
  profile: flag("profile")
}).catch((error) => {
  process.stderr.write(`${JSON.stringify({ level: "error", msg: error instanceof Error ? error.message : String(error) })}\n`);
  process.exitCode = 8;
});
