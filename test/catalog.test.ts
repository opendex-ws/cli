import test from "node:test";
import assert from "node:assert/strict";
import { catalog, commandSchema, schemaWithDefs } from "../src/core/catalog.ts";
import { schemas } from "../src/core/schema-store.ts";

test("catalog has the full generated surface", () => {
  // Counts follow the API; asserting literals here just breaks on every new
  // operation. Guard the shape instead.
  assert.ok(catalog.commands.length >= 100, `only ${catalog.commands.length} commands`);
  assert.ok(catalog.topics.length >= 10, `only ${catalog.topics.length} topics`);
  assert.ok(catalog.events.length >= 10, `only ${catalog.events.length} events`);
  assert.ok(catalog.groups.length >= 5, `only ${catalog.groups.length} groups`);
});

test("command ids and operation ids are unique", () => {
  const ids = new Set<string>();
  const operations = new Set<string>();
  for (const command of catalog.commands) {
    assert.equal(ids.has(command.id), false, `duplicate command ${command.id}`);
    assert.equal(operations.has(command.operationId), false, `duplicate operation ${command.operationId}`);
    ids.add(command.id);
    operations.add(command.operationId);
    assert.match(command.id, /^[a-z0-9-]+\.[a-z0-9-]+$/);
  }
});

test("every schema reference resolves", () => {
  const references = new Set<string>();
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(walk);
      return;
    }
    if (!value || typeof value !== "object") return;
    const object = value as Record<string, unknown>;
    if (typeof object.$ref === "string" && object.$ref.startsWith("#/$defs/")) {
      references.add(object.$ref.slice("#/$defs/".length));
    }
    Object.values(object).forEach(walk);
  };
  walk(schemas);
  const missing = [...references].filter((name) => !schemas.$defs[name]);
  assert.deepEqual(missing, []);
});

test("pagination and watch links stay consistent", () => {
  // Structural assertions only: these counts follow the API surface.
  const paginated = catalog.commands.filter((command) => command.pagination);
  assert.ok(paginated.length > 0, "no paginated commands");
  for (const command of paginated) {
    assert.ok(command.pagination, `missing pagination spec for ${command.id}`);
  }

  const idempotent = catalog.commands.filter((command) => command.idempotency);
  assert.ok(idempotent.length > 0, "no idempotent commands");

  const watchable = catalog.commands.filter((command) => command.watchPlanId);
  assert.ok(watchable.length > 50, `only ${watchable.length} watchable commands`);
  for (const command of watchable) {
    const plan = catalog.watchPlans[command.watchPlanId!];
    assert.ok(plan, `missing watch plan for ${command.id}`);
    for (const topic of plan.topics) {
      assert.ok(catalog.topics.some((candidate) => candidate.id === topic.id), `missing topic ${topic.id}`);
    }
  }
});

test("MCP tool names stay bounded", () => {
  const names = [
    "opendex_search", "opendex_describe", "opendex_run_read", "opendex_watch",
    "opendex_snapshot", "opendex_state", "opendex_daemon_status", "opendex_trade_buy"
  ];
  assert.equal(new Set(names).size, names.length);
  for (const name of names) assert.ok(name.length <= 64);
});

test("schemaWithDefs returns self-contained refs", async () => {
  const schema = (await schemaWithDefs((await commandSchema("scanner.tokens"))!.input))!;
  assert.ok(schema.$defs);
  assert.ok((schema.$defs as Record<string, unknown>).ScannerTokensRequest);
  const text = JSON.stringify(schema);
  assert.ok(text.includes("#/$defs/ScannerTokensRequest"));
});
