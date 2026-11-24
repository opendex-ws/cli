import test from "node:test";
import assert from "node:assert/strict";
import { catalog, commandById } from "../src/core/catalog.ts";
import { CommandError } from "../src/core/errors.ts";
import { RestExecutor } from "../src/core/rest-executor.ts";
import { FakeRestTransport, jsonResponse, sampleInput } from "./helpers.ts";
import { schemas } from "../src/core/schema-store.ts";

function executorFor(responder: ConstructorParameters<typeof FakeRestTransport>[0]) {
  const transport = new FakeRestTransport(responder);
  return { transport, executor: new RestExecutor(transport, schemas) };
}

test("every generated command builds a request", () => {
  const failures: string[] = [];
  const executor = new RestExecutor(new FakeRestTransport(() => jsonResponse({})), schemas);
  for (const command of catalog.commands) {
    try {
      const built = executor.build(command, sampleInput(command));
      assert.equal(built.request.path.includes("{"), false, `${command.id} left a path template`);
      if (command.idempotency) assert.ok(built.idempotencyKey, `${command.id} did not generate an idempotency key`);
    } catch (error) {
      failures.push(`${command.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  assert.deepEqual(failures, []);
});

test("dry-run never calls the transport", async () => {
  const { transport, executor } = executorFor(() => jsonResponse({}));
  const command = commandById("bots.get")!;
  const result = await executor.execute(command, { path: { id: "bot-1" } }, { dryRun: true });
  assert.equal(transport.calls.length, 0);
  assert.equal(result.meta.dryRun, true);
  assert.equal((result.meta.request as Record<string, unknown>).method, "GET");
});

test("HTTP errors map to command errors", async () => {
  const { executor } = executorFor(() => jsonResponse({ error: "NOT_FOUND", message: "missing" }, 404));
  await assert.rejects(
    () => executor.execute(commandById("bots.get")!, { path: { id: "missing" } }),
    (error: unknown) => error instanceof CommandError && error.code === "NOT_FOUND" && error.status === 404
  );
});

test("safe GET retries 429 and succeeds", async () => {
  const { transport, executor } = executorFor((_request, call) =>
    call === 1
      ? { status: 429, headers: { "retry-after": "0" }, body: { error: "RATE_LIMITED", message: "slow down" } }
      : jsonResponse({ id: "bot-1" })
  );
  const result = await executor.execute(commandById("bots.get")!, { path: { id: "bot-1" } }, { retries: 2 });
  assert.equal(transport.calls.length, 2);
  assert.deepEqual(result.data, { id: "bot-1" });
});

test("unsafe POST does not retry without an idempotency key", async () => {
  const { transport, executor } = executorFor(() => ({ status: 503, headers: {}, body: { error: "SERVICE_UNAVAILABLE", message: "down" } }));
  await assert.rejects(
    () => executor.execute(commandById("trade.buy")!, {
      path: { chain: "SOL", token: "token" },
      body: { preset: "S1" }
    }, { retries: 2 }),
    (error: unknown) => error instanceof CommandError && error.code === "SERVER"
  );
  assert.equal(transport.calls.length, 1);
});

test("unsafe POST retries with --retry-unsafe", async () => {
  const { transport, executor } = executorFor((_request, call) =>
    call === 1 ? { status: 503, headers: {}, body: {} } : jsonResponse({ ok: true })
  );
  const result = await executor.execute(commandById("trade.buy")!, {
    path: { chain: "SOL", token: "token" },
    body: { preset: "S1" }
  }, { retries: 2, retryUnsafe: true });
  assert.equal(transport.calls.length, 2);
  assert.deepEqual(result.data, { ok: true });
});

test("idempotent POST retries with the same key", async () => {
  const command = commandById("polymarket.place-order")!;
  const { transport, executor } = executorFor((_request, call) =>
    call === 1 ? { status: 503, headers: {}, body: {} } : jsonResponse({ accepted: true })
  );
  const input = sampleInput(command);
  const result = await executor.execute(command, input, { retries: 2 });
  assert.equal(transport.calls.length, 2);
  const first = String(transport.calls[0]!.headers?.["Idempotency-Key"]);
  const second = String(transport.calls[1]!.headers?.["Idempotency-Key"]);
  assert.ok(first);
  assert.equal(first, second);
  assert.deepEqual(result.data, { accepted: true });
});

test("pagination follows a body cursor and merges results", async () => {
  const command = commandById("scanner.tokens")!;
  const { transport, executor } = executorFor((_request, call) =>
    call === 1
      ? jsonResponse({ tokens: [{ id: 1 }], nextCursor: "c2" })
      : jsonResponse({ tokens: [{ id: 2 }] })
  );
  const result = await executor.execute(command, { body: { view: "new" } }, { all: true, maxItems: 100 });
  assert.equal(transport.calls.length, 2);
  assert.equal((transport.calls[1]!.body as Record<string, unknown>).cursor, "c2");
  assert.deepEqual((result.data as Record<string, unknown>).tokens, [{ id: 1 }, { id: 2 }]);
});

test("pagination loop is rejected", async () => {
  const command = commandById("scanner.tokens")!;
  const { executor } = executorFor(() => jsonResponse({ tokens: [{ id: 1 }], nextCursor: "same" }));
  await assert.rejects(
    () => executor.execute(command, { body: { view: "new" } }, { all: true, maxItems: 100 }),
    (error: unknown) => error instanceof CommandError && error.code === "PAGINATION_LOOP"
  );
});
