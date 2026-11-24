import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { DAEMON_PROTOCOL_VERSION, errorFrame, eventFrame, isRequest, resultFrame, type DaemonFrame } from "./protocol.ts";
import { isIncrementalEventStream, type Batch, type EventSource, type EventStream, type SubscriptionSpec } from "../../core/ports.ts";
import { CLI_VERSION } from "../../generated/version.ts";

interface PersistedState {
  version: number;
  epoch: string;
  specs: SubscriptionSpec[];
  snapshots: Record<string, unknown>;
  savedAt: string;
}

interface QueuedFrame {
  line: string;
  bytes: number;
  droppable: boolean;
}

interface ClientState {
  socket: Socket;
  buffer: string;
  follows: Map<string, number>;
  closed: boolean;
  queue: QueuedFrame[];
  queuedBytes: number;
  writing: boolean;
  dropped: number;
  slowWarned: boolean;
}

export interface DaemonServerOptions {
  socketPath: string;
  stateDir: string;
  events: EventSource;
  epoch?: string;
  maxClientQueueBytes?: number;
  ringMaxEntries?: number;
  ringMaxBytes?: number;
}

export class DaemonRuntime {
  private specs = new Map<string, SubscriptionSpec>();
  private stream: EventStream | undefined;
  private generation = 0;
  private ring = new Map<string, Array<{ seq: number; batch: Batch; bytes: number }>>();
  private listeners = new Set<(seq: number, batch: Batch) => void>();
  private snapshots: Record<string, unknown> = {};
  private sequence = 0;
  private ringBytes = 0;
  private connection: "connecting" | "open" | "reconnecting" | "closed" = "closed";
  private reconnectAttempt = 0;
  private reconnectTimer: NodeJS.Timeout | undefined;
  private closing = false;
  private lastError: string | undefined;
  private readonly ringMaxEntries: number;
  private readonly ringMaxBytes: number;

  constructor(
    private readonly events: EventSource,
    private readonly stateDir: string,
    limits: { ringMaxEntries?: number; ringMaxBytes?: number } = {}
  ) {
    this.ringMaxEntries = limits.ringMaxEntries ?? 1000;
    this.ringMaxBytes = limits.ringMaxBytes ?? 8 * 1024 * 1024;
  }

  connectionState(): string { return this.connection; }
  reconnectAttempts(): number { return this.reconnectAttempt; }
  lastConnectionError(): string | undefined { return this.lastError; }
  ringByteCount(): number { return this.ringBytes; }

  get epoch(): string {
    return this.currentEpoch;
  }

  private currentEpoch: string = randomUUID();

  list(): Array<SubscriptionSpec & { seq: number; status: string }> {
    return [...this.specs.values()].map((spec) => ({
      ...spec,
      seq: this.sequence,
      status: this.stream ? "ready" : "pending"
    }));
  }

  currentSeq(): number {
    return this.sequence;
  }

  getSnapshots(subscriptionId?: string): Record<string, unknown> {
    if (subscriptionId) return { [subscriptionId]: this.snapshots[subscriptionId] };
    return this.snapshots;
  }

  read(subscriptionId: string | undefined, since = 0, limit = 100): Array<{ seq: number; batch: Batch }> {
    const ids = subscriptionId ? [subscriptionId] : [...this.ring.keys()];
    const items: Array<{ seq: number; batch: Batch }> = [];
    for (const id of ids) {
      for (const entry of this.ring.get(id) ?? []) {
        if (entry.seq > since) items.push(entry);
      }
    }
    return items.sort((left, right) => left.seq - right.seq).slice(0, Math.max(1, Math.min(limit, 1000)));
  }

  subscribe(listener: (seq: number, batch: Batch) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async start(initial: SubscriptionSpec[] = []): Promise<void> {
    this.closing = false;
    for (const spec of initial) this.specs.set(spec.id, spec);
    await this.rebuild();
  }

  async add(spec: SubscriptionSpec): Promise<void> {
    const previous = this.specs.get(spec.id);
    this.specs.set(spec.id, spec);
    try {
      if (this.stream && isIncrementalEventStream(this.stream)) {
        await this.stream.add(spec);
        this.snapshots[spec.id] = this.stream.snapshots()[spec.id];
        return;
      }
      await this.rebuild();
    } catch (error) {
      if (previous) this.specs.set(spec.id, previous);
      else this.specs.delete(spec.id);
      throw error;
    }
  }

  async remove(id: string): Promise<boolean> {
    const previous = this.specs.get(id);
    if (!previous) return false;
    if (this.stream && isIncrementalEventStream(this.stream)) {
      await this.stream.remove(id);
      this.specs.delete(id);
      this.dropRing(id);
      delete this.snapshots[id];
      if (this.specs.size === 0) {
        await this.stream.close().catch(() => undefined);
        this.stream = undefined;
      }
      return true;
    }
    this.specs.delete(id);
    this.dropRing(id);
    delete this.snapshots[id];
    await this.rebuild();
    return true;
  }

  private dropRing(id: string): void {
    for (const entry of this.ring.get(id) ?? []) this.ringBytes -= entry.bytes;
    this.ring.delete(id);
  }

  private scheduleReconnect(): void {
    if (this.closing || this.reconnectTimer || this.specs.size === 0) return;
    this.connection = "reconnecting";
    this.reconnectAttempt += 1;
    const delay = Math.min(30_000, 500 * 2 ** Math.min(this.reconnectAttempt, 6));
    const jittered = Math.round(delay * (0.8 + Math.random() * 0.4));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.rebuild().catch(() => this.scheduleReconnect());
    }, jittered);
    this.reconnectTimer.unref?.();
  }

  private async rebuild(): Promise<void> {
    if (this.closing) return;
    const generation = ++this.generation;
    this.connection = "connecting";
    if (this.stream) {
      await this.stream.close().catch(() => undefined);
      this.stream = undefined;
    }
    if (!this.specs.size) {
      this.snapshots = {};
      this.connection = "open";
      return;
    }
    let stream: EventStream;
    try {
      stream = await this.events.open([...this.specs.values()]);
    } catch (error) {
      this.connection = "reconnecting";
      this.lastError = error instanceof Error ? error.message : String(error);
      throw error;
    }
    if (generation !== this.generation) {
      await stream.close().catch(() => undefined);
      return;
    }
    this.stream = stream;
    this.snapshots = stream.snapshots();
    this.connection = "open";
    this.reconnectAttempt = 0;
    this.lastError = undefined;
    void this.pump(stream, generation);
  }

  private async pump(stream: EventStream, generation: number): Promise<void> {
    try {
      for await (const batch of stream.batches()) {
        if (generation !== this.generation) break;
        this.sequence += 1;
        const bytes = Buffer.byteLength(JSON.stringify(batch.events));
        const entry = { seq: this.sequence, batch, bytes };
        const list = this.ring.get(batch.subscriptionId) ?? [];
        list.push(entry);
        this.ringBytes += bytes;
        while (list.length > this.ringMaxEntries || this.ringBytes > this.ringMaxBytes) {
          const dropped = list.shift();
          if (!dropped) break;
          this.ringBytes -= dropped.bytes;
        }
        this.ring.set(batch.subscriptionId, list);
        if (batch.state !== undefined) this.snapshots[batch.subscriptionId] = batch.state;
        for (const listener of this.listeners) listener(this.sequence, batch);
      }
    } catch {
      // fall through to resubscribe
    }
    if (generation === this.generation && !this.closing) this.scheduleReconnect();
  }

  async rebuildForReload(): Promise<void> {
    await this.rebuild();
  }

  async close(): Promise<void> {
    this.closing = true;
    this.generation += 1;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    if (this.stream) await this.stream.close().catch(() => undefined);
    this.stream = undefined;
    this.connection = "closed";
  }

  load(): SubscriptionSpec[] {
    const path = resolve(this.stateDir, "state.json");
    if (!existsSync(path)) return [];
    const parse = (file: string): PersistedState | undefined => {
      try {
        const state = JSON.parse(readFileSync(file, "utf8")) as PersistedState;
        return state.version === 1 ? state : undefined;
      } catch {
        return undefined;
      }
    };
    const state = parse(path) ?? parse(`${path}.bak`);
    return state?.specs ?? [];
  }

  persist(): void {
    mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
    const path = resolve(this.stateDir, "state.json");
    const state: PersistedState = {
      version: 1,
      epoch: this.currentEpoch,
      specs: [...this.specs.values()].filter((spec) => spec.persistent !== false),
      snapshots: this.snapshots,
      savedAt: new Date().toISOString()
    };
    const temporary = `${path}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    chmodSync(temporary, 0o600);
    try { copyFileSync(path, `${path}.bak`); } catch { /* first write */ }
    renameSync(temporary, path);
  }
}

export class DaemonServer {
  private readonly runtime: DaemonRuntime;
  private readonly clients = new Set<ClientState>();
  private server: Server | undefined;
  private heartbeat: NodeJS.Timeout | undefined;
  private startedAt = Date.now();

  constructor(private readonly options: DaemonServerOptions) {
    this.runtime = new DaemonRuntime(options.events, options.stateDir, {
      ringMaxEntries: options.ringMaxEntries,
      ringMaxBytes: options.ringMaxBytes
    });
  }

  async start(): Promise<void> {
    mkdirSync(resolve(this.options.stateDir), { recursive: true, mode: 0o700 });
    mkdirSync(resolve(this.options.socketPath, ".."), { recursive: true, mode: 0o700 });
    await this.ensureSocketAvailable();
    const initial = this.runtime.load();
    await this.runtime.start(initial);
    this.server = createServer((socket) => this.handle(socket));
    await new Promise<void>((resolveListen, rejectListen) => {
      this.server!.once("error", rejectListen);
      this.server!.listen(this.options.socketPath, () => {
        this.server!.off("error", rejectListen);
        resolveListen();
      });
    });
    chmodSync(this.options.socketPath, 0o600);
    this.runtime.subscribe((seq, batch) => {
      for (const client of this.clients) {
        const since = client.follows.get(batch.subscriptionId) ?? client.follows.get("*");
        if (since === undefined || seq <= since) continue;
        this.send(client, eventFrame("batch", { events: batch.events }, batch.subscriptionId, seq));
      }
    });
    this.heartbeat = setInterval(() => {
      for (const client of this.clients) this.send(client, eventFrame("heartbeat", { ts: new Date().toISOString() }));
    }, 15_000);
    this.heartbeat.unref?.();
  }

  private async ensureSocketAvailable(): Promise<void> {
    if (!existsSync(this.options.socketPath)) return;
    const stat = lstatSync(this.options.socketPath);
    if (!stat.isSocket()) throw new Error(`${this.options.socketPath} exists and is not a socket`);
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
      throw new Error(`${this.options.socketPath} is owned by another user`);
    }
    if (await this.probeSocket()) {
      throw new Error(`daemon is already running at ${this.options.socketPath}`);
    }
    unlinkSync(this.options.socketPath);
  }

  private probeSocket(): Promise<boolean> {
    return new Promise((resolveProbe) => {
      const socket = createConnection(this.options.socketPath);
      let settled = false;
      const finish = (live: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        resolveProbe(live);
      };
      const timer = setTimeout(() => finish(true), 350);
      timer.unref?.();
      socket.once("connect", () => finish(true));
      socket.once("error", () => finish(false));
    });
  }

  private handle(socket: Socket): void {
    const client: ClientState = {
      socket,
      buffer: "",
      follows: new Map(),
      closed: false,
      queue: [],
      queuedBytes: 0,
      writing: false,
      dropped: 0,
      slowWarned: false
    };
    this.clients.add(client);
    socket.setNoDelay(true);
    socket.on("data", (chunk) => {
      client.buffer += chunk.toString("utf8");
      while (true) {
        const index = client.buffer.indexOf("\n");
        if (index < 0) break;
        const line = client.buffer.slice(0, index);
        client.buffer = client.buffer.slice(index + 1);
        if (!line.trim()) continue;
        let frame: DaemonFrame;
        try {
          frame = JSON.parse(line) as DaemonFrame;
        } catch {
          this.send(client, errorFrame("0", "PROTOCOL_MALFORMED", "invalid JSON frame"));
          continue;
        }
        void this.dispatch(client, frame);
      }
    });
    socket.on("drain", () => {
      client.writing = false;
      this.flush(client);
    });
    socket.on("close", () => {
      client.closed = true;
      client.queue.length = 0;
      client.queuedBytes = 0;
      this.clients.delete(client);
    });
    socket.on("error", () => {
      client.closed = true;
      client.queue.length = 0;
      client.queuedBytes = 0;
      this.clients.delete(client);
    });
  }

  private send(client: ClientState, frame: DaemonFrame): void {
    if (client.closed) return;
    const line = `${JSON.stringify(frame)}\n`;
    const bytes = Buffer.byteLength(line);
    const droppable = "event" in frame && frame.event === "batch";
    const limit = this.options.maxClientQueueBytes ?? 16 * 1024 * 1024;
    if (client.queuedBytes + bytes > limit) {
      while (client.queuedBytes + bytes > limit) {
        const index = client.queue.findIndex((item) => item.droppable);
        if (index < 0) break;
        const [dropped] = client.queue.splice(index, 1);
        client.queuedBytes -= dropped!.bytes;
        client.dropped += 1;
      }
      if (!client.slowWarned) {
        client.slowWarned = true;
        const warning = `${JSON.stringify(eventFrame("warning", { code: "CLIENT_SLOW", dropped: client.dropped }))}\n`;
        client.queue.unshift({ line: warning, bytes: Buffer.byteLength(warning), droppable: false });
        client.queuedBytes += Buffer.byteLength(warning);
      }
      if (client.queuedBytes + bytes > limit * 2) {
        client.closed = true;
        client.socket.destroy();
        this.clients.delete(client);
        return;
      }
      if (droppable) {
        client.dropped += 1;
        return;
      }
    }
    client.queue.push({ line, bytes, droppable });
    client.queuedBytes += bytes;
    this.flush(client);
  }

  private flush(client: ClientState): void {
    if (client.closed || client.writing) return;
    while (client.queue.length) {
      const item = client.queue.shift()!;
      client.queuedBytes -= item.bytes;
      try {
        const accepted = client.socket.write(item.line);
        if (!accepted) {
          client.writing = true;
          return;
        }
      } catch {
        client.closed = true;
        client.socket.destroy();
        this.clients.delete(client);
        return;
      }
    }
  }

  private async dispatch(client: ClientState, frame: DaemonFrame): Promise<void> {
    if (!isRequest(frame)) return;
    const { id, method, params = {} } = frame;
    if (frame.v !== DAEMON_PROTOCOL_VERSION) {
      this.send(client, errorFrame(id, "PROTOCOL_VERSION_MISMATCH", `server protocol ${DAEMON_PROTOCOL_VERSION}`));
      return;
    }
    try {
      switch (method) {
        case "hello":
          this.send(client, resultFrame(id, {
            daemonId: this.runtime.epoch,
            epoch: this.runtime.epoch,
            pid: process.pid,
            version: CLI_VERSION,
            protocol: { min: 1, max: 1 },
            features: ["follow", "state"],
            socket: this.options.socketPath
          }));
          return;
        case "status":
          this.send(client, resultFrame(id, this.status()));
          return;
        case "health":
          this.send(client, resultFrame(id, {
            ok: this.runtime.connectionState() === "open",
            ws: this.runtime.connectionState(),
            stateDir: true,
            running: true
          }));
          return;
        case "metrics":
          this.send(client, resultFrame(id, {
            uptimeMs: Date.now() - this.startedAt,
            seq: this.runtime.currentSeq(),
            clients: this.clients.size,
            dropped: [...this.clients].reduce((total, client) => total + client.dropped, 0),
            queuedBytes: [...this.clients].reduce((total, client) => total + client.queuedBytes, 0),
            ringBytes: this.runtime.ringByteCount(),
            ws: { state: this.runtime.connectionState(), reconnectAttempt: this.runtime.reconnectAttempts() },
            subscriptions: this.runtime.list().length,
            epoch: this.runtime.epoch
          }));
          return;
        case "subscriptions.list":
          this.send(client, resultFrame(id, { subscriptions: this.runtime.list(), seq: this.runtime.currentSeq() }));
          return;
        case "subscriptions.add": {
          const topic = typeof params.topic === "string" ? params.topic : undefined;
          if (!topic) {
            this.send(client, errorFrame(id, "PARAMS_INVALID", "topic is required"));
            return;
          }
          const spec: SubscriptionSpec = {
            id: typeof params.id === "string" ? params.id : `sub_${randomUUID()}`,
            topic,
            keyParams: params.keyParams && typeof params.keyParams === "object" ? params.keyParams as Record<string, unknown> : {},
            params: params.params && typeof params.params === "object" ? params.params as Record<string, unknown> : {},
            snapshot: params.snapshot === true,
            operationId: typeof params.operationId === "string" ? params.operationId : undefined,
            persistent: params.persistent !== false
          };
          await this.runtime.add(spec);
          this.runtime.persist();
          this.send(client, resultFrame(id, { id: spec.id, topic: spec.topic, status: "ready" }));
          return;
        }
        case "subscriptions.remove": {
          const subscriptionId = typeof params.id === "string" ? params.id : undefined;
          if (!subscriptionId) {
            this.send(client, errorFrame(id, "PARAMS_INVALID", "id is required"));
            return;
          }
          const removed = await this.runtime.remove(subscriptionId);
          this.runtime.persist();
          this.send(client, resultFrame(id, { removed }));
          return;
        }
        case "events.follow": {
          const subscriptionId = typeof params.subscriptionId === "string" ? params.subscriptionId : undefined;
          const since = typeof params.since === "number" ? params.since : 0;
          const key = subscriptionId ?? "*";
          const head = this.runtime.currentSeq();
          const replay = this.runtime.read(subscriptionId, since, 1000).filter((entry) => entry.seq <= head);
          for (const entry of replay) {
            this.send(client, eventFrame("batch", { events: entry.batch.events }, entry.batch.subscriptionId, entry.seq));
          }
          this.send(client, eventFrame("state", { states: this.runtime.getSnapshots(subscriptionId) }, subscriptionId, head));
          client.follows.set(key, head);
          this.send(client, resultFrame(id, {
            following: key,
            epoch: this.runtime.epoch,
            seq: head,
            replay: { from: since, to: head, count: replay.length }
          }));
          return;
        }
        case "events.read": {
          const subscriptionId = typeof params.subscriptionId === "string" ? params.subscriptionId : undefined;
          const since = typeof params.since === "number" ? params.since : 0;
          const limit = typeof params.limit === "number" ? params.limit : 100;
          const last = typeof params.last === "number" ? params.last : undefined;
          const entries = this.runtime.read(subscriptionId, since, last ? 1000 : limit);
          const selected = last ? entries.slice(-last) : entries;
          this.send(client, resultFrame(id, {
            epoch: this.runtime.epoch,
            headSeq: this.runtime.currentSeq(),
            batches: selected.map((entry) => ({ seq: entry.seq, subscriptionId: entry.batch.subscriptionId, events: entry.batch.events }))
          }));
          return;
        }
        case "state.get": {
          const subscriptionId = typeof params.subscriptionId === "string" ? params.subscriptionId : undefined;
          this.send(client, resultFrame(id, { epoch: this.runtime.epoch, seq: this.runtime.currentSeq(), states: this.runtime.getSnapshots(subscriptionId) }));
          return;
        }
        case "state.export":
          this.runtime.persist();
          this.send(client, resultFrame(id, { exported: true, epoch: this.runtime.epoch, seq: this.runtime.currentSeq() }));
          return;
        case "shutdown":
          this.send(client, resultFrame(id, { stopping: true }));
          setTimeout(() => { void this.stop(); }, 10);
          return;
        default:
          this.send(client, errorFrame(id, "METHOD_NOT_FOUND", method));
      }
    } catch (error) {
      this.send(client, errorFrame(id, "INTERNAL", error instanceof Error ? error.message : String(error)));
    }
  }

  async reload(): Promise<void> {
    await this.runtime.rebuildForReload();
  }

  status(): Record<string, unknown> {
    return {
      running: true,
      pid: process.pid,
      version: CLI_VERSION,
      epoch: this.runtime.epoch,
      uptimeMs: Date.now() - this.startedAt,
      clients: this.clients.size,
      dropped: [...this.clients].reduce((total, client) => total + client.dropped, 0),
      queuedBytes: [...this.clients].reduce((total, client) => total + client.queuedBytes, 0),
      ws: { state: this.runtime.connectionState(), reconnectAttempt: this.runtime.reconnectAttempts(), lastError: this.runtime.lastConnectionError() },
      ringBytes: this.runtime.ringByteCount(),
      seq: this.runtime.currentSeq(),
      subscriptions: this.runtime.list(),
      socket: this.options.socketPath
    };
  }

  async stop(): Promise<void> {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.runtime.persist();
    await this.runtime.close();
    for (const client of this.clients) {
      client.closed = true;
      client.socket.end();
    }
    this.clients.clear();
    if (this.server) {
      await new Promise<void>((resolveClose) => this.server!.close(() => resolveClose()));
      this.server = undefined;
    }
    if (existsSync(this.options.socketPath)) {
      try { unlinkSync(this.options.socketPath); } catch { /* ignore */ }
    }
  }
}
