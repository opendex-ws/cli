import test from "node:test";
import assert from "node:assert/strict";
import { DaemonServer } from "../src/adapters/daemon/server.ts";
import { eventFrame } from "../src/adapters/daemon/protocol.ts";

test("slow client queue drops batches and reports a warning", () => {
  const server = new DaemonServer({
    socketPath: "/tmp/opendex-backpressure.sock",
    stateDir: "/tmp/opendex-backpressure-state",
    events: { open: async () => { throw new Error("not used"); } },
    maxClientQueueBytes: 500
  });
  const writes: string[] = [];
  const client = {
    socket: {
      write: (line: string) => {
        writes.push(line);
        return false;
      },
      destroy: () => undefined
    },
    queue: [] as Array<{ line: string; bytes: number; droppable: boolean }>,
    queuedBytes: 0,
    writing: false,
    dropped: 0,
    slowWarned: false,
    closed: false
  };
  const send = (frame: ReturnType<typeof eventFrame>) =>
    (server as unknown as { send(client: unknown, frame: unknown): void }).send(client, frame);

  send(eventFrame("batch", { events: [{ data: "x".repeat(100) }] }, "sub", 1));
  assert.equal(client.writing, true);
  send(eventFrame("batch", { events: [{ data: "y".repeat(600) }] }, "sub", 2));
  assert.ok(client.dropped >= 1);
  assert.equal(client.queue.some((item) => item.line.includes("CLIENT_SLOW")), true);
});
