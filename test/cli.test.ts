import test from "node:test";
import { catalog } from "../src/core/catalog.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cwd = process.cwd();

function run(args: string[], env: NodeJS.ProcessEnv = {}) {
  const home = mkdtempSync(join(tmpdir(), "opendex-cli-test-"));
  const result = spawnSync(process.execPath, ["--import", "tsx", "src/apps/opendex.ts", ...args], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      OPENDEX_HOME: home,
      OPENDEX_BASE_URL: "http://127.0.0.1:1",
      OPENDEX_WS_URL: "ws://127.0.0.1:2",
      ...env
    }
  });
  rmSync(home, { recursive: true, force: true });
  return result;
}

test("commands --json reports the full catalog", () => {
  const result = run(["commands", "--json"]);
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout) as { counts: { commands: number; topics: number; events: number }; commands: unknown[] };
  assert.equal(payload.counts.commands, catalog.commands.length);
  assert.equal(payload.counts.topics, catalog.topics.length);
  assert.equal(payload.counts.events, catalog.events.length);
  assert.equal(payload.commands.length, catalog.commands.length);
});

test("api command dry-run prints the request without a network call", () => {
  const result = run(["api", "bots", "get", "bot-1", "--dry-run"]);
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout) as { dryRun: boolean; request: { method: string; path: string } };
  assert.equal(payload.dryRun, true);
  assert.equal(payload.request.method, "GET");
  assert.equal(payload.request.path, "/v2/bots/bot-1");
});

test("schema prints a command input schema", () => {
  const result = run(["schema", "scanner.tokens"]);
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout) as { id: string; input: { properties: Record<string, unknown> } };
  assert.equal(payload.id, "scanner.tokens");
  assert.ok(payload.input.properties.body);
});

test("destructive commands require --yes off a TTY", () => {
  const result = run(["api", "trade", "buy", "SOL", "token", "--body", '{"preset":"S1"}']);
  assert.equal(result.status, 9);
  const payload = JSON.parse(result.stderr) as { error: { code: string } };
  assert.equal(payload.error.code, "CONFIRMATION_REQUIRED");
});
