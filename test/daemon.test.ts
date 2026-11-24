import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DaemonServer } from "../src/adapters/daemon/server.ts";
import { DaemonClient } from "../src/adapters/daemon/client.ts";
import type { EventSource, EventStream, SubscriptionSpec } from "../src/core/ports.ts";
import { FakeEventStream } from "./helpers.ts";

class Source implements EventSource {
  readonly opened: SubscriptionSpec[][] = [];
  constructor(private readonly stream: EventStream) {}
  async open(specs: SubscriptionSpec[]): Promise<EventStream> {
    this.opened.push(specs);
    for (const spec of specs) await (this.stream as unknown as { add(spec: SubscriptionSpec): Promise<void> }).add(spec);
    return this.stream;
  }
}

test("daemon protocol starts, adds a subscription, and exposes state", async () => {
  const dir = mkdtempSync(join(tmpdir(), "opendex-daemon-test-"));
  const socketPath = join(dir, "daemon.sock");
  const stream = new FakeEventStream([
    {
      id: "scanner:1",
      subscriptionId: "scanner_tokens",
      topic: "scanner:tokens",
      events: [{ topic: "scanner:tokens", event: "SCANNER_UPDATE", data: { tokens: [] } }]
    }
  ], { scanner_tokens: { rows: [{ id: 1 }] } });
  const source = new Source(stream);
  const server = new DaemonServer({ socketPath, stateDir: join(dir, "state"), events: source });
  await server.start();
  const client = new DaemonClient({ socketPath });
  try {
    await client.connect();
    const status = await client.request("status") as Record<string, unknown>;
    assert.equal(status.running, true);
    const added = await client.request("subscriptions.add", {
      topic: "scanner:tokens",
      params: { view: "new" },
      snapshot: true,
      id: "scanner_tokens"
    }) as Record<string, unknown>;
    assert.equal(added.status, "ready");
    assert.equal(source.opened.length, 1);
    await client.request("subscriptions.add", {
      topic: "bots:list",
      params: {},
      persistent: true,
      id: "bots_list"
    });
    assert.equal(source.opened.length, 1, "adding a subscription must not reopen the stream");
    assert.equal(stream.added.length, 2);
    const state = await client.request("state.get") as { states: Record<string, unknown> };
    assert.deepEqual(state.states.scanner_tokens, { rows: [{ id: 1 }] });
    const removed = await client.request("subscriptions.remove", { id: "scanner_tokens" }) as Record<string, unknown>;
    assert.equal(removed.removed, true);
    assert.equal(stream.removed.includes("scanner_tokens"), true);
  } finally {
    await client.close();
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
