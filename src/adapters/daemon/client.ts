import { connect, type Socket } from "node:net";
import { DAEMON_PROTOCOL_VERSION, type DaemonEvent, type DaemonFrame, type DaemonResponse } from "./protocol.ts";
import type { Batch, EventSource, EventStream, NormalizedEvent, SubscriptionSpec } from "../../core/ports.ts";

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export interface DaemonClientOptions {
  socketPath: string;
  timeoutMs?: number;
}

export class DaemonClient {
  private socket: Socket | undefined;
  private buffer = "";
  private pending = new Map<string, Pending>();
  private counter = 0;
  private eventHandlers = new Set<(event: DaemonEvent) => void>();
  private closed = false;

  constructor(private readonly options: DaemonClientOptions) {}

  async connect(): Promise<void> {
    if (this.socket) return;
    const socket = connect(this.options.socketPath);
    this.socket = socket;
    socket.setNoDelay(true);
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    socket.on("data", (chunk) => this.onData(chunk.toString("utf8")));
    socket.on("close", () => this.failAll(new Error("daemon connection closed")));
    socket.on("error", () => this.failAll(new Error("daemon connection error")));
    await this.request("hello", { client: { name: "opendex-cli", version: "0.1.0" }, protocol: DAEMON_PROTOCOL_VERSION });
  }

  onEvent(handler: (event: DaemonEvent) => void): () => void {
    this.eventHandlers.add(handler);
    return () => this.eventHandlers.delete(handler);
  }

  request(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    if (!this.socket || this.closed) return Promise.reject(new Error("daemon is not connected"));
    const id = `c-${++this.counter}`;
    const timeoutMs = this.options.timeoutMs ?? 30_000;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`daemon request ${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.socket!.write(`${JSON.stringify({ v: DAEMON_PROTOCOL_VERSION, id, method, params })}\n`);
    });
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    while (true) {
      const index = this.buffer.indexOf("\n");
      if (index < 0) break;
      const line = this.buffer.slice(0, index);
      this.buffer = this.buffer.slice(index + 1);
      if (!line.trim()) continue;
      let frame: DaemonFrame;
      try {
        frame = JSON.parse(line) as DaemonFrame;
      } catch {
        continue;
      }
      if ("event" in frame && typeof frame.event === "string") {
        for (const handler of this.eventHandlers) handler(frame as DaemonEvent);
        continue;
      }
      if ("id" in frame && typeof frame.id === "string") {
        const pending = this.pending.get(frame.id);
        if (!pending) continue;
        this.pending.delete(frame.id);
        clearTimeout(pending.timer);
        const response = frame as DaemonResponse;
        if (response.ok) pending.resolve(response.result);
        else pending.reject(new Error(response.error?.message ?? response.error?.code ?? "daemon error"));
      }
    }
  }

  private failAll(error: Error): void {
    this.closed = true;
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.pending.delete(id);
    }
  }

  async close(): Promise<void> {
    if (!this.socket) return;
    this.closed = true;
    const socket = this.socket;
    this.socket = undefined;
    socket.end();
  }
}

export class DaemonEventStream implements EventStream {
  private readonly queue: Batch[] = [];
  private waiters = new Set<() => void>();
  private closed = false;
  private states: Record<string, unknown> = {};
  private client: DaemonClient | undefined;
  private readonly ids: string[] = [];

  constructor(private readonly topics: Map<string, string>) {}

  register(id: string): void {
    this.ids.push(id);
  }

  attach(client: DaemonClient): void {
    this.client = client;
    client.onEvent((event) => {
      if (event.event === "state") {
        const data = event.data as { states?: Record<string, unknown> } | undefined;
        this.states = data?.states ?? {};
        return;
      }
      if (event.event === "batch") {
        const data = event.data as { events?: unknown[] } | undefined;
        const subscriptionId = event.subscriptionId ?? "unknown";
        this.queue.push({
          id: `${subscriptionId}:${event.seq ?? 0}`,
          subscriptionId,
          topic: this.topics.get(subscriptionId) ?? subscriptionId,
          events: (data?.events ?? []) as NormalizedEvent[]
        });
        this.wake();
      }
    });
  }

  private wake(): void {
    for (const waiter of this.waiters) waiter();
    this.waiters.clear();
  }

  snapshots(): Record<string, unknown> {
    return this.states;
  }

  diagnostics(): unknown {
    return {};
  }

  async *batches(): AsyncIterable<Batch> {
    while (!this.closed) {
      if (this.queue.length) {
        yield this.queue.shift()!;
        continue;
      }
      await new Promise<void>((resolveWait) => this.waiters.add(resolveWait));
    }
    while (this.queue.length) yield this.queue.shift()!;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.wake();
    for (const id of this.ids) {
      await this.client?.request("subscriptions.remove", { id }).catch(() => undefined);
    }
    await this.client?.close().catch(() => undefined);
  }
}

export class DaemonEventSource implements EventSource {
  constructor(private readonly socketPath: string) {}

  async open(specs: SubscriptionSpec[]): Promise<EventStream> {
    const client = new DaemonClient({ socketPath: this.socketPath });
    await client.connect();
    const topics = new Map<string, string>();
    const stream = new DaemonEventStream(topics);
    stream.attach(client);
    for (const spec of specs) {
      const added = await client.request("subscriptions.add", {
        topic: spec.topic,
        params: spec.params,
        keyParams: spec.keyParams,
        snapshot: spec.snapshot,
        operationId: spec.operationId,
        persistent: false,
        id: spec.id
      }) as { id?: string };
      const id = added.id ?? spec.id;
      stream.register(id);
      topics.set(id, spec.topic);
      await client.request("events.follow", { subscriptionId: id, since: 0 });
    }
    return stream;
  }
}

export async function daemonRequest(socketPath: string, method: string, params: Record<string, unknown> = {}): Promise<unknown> {
  const client = new DaemonClient({ socketPath });
  try {
    await client.connect();
    return await client.request(method, params);
  } finally {
    await client.close().catch(() => undefined);
  }
}
