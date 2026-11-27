import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

/**
 * The MCP surface is split in two on purpose:
 *
 *   - generic tools (search / describe / run_read / watch / snapshot / …) go
 *     through the generated catalog, so every new command is reachable without
 *     editing code;
 *   - curated write tools hard-code a command id and a hand-shaped input
 *     schema, because exposing "call anything with a raw body" is not a safe
 *     default for destructive endpoints.
 *
 * The risk is drift: a renamed catalog command or a tool that exists in code
 * but not in the docs. Both are caught here.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI_ROOT = resolve(HERE, "..");

const catalog = JSON.parse(
  readFileSync(resolve(CLI_ROOT, "src/generated/catalog.json"), "utf8")
) as { commands: Array<{ id: string; risk: string }> };

const server = readFileSync(resolve(CLI_ROOT, "src/adapters/mcp/server.ts"), "utf8");
const docsGenerator = readFileSync(
  resolve(CLI_ROOT, "../tools/generate-sdk-docs.mjs"),
  "utf8"
);

const commandIds = new Set(catalog.commands.map((command) => command.id));
const commandById = new Map(catalog.commands.map((command) => [command.id, command]));

function uniqueNames(source: string): string[] {
  return [...new Set([...source.matchAll(/"(opendex_[a-z_]+)"/g)].map((match) => match[1]))];
}

const registeredTools = uniqueNames(server);
const documentedTools = uniqueNames(docsGenerator);
const curatedCommandIds = [
  ...new Set([...server.matchAll(/commandId:\s*"([^"]+)"/g)].map((match) => match[1]))
];

test("every curated MCP tool targets a command that exists in the catalog", () => {
  assert.ok(curatedCommandIds.length >= 5, "expected the curated write tools to be present");
  for (const id of curatedCommandIds) {
    assert.ok(commandIds.has(id), `curated tool targets missing command "${id}"`);
  }
});

test("curated tools only wrap non-read commands", () => {
  for (const id of curatedCommandIds) {
    const command = commandById.get(id);
    assert.ok(command, `missing command ${id}`);
    assert.notEqual(
      command.risk,
      "read",
      `"${id}" is a read command; it belongs to opendex_run_read, not a curated tool`
    );
  }
});

test("generic tools still cover the whole catalog", () => {
  // opendex_run_read executes any read command, opendex_run_write any write one,
  // so a new endpoint is callable without touching this server.
  const readCommands = catalog.commands.filter((command) => command.risk === "read");
  const writeCommands = catalog.commands.filter((command) => command.risk !== "read");
  assert.ok(readCommands.length > 100, `only ${readCommands.length} read commands in the catalog`);
  assert.ok(writeCommands.length > 0, "no write commands in the catalog");
  for (const name of ["opendex_search", "opendex_describe", "opendex_run_read", "opendex_run_write"]) {
    assert.ok(registeredTools.includes(name), `${name} is no longer registered`);
  }
});

test("the docs generator documents exactly the registered tools", () => {
  for (const name of registeredTools) {
    assert.ok(
      documentedTools.includes(name),
      `tool "${name}" is registered but missing from tools/generate-sdk-docs.mjs`
    );
  }
  for (const name of documentedTools) {
    assert.ok(
      registeredTools.includes(name),
      `tool "${name}" is documented but not registered in server.ts`
    );
  }
  assert.equal(documentedTools.length, registeredTools.length);
});
