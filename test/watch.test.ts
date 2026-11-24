import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commandById, topicByIdOrTemplate } from "../src/core/catalog.ts";
import { collect, watchTargetForCommand, watchTargetForTopic } from "../src/core/watch-engine.ts";
import type { EventSource, EventStream, SubscriptionSpec } from "../src/core/ports.ts";
import type { ExecContext } from "../src/core/types.ts";
import { FakeEventStream, HangingEventStream, sample, sampleInput } from "./helpers.ts";
import { catalog } from "../src/core/catalog.ts";

class FakeEventSource implements EventSource {
  readonly specs: SubscriptionSpec[][] = [];
  constructor(private readonly stream: EventStream) {}
  async open(specs: SubscriptionSpec[]): Promise<EventStream> {
    this.specs.push(specs);
    return this.stream;
  }
}

function context(source: EventSource): ExecContext {
  return {
    rest: { request: async () => ({ status: 200, headers: {}, body: {} }) },
    events: source,
    config: { baseUrl: "http://localhost:1", wsUrl: "ws://localhost:2", token: "x.eyJzdWIiOiJtb2NrLXVzZXIifQ.y", profile: "test", home: "/tmp" },
    output: { format: "json", each: false, pretty: false, includeMeta: false, quiet: true },
    signal: new AbortController().signal,
    cwd: process.cwd(),
    env: process.env
  };
}

test("topic target renders placeholders and params", () => {
  const topic = topicByIdOrTemplate("token_swaps")!;
  const target = watchTargetForTopic(topic, { chain: "SOL", address: "mint", minUsd: 100 }, {});
  assert.equal(target.specs.length, 1);
  assert.equal(target.specs[0]!.topic, "token:SOL:mint:swaps");
  assert.equal(target.specs[0]!.params?.minUsd, 100);
});

test("command watch target maps command input into topic params", () => {
  const command = commandById("scanner.tokens")!;
  const topic = topicByIdOrTemplate("scanner_tokens")!;
  const source = new FakeEventSource(new FakeEventStream([]));
  const ctx = context(source);
  const target = watchTargetForCommand(command, { body: { view: "new", timeFrame: "1H" } }, ctx, {});
  assert.equal(target.topics[0]!.topic, "scanner:tokens");
  assert.equal(target.specs[0]!.params?.view, "new");
  assert.equal(target.specs[0]!.params?.timeFrame, "1H");
  void topic;
});

test("every watchable command resolves a target", () => {
  const ctx = context(new FakeEventSource(new FakeEventStream([])));
  const failures: string[] = [];
  for (const command of catalog.commands.filter((candidate) => candidate.watchPlanId)) {
    try {
      const plan = catalog.watchPlans[command.watchPlanId!];
      const watchParams = Object.fromEntries((plan.requiredWatchParams ?? []).map((name) => [name, "x"]));
      const target = watchTargetForCommand(command, sampleInput(command), ctx, { watchParams });
      assert.ok(target.specs.length > 0, `${command.id} had no specs`);
      for (const spec of target.specs) assert.ok(spec.topic.includes(":") || !spec.topic.includes("{"));
    } catch (error) {
      failures.push(`${command.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  assert.deepEqual(failures, []);
});

test("every topic resolves a target with required values", () => {
  const failures: string[] = [];
  for (const topic of catalog.topics) {
    try {
      const values: Record<string, unknown> = {};
      for (const parameter of topic.topicParams) {
        if (parameter.required) values[parameter.name] = sample(parameter.type);
      }
      const properties = (topic.paramsSchema.properties ?? {}) as Record<string, Record<string, unknown>>;
      for (const required of (topic.paramsSchema.required as string[] | undefined) ?? []) {
        values[required] = sample(properties[required] ?? {});
      }
      const target = watchTargetForTopic(topic, values, {});
      assert.equal(target.specs.length, 1);
      assert.equal(target.specs[0]!.topic.includes("{"), false);
    } catch (error) {
      failures.push(`${topic.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  assert.deepEqual(failures, []);
});

test("bounded collect stops at count", async () => {
  const topic = topicByIdOrTemplate("scanner_tokens")!;
  const stream = new FakeEventStream([
    {
      id: "1",
      subscriptionId: "scanner_tokens",
      topic: "scanner:tokens",
      events: [
        { topic: "scanner:tokens", event: "SCANNER_TOKENS", data: { n: 1 } },
        { topic: "scanner:tokens", event: "SCANNER_UPDATE", data: { n: 2 } }
      ]
    }
  ], { scanner_tokens: { rows: [] } });
  const ctx = context(new FakeEventSource(stream));
  const target = watchTargetForTopic(topic, { view: "new" }, {});
  const result = await collect(ctx, target, { count: 1, timeoutMs: 1000 });
  assert.equal(result.count, 1);
  assert.equal(result.reason, "count");
  assert.deepEqual(result.states, { scanner_tokens: { rows: [] } });
});

test("bounded collect returns on timeout", async () => {
  const topic = topicByIdOrTemplate("scanner_tokens")!;
  const stream = new HangingEventStream();
  const ctx = context(new FakeEventSource(stream));
  const target = watchTargetForTopic(topic, {}, {});
  const started = Date.now();
  const result = await collect(ctx, target, { count: 10, timeoutMs: 250 });
  assert.equal(result.count, 0);
  assert.equal(result.reason, "timeout");
  assert.ok(Date.now() - started >= 200);
});

test("bounded collect writes state and event log", async () => {
  const topic = topicByIdOrTemplate("scanner_tokens")!;
  const stream = new FakeEventStream([
    {
      id: "1",
      subscriptionId: "scanner_tokens",
      topic: "scanner:tokens",
      events: [{ topic: "scanner:tokens", event: "SCANNER_UPDATE", data: { n: 1 } }]
    }
  ], { scanner_tokens: { rows: [{ id: 1 }] } });
  const ctx = context(new FakeEventSource(stream));
  const target = watchTargetForTopic(topic, { view: "new" }, {});
  const dir = mkdtempSync(join(tmpdir(), "opendex-watch-state-"));
  try {
    const result = await collect(ctx, target, {
      count: 1,
      timeoutMs: 1000,
      stateDir: dir,
      eventLog: join(dir, "events.jsonl")
    });
    assert.equal(result.count, 1);
    assert.equal(existsSync(join(dir, "state.json")), true);
    const state = JSON.parse(readFileSync(join(dir, "state.json"), "utf8")) as { states: Record<string, unknown> };
    assert.deepEqual(state.states.scanner_tokens, { rows: [{ id: 1 }] });
    const lines = readFileSync(join(dir, "events.jsonl"), "utf8").trim().split("\n");
    assert.equal(lines.length, 1);
    assert.equal(JSON.parse(lines[0]!).event, "SCANNER_UPDATE");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
