import { createOpenDexSdk } from "../../../../sdks/typescript/index.ts";
import { allTopics } from "../../core/catalog.ts";
import type { CliConfig } from "../../core/types.ts";
import type {
  Batch,
  EventSource,
  EventStream,
  IncrementalEventStream,
  NormalizedEvent,
  RestRequest,
  RestResponse,
  RestTransport,
  SubscriptionSpec
} from "../../core/ports.ts";

export type OpenDexSdk = ReturnType<typeof createOpenDexSdk>;

export function createSdk(config: CliConfig): OpenDexSdk {
  if (!config.baseUrl) {
    throw new Error("OPENDEX_BASE_URL is required");
  }
  return createOpenDexSdk({
    environment: config.baseUrl,
    token: (() => config.token) as never,
    apiKey: (() => config.apiKey) as never,
    headers: { "X-OpenDEX-Client": "opendex-cli/0.1.0" }
  });
}

function headerRecord(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

export class SdkRestTransport implements RestTransport {
  constructor(private readonly sdk: OpenDexSdk, private readonly baseUrl: string) {}

  async request(request: RestRequest): Promise<RestResponse> {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(request.query ?? {})) {
      if (value === undefined || value === null) continue;
      if (Array.isArray(value)) {
        for (const item of value) {
          if (item !== undefined && item !== null) query.append(key, String(item));
        }
      } else {
        query.set(key, String(value));
      }
    }
    const base = this.baseUrl.endsWith("/") ? this.baseUrl : `${this.baseUrl}/`;
    const relative = request.path.replace(/^\//, "");
    const url = new URL(relative, base);
    for (const [key, value] of query) url.searchParams.append(key, value);

    const headers: Record<string, string> = { ...(request.headers ?? {}) };
    let body: string | undefined;
    if (request.body !== undefined) {
      body = typeof request.body === "string" ? request.body : JSON.stringify(request.body);
      if (!headers["Content-Type"] && !headers["content-type"]) headers["Content-Type"] = "application/json";
    }

    const response = await this.sdk.rest.fetch(url.toString(), {
      method: request.method,
      headers,
      body,
      signal: request.signal
    }, {
      maxRetries: request.maxRetries ?? 0,
      ...(request.timeoutMs ? { timeoutInSeconds: Math.max(1, Math.ceil(request.timeoutMs / 1000)) } : {})
    });

    const contentType = response.headers.get("content-type") ?? "";
    let parsed: unknown;
    let text: string | undefined;
    if (response.status === 204 || response.status === 304) {
      parsed = undefined;
    } else if (contentType.includes("json")) {
      text = await response.text();
      parsed = text.length ? JSON.parse(text) : undefined;
    } else if (contentType.startsWith("image/") || contentType === "application/octet-stream") {
      parsed = new Uint8Array(await response.arrayBuffer());
    } else {
      text = await response.text();
      parsed = text;
    }

    return {
      status: response.status,
      headers: headerRecord(response.headers),
      body: parsed,
      text,
      raw: response
    };
  }
}

interface InternalSubscription {
  spec: SubscriptionSpec;
  handle: {
    subId: string | null;
    status: string;
    ready: Promise<void>;
    onBatch(handler: (batch: { events: unknown[]; state: unknown }) => void): () => void;
    onEvent(handler: (event: unknown) => void): () => void;
    onResync(handler: (event: unknown) => void): () => void;
    canonicalSnapshot(): unknown;
    unsubscribe(): Promise<void>;
  };
  unsubscribeBatch?: () => void;
}

function normalizeEvent(value: unknown): NormalizedEvent {
  const event = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  return {
    topic: typeof event.topic === "string" ? event.topic : undefined,
    event: typeof event.event === "string" ? event.event : typeof event.eventType === "string" ? event.eventType : undefined,
    data: event.data,
    meta: event.meta,
    raw: event.raw
  };
}

type SessionLike = {
  subscribe(request: any): any;
  subscribeWithSnapshot(request: any, options?: any): any;
  close(): Promise<void>;
  diagnostics(): unknown;
};

class SdkEventStream implements IncrementalEventStream {
  private readonly subscriptions: InternalSubscription[] = [];
  private readonly queue: Batch[] = [];
  private readonly waiters = new Set<() => void>();
  private closed = false;
  private error: unknown;
  private sequence = 0;

  constructor(private readonly session: SessionLike) {}

  async add(spec: SubscriptionSpec): Promise<void> {
    if (this.closed) throw new Error("stream is closed");
    const handle = this.subscribe(spec);
    const internal: InternalSubscription = { spec, handle };
    internal.unsubscribeBatch = handle.onBatch((batch) => {
      const events = Array.isArray(batch.events) ? batch.events.map(normalizeEvent) : [];
      const item: Batch = {
        id: `${spec.id}:${++this.sequence}`,
        subscriptionId: spec.id,
        topic: spec.topic,
        events,
        state: batch.state,
        subId: handle.subId ?? undefined
      };
      this.queue.push(item);
      this.wake();
    });
    this.subscriptions.push(internal);
    try {
      await handle.ready;
    } catch (error) {
      await handle.unsubscribe().catch(() => undefined);
      const index = this.subscriptions.indexOf(internal);
      if (index >= 0) this.subscriptions.splice(index, 1);
      throw error;
    }
  }

  private subscribe(spec: SubscriptionSpec): InternalSubscription["handle"] {
    const request = {
      topic: spec.topic,
      keyParams: spec.keyParams ?? {},
      params: spec.params ?? {}
    };
    return spec.snapshot
      ? this.session.subscribeWithSnapshot(request, {
          operationId: spec.operationId,
          snapshotParams: spec.snapshotParams
        })
      : this.session.subscribe(request);
  }

  async remove(id: string): Promise<void> {
    const index = this.subscriptions.findIndex((subscription) => subscription.spec.id === id);
    if (index < 0) return;
    const [subscription] = this.subscriptions.splice(index, 1);
    subscription!.unsubscribeBatch?.();
    await subscription!.handle.unsubscribe().catch(() => undefined);
  }

  private wake(): void {
    for (const waiter of this.waiters) waiter();
    this.waiters.clear();
  }

  snapshots(): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const subscription of this.subscriptions) {
      out[subscription.spec.id] = subscription.handle.canonicalSnapshot();
    }
    return out;
  }

  diagnostics(): unknown {
    return this.session.diagnostics();
  }

  async *batches(): AsyncIterable<Batch> {
    while (!this.closed) {
      if (this.error) throw this.error;
      if (this.queue.length > 0) {
        yield this.queue.shift()!;
        continue;
      }
      await new Promise<void>((resolve) => this.waiters.add(resolve));
    }
    while (this.queue.length > 0) yield this.queue.shift()!;
  }

  markClosed(error?: unknown): void {
    if (error) this.error = error;
    this.closed = true;
    this.wake();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.wake();
    for (const subscription of this.subscriptions) {
      subscription.unsubscribeBatch?.();
      await subscription.handle.unsubscribe().catch(() => undefined);
    }
    this.subscriptions.length = 0;
    await this.session.close().catch(() => undefined);
  }
}

export class SdkEventSource implements EventSource {
  constructor(private readonly sdk: OpenDexSdk, private readonly config: CliConfig) {}

  async open(specs: SubscriptionSpec[], options: { signal?: AbortSignal } = {}): Promise<EventStream> {
    const topicMeta: Record<string, { auth?: "none" | "optional" | "required"; authOwned?: boolean }> = {};
    for (const topic of allTopics()) {
      topicMeta[topic.template] = {
        auth: topic.authRequired ? "required" : "none",
        authOwned: topic.autoSubscribedBy === "auth"
      };
    }

    const session = this.sdk.createSession({
      transport: () => new this.sdk.realtime.WebSocketTransport(this.config.wsUrl),
      ...(this.config.token ? { tokenProvider: { getToken: () => this.config.token ?? null } } : {}),
      rules: this.sdk.realtime.standardRules(),
      snapshotProvider: this.sdk.snapshots,
      topics: topicMeta,
      config: {
        maxQueuedEvents: 5000,
        maxFrameBytes: 8 * 1024 * 1024,
        maxJsonDepth: 64,
        commandTimeoutMs: 10_000,
        snapshotTimeoutMs: 15_000
      }
    });

    const stream = new SdkEventStream(session as SessionLike);
    if (options.signal) {
      if (options.signal.aborted) throw new Error("aborted");
      options.signal.addEventListener("abort", () => {
        void stream.close();
      }, { once: true });
    }

    await session.connect();
    if (this.config.token && session.authState !== "authenticated") {
      await session.auth(this.config.token);
    }

    session.onProtocolEvent((event) => {
      if (event.type === "reconnect-failed") {
        stream.markClosed(new Error("reconnect attempts exhausted"));
      }
    });

    try {
      for (const spec of specs) await stream.add(spec);
    } catch (error) {
      await stream.close();
      throw error;
    }
    return stream;
  }
}
